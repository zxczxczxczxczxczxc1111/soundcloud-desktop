#[path = "taskbar.rs"]
mod taskbar;

use super::{PlatformError, Result};
pub use taskbar::{TaskbarAction, TaskbarState};

use std::{
    cell::{Cell, RefCell},
    mem::size_of,
    panic::{catch_unwind, AssertUnwindSafe},
    rc::Rc,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Dwm::DwmInvalidateIconicBitmaps,
        System::{
            RemoteDesktop::{
                WTSFreeMemory, WTSQuerySessionInformationW, WTSRegisterSessionNotification,
                WTSSessionInfoEx, WTSUnRegisterSessionNotification, NOTIFY_FOR_THIS_SESSION,
                WTSINFOEXW, WTS_CURRENT_SERVER_HANDLE, WTS_CURRENT_SESSION, WTS_SESSIONSTATE_LOCK,
                WTS_SESSIONSTATE_UNLOCK,
            },
            SystemInformation::GetTickCount,
        },
        UI::{
            Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                IsWindowVisible, KillTimer, RegisterWindowMessageW, SetTimer,
                PBT_APMRESUMEAUTOMATIC, PBT_APMSUSPEND, SWP_HIDEWINDOW, SWP_SHOWWINDOW, WINDOWPOS,
                WM_COMMAND, WM_DPICHANGED, WM_DWMSENDICONICLIVEPREVIEWBITMAP,
                WM_DWMSENDICONICTHUMBNAIL, WM_NCDESTROY, WM_POWERBROADCAST, WM_QUERYENDSESSION,
                WM_SETTINGCHANGE, WM_SHOWWINDOW, WM_TIMER, WM_WINDOWPOSCHANGED,
                WM_WTSSESSION_CHANGE, WTS_SESSION_LOCK, WTS_SESSION_UNLOCK,
            },
        },
    },
};

const SUBCLASS: usize = 0x564f_4c53;
const TIMER: usize = 0x564f_4954;
const TASKBAR_TIMER: usize = 0x564f_5442;
const THUMBNAIL_TIMER: usize = 0x564f_5446;
const TICK_MS: u32 = 15_000;
const TASKBAR_BACKOFF: [u32; 6] = [70, 180, 400, 800, 1500, 2500];

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WindowMode {
    Normal,
    Disabled,
    Guest,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskbarStage {
    Created,
    Buttons,
    Thumbnail,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SystemEvent {
    Taskbar(TaskbarAction),
    TaskbarStage(TaskbarStage),
    Activity { idle_ms: u64, locked: bool },
    Suspend,
    Wake,
    PreShutdown,
    VisibilityChanged,
}

pub struct WindowIntegration(Option<Rc<State>>);

struct State {
    hwnd: HWND,
    callback: Box<dyn Fn(SystemEvent)>,
    mode: WindowMode,
    taskbar_message: u32,
    explorer_message: u32,
    taskbar: RefCell<taskbar::Taskbar>,
    pending_update: RefCell<Option<TaskbarState>>,
    reset_taskbar: Cell<bool>,
    taskbar_attempt: Cell<usize>,
    stages: Cell<u8>,
    locked: Cell<bool>,
    registered: Cell<bool>,
    live: Cell<bool>,
}

impl WindowIntegration {
    pub fn attach(
        hwnd: isize,
        mode: WindowMode,
        callback: impl Fn(SystemEvent) + 'static,
    ) -> Result<Self> {
        let hwnd = hwnd as HWND;
        let state = Rc::new(State {
            hwnd,
            callback: Box::new(callback),
            mode,
            taskbar_message: unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) },
            explorer_message: unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) },
            taskbar: RefCell::new(taskbar::Taskbar::new(hwnd)),
            pending_update: RefCell::new(None),
            reset_taskbar: Cell::new(false),
            taskbar_attempt: Cell::new(0),
            stages: Cell::new(0),
            locked: Cell::new(false),
            registered: Cell::new(false),
            live: Cell::new(true),
        });
        if unsafe {
            SetWindowSubclass(
                hwnd,
                Some(window_proc),
                SUBCLASS,
                Rc::as_ptr(&state) as usize,
            )
        } == 0
        {
            return Err(PlatformError("platform-window"));
        }
        if mode == WindowMode::Normal {
            state
                .registered
                .set(unsafe { WTSRegisterSessionNotification(hwnd, NOTIFY_FOR_THIS_SESSION) } != 0);
            state.locked.set(session_locked().unwrap_or(false));
            unsafe { SetTimer(hwnd, TIMER, TICK_MS, None) };
            state.activity();
        }
        // An already visible window may have received TaskbarButtonCreated before subclassing.
        state.schedule_taskbar(true);
        Ok(Self(Some(state)))
    }

    pub fn shown(&self) {
        if let Some(state) = self.0.as_ref().filter(|state| state.live.get()) {
            state.schedule_taskbar(true);
        }
    }

    pub fn update(&self, mut update: TaskbarState) {
        let Some(state) = self.0.as_ref().filter(|state| state.live.get()) else {
            return;
        };
        if state.mode == WindowMode::Guest {
            update.can_like = false;
        }
        state.pending_update.replace(Some(update));
        state.schedule_taskbar(false);
    }
}

