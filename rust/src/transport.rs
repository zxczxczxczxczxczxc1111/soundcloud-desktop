mod runtime;

use std::{
    collections::{HashMap, VecDeque},
    env, fs,
    io::{self, BufRead, BufReader, Read, Write},
    mem::size_of,
    os::windows::{io::AsRawHandle, process::CommandExt},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    ptr::null_mut,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{
    value::{to_raw_value, RawValue},
    Value,
};
use tao::event_loop::EventLoopProxy;
use webview2_com::{
    take_pwstr, CoTaskMemPWSTR,
    Microsoft::Web::WebView2::Win32::{ICoreWebView2, ICoreWebView2WebMessageReceivedEventArgs},
    WebMessageReceivedEventHandler,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE},
    Security::Cryptography::{BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG},
    System::{
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        Threading::CREATE_NO_WINDOW,
    },
};
use wry::{WebView, WebViewExtWindows};

use crate::{
    browser, panel, performance,
    site_state::{
        valid_setting, PlaybackModes, Settings, SiteState, TrackInfo, TrackMeta, MAX_SAFE_INT,
    },
    update, HostEvent,
};

pub const MAX_BODY: usize = 12 * 1024 * 1024;
pub(crate) const TASKBAR_COVER_SIDE: usize = 256;
pub(crate) const TASKBAR_COVER_BYTES: usize = TASKBAR_COVER_SIDE * TASKBAR_COVER_SIDE * 4;
const TASKBAR_COVER_BASE64_LEN: usize = TASKBAR_COVER_BYTES.div_ceil(3) * 4;
const MAX_DESKTOP_MESSAGE: usize = 32_768;
const MAX_COVER_MESSAGE: usize = TASKBAR_COVER_BASE64_LEN + 4096;
const MAX_PENDING: usize = 16;
const MAX_INCOGNITO_PENDING: usize = 16;
const MAX_BYTES: usize = 2 * MAX_BODY;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const STOP_TIMEOUT: Duration = Duration::from_millis(2_500);
const UNAVAILABLE: &str = "storage-unavailable";
const BUSY: &str = "storage-busy";
const TIMEOUT: &str = "storage-timeout";
const PERFORMANCE_CHANNEL: &str = "desktop:performance";

