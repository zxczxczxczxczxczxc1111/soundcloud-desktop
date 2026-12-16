use std::{
    collections::{HashMap, HashSet},
    mem::size_of,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    sync::mpsc::{self, Sender},
    thread,
    time::{Duration, Instant},
};

use serde::Serialize;
use windows_sys::Win32::{
    Foundation::{
        GetLastError, ERROR_NO_MORE_FILES, FILETIME, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
        WAIT_TIMEOUT,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        SystemInformation::GetSystemTimePreciseAsFileTime,
        Threading::{
            GetActiveProcessorCount, GetCurrentProcess, GetProcessTimes, OpenProcess,
            WaitForSingleObject, ALL_PROCESSOR_GROUPS, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE,
        },
    },
    UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsIconic, IsWindowVisible},
};

const INTERVAL: Duration = Duration::from_secs(60);

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    #[serde(skip_serializing_if = "Option::is_none")]
    cpu_percent: Option<f64>,
    #[serde(rename = "privateMiB", skip_serializing_if = "Option::is_none")]
    private_mib: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    processes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_visible: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    window_minimized: Option<bool>,
    partial: bool,
}

// Закрытие отправителя будит поток без ожидания в потоке окна или остановки Node.
pub fn start(window: isize, publish: impl Fn(Sample) + Send + 'static) -> Option<Sender<()>> {
    let (stop, wake) = mpsc::channel();
    thread::Builder::new()
        .name("sc-performance".into())
        .spawn(move || {
            let mut collector = Collector::default();
            let mut previous = collector.snapshot();
            while matches!(
                wake.recv_timeout(INTERVAL),
                Err(mpsc::RecvTimeoutError::Timeout)
            ) {
                let mut sample = Sample {
                    partial: true,
                    ..Sample::default()
                };
                if let Some(current) = collector.snapshot() {
                    sample = current.metrics(previous.as_ref());
                    previous = Some(current);
                }
                if let Some((visible, minimized)) = window_state(window) {
                    sample.window_visible = Some(visible);
                    sample.window_minimized = Some(minimized);
                } else {
                    sample.partial = true;
                }
                publish(sample);
            }
        })
        .ok()?;
    Some(stop)
}

#[derive(Clone, Copy)]
struct ProcessTimes {
    created: u64,
    exited: u64,
    cpu: u64,
}

impl ProcessTimes {
    fn descends_from(self, parent: Self, cutoff: u64) -> bool {
        self.created >= parent.created
            && self.created <= cutoff
            && (parent.exited == 0 || self.created <= parent.exited)
    }
}

struct Snapshot {
    at: Instant,
    cutoff: u64,
    times: HashMap<u32, ProcessTimes>,
    private_bytes: u64,
    memory_samples: usize,
    processes: usize,
    partial: bool,
}

impl Snapshot {
    fn observe(&mut self, pid: u32, handle: HANDLE, times: ProcessTimes) {
        self.times.insert(pid, times);
        if times.exited == 0 {
            self.processes += 1;
            if let Some(bytes) = private_bytes(handle) {
                self.memory_samples += 1;
                self.private_bytes += bytes as u64;
            } else {
                self.partial = true;
            }
        }
    }

    fn metrics(&self, previous: Option<&Self>) -> Sample {
        let mut sample = Sample {
            processes: Some(self.processes),
            private_mib: (self.memory_samples != 0)
                .then_some(self.private_bytes as f64 / 1024_f64.powi(2)),
            partial: self.partial,
            ..Sample::default()
        };
        let processors = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
        if let Some(previous) = previous {
            let (ticks, partial) = self.cpu_ticks_since(previous);
            sample.partial |= partial;
            sample.cpu_percent =
                cpu_percent(ticks, self.at.duration_since(previous.at), processors);
        }
        sample.partial |= sample.cpu_percent.is_none();
        sample
    }