impl State {
    fn emit(&self, event: SystemEvent) {
        let _ = catch_unwind(AssertUnwindSafe(|| (self.callback)(event)));
    }

    fn stage(&self, stage: TaskbarStage) {
        if self.mode == WindowMode::Guest {
            let bit = 1 << stage as u8;
            let flags = self.stages.get();
            if flags & bit == 0 {
                self.stages.set(flags | bit);
                self.emit(SystemEvent::TaskbarStage(stage));
            }
        }
    }

    fn schedule_taskbar(&self, reset: bool) {
        if self.live.get() && self.mode != WindowMode::Disabled {
            if reset {
                self.reset_taskbar.set(true);
                self.taskbar_attempt.set(0);
            }
            unsafe { SetTimer(self.hwnd, TASKBAR_TIMER, TASKBAR_BACKOFF[0], None) };
        }
    }

    fn apply_taskbar(&self) {
        unsafe { KillTimer(self.hwnd, TASKBAR_TIMER) };
        if unsafe { IsWindowVisible(self.hwnd) } == 0 {
            return;
        }
        let Ok(mut taskbar) = self.taskbar.try_borrow_mut() else {
            // A shell call can dispatch a window message while the taskbar is borrowed.
            self.schedule_taskbar(false);
            return;
        };
        let reset = self.reset_taskbar.replace(false);
        if reset {
            taskbar.reset_registration();
        }
        if let Some(update) = self.pending_update.take() {
            taskbar.update(update);
        }
        let published = taskbar.publish();
        let invalidate = taskbar.take_invalidation();
        drop(taskbar);
        if invalidate {
            unsafe { DwmInvalidateIconicBitmaps(self.hwnd) };
        }
        if published {
            self.taskbar_attempt.set(0);
            self.stage(TaskbarStage::Buttons);
        } else if !self.reset_taskbar.get() {
            let attempt = self.taskbar_attempt.get() + 1;
            if let Some(delay) = TASKBAR_BACKOFF.get(attempt) {
                self.taskbar_attempt.set(attempt);
                unsafe { SetTimer(self.hwnd, TASKBAR_TIMER, *delay, None) };
            }
        }
    }

    fn activity(&self) {
        if !self.registered.get() {
            if let Some(locked) = session_locked() {
                self.locked.set(locked);
            }
        }
        let mut last_input = LASTINPUTINFO {
            cbSize: size_of::<LASTINPUTINFO>() as u32,
            dwTime: 0,
        };
        let idle_ms = if unsafe { GetLastInputInfo(&mut last_input) } != 0 {
            idle_since(unsafe { GetTickCount() }, last_input.dwTime)
        } else {
            0
        };
        self.emit(SystemEvent::Activity {
            idle_ms,
            locked: self.locked.get(),
        });
    }

    fn finish(&self) {
        if self.live.replace(false) {
            unsafe {
                RemoveWindowSubclass(self.hwnd, Some(window_proc), SUBCLASS);
                KillTimer(self.hwnd, TIMER);
                KillTimer(self.hwnd, TASKBAR_TIMER);
                KillTimer(self.hwnd, THUMBNAIL_TIMER);
                if self.registered.replace(false) {
                    WTSUnRegisterSessionNotification(self.hwnd);
                }
            }
        }
    }
}

impl Drop for WindowIntegration {
    fn drop(&mut self) {
        if let Some(state) = &self.0 {
            state.finish();
        }
    }
}

fn idle_since(now: u32, last: u32) -> u64 {
    u64::from(now.wrapping_sub(last))
}

fn session_locked() -> Option<bool> {
    let mut buffer = std::ptr::null_mut();
    let mut size = 0;
    let status = unsafe {
        WTSQuerySessionInformationW(
            WTS_CURRENT_SERVER_HANDLE,
            WTS_CURRENT_SESSION,
            WTSSessionInfoEx,
            &mut buffer,
            &mut size,
        )
    };
    if status == 0 || buffer.is_null() {
        return None;
    }
    let result = if size as usize >= size_of::<WTSINFOEXW>() {
        let info = unsafe { &*buffer.cast::<WTSINFOEXW>() };
        if info.Level == 1 {
            match unsafe { info.Data.WTSInfoExLevel1.SessionFlags } as u32 {
                WTS_SESSIONSTATE_LOCK => Some(true),
                WTS_SESSIONSTATE_UNLOCK => Some(false),
                _ => None,
            }
        } else {
            None
        }
    } else {
        None
    };
    unsafe { WTSFreeMemory(buffer.cast()) };
    result
}