pub fn nonce() -> &'static str {
    static NONCE: OnceLock<String> = OnceLock::new();
    NONCE.get_or_init(|| {
        let mut bytes = [0u8; 16];
        let status = unsafe {
            BCryptGenRandom(
                null_mut(),
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status != 0 {
            return String::new();
        }
        let hex = b"0123456789abcdef";
        bytes
            .into_iter()
            .flat_map(|byte| {
                [
                    char::from(hex[(byte >> 4) as usize]),
                    char::from(hex[(byte & 15) as usize]),
                ]
            })
            .collect()
    })
}

pub struct Transport {
    core: ICoreWebView2,
    token: i64,
    shared: Arc<Shared>,
    storage: PathBuf,
    window: isize,
    worker: Mutex<Option<JoinHandle<bool>>>,
}

pub fn install(
    webview: &WebView,
    proxy: &EventLoopProxy<HostEvent>,
    generation: Arc<AtomicU64>,
    storage: PathBuf,
    window: isize,
) -> Result<Transport, Box<dyn std::error::Error>> {
    let shared = Arc::new(Shared {
        source: generation,
        flush: Mutex::new(FlushState::default()),
        proxy: proxy.clone(),
        queue: Mutex::new(Queue {
            next: 1,
            ..Queue::default()
        }),
        recovery: Mutex::new(None),
        ready: Condvar::new(),
    });
    let core = webview.webview();
    let receiver = shared.clone();
    let mut token = 0;
    unsafe {
        core.add_WebMessageReceived(
            &WebMessageReceivedEventHandler::create(Box::new(move |sender, args| {
                let (Some(sender), Some(args)) = (sender, args) else {
                    return Ok(());
                };
                let generation = receiver.source.load(Ordering::Acquire);
                if generation == 0 || nonce().is_empty() {
                    return Ok(());
                }
                let mut source = Default::default();
                args.Source(&mut source)?;
                let source = take_pwstr(source);
                if !browser::is_music_page(&source) {
                    return Ok(());
                }
                let mut current = Default::default();
                sender.Source(&mut current)?;
                if take_pwstr(current) != source {
                    return Ok(());
                }
                let Some(message) = read_web_message(&args, MAX_BODY) else {
                    return Ok(());
                };
                if let Some(ticket) = parse_flush_done(&message, nonce()) {
                    if receiver.flush.lock().unwrap().accept(generation, ticket) {
                        let _ = receiver
                            .proxy
                            .send_event(HostEvent::StorageFlushed { generation, ticket });
                    }
                } else if let Some(reply) = crate::panel_commands::parse(&message, nonce()) {
                    let _ = receiver
                        .proxy
                        .send_event(HostEvent::HistoryResult(generation, Box::new(reply)));
                } else if let Some(event) = site_event(&message, nonce(), generation, source) {
                    let _ = receiver.proxy.send_event(event);
                } else if let Some(incoming) = parse_request(&message, nonce()) {
                    receiver.submit(
                        Some(Recipient {
                            target: Target::Site(generation),
                            id: incoming.id,
                        }),
                        incoming.user,
                        incoming.channel,
                        incoming.args.to_owned(),
                    );
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    let transport = Transport {
        core,
        token,
        shared,
        storage,
        window,
        worker: Mutex::new(None),
    };
    transport.resume_worker();
    Ok(transport)
}

impl Transport {
    pub fn finish_worker(&self) -> bool {
        let mut worker = self.worker.lock().unwrap();
        self.shared.queue.lock().unwrap().stopping = true;
        self.shared.ready.notify_all();
        worker
            .take()
            .is_some_and(|handle| handle.join().unwrap_or(false))
    }

    fn resume_worker(&self) -> bool {
        let mut worker = self.worker.lock().unwrap();
        if worker.is_some() {
            return true;
        }
        let worker_epoch = self.shared.queue.lock().unwrap().reset_for_worker();
        let coordinator = self.shared.clone();
        let storage = self.storage.clone();
        let window = self.window;
        *worker = thread::Builder::new()
            .name("sc-storage".into())
            .spawn(move || supervise(coordinator, storage, window, worker_epoch))
            .ok();
        if worker.is_none() {
            self.shared.fail(UNAVAILABLE);
        }
        worker.is_some()
    }

    pub fn recover_worker(&self) -> bool {
        if self.worker.lock().unwrap().is_some()
            && self.shared.queue.lock().unwrap().failed.is_none()
        {
            return true;
        }
        let _ = self.finish_worker();
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        *self.shared.recovery.lock().unwrap() = Some(send);
        if self.resume_worker() {
            self.notify(0, "desktop:get", &[] as &[Value; 0]);
        }
        let ready = receive.recv_timeout(STOP_TIMEOUT).unwrap_or(false);
        self.shared.recovery.lock().unwrap().take();
        ready
    }

    pub fn expect_flush(&self, generation: u64) -> u64 {
        self.shared.flush.lock().unwrap().begin(generation)
    }

    pub fn cancel_flush(&self, ticket: u64) {
        let mut flush = self.shared.flush.lock().unwrap();
        if flush.active.is_some_and(|(_, active)| active == ticket) {
            flush.active = None;
        }
    }

    pub fn acknowledge(&self, bytes: usize) {
        self.shared.acknowledge(bytes);
    }

    pub fn panel_request(
        &self,
        scope: panel::Scope,
        id: u64,
        user: u64,
        channel: &str,
        args: Box<RawValue>,
    ) {
        let recipient = Recipient {
            target: Target::Panel(scope),
            id,
        };
        if let Some(enabled) = incognito_setting(channel, &args) {
            if let Err(code) = self
                .shared
                .submit_incognito(Some(recipient), user, Some(enabled))
            {
                self.shared.reply(recipient, None, Some(code));
            }
        } else {
            self.shared.submit(Some(recipient), user, channel, args);
        }
    }

    pub fn notify(&self, user: u64, channel: &str, args: &impl Serialize) {
        if let Ok(args) = to_raw_value(args) {
            self.shared.submit(None, user, channel, args);
        }
    }

    pub fn backup_site_settings(&self, values: &Settings) {
        if cfg!(feature = "qa") || values.is_empty() {
            return;
        }
        let mut queue = self.shared.queue.lock().unwrap();
        if !queue.stopping && queue.remember_backup_site_settings(values) {
            self.shared.ready.notify_all();
        }
    }

    pub fn playback(&self, user: u64, track: Option<&TrackInfo>, meta: Option<&TrackMeta>) {
        let Ok(args) = to_raw_value(&(track, meta)) else {
            return;
        };
        let mut queue = self.shared.queue.lock().unwrap();
        if !queue.stopping && queue.failed.is_none() {
            queue
                .playback
                .replace(PlaybackNotice { user, args }, track.is_none());
            self.shared.ready.notify_all();
        }
    }

    pub fn incognito(&self, user: u64) -> Result<(), &'static str> {
        self.shared.submit_incognito(None, user, None)
    }
}

fn incognito_setting(channel: &str, args: &RawValue) -> Option<bool> {
    if channel != "desktop:set" {
        return None;
    }
    let (key, enabled) = serde_json::from_str::<(&str, bool)>(args.get()).ok()?;
    (key == "discordIncognito").then_some(enabled)
}

pub fn read_web_message(
    args: &ICoreWebView2WebMessageReceivedEventArgs,
    limit: usize,
) -> Option<String> {
    let mut message = Default::default();
    unsafe {
        args.TryGetWebMessageAsString(&mut message).ok()?;
        if message.is_null() {
            return None;
        }
        let pointer = message.as_ptr();
        let _owned = CoTaskMemPWSTR::from(message);
        // Даже ошибочный большой запрос не копируется целиком в Rust.
        let length = (0..=limit).find(|offset| *pointer.add(*offset) == 0)?;
        let message = String::from_utf16(std::slice::from_raw_parts(pointer, length)).ok()?;
        (message.len() <= limit).then_some(message)
    }
}

#[derive(Deserialize)]
#[serde(tag = "desktop", rename_all = "lowercase", deny_unknown_fields)]
enum DesktopMessage<'a> {
    State {
        nonce: &'a str,
        user: u64,
        settings: Settings,
        profile: Option<Box<crate::site_state::RecapProfile>>,
        track: Option<Box<TrackInfo>>,
        meta: Option<Box<TrackMeta>>,
        sync: Option<u64>,
    },
    Short {
        nonce: &'a str,
        link: String,
    },
    History {
        nonce: &'a str,
    },
    ReloadFailed {
        nonce: &'a str,
    },
    #[serde(rename = "playbackWake")]
    PlaybackWake {
        nonce: &'a str,
        signal: crate::visibility::PlaybackSignal,
    },
    #[serde(rename = "playbackModes")]
    PlaybackModes {
        nonce: &'a str,
        user: u64,
        track: String,
        token: String,
        shuffle: Option<crate::site_state::ShuffleMode>,
        repeat: Option<crate::site_state::RepeatMode>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum CoverKind {
    Cover,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DesktopCover<'a> {
    desktop: CoverKind,
    nonce: &'a str,
    user: u64,
    track: String,
    artwork: String,
    pixels: &'a str,
}

fn site_event(message: &str, expected: &str, generation: u64, url: String) -> Option<HostEvent> {
    if expected.is_empty() {
        return None;
    }
    if message.len() > MAX_DESKTOP_MESSAGE {
        return cover_event(message, expected, generation, url);
    }
    match serde_json::from_str(message).ok()? {
        DesktopMessage::PlaybackWake { nonce, signal } if nonce == expected => {
            Some(HostEvent::PlaybackWake {
                generation,
                url,
                signal,
            })
        }
        DesktopMessage::PlaybackModes {
            nonce,
            user,
            track,
            token,
            shuffle,
            repeat,
        } if nonce == expected => Some(HostEvent::PlaybackModes {
            generation,
            url,
            modes: PlaybackModes {
                user,
                track,
                token,
                shuffle,
                repeat,
            }
            .clean()?,
        }),
        DesktopMessage::State {
            nonce,
            user,
            settings,
            profile,
            track,
            meta,
            sync,
        } if nonce == expected => {
            let state = SiteState {
                user,
                settings,
                profile: profile.map(|p| *p),
                track: track.map(|track| *track),
                meta: meta.map(|meta| *meta),
            }
            .clean()?;
            let sync = sync.filter(|value| (1..=MAX_SAFE_INT).contains(value));
            Some(HostEvent::SiteState {
                generation,
                url,
                sync,
                state: Box::new(state),
            })
        }
        DesktopMessage::Short { nonce, link }
            if nonce == expected
                && !cfg!(feature = "qa")
                && crate::platform::is_short_link(&link) =>
        {
            Some(HostEvent::ExternalLink(link))
        }
        DesktopMessage::History { nonce } if nonce == expected => {
            Some(HostEvent::SiteHistory { generation, url })
        }
        DesktopMessage::ReloadFailed { nonce } if nonce == expected => {
            Some(HostEvent::ReloadFailed(generation))
        }
        _ => None,
    }
}

fn cover_event(message: &str, expected: &str, generation: u64, url: String) -> Option<HostEvent> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    if !(TASKBAR_COVER_BASE64_LEN..=MAX_COVER_MESSAGE).contains(&message.len()) {
        return None;
    }
    let DesktopCover {
        desktop: CoverKind::Cover,
        nonce,
        user,
        track,
        artwork,
        pixels,
    } = serde_json::from_str(message).ok()?;
    if nonce != expected
        || !(1..=512).contains(&track.len())
        || !(1..=512).contains(&artwork.len())
        || pixels.len() != TASKBAR_COVER_BASE64_LEN
    {
        return None;
    }
    let rgba = STANDARD.decode(pixels).ok()?;
    if rgba.len() != TASKBAR_COVER_BYTES {
        return None;
    }
    Some(HostEvent::Cover {
        generation,
        url,
        user,
        track,
        artwork,
        rgba: rgba.into(),
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FlushDone<'a> {
    nonce: &'a str,
    done: bool,
    flush: u64,
}

fn parse_flush_done(message: &str, expected: &str) -> Option<u64> {
    if expected.is_empty() || message.len() > 128 {
        return None;
    }
    let ack: FlushDone<'_> = serde_json::from_str(message).ok()?;
    (ack.nonce == expected && ack.done && (1..=MAX_SAFE_INT).contains(&ack.flush))
        .then_some(ack.flush)
}

#[derive(Default)]
struct FlushState {
    sequence: u64,
    active: Option<(u64, u64)>,
}

impl FlushState {
    fn begin(&mut self, generation: u64) -> u64 {
        self.sequence = if self.sequence == MAX_SAFE_INT {
            1
        } else {
            self.sequence + 1
        };
        self.active = Some((generation, self.sequence));
        self.sequence
    }

    fn accept(&mut self, generation: u64, ticket: u64) -> bool {
        if self.active != Some((generation, ticket)) {
            return false;
        }
        self.active = None;
        true
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        let _ = unsafe { self.core.remove_WebMessageReceived(self.token) };
        let _ = self.finish_worker();
    }
}

pub fn deliver(webview: &WebView, message: &str) -> Result<(), Box<dyn std::error::Error>> {
    let message = CoTaskMemPWSTR::from(message);
    unsafe {
        webview
            .webview()
            .PostWebMessageAsString(*message.as_ref().as_pcwstr())
    }?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Incoming<'a> {
    nonce: &'a str,
    id: u64,
    user: u64,
    channel: &'a str,
    args: &'a RawValue,
}

fn parse_request<'a>(message: &'a str, expected: &str) -> Option<Incoming<'a>> {
    if message.len() > MAX_BODY || message.contains(['\n', '\r']) {
        return None;
    }
    let incoming: Incoming<'_> = serde_json::from_str(message).ok()?;
    let channel = incoming.channel;
    let allowed = !expected.is_empty()
        && incoming.nonce == expected
        && (1..=MAX_SAFE_INT).contains(&incoming.id)
        && (1..=MAX_SAFE_INT).contains(&incoming.user)
        && incoming.args.get().starts_with('[')
        && channel.len() <= 128
        && channel.starts_with("soundcloud:");
    allowed.then_some(incoming)
}

#[derive(Serialize)]
struct Request {
    id: u64,
    user: u64,
    channel: String,
    args: Box<RawValue>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    trusted: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Target {
    Site(u64),
    Panel(panel::Scope),
}

impl Target {
    fn generation(self) -> u64 {
        match self {
            Self::Site(generation) => generation,
            Self::Panel(scope) => scope.generation,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Recipient {
    target: Target,
    id: u64,
}

struct Ticket {
    recipient: Option<Recipient>,
    incognito: bool,
    initial_incognito: bool,
    update_status: bool,
    recap: Option<RecapReply>,
    size: usize,
    created: Instant,
}

#[derive(Clone, Copy)]
enum RecapReply {
    Init(u64),
    Seen(u64),
}

impl RecapReply {
    fn new(user: u64, channel: &str) -> Option<Self> {
        if user == 0 {
            return None;
        }
        match channel {
            "history:init" => Some(Self::Init(user)),
            "history:recap-seen" => Some(Self::Seen(user)),
            _ => None,
        }
    }

    fn event(self, value: &RawValue) -> Option<HostEvent> {
        match self {
            Self::Init(user) => {
                #[derive(Deserialize)]
                struct Response {
                    #[serde(rename = "recapPending")]
                    pending: bool,
                }
                let result = serde_json::from_str::<Response>(value.get()).ok()?;
                Some(HostEvent::RecapPending {
                    user,
                    pending: result.pending,
                })
            }
            Self::Seen(user) if value.get() == "true" => Some(HostEvent::RecapSeen(user)),
            Self::Seen(_) => None,
        }
    }
}

struct PlaybackNotice {
    user: u64,
    args: Box<RawValue>,
}

#[derive(Default)]
struct PlaybackQueue {
    clear: Option<PlaybackNotice>,
    latest: Option<PlaybackNotice>,
}

impl PlaybackQueue {
    fn replace(&mut self, notice: PlaybackNotice, clear: bool) {
        if clear {
            // Очистку нельзя сливать с новым треком: она отменяет старую отложенную отправку.
            self.clear = Some(notice);
            self.latest = None;
        } else {
            self.latest = Some(notice);
        }
    }

    fn is_empty(&self) -> bool {
        self.clear.is_none() && self.latest.is_none()
    }
}

#[derive(Default)]
struct Queue {
    next: u64,
    worker_epoch: u64,
    pending: HashMap<u64, Ticket>,
    outgoing: VecDeque<Request>,
    backup_site_settings: Settings,
    send_backup_site_settings: bool,
    playback: PlaybackQueue,
    incognito: VecDeque<Request>,
    performance: Option<Box<RawValue>>,
    awaiting: Option<u64>,
    awaiting_fast: Option<u64>,
    pending_bytes: usize,
    response_count: usize,
    response_bytes: usize,
    stopping: bool,
    writer_done: bool,
    reader_done: bool,
    pipe_failed: bool,
    failed: Option<&'static str>,
}

impl Queue {
    fn reset_for_worker(&mut self) -> u64 {
        let backup_site_settings = std::mem::take(&mut self.backup_site_settings);
        *self = Self {
            next: self.next,
            worker_epoch: self.worker_epoch.wrapping_add(1),
            response_count: self.response_count,
            response_bytes: self.response_bytes,
            send_backup_site_settings: !backup_site_settings.is_empty(),
            backup_site_settings,
            ..Self::default()
        };
        self.worker_epoch
    }

    fn has_work(&self) -> bool {
        self.has_fast() || self.send_backup_site_settings || !self.outgoing.is_empty()
    }

    fn has_fast(&self) -> bool {
        !self.playback.is_empty() || !self.incognito.is_empty()
    }

    fn shutdown(&self) -> Option<Result<(), &'static str>> {
        if self.pipe_failed || (!self.stopping && (self.reader_done || self.writer_done)) {
            return Some(Err(UNAVAILABLE));
        }
        if !self.reader_done || !self.writer_done {
            return None;
        }
        Some(if self.pending.is_empty() && !self.has_work() {
            Ok(())
        } else {
            Err(UNAVAILABLE)
        })
    }

    fn can_take_request(&self) -> bool {
        (self.has_fast() && self.awaiting_fast.is_none())
            || ((self.send_backup_site_settings || !self.outgoing.is_empty())
                && self.awaiting.is_none())
            || (self.performance.is_some() && self.idle_for_performance())
    }

    fn idle_for_performance(&self) -> bool {
        !self.stopping && self.failed.is_none() && self.pending.is_empty() && !self.has_work()
    }

    fn remember_backup_site_settings(&mut self, values: &Settings) -> bool {
        let changed = values
            .iter()
            .filter(|(key, value)| {
                self.backup_site_settings.get(*key) != Some(*value) && valid_setting(key, value)
            })
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect::<Settings>();
        if changed.is_empty() {
            return false;
        }
        self.backup_site_settings.extend(changed);
        self.send_backup_site_settings = true;
        true
    }

    fn next_id(&mut self) -> u64 {
        let id = self.next;
        self.next = if id == MAX_SAFE_INT { 1 } else { id + 1 };
        id
    }

    fn take_request(&mut self) -> Option<Request> {
        // Диагностика уступает любому запросу, даже поступившему после замера.
        let performance = self.performance.take();
        if self.idle_for_performance() {
            if let Some(args) = performance {
                return Some(Request {
                    id: 0,
                    user: 0,
                    channel: PERFORMANCE_CHANNEL.to_owned(),
                    args,
                    trusted: true,
                });
            }
        }
        if self.awaiting_fast.is_none() {
            if let Some(notice) = self.take_fast_notice() {
                self.awaiting_fast = Some(notice.id);
                return Some(notice);
            }
        }
        if self.awaiting.is_some() {
            return None;
        }
        // A single reserved slot coalesces changes and reaches the ordinary worker lane before a queued backup.
        if std::mem::take(&mut self.send_backup_site_settings) {
            if let Ok(args) = to_raw_value(&[&self.backup_site_settings]) {
                let request = self.notice("desktop:backup-site-settings", 0, args, None, false);
                self.awaiting = Some(request.id);
                return Some(request);
            }
        }
        let request = self.outgoing.pop_front()?;
        self.awaiting = Some(request.id);
        Some(request)
    }

    fn take_fast_notice(&mut self) -> Option<Request> {
        if let Some(notice) = self.playback.clear.take() {
            return Some(self.notice("desktop:playback", notice.user, notice.args, None, false));
        }
        if let Some(request) = self.incognito.pop_front() {
            return Some(request);
        }
        let notice = self.playback.latest.take()?;
        Some(self.notice("desktop:playback", notice.user, notice.args, None, false))
    }

    fn push_incognito(
        &mut self,
        recipient: Option<Recipient>,
        user: u64,
        enabled: Option<bool>,
    ) -> Result<(), &'static str> {
        if self
            .pending
            .values()
            .filter(|ticket| ticket.incognito)
            .count()
            >= MAX_INCOGNITO_PENDING
        {
            return Err(BUSY);
        }
        let (channel, args) = if let Some(enabled) = enabled {
            ("desktop:set", to_raw_value(&("discordIncognito", enabled)))
        } else {
            ("desktop:incognito", to_raw_value(&[] as &[Value; 0]))
        };
        let request = self.notice(
            channel,
            user,
            args.map_err(|_| UNAVAILABLE)?,
            recipient,
            true,
        );
        self.incognito.push_back(request);
        Ok(())
    }

    fn notice(
        &mut self,
        channel: &str,
        user: u64,
        args: Box<RawValue>,
        recipient: Option<Recipient>,
        incognito: bool,
    ) -> Request {
        let id = self.next_id();
        let size = args.get().len();
        self.pending_bytes += size;
        self.pending.insert(
            id,
            Ticket {
                recipient,
                incognito,
                initial_incognito: false,
                update_status: false,
                recap: None,
                size,
                created: Instant::now(),
            },
        );
        Request {
            id,
            user,
            channel: channel.to_owned(),
            args,
            trusted: true,
        }
    }
}

struct Shared {
    source: Arc<AtomicU64>,
    flush: Mutex<FlushState>,
    proxy: EventLoopProxy<HostEvent>,
    queue: Mutex<Queue>,
    recovery: Mutex<Option<std::sync::mpsc::SyncSender<bool>>>,
    ready: Condvar,
}

impl Shared {
    fn performance(&self, worker_epoch: u64, sample: performance::Sample) {
        let Ok(args) = to_raw_value(&[sample]) else {
            return;
        };
        if let Ok(mut queue) = self.queue.try_lock() {
            if queue.worker_epoch == worker_epoch && queue.idle_for_performance() {
                queue.performance = Some(args);
                self.ready.notify_all();
            }
        }
    }

    fn submit_incognito(
        &self,
        recipient: Option<Recipient>,
        user: u64,
        enabled: Option<bool>,
    ) -> Result<(), &'static str> {
        if recipient
            .is_some_and(|dest| dest.target.generation() != self.source.load(Ordering::Acquire))
        {
            return Err(UNAVAILABLE);
        }
        let mut queue = self.queue.lock().unwrap();
        if queue.stopping || queue.failed.is_some() {
            return Err(UNAVAILABLE);
        }
        if recipient.is_some()
            && queue
                .pending
                .values()
                .any(|ticket| ticket.recipient == recipient)
        {
            return Ok(());
        }
        queue.push_incognito(recipient, user, enabled)?;
        self.ready.notify_all();
        Ok(())
    }

    fn submit(&self, recipient: Option<Recipient>, user: u64, channel: &str, args: Box<RawValue>) {
        if recipient
            .is_some_and(|dest| dest.target.generation() != self.source.load(Ordering::Acquire))
        {
            return;
        }
        let size = args.get().len() + channel.len() + 128;
        if size > MAX_BODY || !args.get().starts_with('[') || args.get().contains(['\n', '\r']) {
            if let Some(dest) = recipient {
                self.reply(dest, None, Some("invalid-arguments"));
            }
            return;
        }
        let mut queue = self.queue.lock().unwrap();
        if queue.stopping
            || (recipient.is_some()
                && queue
                    .pending
                    .values()
                    .any(|ticket| ticket.recipient == recipient))
        {
            return;
        }
        let fault = queue.failed.or_else(|| {
            (queue
                .pending
                .values()
                .filter(|ticket| !ticket.incognito)
                .count()
                >= MAX_PENDING
                || queue.pending_bytes + size > MAX_BYTES)
                .then_some(BUSY)
        });
        if let Some(code) = fault {
            drop(queue);
            if let Some(dest) = recipient {
                self.reply(dest, None, Some(code));
            }
            return;
        }
        let id = queue.next_id();
        queue.pending_bytes += size;
        queue.pending.insert(
            id,
            Ticket {
                recipient,
                incognito: false,
                initial_incognito: recipient.is_none() && channel == "desktop:get",
                update_status: recipient.is_none()
                    && user == 0
                    && channel == "desktop:updates"
                    && args.get() == "[\"get\"]",
                recap: RecapReply::new(user, channel),
                size,
                created: Instant::now(),
            },
        );
        queue.outgoing.push_back(Request {
            id,
            user,
            channel: channel.to_owned(),
            args,
            trusted: !matches!(
                recipient,
                Some(Recipient {
                    target: Target::Site(_),
                    ..
                })
            ),
        });
        self.ready.notify_all();
    }

    fn wait_for_first_request(&self) -> bool {
        let queue = self.queue.lock().unwrap();
        let queue = self
            .ready
            .wait_while(queue, |q| !q.has_work() && !q.stopping)
            .unwrap();
        queue.has_work()
    }

    fn next_request(&self) -> Option<Request> {
        let queue = self.queue.lock().unwrap();
        let mut queue = self
            .ready
            .wait_while(queue, |q| {
                q.failed.is_none() && !q.can_take_request() && (q.has_work() || !q.stopping)
            })
            .unwrap();
        if queue.failed.is_some() {
            return None;
        }
        // Запрос уже проверен при приёме. Смена документа отзывает ответ, но не запись.
        queue.take_request()
    }

    fn complete(&self, response: WorkerReply<'_>) {
        let mut queue = self.queue.lock().unwrap();
        let Some(ticket) = queue.pending.remove(&response.id()) else {
            queue.pipe_failed = true;
            self.ready.notify_all();
            return;
        };
        queue.pending_bytes -= ticket.size;
        if queue.awaiting == Some(response.id()) {
            queue.awaiting = None;
        }
        if queue.awaiting_fast == Some(response.id()) {
            queue.awaiting_fast = None;
        }
        self.ready.notify_all();
        drop(queue);
        if ticket.update_status {
            let ready = match response {
                WorkerReply::Success { value, .. } => update::Ready::parse(value.get()),
                WorkerReply::Failure { .. } => None,
            };
            let _ = self.proxy.send_event(HostEvent::UpdateStatus(ready));
        }
        if ticket.incognito {
            let enabled = match response {
                WorkerReply::Success { value, .. } => incognito_enabled(value),
                WorkerReply::Failure { .. } => None,
            };
            let _ = self.proxy.send_event(HostEvent::IncognitoResult(enabled));
        }
        if ticket.initial_incognito {
            self.worker_recovered(matches!(response, WorkerReply::Success { .. }));
            if let WorkerReply::Success { value, .. } = response {
                if let Some(enabled) = incognito_enabled(value) {
                    let _ = self.proxy.send_event(HostEvent::IncognitoInitial(enabled));
                }
            }
        }
        if let (Some(recap), WorkerReply::Success { value, .. }) = (ticket.recap, &response) {
            if let Some(event) = recap.event(value) {
                let _ = self.proxy.send_event(event);
            }
        }
        if let Some(dest) = ticket.recipient {
            match response {
                WorkerReply::Success { value, .. } => self.reply(dest, Some(value), None),
                WorkerReply::Failure { error, .. } => self.reply(dest, None, Some(error)),
            }
        }
    }

    fn pipe_closed(&self, writer: bool, failed: bool) {
        let mut queue = self.queue.lock().unwrap();
        queue.pipe_failed |= failed;
        if writer {
            queue.writer_done = true;
        } else {
            queue.reader_done = true;
        }
        self.ready.notify_all();
    }

    fn wait_for_worker(&self) -> Result<Instant, &'static str> {
        let mut queue = self.queue.lock().unwrap();
        let mut stopping_at = None;
        loop {
            let now = Instant::now();
            if let Some(result) = queue.shutdown() {
                return result.map(|()| *stopping_at.get_or_insert(now + STOP_TIMEOUT));
            }
            let next = if queue.stopping {
                Some(*stopping_at.get_or_insert(now + STOP_TIMEOUT))
            } else {
                queue
                    .pending
                    .values()
                    .map(|ticket| ticket.created + REQUEST_TIMEOUT)
                    .min()
            };
            if let Some(deadline) = next {
                let Some(delay) = deadline
                    .checked_duration_since(now)
                    .filter(|delay| !delay.is_zero())
                else {
                    return Err(if queue.stopping { UNAVAILABLE } else { TIMEOUT });
                };
                (queue, _) = self.ready.wait_timeout(queue, delay).unwrap();
            } else {
                queue = self.ready.wait(queue).unwrap();
            }
        }
    }

    fn fail(&self, code: &'static str) {
        let tickets = {
            let mut queue = self.queue.lock().unwrap();
            queue.failed = Some(code);
            queue.outgoing.clear();
            queue.playback = PlaybackQueue::default();
            queue.incognito.clear();
            queue.performance = None;
            queue.awaiting = None;
            queue.awaiting_fast = None;
            queue.pending_bytes = 0;
            self.ready.notify_all();
            std::mem::take(&mut queue.pending)
        };
        self.worker_recovered(false);
        if tickets.values().any(|ticket| ticket.incognito) {
            let _ = self.proxy.send_event(HostEvent::IncognitoResult(None));
        }
        for dest in tickets.into_values().filter_map(|ticket| ticket.recipient) {
            self.reply(dest, None, Some(code));
        }
    }

    fn worker_recovered(&self, ready: bool) {
        if let Some(waiting) = self.recovery.lock().unwrap().take() {
            let _ = waiting.send(ready);
        }
    }

    fn reply(&self, dest: Recipient, value: Option<&RawValue>, error: Option<&str>) {
        let generation = dest.target.generation();
        if generation != self.source.load(Ordering::Acquire) {
            return;
        }
        let Ok(message) = serde_json::to_string(&Reply {
            kind: matches!(dest.target, Target::Panel(_)).then_some("reply"),
            id: dest.id,
            ok: error.is_none(),
            value,
            error,
        }) else {
            return;
        };
        let bytes = message.len();
        {
            let mut queue = self.queue.lock().unwrap();
            if queue.response_count >= MAX_PENDING || queue.response_bytes + bytes > MAX_BYTES {
                return;
            }
            queue.response_count += 1;
            queue.response_bytes += bytes;
        }
        let event = match dest.target {
            Target::Site(generation) => HostEvent::StorageReply {
                generation,
                message,
            },
            Target::Panel(scope) => HostEvent::PanelReply { scope, message },
        };
        if self.proxy.send_event(event).is_err() {
            self.acknowledge(bytes);
        }
    }

    fn acknowledge(&self, bytes: usize) {
        let mut queue = self.queue.lock().unwrap();
        queue.response_count -= 1;
        queue.response_bytes -= bytes;
    }
}

#[derive(Serialize)]
struct Reply<'a> {
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    kind: Option<&'static str>,
    id: u64,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a RawValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
}

pub fn panel_reply(id: u64, result: Result<Value, &str>) -> String {
    let message = match result {
        Ok(value) => serde_json::json!({ "type": "reply", "id": id, "ok": true, "value": value }),
        Err(error) => serde_json::json!({ "type": "reply", "id": id, "ok": false, "error": error }),
    };
    message.to_string()
}

enum WorkerReply<'a> {
    Success { id: u64, value: &'a RawValue },
    Failure { id: u64, error: &'a str },
}

fn incognito_enabled(value: &RawValue) -> Option<bool> {
    #[derive(Deserialize)]
    struct Settings {
        #[serde(rename = "discordIncognito")]
        incognito: bool,
    }

    serde_json::from_str::<Settings>(value.get())
        .ok()
        .map(|settings| settings.incognito)
}

impl WorkerReply<'_> {
    fn id(&self) -> u64 {
        match self {
            Self::Success { id, .. } | Self::Failure { id, .. } => *id,
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawReply<'a> {
    id: u64,
    ok: bool,
    #[serde(borrow, default, deserialize_with = "present_raw")]
    value: Option<&'a RawValue>,
    error: Option<&'a str>,
}

fn present_raw<'de, D>(deserializer: D) -> Result<Option<&'de RawValue>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    <&RawValue>::deserialize(deserializer).map(Some)
}

fn parse_reply(message: &[u8]) -> Option<WorkerReply<'_>> {
    let RawReply {
        id,
        ok,
        value,
        error,
    } = serde_json::from_slice(message).ok()?;
    if !(1..=MAX_SAFE_INT).contains(&id) {
        return None;
    }
    match (ok, value, error) {
        (true, Some(value), None) => Some(WorkerReply::Success { id, value }),
        (false, None, Some(error))
            if !error.is_empty()
                && error.len() <= 96
                && error
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'-' | b'_')) =>
        {
            Some(WorkerReply::Failure { id, error })
        }
        _ => None,
    }
}

fn supervise(shared: Arc<Shared>, storage: PathBuf, window: isize, worker_epoch: u64) -> bool {
    if !shared.wait_for_first_request() {
        return false;
    }
    let Ok((mut process, job)) = spawn_worker(&storage) else {
        shared.fail(UNAVAILABLE);
        return false;
    };
    let mut stdin = process.stdin.take().expect("piped stdin");
    let stdout = process.stdout.take().expect("piped stdout");
    let writer_state = shared.clone();
    let writer = thread::Builder::new()
        .name("sc-storage-in".into())
        .spawn(move || {
            let mut failed = false;
            while let Some(request) = writer_state.next_request() {
                if serde_json::to_writer(&mut stdin, &request).is_err()
                    || stdin.write_all(b"\n").is_err()
                    || stdin.flush().is_err()
                {
                    failed = true;
                    break;
                }
            }
            drop(stdin);
            writer_state.pipe_closed(true, failed);
        });
    let reader_state = shared.clone();
    let reader = thread::Builder::new()
        .name("sc-storage-out".into())
        .spawn(move || {
            let mut stdout = BufReader::new(stdout);
            let mut line = Vec::new();
            let failed = loop {
                match read_line(&mut stdout, &mut line) {
                    Ok(true) => match parse_reply(&line) {
                        Some(response) => reader_state.complete(response),
                        None => break true,
                    },
                    Ok(false) => break false,
                    Err(_) => break true,
                }
            };
            drop(stdout);
            reader_state.pipe_closed(false, failed);
        });

    let sampler_state = Arc::downgrade(&shared);
    let _sampler = performance::start(window, move |sample| {
        if let Some(shared) = sampler_state.upgrade() {
            shared.performance(worker_epoch, sample);
        }
    });
    let result = if writer.is_err() || reader.is_err() {
        Err(UNAVAILABLE)
    } else {
        shared.wait_for_worker().and_then(|deadline| loop {
            if Instant::now() >= deadline {
                break Err(TIMEOUT);
            }
            match process.try_wait() {
                Ok(Some(status)) if status.success() => break Ok(()),
                Ok(None) => thread::sleep(Duration::from_millis(10)),
                _ => break Err(UNAVAILABLE),
            }
        })
    };
    let code = result.err().unwrap_or(UNAVAILABLE);
    shared.queue.lock().unwrap().failed = Some(code);
    shared.ready.notify_all();
    // При сбое закрытие job будит канал. При штатном выходе Node уже завершился сам.
    drop(job);
    let _ = process.wait();
    let writer_ok = writer.is_ok_and(|handle| handle.join().is_ok());
    let reader_ok = reader.is_ok_and(|handle| handle.join().is_ok());
    shared.fail(code);
    result.is_ok() && writer_ok && reader_ok
}

pub struct PreparedUpdate(Option<Child>);

impl PreparedUpdate {
    pub fn commit(mut self) {
        let _ = self.0.take();
    }
}

impl Drop for PreparedUpdate {
    fn drop(&mut self) {
        if let Some(mut helper) = self.0.take() {
            let _ = helper.kill();
            let _ = helper.wait();
        }
    }
}

pub fn apply_update(
    installed: &update::Installed,
    storage: &Path,
    mode: update::Mode,
    appearance: update::Appearance,
    deadline: Instant,
) -> io::Result<PreparedUpdate> {
    let failed = || io::Error::other("update-install-failed");
    if cfg!(feature = "qa") || !installed.pending(storage) || Instant::now() >= deadline {
        return Err(io::Error::other("update-unavailable"));
    }
    let storage = update::checked_storage(storage)?;
    let dir = installed.package.join("worker");
    let script = dir.join("apply-update.cjs");
    let _script = update::ordinary_file(&script)?;
    let node = runtime::bundled(&installed.package)?;
    let mut helper = Command::new(&node.path);
    helper.env_clear();
    // Установщик работает уже после выхода клиента. Передаём только настройки окна, без доступа к профилю.
    helper.env(
        "SC_UPDATE_UI_LANG",
        if appearance.english { "en" } else { "ru" },
    );
    helper.env(
        "SC_UPDATE_REDUCE_MOTION",
        if appearance.reduce_motion { "1" } else { "0" },
    );
    for key in [
        "SystemRoot",
        "SystemDrive",
        "WINDIR",
        "LOCALAPPDATA",
        "APPDATA",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramW6432",
    ] {
        if let Some(value) = env::var_os(key) {
            helper.env(key, value);
        }
    }
    let child = helper
        .arg("--no-warnings")
        .arg(&script)
        .arg(&storage)
        .arg(std::process::id().to_string())
        .arg(mode.argument())
        .current_dir(dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        // Помощник ждёт завершения приложения и должен пережить закрытие job обычного worker.
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()?;
    let mut prepared = PreparedUpdate(Some(child));
    let child = prepared.0.as_mut().expect("started helper");
    let mut stdout = child.stdout.take().ok_or_else(failed)?;
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let reader = thread::Builder::new()
        .name("sc-update-ready".into())
        .spawn(move || {
            let _ = send.send(read_update_ready(&mut stdout));
        })?;
    let wait = deadline
        .saturating_duration_since(Instant::now())
        .min(Duration::from_secs(8));
    let ready = receive.recv_timeout(wait).unwrap_or(false)
        && Instant::now() < deadline
        && child.try_wait().is_ok_and(|status| status.is_none());
    if !ready {
        drop(prepared);
    } else {
        let _ = reader.join();
        return Ok(prepared);
    }
    let _ = reader.join();
    Err(failed())
}

fn read_update_ready(stdout: &mut impl Read) -> bool {
    let mut ready = [0; 6];
    stdout.read_exact(&mut ready).is_ok() && ready == *b"READY\n"
}

fn read_line(reader: &mut impl BufRead, buffer: &mut Vec<u8>) -> io::Result<bool> {
    buffer.clear();
    if reader
        .take((MAX_BODY + 2) as u64)
        .read_until(b'\n', buffer)?
        == 0
    {
        return Ok(false);
    }
    if buffer.len() > MAX_BODY + 1 || buffer.pop() != Some(b'\n') {
        return Err(io::Error::other("Invalid worker frame"));
    }
    Ok(true)
}

fn spawn_worker(storage: &Path) -> io::Result<(Child, Job)> {
    if storage.file_name().and_then(|name| name.to_str()) != Some("StorageV1") {
        return Err(io::Error::other(UNAVAILABLE));
    }
    let root = fs::canonicalize(
        storage
            .parent()
            .ok_or_else(|| io::Error::other(UNAVAILABLE))?,
    )?;
    let storage = root.join("StorageV1");
    match fs::create_dir(&storage) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error),
    }
    if !storage.is_dir() || fs::canonicalize(&storage)? != storage {
        return Err(io::Error::other(UNAVAILABLE));
    }
    let exe = env::current_exe()?.canonicalize()?;
    let package = exe.parent().ok_or_else(|| io::Error::other(UNAVAILABLE))?;
    let dir = package.join("worker");
    let server = dir.join("server.cjs");
    if !server.is_file() || fs::canonicalize(&server)? != server {
        return Err(io::Error::other(UNAVAILABLE));
    }
    let job = Job::new()?;
    let node = runtime::select(package)?;
    let mut process = Command::new(&node.path);
    if cfg!(feature = "qa") {
        process.env("SC_DESKTOP_QA", "1");
    } else {
        process.env_remove("SC_DESKTOP_QA");
    }
    let mut child = process
        .arg("--no-warnings")
        .arg(server)
        .arg(storage)
        .current_dir(dir)
        .env("SC_DESKTOP_VERSION", env!("CARGO_PKG_VERSION"))
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_V8_COVERAGE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()?;
    drop(node);
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        let error = io::Error::last_os_error();
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok((child, job))
}

#[cfg(not(feature = "qa"))]
pub(crate) fn configure_legacy_page(
    command: &mut Command,
    guard: Option<&crate::platform::legacy::SourceGuard>,
) {
    use crate::platform::legacy::SourceGuard;

    if let Some(temp) = guard.and_then(SourceGuard::page_temp) {
        command
            .arg("--with-page")
            .env("TEMP", temp)
            .env("TMP", temp);
    } else if guard.is_some_and(SourceGuard::page_missing) {
        command.arg("--no-page");
    } else {
        command.arg("--skip-page");
    }
}

#[cfg(not(feature = "qa"))]
pub fn import_legacy(
    package: &std::path::Path,
    source: Option<(&std::path::Path, &crate::platform::legacy::SourceGuard)>,
    root: &std::path::Path,
) -> io::Result<bool> {
    let script = package.join("worker").join("migrate.cjs");
    if !script.is_file() || script.canonicalize()? != script {
        return Err(io::Error::other(UNAVAILABLE));
    }
    let job = Job::new()?;
    let node = runtime::select(package)?;
    let mut process = Command::new(&node.path);
    process
        .arg("--no-warnings")
        .arg(&script)
        .arg(source.map_or_else(|| std::path::Path::new("--recover"), |(path, _)| path))
        .arg(root);
    configure_legacy_page(&mut process, source.map(|(_, guard)| guard));
    let mut child = process
        .current_dir(package)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .env_remove("NODE_V8_COVERAGE")
        .env_remove("SC_DESKTOP_QA")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()?;
    if unsafe { AssignProcessToJobObject(job.0, child.as_raw_handle()) } == 0 {
        let error = io::Error::last_os_error();
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child.wait()?.success())
}

struct Job(HANDLE);

impl Job {
    fn new() -> io::Result<Self> {
        let handle = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = Self(handle);
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if unsafe {
            SetInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn playback_modes_are_strict_and_bound_to_the_source_document() {
        use crate::site_state::{RepeatMode, ShuffleMode};

        let url = "https://soundcloud.com/discover";
        let track = "https://soundcloud.com/artist/song";
        let message = serde_json::json!({"desktop":"playbackModes", "nonce":"key", "user":0, "track":track,
            "token":"12345678-1234-1234-1234-123456789012", "shuffle":"smart", "repeat":"one"});
        let parse = |value: &Value| site_event(&value.to_string(), "key", 41, url.into());
        assert!(
            matches!(parse(&message), Some(HostEvent::PlaybackModes { generation: 41, url: source, modes })
            if source == url && modes.track == track && modes.user == 0
                && modes.shuffle == Some(ShuffleMode::Smart) && modes.repeat == Some(RepeatMode::One))
        );
        for (field, invalid) in [
            ("shuffle", serde_json::json!(true)),
            ("repeat", serde_json::json!("two")),
            ("token", serde_json::json!("bad")),
            ("nonce", serde_json::json!("wrong")),
            ("user", serde_json::json!(MAX_SAFE_INT + 1)),
            (
                "track",
                serde_json::json!("https://soundcloud.com/artist/song/s-private"),
            ),
            ("unknown", serde_json::json!(false)),
        ] {
            let mut bad = message.clone();
            bad[field] = invalid;
            assert!(parse(&bad).is_none(), "{field}");
        }
    }

    #[test]
    fn taskbar_cover_has_its_own_message_bound_and_requires_exact_rgba_length() {
        use base64::{engine::general_purpose::STANDARD, Engine};

        let url = "https://soundcloud.com/discover";
        let track = "https://soundcloud.com/artist/song";
        let artwork = "https://i1.sndcdn.com/artworks-song-large.jpg";
        let data = vec![19; TASKBAR_COVER_BYTES];
        let mut message = serde_json::json!({"desktop":"cover", "nonce":"key", "user":17,
            "track":track, "artwork":artwork, "pixels":STANDARD.encode(&data)});
        let raw = message.to_string();
        assert!(raw.len() > MAX_DESKTOP_MESSAGE && raw.len() < MAX_BODY);
        assert!(
            matches!(site_event(&raw, "key", 41, url.into()), Some(HostEvent::Cover {
            generation: 41, url: source, user: 17, track: current, artwork: art, rgba,
        }) if source == url && current == track && art == artwork && rgba.as_ref() == data.as_slice())
        );
        let parse = |raw: &str| site_event(raw, "key", 41, url.into());
        assert!(site_event(&raw, "wrong", 41, url.into()).is_none());
        assert!(parse(&(raw + &" ".repeat(MAX_COVER_MESSAGE))).is_none());
        let wake = r#"{"desktop":"playbackWake","nonce":"key","signal":"pause"}"#;
        assert!(parse(&(wake.to_owned() + &" ".repeat(TASKBAR_COVER_BASE64_LEN))).is_none());
        // Base64 padding lets oversized images pass the encoded-length check.
        for size in [
            TASKBAR_COVER_BYTES - 1,
            TASKBAR_COVER_BYTES + 1,
            TASKBAR_COVER_BYTES + 2,
        ] {
            message["pixels"] = STANDARD.encode(vec![19; size]).into();
            assert!(parse(&message.to_string()).is_none());
        }
        message["pixels"] = "!".repeat(TASKBAR_COVER_BASE64_LEN).into();
        assert!(parse(&message.to_string()).is_none());
    }

    #[test]
    fn playback_wake_keeps_the_document_scope_and_requires_the_nonce() {
        let url = "https://soundcloud.com/discover";
        const PAUSE: &str = r#"{"desktop":"playbackWake","nonce":"key","signal":"pause"}"#;
        assert!(matches!(
            site_event(PAUSE, "key", 41, url.into()),
            Some(HostEvent::PlaybackWake {
                generation: 41,
                url: route,
                signal: crate::visibility::PlaybackSignal::Pause
            }) if route == url
        ));
        assert!(site_event(PAUSE, "wrong", 41, url.into()).is_none());
        for invalid in [
            r#"{"desktop":"playbackWake","nonce":"key","signal":"visible"}"#,
            r#"{"desktop":"playbackWake","nonce":"key","signal":"auto","duration":3600}"#,
        ] {
            assert!(site_event(invalid, "key", 41, url.into()).is_none());
        }
    }

    #[test]
    fn backup_settings_precede_the_copy_and_survive_reconnecting_the_worker() {
        let mut queue = Queue {
            next: 1,
            ..Queue::default()
        };
        let original: Settings =
            serde_json::from_value(serde_json::json!({"siteLanguage":"ru","fullShuffle":true}))
                .unwrap();
        let latest: Settings =
            serde_json::from_value(serde_json::json!({"siteLanguage":"en","webhookUrl":"fixture"}))
                .unwrap();
        assert!(queue.remember_backup_site_settings(&original));
        assert!(queue.remember_backup_site_settings(&latest));
        assert!(!queue.remember_backup_site_settings(&latest));
        let backup = queue.notice(
            "desktop:backup",
            0,
            to_raw_value(&[] as &[Value]).unwrap(),
            None,
            false,
        );
        queue.outgoing.push_back(backup);

        let first = queue.take_request().unwrap();
        assert_eq!(first.channel, "desktop:backup-site-settings");
        assert_eq!(
            first.args.get(),
            r#"[{"fullShuffle":true,"siteLanguage":"en"}]"#
        );
        assert!(queue.take_request().is_none());
        queue.awaiting = None;
        assert_eq!(queue.take_request().unwrap().channel, "desktop:backup");

        queue.reset_for_worker();
        assert!(!queue.remember_backup_site_settings(&latest));
        let replayed = queue.take_request().unwrap();
        assert_eq!(replayed.channel, first.channel);
        assert_eq!(replayed.args.get(), first.args.get());
    }

    #[test]
    fn flush_ack_requires_the_nonce_and_exact_shape() {
        let accepted = r#"{"nonce":"abc","done":true,"flush":2}"#;
        assert_eq!(parse_flush_done(accepted, "abc"), Some(2));
        assert!(parse_flush_done(accepted, "").is_none());
        assert!(parse_flush_done(accepted, "different").is_none());
        assert!(parse_flush_done(r#"{"nonce":"abc","done":false,"flush":2}"#, "abc").is_none());
        assert!(parse_flush_done(r#"{"nonce":"abc","done":true,"flush":0}"#, "abc").is_none());
        assert!(
            parse_flush_done(r#"{"nonce":"abc","done":true,"flush":2,"id":2}"#, "abc").is_none()
        );
        assert!(parse_request(accepted, "abc").is_none());
    }

    #[test]
    fn late_flush_cannot_complete_a_second_attempt_on_the_same_document() {
        let mut state = FlushState::default();
        let first = state.begin(42);
        let second = state.begin(42);
        assert!(!state.accept(42, first));
        assert!(!state.accept(43, second));
        assert!(state.accept(42, second));
        assert!(!state.accept(42, second));
    }

    #[test]
    fn worker_shutdown_needs_eof_in_both_directions_and_every_reply() {
        let mut queue = Queue {
            next: 1,
            ..Queue::default()
        };
        assert_eq!(queue.shutdown(), None);
        queue.reader_done = true;
        assert_eq!(queue.shutdown(), Some(Err(UNAVAILABLE)));
        queue.stopping = true;
        assert_eq!(queue.shutdown(), None);
        queue.writer_done = true;
        let request = queue.notice(
            "desktop:get",
            0,
            to_raw_value(&[0; 0]).unwrap(),
            None,
            false,
        );
        assert_eq!(queue.shutdown(), Some(Err(UNAVAILABLE)));
        queue.pending.remove(&request.id);
        assert_eq!(queue.shutdown(), Some(Ok(())));
        queue.pipe_failed = true;
        assert_eq!(queue.shutdown(), Some(Err(UNAVAILABLE)));
    }

    #[test]
    fn update_helper_requires_its_exact_ready_frame() {
        assert!(read_update_ready(&mut &b"READY\n"[..]));
        assert!(!read_update_ready(&mut &b""[..]));
        assert!(!read_update_ready(&mut &b"READY"[..]));
        assert!(!read_update_ready(&mut &b"READY\r\n"[..]));
        assert!(!read_update_ready(&mut &b"NOT READY\n"[..]));
    }

    #[test]
    fn saturated_worker_queue_keeps_clear_incognito_and_latest_playback() {
        let mut queue = Queue {
            next: MAX_PENDING as u64 + 1,
            ..Queue::default()
        };
        for id in 1..=MAX_PENDING as u64 {
            let args = to_raw_value(&[id]).unwrap();
            queue.pending.insert(
                id,
                Ticket {
                    recipient: None,
                    incognito: false,
                    initial_incognito: false,
                    update_status: false,
                    recap: None,
                    size: args.get().len(),
                    created: Instant::now(),
                },
            );
            queue.outgoing.push_back(Request {
                id,
                user: 7,
                channel: "soundcloud:probe".into(),
                args,
                trusted: false,
            });
        }
        queue.awaiting = Some(0);
        let notice = |user, label| PlaybackNotice {
            user,
            args: to_raw_value(&[label]).unwrap(),
        };
        queue.playback.replace(notice(7, "clear"), true);
        queue.playback.replace(notice(8, "old"), false);
        queue.playback.replace(notice(8, "latest"), false);
        queue.push_incognito(None, 8, None).unwrap();
        assert!(queue.can_take_request());
        for (channel, user, args) in [
            ("desktop:playback", 7, r#"["clear"]"#),
            ("desktop:incognito", 8, "[]"),
            ("desktop:playback", 8, r#"["latest"]"#),
        ] {
            queue.awaiting_fast = None;
            let next = queue.take_request().unwrap();
            assert_eq!(next.channel, channel);
            assert_eq!(next.user, user);
            assert_eq!(next.args.get(), args);
            assert!(next.trusted);
            assert!(queue.take_request().is_none());
        }
        assert_eq!(queue.awaiting, Some(0));
        assert_eq!(queue.outgoing.len(), MAX_PENDING);
    }

    #[test]
    fn panel_set_and_repeated_hotkeys_share_a_fifo_while_backup_waits() {
        let panel = Recipient {
            target: Target::Panel(panel::Scope {
                generation: 4,
                session: 9,
            }),
            id: 20,
        };
        let mut queue = Queue {
            next: 2,
            awaiting: Some(1),
            ..Queue::default()
        };
        queue.push_incognito(Some(panel), 7, Some(false)).unwrap();
        queue.push_incognito(None, 7, None).unwrap();
        queue.push_incognito(None, 7, None).unwrap();
        let mut observed = Vec::new();
        let mut enabled = true;
        for expected in [Some(panel), None, None] {
            let request = queue.take_request().unwrap();
            assert!(request.trusted);
            assert!(queue.pending[&request.id].recipient == expected);
            assert!(queue.take_request().is_none());
            enabled = match request.channel.as_str() {
                "desktop:set" => incognito_setting(&request.channel, &request.args).unwrap(),
                "desktop:incognito" => !enabled,
                other => panic!("unexpected channel {other}"),
            };
            observed.push(enabled);
            queue.pending.remove(&request.id);
            queue.awaiting_fast = None;
        }
        assert_eq!(observed, [false, true, false]);
        assert_eq!(queue.awaiting, Some(1));
        assert!(queue.take_request().is_none());
    }

    #[test]
    fn only_a_boolean_incognito_setting_uses_the_desktop_set_fast_path() {
        let parse = |channel, raw| incognito_setting(channel, serde_json::from_str(raw).unwrap());
        assert_eq!(
            parse("desktop:set", r#"["discordIncognito",false]"#),
            Some(false)
        );
        assert_eq!(
            parse("desktop:set", r#"["discordIncognito",true]"#),
            Some(true)
        );
        assert_eq!(
            parse("desktop:set", r#"["discordRichPresence",true]"#),
            None
        );
        assert_eq!(parse("desktop:set", r#"["discordIncognito","true"]"#), None);
        assert_eq!(parse("desktop:get", r#"["discordIncognito",true]"#), None);
    }

    #[test]
    fn incognito_status_is_taken_from_the_worker_result_only() {
        let read = |raw| incognito_enabled(serde_json::from_str(raw).unwrap());
        assert_eq!(read(r#"{"discordIncognito":true}"#), Some(true));
        assert_eq!(
            read(r#"{"discordIncognito":false,"discordRichPresence":true}"#),
            Some(false)
        );
        assert_eq!(read(r#"{"discordIncognito":"true"}"#), None);
        assert_eq!(read(r#"{"enabled":true}"#), None);
        assert_eq!(read("null"), None);
    }

    #[test]
    fn performance_is_one_way_and_yields_to_pending_requests_or_shutdown() {
        let sample = || Some(to_raw_value(&[serde_json::json!({"partial": true})]).unwrap());
        let mut queue = Queue {
            next: 1,
            performance: sample(),
            ..Queue::default()
        };
        assert!(!queue.has_work());
        assert!(queue.can_take_request());
        let frame = queue.take_request().unwrap();
        assert_eq!(
            (frame.id, frame.user, &*frame.channel),
            (0, 0, PERFORMANCE_CHANNEL)
        );
        assert!(frame.trusted);
        assert!(queue.pending.is_empty());

        queue.performance = sample();
        queue.push_incognito(None, 0, None).unwrap();
        assert_eq!(queue.take_request().unwrap().channel, "desktop:incognito");
        assert!(queue.performance.is_none());
        assert!(!queue.idle_for_performance());

        queue.reset_for_worker();
        queue.performance = sample();
        queue.stopping = true;
        assert!(!queue.can_take_request());
        assert!(queue.take_request().is_none());
    }

    #[test]
    fn accepts_only_authenticated_scalar_ids_and_argument_arrays() {
        let input =
            r#"{"nonce":"abc","id":9,"user":1,"channel":"soundcloud:probe","args":[0,"x"]}"#;
        let good = parse_request(input, "abc").unwrap();
        assert_eq!(good.id, 9);
        assert_eq!(good.args.get(), r#"[0,"x"]"#);
        assert!(parse_request(input, "another").is_none());
        for wrong in [
            input.replace(":9,", ":0,"),
            input.replace(":9,", ":9007199254740992,"),
            input.replace(":9,", ":9.5,"),
            input.replace(":1,", ":true,"),
            input.replace("soundcloud:probe", "node:exec"),
            input.replace("soundcloud:probe", "history:list"),
            input.replace("soundcloud:probe", "desktop:get"),
            input.replace("soundcloud:probe", PERFORMANCE_CHANNEL),
            input.replace(r#""id":9,"#, r#""id":9,"trusted":true,"#),
            input.replace(r#"[0,"x"]"#, "{}"),
            input.replace("[0,", "[0,\n"),
            input.replace(r#""id":9,"#, r#""id":9,"id":2,"#),
        ] {
            assert!(parse_request(&wrong, "abc").is_none(), "{wrong}");
        }
    }

    #[test]
    fn validates_worker_frames_and_removes_transport_fields() {
        let valid = br#"{"id":28,"ok":true,"value":null}"#;
        assert!(
            matches!(parse_reply(valid), Some(WorkerReply::Success { id: 28, value }) if value.get() == "null")
        );
        assert!(parse_reply(br#"{"id":28,"ok":false,"error":"private path"}"#).is_none());
        assert!(parse_reply(br#"{"id":28,"ok":true,"value":2,"nonce":"x"}"#).is_none());
        assert!(parse_reply(br#"{"id":28,"ok":true}"#).is_none());
        assert!(parse_reply(br#"{"id":28,"ok":false,"error":"io","value":null}"#).is_none());
        let reply = Reply {
            kind: None,
            id: 9,
            ok: false,
            value: None,
            error: Some(UNAVAILABLE),
        };
        assert_eq!(
            serde_json::to_string(&reply).unwrap(),
            r#"{"id":9,"ok":false,"error":"storage-unavailable"}"#
        );
        let mut buffer = Vec::new();
        assert!(read_line(&mut &b"{}\n"[..], &mut buffer).unwrap());
        assert_eq!(buffer, b"{}");
        assert!(read_line(&mut &b"{}"[..], &mut buffer).is_err());
    }

    #[test]
    fn process_nonce_is_fixed_width_hex() {
        let value = nonce();
        assert_eq!(value.len(), 32);
        assert!(value.bytes().all(|ch| ch.is_ascii_hexdigit()));
        assert_eq!(nonce(), value);
    }
}