    fn cpu_ticks_since(&self, previous: &Self) -> (u64, bool) {
        let mut ticks = 0;
        let mut partial = previous.partial || self.cutoff < previous.cutoff;
        for (&pid, current) in &self.times {
            let delta = match previous.times.get(&pid) {
                Some(old) if old.created == current.created => current.cpu.checked_sub(old.cpu),
                _ if previous.cutoff <= current.created && current.created <= self.cutoff => {
                    Some(current.cpu)
                }
                _ => None,
            };
            if let Some(delta) = delta {
                ticks += delta;
            } else {
                partial = true;
            }
        }
        partial |= previous.times.iter().any(|(pid, old)| {
            old.exited == 0
                && self
                    .times
                    .get(pid)
                    .is_none_or(|now| old.created != now.created)
        });
        (ticks, partial)
    }
}

fn cpu_percent(ticks: u64, elapsed: Duration, processors: u32) -> Option<f64> {
    (processors != 0 && !elapsed.is_zero()).then(|| {
        let available = 10_000_000.0 * elapsed.as_secs_f64() * f64::from(processors);
        (100.0 * ticks as f64 / available).min(100.0)
    })
}

#[derive(Default)]
struct Collector {
    // У уже проверенных потомков держим дескриптор до следующего замера: он
    // защищает PID от переиспользования и даёт итоговое время CPU после выхода.
    known: HashMap<u32, OwnedHandle>,
}

impl Collector {
    fn snapshot(&mut self) -> Option<Snapshot> {
        let at = Instant::now();
        let mut before = FILETIME::default();
        unsafe { GetSystemTimePreciseAsFileTime(&mut before) };
        let cutoff = ticks(before);
        let mut children = child_pids()?;
        let root_pid = std::process::id();
        let root = unsafe { GetCurrentProcess() };
        let mut snapshot = Snapshot {
            at,
            cutoff,
            times: HashMap::new(),
            private_bytes: 0,
            memory_samples: 0,
            processes: 0,
            partial: false,
        };
        snapshot.observe(root_pid, root, process_times(root)?);
        for (&pid, handle) in &self.known {
            if let Some(times) = process_times(handle.as_raw_handle()) {
                snapshot.observe(pid, handle.as_raw_handle(), times);
            } else {
                snapshot.partial = true;
            }
        }

        let mut parents: Vec<_> = snapshot
            .times
            .iter()
            .map(|(&pid, &times)| (pid, times))
            .collect();
        let mut visited: HashSet<_> = self.known.keys().copied().chain([root_pid]).collect();
        while let Some((parent, parent_times)) = parents.pop() {
            for pid in children.remove(&parent).into_iter().flatten() {
                if !visited.insert(pid) {
                    continue;
                }
                let Some((handle, times)) = open_process(pid) else {
                    snapshot.partial = true;
                    continue;
                };
                if !times.descends_from(parent_times, cutoff) {
                    // Снимок хранит только PID, а в момент открытия он мог уже сменить владельца.
                    snapshot.partial = true;
                    continue;
                }
                snapshot.observe(pid, handle.as_raw_handle(), times);
                parents.push((pid, times));
                self.known.insert(pid, handle);
            }
        }
        self.known.retain(|pid, _| {
            snapshot
                .times
                .get(pid)
                .is_some_and(|times| times.exited == 0)
        });
        Some(snapshot)
    }
}

fn child_pids() -> Option<HashMap<u32, Vec<u32>>> {
    let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if handle == INVALID_HANDLE_VALUE {
        return None;
    }
    let snapshot = unsafe { OwnedHandle::from_raw_handle(handle) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..PROCESSENTRY32W::default()
    };
    if unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) } == 0 {
        return None;
    }
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    loop {
        children
            .entry(entry.th32ParentProcessID)
            .or_default()
            .push(entry.th32ProcessID);
        if unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) } == 0 {
            return (unsafe { GetLastError() } == ERROR_NO_MORE_FILES).then_some(children);
        }
    }
}

fn open_process(pid: u32) -> Option<(OwnedHandle, ProcessTimes)> {
    let handle = unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    };
    if handle.is_null() {
        return None;
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
    let times = process_times(handle.as_raw_handle())?;
    Some((handle, times))
}