fn session_query(mode: WindowMode, message: u32) -> Option<SystemEvent> {
    (mode == WindowMode::Normal && message == WM_QUERYENDSESSION)
        .then_some(SystemEvent::PreShutdown)
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _id: usize,
    data: usize,
) -> LRESULT {
    let raw = data as *const State;
    Rc::increment_strong_count(raw);
    let state = Rc::from_raw(raw);
    let handled = catch_unwind(AssertUnwindSafe(|| match message {
        WM_QUERYENDSESSION => {
            if let Some(event) = session_query(state.mode, message) {
                state.emit(event);
            }
            // Windows can end the process before the queued checkpoint runs.
            None
        }
        WM_NCDESTROY => {
            state.finish();
            None
        }
        WM_WINDOWPOSCHANGED => {
            if (lparam as *const WINDOWPOS)
                .as_ref()
                .is_some_and(|position| position.flags & (SWP_HIDEWINDOW | SWP_SHOWWINDOW) != 0)
            {
                state.emit(SystemEvent::VisibilityChanged);
            }
            None
        }
        _ if state.mode == WindowMode::Disabled => None,
        WM_TIMER if wparam == TIMER => {
            state.activity();
            state.schedule_taskbar(false);
            Some(0)
        }
        WM_TIMER if wparam == TASKBAR_TIMER => {
            state.apply_taskbar();
            Some(0)
        }
        WM_TIMER if wparam == THUMBNAIL_TIMER => {
            KillTimer(hwnd, THUMBNAIL_TIMER);
            let request = state
                .taskbar
                .try_borrow()
                .map(|taskbar| taskbar.has_animation_request());
            match request {
                Ok(true) => {
                    // DWM only asks again while the thumbnail is visible.
                    DwmInvalidateIconicBitmaps(hwnd);
                }
                Err(_) => {
                    SetTimer(hwnd, THUMBNAIL_TIMER, 40, None);
                }
                Ok(false) => (),
            }
            Some(0)
        }
        WM_WTSSESSION_CHANGE
            if state.mode == WindowMode::Normal
                && matches!(wparam as u32, WTS_SESSION_LOCK | WTS_SESSION_UNLOCK) =>
        {
            state.locked.set(wparam as u32 == WTS_SESSION_LOCK);
            state.activity();
            None
        }
        WM_POWERBROADCAST
            if state.mode == WindowMode::Normal && wparam as u32 == PBT_APMSUSPEND =>
        {
            state.emit(SystemEvent::Suspend);
            Some(1)
        }
        WM_POWERBROADCAST
            if state.mode == WindowMode::Normal && wparam as u32 == PBT_APMRESUMEAUTOMATIC =>
        {
            state.emit(SystemEvent::Wake);
            state.activity();
            Some(1)
        }
        WM_COMMAND => {
            let action = state
                .taskbar
                .try_borrow()
                .ok()
                .and_then(|taskbar| taskbar.click(wparam, lparam));
            action.map(|action| {
                state.emit(SystemEvent::Taskbar(action));
                0
            })
        }
        WM_DWMSENDICONICTHUMBNAIL => {
            let result = state
                .taskbar
                .try_borrow_mut()
                .ok()
                .and_then(|mut bar| bar.thumbnail(lparam));
            if let Some(delay) = result {
                state.stage(TaskbarStage::Thumbnail);
                if delay != 0 {
                    SetTimer(hwnd, THUMBNAIL_TIMER, delay, None);
                }
                Some(0)
            } else {
                None
            }
        }
        WM_DWMSENDICONICLIVEPREVIEWBITMAP => state
            .taskbar
            .try_borrow()
            .ok()
            .filter(|bar| bar.peek())
            .map(|_| 0),
        WM_SHOWWINDOW => {
            if wparam != 0 {
                state.schedule_taskbar(true);
            } else {
                state.stages.set(0);
                KillTimer(hwnd, THUMBNAIL_TIMER);
            }
            None
        }
        WM_DPICHANGED | WM_SETTINGCHANGE => {
            state.schedule_taskbar(false);
            None
        }
        _ if message == state.explorer_message && message != 0 => {
            state.stages.set(0);
            state.schedule_taskbar(true);
            None
        }
        _ if message == state.taskbar_message && message != 0 => {
            state.stage(TaskbarStage::Created);
            state.schedule_taskbar(true);
            None
        }
        _ => None,
    }))
    .unwrap_or(None);
    handled.unwrap_or_else(|| DefSubclassProc(hwnd, message, wparam, lparam))
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows_sys::Win32::UI::WindowsAndMessaging::WM_ENDSESSION;

    #[test]
    fn shutdown_checkpoint_is_queued_only_on_the_production_query() {
        assert_eq!(
            session_query(WindowMode::Normal, WM_QUERYENDSESSION),
            Some(SystemEvent::PreShutdown),
        );
        assert_eq!(session_query(WindowMode::Guest, WM_QUERYENDSESSION), None);
        assert_eq!(
            session_query(WindowMode::Disabled, WM_QUERYENDSESSION),
            None
        );
        assert_eq!(session_query(WindowMode::Normal, WM_ENDSESSION), None);
    }

    #[test]
    fn idle_time_survives_windows_tick_counter_wrap() {
        assert_eq!(super::idle_since(30_500, 500), 30_000);
        assert_eq!(super::idle_since(5, u32::MAX - 49), 55);
    }
}