fn ticks(time: FILETIME) -> u64 {
    u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime)
}

fn process_times(handle: HANDLE) -> Option<ProcessTimes> {
    let finished = match unsafe { WaitForSingleObject(handle, 0) } {
        WAIT_OBJECT_0 => true,
        WAIT_TIMEOUT => false,
        _ => return None,
    };
    let (mut created, mut exited, mut kernel, mut user) = Default::default();
    if unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) } == 0 {
        return None;
    }
    Some(ProcessTimes {
        created: ticks(created),
        exited: if finished { ticks(exited) } else { 0 },
        cpu: ticks(kernel) + ticks(user),
    })
}

fn private_bytes(handle: HANDLE) -> Option<usize> {
    let mut counters = PROCESS_MEMORY_COUNTERS_EX {
        cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..PROCESS_MEMORY_COUNTERS_EX::default()
    };
    // PrivateUsage учитывает только частную выделенную память процесса.
    let ok = unsafe {
        K32GetProcessMemoryInfo(
            handle,
            std::ptr::from_mut(&mut counters).cast(),
            counters.cb,
        )
    };
    (ok != 0).then_some(counters.PrivateUsage)
}

fn window_state(window: isize) -> Option<(bool, bool)> {
    let window = window as windows_sys::Win32::Foundation::HWND;
    let owned = || {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
        thread != 0 && pid == std::process::id()
    };
    if !owned() {
        return None;
    }
    let state = unsafe { (IsWindowVisible(window) != 0, IsIconic(window) != 0) };
    owned().then_some(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn times(created: u64, exited: u64, cpu: u64) -> ProcessTimes {
        ProcessTimes {
            created,
            exited,
            cpu,
        }
    }

    fn snapshot(cutoff: u64, entries: [(u32, ProcessTimes); 3]) -> Snapshot {
        Snapshot {
            at: Instant::now(),
            cutoff,
            times: HashMap::from(entries),
            private_bytes: 0,
            memory_samples: 0,
            processes: 0,
            partial: false,
        }
    }

    #[test]
    fn computes_cpu_from_the_same_process_or_a_verified_new_lifetime() {
        let before = snapshot(
            200,
            [
                (1, times(100, 0, 1000)),
                (2, times(120, 0, 1200)),
                (3, times(90, 190, 2000)),
            ],
        );
        let after = snapshot(
            300,
            [
                (1, times(100, 0, 1070)),
                (2, times(120, 220, 1210)),
                (3, times(230, 0, 20)),
            ],
        );
        assert_eq!(after.cpu_ticks_since(&before), (100, false));
        let incomplete = snapshot(
            300,
            [
                (1, times(100, 0, 1070)),
                (2, times(199, 0, 4000)),
                (3, times(230, 0, 20)),
            ],
        );
        assert_eq!(incomplete.cpu_ticks_since(&before), (90, true));
        assert_eq!(
            cpu_percent(40_000_000, Duration::from_secs(2), 8),
            Some(25.0)
        );
        assert_eq!(cpu_percent(0, Duration::ZERO, 8), None);
        assert_eq!(cpu_percent(0, Duration::from_secs(2), 0), None);
    }

    #[test]
    fn rejects_orphans_of_reused_parent_pids_and_processes_created_after_the_snapshot() {
        let parent = times(120, 220, 0);
        assert!(times(200, 0, 0).descends_from(parent, 240));
        assert!(!times(110, 0, 0).descends_from(parent, 240));
        assert!(!times(230, 0, 0).descends_from(parent, 240));
        assert!(!times(225, 0, 0).descends_from(times(120, 0, 0), 220));
    }

    #[test]
    fn reads_current_process_using_real_windows_handles() {
        let snapshot = Collector::default().snapshot().expect("process snapshot");
        assert!(snapshot.times.contains_key(&std::process::id()));
        assert!(snapshot.processes > 0);
        assert!(snapshot.private_bytes > 0);
        assert!(window_state(0).is_none());
    }
}
