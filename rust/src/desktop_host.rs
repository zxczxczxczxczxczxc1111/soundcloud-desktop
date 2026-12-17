use std::{
    cell::Cell,
    error::Error,
    fs::{File, OpenOptions},
    io::Write,
    path::PathBuf,
    rc::Rc,
    time::{Duration, Instant},
};

use serde_json::{json, value::RawValue, Value};
use tao::{event_loop::EventLoopProxy, platform::windows::WindowExtWindows, window::Window};
use url::Url;
use wry::{Rect, WebView};

use crate::{
    browser::{self, Control, OpenAction, Shortcut},
    clipboard,
    panel::{self, Kind, Message, Panel, Scope},
    platform::{
        Platform, SystemEvent, TaskbarAction, TaskbarStage, TaskbarState, WindowIntegration,
        WindowMode,
    },
    site_state::{self, PlaybackModes, SiteState, MAX_SAFE_INT},
    transport::{self, Transport},
    tray::Tray,
    HostEvent,
};

pub struct Access<'a> {
    pub window: &'a Window,
    pub site: &'a WebView,
    pub transport: &'a Transport,
    pub platform: &'a mut Platform,
    pub generation: u64,
    pub music_loaded: bool,
    pub proxy_recovery: bool,
}

pub struct NetworkChange {
    pub channel: &'static str,
    pub args: Vec<Value>,
    pub scope: Scope,
    pub id: u64,
}

pub struct InstallRequest {
    pub scope: Scope,
    pub id: u64,
}

pub enum PanelExit {
    Network(NetworkChange),
    ProxyRestart,
    Update(InstallRequest),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum PanelMode {
    Music,
    ProxyRecovery,
}

impl PanelMode {
    fn for_open(kind: Kind, proxy_recovery: bool, music_host: bool) -> Option<Self> {
        if proxy_recovery {
            (kind == Kind::Settings).then_some(Self::ProxyRecovery)
        } else {
            music_host.then_some(Self::Music)
        }
    }

    fn allowed(self, access: &Access<'_>) -> bool {
        match self {
            Self::Music => !access.proxy_recovery && browser::on_music_host(access.site),
            Self::ProxyRecovery => access.proxy_recovery,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum OpenDecision {
    Show,
    Wait,
    Unavailable,
}

fn open_decision(mode: PanelMode, kind: Kind, confirmed: bool, timed_out: bool) -> OpenDecision {
    if mode == PanelMode::ProxyRecovery || confirmed {
        OpenDecision::Show
    } else if !timed_out {
        OpenDecision::Wait
    } else if kind == Kind::History {
        OpenDecision::Unavailable
    } else {
        OpenDecision::Show
    }
}

struct Opening {
    kind: Kind,
    mode: PanelMode,
    generation: u64,
    session: u64,
    confirmed: Option<u64>,
    state_by: Instant,
    loaded_by: Instant,
}

struct Opened {
    kind: Kind,
    mode: PanelMode,
    scope: Scope,
    user: u64,
}

struct SiteSnapshot {
    generation: u64,
    state: SiteState,
}

struct BackupCheck {
    scope: Scope,
    user: u64,
    id: u64,
    sync: u64,
}

#[derive(Default)]
struct BackupSettings {
    expected: site_state::Settings,
    check: Option<BackupCheck>,
}

impl BackupSettings {
    fn confirm(
        &mut self,
        scope: Scope,
        sync: Option<u64>,
        state: &SiteState,
        can_backup: bool,
    ) -> Option<(u64, bool)> {
        let current = self.check.as_ref()?;
        if current.scope != scope || current.user != state.user || Some(current.sync) != sync {
            return None;
        }
        let check = self.check.take()?;
        let ready = can_backup
            && self
                .expected
                .iter()
                .all(|(key, value)| state.settings.get(key) == Some(value));
        if ready {
            self.expected.clear();
        }
        Some((check.id, ready))
    }
}

#[derive(Default)]
struct RecapBadge {
    user: u64,
    pending: bool,
    next: Option<Instant>,
}

impl RecapBadge {
    fn identify(&mut self, user: u64, now: Instant) {
        if self.user != user {
            self.user = user;
            self.pending = false;
            self.next = (user != 0).then_some(now + Duration::from_secs(15));
        }
    }

    fn check(&mut self, now: Instant, current: Option<u64>) -> Option<u64> {
        if self.next.is_some_and(|deadline| now >= deadline) {
            self.next = Some(now + Duration::from_secs(30 * 60));
            if self.user > 0 && current == Some(self.user) {
                return Some(self.user);
            }
        }
        None
    }

    fn update(&mut self, user: u64, pending: bool, now: Instant) {
        if self.user == user && user > 0 {
            self.pending = pending;
            self.next = Some(now + Duration::from_secs(30 * 60));
        }
    }

    fn seen(&mut self, user: u64, now: Instant) {
        if self.user == user && user > 0 {
            self.pending = false;
            self.next = Some(now);
        }
    }

    fn visible(&self, current: Option<u64>) -> bool {
        self.pending && self.user > 0 && current == Some(self.user)
    }
}

struct DwmTrace {
    file: File,
    start: Instant,
    track: Cell<bool>,
}

impl DwmTrace {
    fn new(path: PathBuf) -> std::io::Result<Self> {
        let file = OpenOptions::new().create_new(true).write(true).open(path)?;
        Ok(Self {
            file,
            start: Instant::now(),
            track: Cell::new(false),
        })
    }

    fn event(&self, event: &'static str) {
        let _ = writeln!(
            &self.file,
            "{{\"ms\":{},\"event\":\"{event}\"}}",
            self.start.elapsed().as_millis()
        );
    }

    fn track(&self, present: bool) {
        if self.track.replace(present) != present {
            self.event(if present {
                "track-present"
            } else {
                "track-empty"
            });
        }
    }
}

#[derive(Default)]
struct ModeBinding {
    serial: u64,
    active: Option<ModeSource>,
    pending: Option<ModeSource>,
}

#[derive(PartialEq, Eq)]
struct ModeSource {
    generation: u64,
    page: String,
    modes: PlaybackModes,
}

impl ModeSource {
    fn matches(&self, generation: u64, page: &str, state: &SiteState) -> bool {
        self.generation == generation
            && self.page == page
            && self.modes.user == state.user
            && state
                .track
                .as_ref()
                .is_some_and(|track| track.url == self.modes.track)
    }

    fn same_context(&self, next: &Self) -> bool {
        self.generation == next.generation
            && self.page == next.page
            && self.modes.token == next.modes.token
            && self.modes.user == next.modes.user
            && self.modes.track == next.modes.track
            && self.modes.shuffle.is_some() == next.modes.shuffle.is_some()
            && self.modes.repeat.is_some() == next.modes.repeat.is_some()
    }
}

impl ModeBinding {
    fn update(&mut self, generation: u64, page: &str, state: &SiteState) -> bool {
        if self
            .pending
            .as_ref()
            .is_some_and(|source| source.matches(generation, page, state))
        {
            let pending = self.pending.take();
            if pending == self.active {
                return false;
            }
            if !matches!((&self.active, &pending), (Some(active), Some(next)) if active.same_context(next))
            {
                self.serial = self.serial.checked_add(1).unwrap_or(1);
            }
            self.active = pending;
            true
        } else if self
            .active
            .as_ref()
            .is_some_and(|source| !source.matches(generation, page, state))
        {
            self.active = None;
            true
        } else {
            false
        }
    }

    fn revision(&self) -> u64 {
        self.active
            .as_ref()
            .filter(|source| source.modes.shuffle.is_some() || source.modes.repeat.is_some())
            .map_or(0, |_| self.serial)
    }

    fn expected(
        &self,
        generation: u64,
        page: &str,
        action: TaskbarAction,
    ) -> Option<&PlaybackModes> {
        let source = self.active.as_ref()?;
        let revision = match action {
            TaskbarAction::Shuffle { revision, expected }
                if source.modes.shuffle == Some(expected) =>
            {
                revision
            }
            TaskbarAction::Repeat { revision, expected }
                if source.modes.repeat == Some(expected) =>
            {
                revision
            }
            _ => return None,
        };
        (source.generation == generation
            && source.page == page
            && revision != 0
            && revision == self.serial)
            .then_some(&source.modes)
    }
}

pub struct Desktop {
    history_queries: crate::panel_commands::Pending,
    system: WindowIntegration,
    dwm_trace: Option<Rc<DwmTrace>>,
    panel: Option<Panel>,
    pending: Option<Opening>,
    opened: Option<Opened>,
    backup_settings: BackupSettings,
    state: Option<SiteSnapshot>,
    cover: Option<std::sync::Arc<[u8]>>,
    modes: ModeBinding,
    last_url: Option<String>,
    proxy: EventLoopProxy<HostEvent>,
    panel_profile: PathBuf,
    panel_trace: panel::Trace,
    serial: u64,
    activity: Option<(u64, bool)>,
    recap: RecapBadge,
    english: bool,
}

impl Desktop {
    pub fn new(
        window: &Window,
        panel_profile: PathBuf,
        proxy: EventLoopProxy<HostEvent>,
        mode: WindowMode,
        trace_path: Option<PathBuf>,
    ) -> Result<Self, Box<dyn Error>> {
        let system_proxy = proxy.clone();
        let panel_trace = panel::Trace::new(&panel_profile);
        let dwm_trace = trace_path.map(DwmTrace::new).transpose()?.map(Rc::new);
        if let Some(trace) = &dwm_trace {
            trace.event("window-created");
        }
        let system_trace = dwm_trace.clone();
        let system = WindowIntegration::attach(window.hwnd(), mode, move |event| {
            if let SystemEvent::TaskbarStage(stage) = event {
                if let Some(trace) = &system_trace {
                    trace.event(match stage {
                        TaskbarStage::Created => "taskbar-created",
                        TaskbarStage::Buttons => "thumbbar-buttons",
                        TaskbarStage::Thumbnail => "thumbnail",
                    });
                }
            } else {
                let _ = system_proxy.send_event(HostEvent::System(event));
            }
        })?;
        Ok(Self {
            history_queries: crate::panel_commands::Pending::default(),
            system,
            dwm_trace,
            panel: None,
            pending: None,
            opened: None,
            backup_settings: BackupSettings::default(),
            state: None,
            cover: None,
            modes: ModeBinding::default(),
            last_url: None,
            proxy,
            panel_profile,
            panel_trace,
            serial: 0,
            activity: None,
            recap: RecapBadge::default(),
            english: false,
        })
    }

    pub fn window_shown(&self) {
        if let Some(trace) = &self.dwm_trace {
            trace.event("window-shown");
        }
        self.system.shown();
    }

    pub fn focus_panel(&self) {
        if self.opened.is_some() {
            if let Some(panel) = &self.panel {
                panel.focus();
            }
        }
    }

    pub fn focus_top(&self, site: &WebView) {
        if self.opened.is_some() {
            self.focus_panel();
        } else {
            let _ = site.focus();
        }
    }

    pub fn window_visibility(&self, window: &Window, visible: bool) {
        if let Some(panel) = &self.panel {
            let shown = visible && self.opened.is_some();
            match panel.visibility(shown) {
                Ok(true) if shown && window.is_focused() => panel.focus(),
                Ok(_) => {}
                Err(error) => eprintln!("Не удалось изменить видимость панели: {error}"),
            }
        }
    }

    pub fn update_site(
        &mut self,
        access: &Access<'_>,
        tray: &Tray,
        url: String,
        sync: Option<u64>,
        state: SiteState,
    ) {
        if self
            .last_url
            .as_ref()
            .is_some_and(|current| !same_route(current, &url))
        {
            self.site_route_changed(access.site, access.transport, &url);
        }
        let old = self.state.as_ref();
        let old_user = old.map(|source| source.state.user);
        if old_user != Some(state.user)
            || !matches!(
                (old.and_then(|s| s.state.track.as_ref()), state.track.as_ref()),
                (Some(a), Some(b)) if a.url == b.url && a.artwork == b.artwork
            )
        {
            self.cover = None;
        }
        if self
            .opened
            .as_ref()
            .is_some_and(|open| open.mode != PanelMode::Music || open.user != state.user)
        {
            self.close(Some(access.site));
        }
        if let Some(user) = old_user.filter(|user| *user != state.user) {
            access.transport.playback(user, None, None);
        }
        if let Some(pending) = &mut self.pending {
            if pending.generation == access.generation && Some(pending.session) == sync {
                pending.confirmed = Some(state.user);
            }
        }
        let playing = state.track.as_ref().is_some_and(|track| track.is_playing);
        self.english = state.english();
        self.recap.identify(state.user, Instant::now());
        tray.update(self.english, playing);
        let modes_changed = self.modes.update(access.generation, &url, &state);
        let changed = self.state.as_ref().is_none_or(|old| {
            old.state.user != state.user
                || old.state.track != state.track
                || old.state.meta != state.meta
        });
        if changed {
            let track = state.track.as_ref().filter(|track| !track.url.is_empty());
            let meta = state.meta.as_ref().filter(|_| track.is_some());
            access.transport.playback(state.user, track, meta);
        }
        if changed
            || modes_changed
            || self.state.as_ref().is_some_and(|old| {
                old.state.english() != state.english()
                    || reduces_motion(&old.state) != reduces_motion(&state)
            })
        {
            self.taskbar(&state);
        }
        if let (Some(_), Some(panel)) = (&self.opened, &self.panel) {
            panel.state(&state);
        }
        if let Some(scope) = self.opened.as_ref().map(|open| open.scope) {
            if let Some((id, ready)) = self.backup_settings.confirm(
                scope,
                sync,
                &state,
                access.music_loaded && !cfg!(feature = "qa"),
            ) {
                self.reply(scope, &transport::panel_reply(id, Ok(Value::Bool(ready))));
            }
        }
        self.last_url = Some(url);
        self.state = Some(SiteSnapshot {
            generation: access.generation,
            state,
        });
    }

    pub fn navigation_started(&mut self, site: &WebView, transport: &Transport) {
        self.close(Some(site));
        self.last_url = None;
        self.modes.active = None;
        self.modes.pending = None;
        self.cover = None;
        if let Some(old) = self.state.take() {
            if old.state.track.is_some() {
                transport.playback(old.state.user, None, None);
            }
        }
        self.taskbar(&SiteState::default());
    }

    fn site_route_changed(&mut self, site: &WebView, transport: &Transport, url: &str) {
        let pending = self
            .modes
            .pending
            .take()
            .filter(|source| source.page == url);
        self.navigation_started(site, transport);
        self.modes.pending = pending;
    }

    pub fn source_changed(&mut self, site: &WebView, transport: &Transport, url: &str) -> bool {
        if !browser::is_music_page(url)
            || self
                .last_url
                .as_ref()
                .is_some_and(|current| !same_route(current, url))
        {
            self.site_route_changed(site, transport, url);
            self.last_url = Some(url.to_owned());
            return browser::is_music_page(url);
        }
        self.last_url = Some(url.to_owned());
        false
    }

    pub fn shortcut(
        &mut self,
        access: &Access<'_>,
        shortcut: Shortcut,
    ) -> Result<(), Box<dyn Error>> {
        match shortcut {
            Shortcut::Panel(kind) => self.open(access, kind, true),
            Shortcut::ClosePanel => {
                self.cancel_opening(access.site);
                Ok(())
            }
            Shortcut::Reload if access.proxy_recovery => Ok(access.site.reload()?),
            Shortcut::Incognito => {
                let user = self
                    .current(access.generation)
                    .map_or(0, |state| state.user);
                access.transport.incognito(user)?;
                Ok(())
            }
            _ => browser::perform(access.site, shortcut),
        }
    }

    pub fn open(
        &mut self,
        access: &Access<'_>,
        kind: Kind,
        toggle: bool,
    ) -> Result<(), Box<dyn Error>> {
        let Some(mode) = PanelMode::for_open(
            kind,
            access.proxy_recovery,
            browser::on_music_host(access.site),
        ) else {
            return Ok(());
        };
        if access.generation == 0 {
            return Ok(());
        }
        if self
            .opened
            .as_ref()
            .is_some_and(|open| open.kind == kind && open.mode == mode)
            || self
                .pending
                .as_ref()
                .is_some_and(|open| open.kind == kind && open.mode == mode)
        {
            if toggle {
                self.close(Some(access.site));
            } else {
                self.focus_panel();
            }
            return Ok(());
        }
        if self.opened.is_some() || self.pending.is_some() {
            self.close(None);
        }
        if self.panel.is_none() {
            let bounds =
                crate::chrome::web_bounds(access.window.inner_size(), access.window.scale_factor());
            self.panel = Some(Panel::create(
                access.window,
                bounds,
                &self.panel_profile,
                &self.proxy,
                access.platform.proxy().enabled(),
                self.panel_trace.clone(),
            )?);
        }
        let now = Instant::now();
        let had_account = self
            .current(access.generation)
            .is_some_and(|state| state.user != 0);
        self.serial += 1;
        self.pending = Some(Opening {
            kind,
            mode,
            generation: access.generation,
            session: self.serial,
            confirmed: None,
            state_by: now + Duration::from_millis(if had_account { 1500 } else { 500 }),
            loaded_by: now + Duration::from_secs(5),
        });
        let dispatch = match mode {
            PanelMode::Music => browser::control(access.site, Control::Sync, &json!(self.serial)),
            PanelMode::ProxyRecovery => Ok(()),
        };
        if let Err(error) = dispatch {
            if kind == Kind::History {
                self.close(Some(access.site));
                return Err(error);
            }
            if let Some(pending) = &mut self.pending {
                pending.state_by = now;
            }
        }
        self.advance(access)
    }

    pub fn advance(&mut self, access: &Access<'_>) -> Result<(), Box<dyn Error>> {
        let Some(pending) = &self.pending else {
            return Ok(());
        };
        let now = Instant::now();
        if pending.generation != access.generation || !pending.mode.allowed(access) {
            self.close(None);
            return Ok(());
        }
        let Some(panel) = self.panel.as_ref().filter(|panel| panel.ready()) else {
            if now >= pending.loaded_by {
                self.panel_trace.mark("ready-timeout");
                self.close(Some(access.site));
                self.panel = None;
                return Err("Панель не загрузилась".into());
            }
            return Ok(());
        };
        let state = self.current(access.generation).filter(|state| {
            pending.mode == PanelMode::Music && pending.confirmed == Some(state.user)
        });
        match open_decision(
            pending.mode,
            pending.kind,
            state.is_some(),
            now >= pending.state_by,
        ) {
            OpenDecision::Wait => return Ok(()),
            OpenDecision::Unavailable => {
                self.close(Some(access.site));
                return Err("Сайт не подтвердил профиль для истории".into());
            }
            OpenDecision::Show => {}
        }
        let fallback = SiteState::default();
        let scope = Scope {
            generation: access.generation,
            session: pending.session,
        };
        if let Err(error) = panel.open(
            scope,
            pending.kind,
            state.unwrap_or(&fallback),
            pending.mode == PanelMode::ProxyRecovery,
            access.window.is_visible() && !access.window.is_minimized(),
        ) {
            self.close(Some(access.site));
            return Err(error);
        }
        self.opened = Some(Opened {
            kind: pending.kind,
            mode: pending.mode,
            scope,
            user: state.map_or(0, |state| state.user),
        });
        self.pending = None;
        Ok(())
    }

    pub fn next_wake(&self) -> Option<Instant> {
        let pending = self.pending.as_ref()?;
        if self.panel.as_ref().is_some_and(Panel::ready) {
            Some(pending.state_by)
        } else {
            Some(pending.loaded_by)
        }
    }

    pub fn close(&mut self, focus: Option<&WebView>) {
        self.history_queries.clear();
        // A pending verification belongs to the panel, selected values belong to the profile.
        self.backup_settings.check = None;
        self.pending = None;
        if self.opened.take().is_some() {
            if let Some(panel) = &self.panel {
                panel.close(focus);
            }
        }
    }

    pub fn cancel_opening(&mut self, site: &WebView) {
        if self.pending.is_some() {
            self.close(Some(site));
        }
    }

    pub fn panel_load_failed(&mut self, site: &WebView) -> bool {
        if self.panel.as_ref().is_none_or(|panel| !panel.load_failed()) {
            return false;
        }
        let active = self.pending.is_some() || self.opened.is_some();
        self.close(Some(site));
        self.panel = None;
        active
    }

    pub fn resize(&self, bounds: Rect) {
        if let Some(panel) = &self.panel {
            panel.resize(bounds);
        }
    }

    pub fn clear_playback(&self, access: &Access<'_>) {
        if let Some(state) = self.current(access.generation) {
            access.transport.playback(state.user, None, None);
        }
    }

    pub fn restore_playback(&self, access: &Access<'_>) {
        if let Some(state) = self.current(access.generation) {
            let track = state.track.as_ref().filter(|track| !track.url.is_empty());
            access.transport.playback(
                state.user,
                track,
                state.meta.as_ref().filter(|_| track.is_some()),
            );
        }
    }

    pub fn handle(&mut self, access: &Access<'_>, message: Message) -> Result<(), Box<dyn Error>> {
        if matches!(message, Message::Ready) {
            self.advance(access)?;
            return Ok(());
        }
        let valid = self.opened.as_ref().filter(|open| {
            open.scope.generation == access.generation
                && Some(open.scope.session) == message.session()
        });
        let Some(open) = valid else {
            return Ok(());
        };
        if !open.mode.allowed(access) {
            self.close(None);
            return Ok(());
        }
        if open.mode == PanelMode::ProxyRecovery {
            if matches!(message, Message::Close { .. }) {
                self.close(Some(access.site));
            }
            return Ok(());
        }
        match message {
            Message::Close { .. } => self.close(Some(access.site)),
            Message::Apply { key, value, .. } => {
                if site_state::valid_setting(&key, &value) {
                    self.backup_settings
                        .expected
                        .insert(key.clone(), value.clone());
                    browser::control(
                        access.site,
                        Control::Apply,
                        &json!({ "key": key, "value": value }),
                    )?;
                }
            }
            Message::Action { command, data, .. } => run_action(access.site, command, &data)?,
            Message::Ready => {}
        }
        Ok(())
    }

    pub fn panel_request(
        &mut self,
        access: &mut Access<'_>,
        request: panel::Request,
    ) -> Option<PanelExit> {
        let open = self.opened.as_ref().filter(|open| {
            open.scope.generation == access.generation && open.scope.session == request.session
        })?;
        if !open.mode.allowed(access) {
            self.close(None);
            return None;
        }
        let scope = open.scope;
        if !(1..=MAX_SAFE_INT).contains(&request.id)
            || !request.args.get().starts_with('[')
            || request.channel.len() > 128
        {
            return None;
        }
        if open.mode == PanelMode::ProxyRecovery {
            return self.proxy_recovery_request(access, scope, request);
        }
        self.request(access, scope, request.id, &request.channel, request.args)
    }

    fn proxy_recovery_request(
        &self,
        access: &mut Access<'_>,
        scope: Scope,
        request: panel::Request,
    ) -> Option<PanelExit> {
        let result = recovery_proxy_args(&request.channel, request.args.get()).and_then(|args| {
            access
                .platform
                .request(&request.channel, &args)
                .map_err(|error| error.code())
        });
        let restart = result.as_ref().is_ok_and(|reply| reply.restart);
        self.reply(
            scope,
            &transport::panel_reply(
                request.id,
                result.map(|reply| recovery_proxy_view(reply.value)),
            ),
        );
        restart.then_some(PanelExit::ProxyRestart)
    }

    pub fn history_result(&mut self, generation: u64, reply: crate::panel_commands::ResultMessage) {
        if let Some(open) = self
            .opened
            .as_ref()
            .filter(|o| o.kind == Kind::History && o.scope.generation == generation)
        {
            if let Some(result) = self.history_queries.finish(open.scope, open.user, reply) {
                self.reply(open.scope, &result);
            }
        }
    }

    fn request(
        &mut self,
        access: &mut Access<'_>,
        scope: Scope,
        id: u64,
        channel: &str,
        args: Box<RawValue>,
    ) -> Option<PanelExit> {
        let user = self
            .opened
            .as_ref()
            .filter(|open| open.scope == scope)
            .map_or(0, |open| open.user);
        let failure = if matches!(channel, "history:play" | "history:lookup") {
            if self
                .opened
                .as_ref()
                .is_some_and(|open| open.kind == Kind::History)
            {
                if let Some(query) =
                    self.history_queries
                        .begin(scope, user, id, channel == "history:play", &args)
                {
                    if browser::control(access.site, Control::HistoryQuery, &query).is_ok() {
                        return None;
                    }
                }
            }
            Err("invalid-history-request")
        } else if channel == "panel:backup-settings-ready" {
            if args.get() != "[]"
                || !self
                    .opened
                    .as_ref()
                    .is_some_and(|open| open.kind == Kind::Settings)
            {
                Err("invalid-arguments")
            } else if self.backup_settings.expected.is_empty() {
                Ok(Value::Bool(true))
            } else if cfg!(feature = "qa") || !access.music_loaded {
                Ok(Value::Bool(false))
            } else {
                self.serial += 1;
                let sync = self.serial;
                self.backup_settings.check = Some(BackupCheck {
                    scope,
                    user,
                    id,
                    sync,
                });
                if browser::control(access.site, Control::Sync, &json!(sync)).is_ok() {
                    return None;
                }
                self.backup_settings.check = None;
                Ok(Value::Bool(false))
            }
        } else if channel == "panel:install-update" {
            if !cfg!(feature = "qa")
                && args.get() == "[]"
                && self
                    .opened
                    .as_ref()
                    .is_some_and(|open| open.kind == Kind::Settings)
            {
                return Some(PanelExit::Update(InstallRequest { scope, id }));
            }
            Err("update-unavailable")
        } else if matches!(channel, "panel:open-file" | "panel:export-file") {
            // Локальная панель выбирает действие. Путь задаёт только диалог Windows.
            if cfg!(feature = "qa")
                || args.get() != "[]"
                || !self
                    .opened
                    .as_ref()
                    .is_some_and(|open| open.kind == Kind::Settings)
            {
                Err("file-dialog-unavailable")
            } else {
                let english = self
                    .current(access.generation)
                    .is_some_and(SiteState::english);
                let (command, path) = if channel == "panel:open-file" {
                    (
                        "desktop:open-file",
                        crate::platform::files::choose_archive(access.window.hwnd(), english),
                    )
                } else {
                    (
                        "desktop:export-file",
                        crate::platform::files::save_archive(access.window.hwnd(), english),
                    )
                };
                match path {
                    Ok(None) => Ok(json!({"cancelled":true})),
                    Err(code) => Err(code),
                    Ok(Some(file)) => {
                        if let Ok(args) = serde_json::value::to_raw_value(&[file]) {
                            access
                                .transport
                                .panel_request(scope, id, user, command, args);
                            return None;
                        }
                        Err("invalid-file")
                    }
                }
            }
        } else if channel == "history:recap-copy" {
            if user == 0 {
                Err("authorization-required")
            } else if cfg!(feature = "qa") {
                Err("qa-blocked")
            } else {
                clipboard::copy_recap(access.window, &args).map(|()| Value::Bool(true))
            }
        } else if channel.starts_with("platform:") {
            if args.get().len() > 16_384 {
                Err("invalid-arguments")
            } else if let Ok(args) = serde_json::from_str::<Vec<Value>>(args.get()) {
                let restart = match channel {
                    "platform:switch" => Some("platform:switch"),
                    "platform:proxy" => Some("platform:proxy"),
                    _ => None,
                };
                if let Some(channel) = restart.filter(|_| !cfg!(feature = "qa")) {
                    return Some(PanelExit::Network(NetworkChange {
                        channel,
                        args,
                        scope,
                        id,
                    }));
                }
                access
                    .platform
                    .request(channel, &args)
                    .map(|reply| reply.value)
                    .map_err(|error| error.code())
            } else {
                Err("invalid-arguments")
            }
        } else if is_account_channel(channel) && user == 0 {
            Err("authorization-required")
        } else if is_account_channel(channel) || is_desktop_channel(channel) {
            access
                .transport
                .panel_request(scope, id, user, channel, args);
            return None;
        } else {
            Err("unknown-channel")
        };
        self.reply(scope, &transport::panel_reply(id, failure));
        None
    }

    pub fn reply(&self, scope: Scope, message: &str) {
        if self.opened.as_ref().is_some_and(|open| open.scope == scope) {
            if let Some(panel) = &self.panel {
                panel.reply(message);
            }
        }
    }

    pub fn incognito_result(&self, access: &Access<'_>, enabled: Option<bool>) -> &'static str {
        if let Some(enabled) = enabled {
            if self
                .opened
                .as_ref()
                .is_some_and(|open| open.scope.generation == access.generation)
                && browser::on_music_host(access.site)
            {
                if let Some(panel) = &self.panel {
                    panel.incognito(enabled);
                }
            }
        }
        let english = self
            .current(access.generation)
            .is_some_and(SiteState::english);
        match (enabled, english) {
            (Some(true), false) => "Инкогнито включено",
            (Some(false), false) => "Инкогнито выключено",
            (None, false) => "Не удалось изменить режим инкогнито",
            (Some(true), true) => "Incognito on",
            (Some(false), true) => "Incognito off",
            (None, true) => "Could not change incognito mode",
        }
    }

    pub fn system(
        &mut self,
        access: &Access<'_>,
        event: SystemEvent,
    ) -> Result<(), Box<dyn Error>> {
        match event {
            SystemEvent::Taskbar(action) => {
                let playback = match action {
                    TaskbarAction::Shuffle { .. } | TaskbarAction::Repeat { .. } => {
                        return self.playback_mode(access, action);
                    }
                    TaskbarAction::Previous => OpenAction::Previous,
                    TaskbarAction::Toggle => OpenAction::Toggle,
                    TaskbarAction::Next => OpenAction::Next,
                };
                browser::perform(access.site, Shortcut::Open(playback))?;
            }
            SystemEvent::Wake => browser::control(access.site, Control::Resume, &Value::Null)?,
            SystemEvent::PreShutdown => {
                let owner = self
                    .current(access.generation)
                    .map_or(0, |state| state.user);
                if access.music_loaded && owner != 0 {
                    browser::control(access.site, Control::PreShutdown, &json!(owner))?;
                }
            }
            SystemEvent::Suspend => {}
            SystemEvent::TaskbarStage(_) | SystemEvent::VisibilityChanged => {}
            SystemEvent::Activity { idle_ms, locked } => {
                let next = (idle_ms, locked);
                if self.activity != Some(next) {
                    self.activity = Some(next);
                    let user = self
                        .current(access.generation)
                        .map_or(0, |state| state.user);
                    access.transport.notify(user, "desktop:idle", &next);
                }
            }
        }
        Ok(())
    }

    pub fn signed_in(&self, generation: u64) -> bool {
        self.current(generation).is_some_and(|state| state.user > 0)
    }

    fn current(&self, generation: u64) -> Option<&SiteState> {
        self.state
            .as_ref()
            .filter(|source| source.generation == generation)
            .map(|source| &source.state)
    }

    pub fn english(&self) -> bool {
        self.english
    }

    pub fn update_appearance(&self, generation: u64) -> crate::update::Appearance {
        crate::update::Appearance {
            english: self.english(),
            reduce_motion: self.current(generation).is_some_and(reduces_motion),
        }
    }

    pub fn paused_for_update(&self, generation: u64) -> bool {
        self.pending.is_none()
            && self.opened.is_none()
            && self.current(generation).is_some_and(|state| {
                state.user != 0 && state.track.as_ref().is_none_or(|track| !track.is_playing)
            })
    }

    pub fn recap_visible(&self, generation: u64) -> bool {
        self.recap
            .visible(self.current(generation).map(|state| state.user))
    }

    pub fn recap_pending(&mut self, user: u64, pending: bool) {
        self.recap.update(user, pending, Instant::now());
    }

    pub fn recap_seen(&mut self, user: u64) {
        self.recap.seen(user, Instant::now());
    }

    pub fn recap_tick(&mut self, access: &Access<'_>) {
        let current = self.current(access.generation).map(|state| state.user);
        if let Some(user) = self.recap.check(Instant::now(), current) {
            access
                .transport
                .notify(user, "history:init", &[] as &[Value; 0]);
        }
    }

    pub fn recap_wake(&self) -> Option<Instant> {
        self.recap.next
    }

    pub fn cover(&mut self, user: u64, url: &str, artwork: &str, rgba: std::sync::Arc<[u8]>) {
        let Some(snapshot) = &self.state else { return };
        let state = &snapshot.state;
        if state.user == user
            && state
                .track
                .as_ref()
                .is_some_and(|t| t.url == url && t.artwork == artwork)
        {
            self.cover = Some(rgba);
            self.taskbar(&state.clone());
        }
    }

    pub fn playback_modes(&mut self, access: &Access<'_>, page: &str, modes: PlaybackModes) {
        self.modes.pending = Some(ModeSource {
            generation: access.generation,
            page: page.to_owned(),
            modes,
        });
        if let Some(state) = self.state.as_ref().filter(|state| {
            state.generation == access.generation && self.last_url.as_deref() == Some(page)
        }) {
            if self.modes.update(access.generation, page, &state.state) {
                self.taskbar(&state.state.clone());
            }
        }
    }

    fn playback_mode(
        &self,
        access: &Access<'_>,
        action: TaskbarAction,
    ) -> Result<(), Box<dyn Error>> {
        if access.music_loaded && !access.proxy_recovery {
            let page = access.site.url()?;
            if let Some(modes) = self.modes.expected(access.generation, &page, action) {
                let (command, data) = match action {
                    TaskbarAction::Shuffle { expected, .. } => (
                        Control::Shuffle,
                        json!({
                            "user": modes.user, "track": modes.track, "token": modes.token, "shuffle": expected,
                        }),
                    ),
                    TaskbarAction::Repeat { expected, .. } => (
                        Control::Repeat,
                        json!({
                            "user": modes.user, "track": modes.track, "token": modes.token, "repeat": expected,
                        }),
                    ),
                    _ => return Ok(()),
                };
                browser::control(access.site, command, &data)?;
            }
        }
        Ok(())
    }

    fn taskbar(&mut self, state: &SiteState) {
        if let Some(trace) = &self.dwm_trace {
            trace.track(state.track.is_some());
        }
        let taskbar = if let Some(track) = &state.track {
            TaskbarState {
                revision: self.modes.revision(),
                english: state.english(),
                reduce_motion: reduces_motion(state),
                title: track.title.clone(),
                artist: track.author.clone(),
                cover: self.cover.clone(),
                time: seconds(&track.elapsed),
                duration: seconds(&track.duration),
                playing: track.is_playing,
                shuffle: self
                    .modes
                    .active
                    .as_ref()
                    .and_then(|source| source.modes.shuffle),
                repeat: self
                    .modes
                    .active
                    .as_ref()
                    .and_then(|source| source.modes.repeat),
                can_play: true,
                can_prev: true,
                can_next: true,
            }
        } else {
            TaskbarState {
                english: state.english(),
                reduce_motion: reduces_motion(state),
                ..TaskbarState::default()
            }
        };
        self.system.update(taskbar);
    }
}

fn reduces_motion(state: &SiteState) -> bool {
    state.settings.get("reduceMotion").and_then(Value::as_bool) == Some(true)
}

fn seconds(value: &str) -> f64 {
    value
        .split(':')
        .try_fold(0u64, |total, part| {
            total.checked_mul(60)?.checked_add(part.parse().ok()?)
        })
        .unwrap_or(0) as f64
}

fn same_route(one: &str, other: &str) -> bool {
    match (Url::parse(one), Url::parse(other)) {
        (Ok(one), Ok(other)) => {
            one.origin() == other.origin()
                && one.path() == other.path()
                && one.query() == other.query()
        }
        _ => false,
    }
}

fn is_account_channel(channel: &str) -> bool {
    channel.starts_with("history:")
        || matches!(
            channel,
            "soundcloud:wave-exclusions:load" | "soundcloud:wave-exclusions:set"
        )
}

fn recovery_proxy_args(channel: &str, raw: &str) -> Result<Vec<Value>, &'static str> {
    if !matches!(channel, "platform:get" | "platform:proxy") {
        return Err("network-recovery-only");
    }
    if raw.len() > 16_384 {
        return Err("invalid-arguments");
    }
    let args: Vec<Value> = serde_json::from_str(raw).map_err(|_| "invalid-arguments")?;
    match (channel, args.as_slice()) {
        ("platform:get", []) | ("platform:proxy", [Value::Object(_)]) => Ok(args),
        _ => Err("invalid-arguments"),
    }
}

fn recovery_proxy_view(value: Value) -> Value {
    let mut result = serde_json::Map::new();
    for key in [
        "proxyEnabled",
        "proxyHost",
        "proxyPort",
        "proxyUsername",
        "hasProxyPassword",
        "restartRequired",
    ] {
        if let Some(value) = value.get(key) {
            result.insert(key.to_owned(), value.clone());
        }
    }
    Value::Object(result)
}

fn is_desktop_channel(channel: &str) -> bool {
    matches!(
        channel,
        "desktop:get"
            | "desktop:set"
            | "desktop:presence"
            | "desktop:diagnostics"
            | "desktop:backup"
            | "desktop:backups"
            | "desktop:restore"
            | "desktop:updates"
    )
}

fn run_action(site: &WebView, command: panel::Action, data: &Value) -> Result<(), Box<dyn Error>> {
    match command {
        panel::Action::Navigate => {
            if data.as_str().is_some_and(|path| {
                site_state::valid_action_path(path, 1)
                    && browser::is_music_page(&format!("https://soundcloud.com{path}"))
            }) {
                browser::control(site, Control::Navigate, data)?;
            }
        }
        panel::Action::Reload => browser::control(site, Control::Reload, &Value::Null)?,
        panel::Action::RefreshMarks => browser::control(site, Control::RefreshMarks, &Value::Null)?,
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backup_confirmation_requires_the_matching_site_sync_and_keeps_unconfirmed_edits() {
        let scope = Scope {
            generation: 4,
            session: 11,
        };
        let mut settings = BackupSettings::default();
        settings.expected.insert("quietEdges".into(), json!(false));
        settings.check = Some(BackupCheck {
            scope,
            user: 7,
            id: 21,
            sync: 41,
        });
        let mut state = SiteState {
            user: 7,
            ..SiteState::default()
        };
        state.settings.insert("quietEdges".into(), json!(false));
        assert_eq!(settings.confirm(scope, Some(40), &state, true), None);
        assert_eq!(
            settings.confirm(
                Scope {
                    session: 12,
                    ..scope
                },
                Some(41),
                &state,
                true
            ),
            None
        );
        state.user = 8;
        assert_eq!(settings.confirm(scope, Some(41), &state, true), None);
        state.user = 7;
        state.settings.insert("quietEdges".into(), json!(true));
        assert_eq!(
            settings.confirm(scope, Some(41), &state, true),
            Some((21, false))
        );
        assert_eq!(settings.expected["quietEdges"], false);

        let reopened = Scope {
            session: 12,
            ..scope
        };
        settings.check = Some(BackupCheck {
            scope: reopened,
            user: 7,
            id: 22,
            sync: 42,
        });
        state.settings.insert("quietEdges".into(), json!(false));
        assert_eq!(
            settings.confirm(reopened, Some(42), &state, true),
            Some((22, true))
        );
        assert!(settings.expected.is_empty());
    }

    #[test]
    fn settings_can_open_without_a_site_snapshot_but_history_requires_confirmation() {
        use OpenDecision::*;

        assert!(PanelMode::for_open(Kind::Settings, true, false) == Some(PanelMode::ProxyRecovery));
        assert!(PanelMode::for_open(Kind::History, true, true).is_none());
        assert!(PanelMode::for_open(Kind::Settings, false, false).is_none());
        assert_eq!(
            open_decision(PanelMode::ProxyRecovery, Kind::Settings, false, false),
            Show
        );
        assert_eq!(
            open_decision(PanelMode::Music, Kind::Settings, false, false),
            Wait
        );
        assert_eq!(
            open_decision(PanelMode::Music, Kind::Settings, false, true),
            Show
        );
        assert_eq!(
            open_decision(PanelMode::Music, Kind::History, false, true),
            Unavailable
        );
        assert_eq!(
            open_decision(PanelMode::Music, Kind::History, true, false),
            Show
        );
    }

    #[test]
    fn recovery_can_only_read_and_change_proxy_settings_without_profile_data() {
        assert_eq!(recovery_proxy_args("platform:get", "[]"), Ok(vec![]));
        assert_eq!(
            recovery_proxy_args("platform:proxy", "[{\"enabled\":false}]"),
            Ok(vec![json!({"enabled": false})])
        );
        assert_eq!(
            recovery_proxy_args("platform:proxy", "["),
            Err("invalid-arguments")
        );
        assert_eq!(
            recovery_proxy_args("platform:proxy", "[false]"),
            Err("invalid-arguments")
        );
        assert_eq!(
            recovery_proxy_args("platform:get", "[{}]"),
            Err("invalid-arguments")
        );
        assert_eq!(
            recovery_proxy_args("platform:switch", "[]"),
            Err("network-recovery-only")
        );
        assert_eq!(
            recovery_proxy_args("history:list", "[]"),
            Err("network-recovery-only")
        );
        assert_eq!(
            recovery_proxy_args("platform:proxy", &" ".repeat(16_385)),
            Err("invalid-arguments")
        );
        assert_eq!(
            recovery_proxy_view(json!({
                "active": "private",
                "profiles": ["private"],
                "proxyPassword": "private",
                "proxyHost": "proxy.example",
                "proxyEnabled": true,
                "hasProxyPassword": true,
                "restartRequired": true
            })),
            json!({
                "proxyHost": "proxy.example",
                "proxyEnabled": true,
                "hasProxyPassword": true,
                "restartRequired": true
            })
        );
    }

    #[test]
    fn taskbar_mode_buttons_follow_the_current_track_owner_and_document() {
        use crate::site_state::{RepeatMode, ShuffleMode};

        let page = "https://soundcloud.com/discover";
        let track = "https://soundcloud.com/artist/first";
        let token = "12345678-1234-1234-1234-123456789012";
        let mut site = SiteState::default();
        let mut bind = ModeBinding::default();
        let modes = PlaybackModes {
            user: 0,
            track: track.to_owned(),
            token: token.to_owned(),
            shuffle: Some(ShuffleMode::Smart),
            repeat: None,
        };
        bind.pending = Some(ModeSource {
            generation: 1,
            page: page.to_owned(),
            modes: modes.clone(),
        });
        assert!(!bind.update(1, page, &site));
        assert_eq!(bind.revision(), 0);
        site.track = Some(serde_json::from_value(json!({ "title": "First", "author": "Artist", "artwork": "", "elapsed": "0:00",
            "duration": "4:00", "isPlaying": false, "isLiked": false, "url": track, "artistUrl": "" })).unwrap());
        assert!(bind.update(1, page, &site));
        let first = bind.revision();
        let shuffle = |revision, expected| TaskbarAction::Shuffle { revision, expected };
        let repeat = |revision, expected| TaskbarAction::Repeat { revision, expected };
        assert_eq!(
            bind.expected(1, page, shuffle(first, ShuffleMode::Smart)),
            Some(&modes)
        );
        assert_eq!(bind.expected(1, page, repeat(first, RepeatMode::One)), None);
        assert_eq!(
            bind.expected(2, page, shuffle(first, ShuffleMode::Smart)),
            None
        );
        assert_eq!(
            bind.expected(1, track, shuffle(first, ShuffleMode::Smart)),
            None
        );

        let changed = PlaybackModes {
            repeat: Some(RepeatMode::One),
            ..modes
        };
        bind.pending = Some(ModeSource {
            generation: 1,
            page: page.to_owned(),
            modes: changed.clone(),
        });
        assert!(bind.update(1, page, &site));
        let second = bind.revision();
        assert_eq!(
            bind.expected(1, page, shuffle(first, ShuffleMode::Smart)),
            None
        );
        assert_eq!(
            bind.expected(1, page, repeat(second, RepeatMode::One)),
            Some(&changed)
        );
        let changed = PlaybackModes {
            shuffle: Some(ShuffleMode::Order),
            ..changed
        };
        bind.pending = Some(ModeSource {
            generation: 1,
            page: page.to_owned(),
            modes: changed.clone(),
        });
        assert!(bind.update(1, page, &site));
        assert_eq!(bind.revision(), second);
        assert_eq!(
            bind.expected(1, page, shuffle(second, ShuffleMode::Smart)),
            None
        );
        assert_eq!(
            bind.expected(1, page, repeat(second, RepeatMode::One)),
            Some(&changed)
        );
        site.user = 22;
        assert!(bind.update(1, page, &site));
        assert_eq!(bind.revision(), 0);
        assert_eq!(
            bind.expected(1, page, repeat(second, RepeatMode::One)),
            None
        );
    }
}
#[test]
fn recap_only_shows_for_the_current_owner_and_checks_infrequently() {
    let start = Instant::now();
    let mut recap = RecapBadge::default();
    recap.identify(1, start);
    assert_eq!(recap.check(start, Some(1)), None);
    let check_at = start + Duration::from_secs(15);
    assert_eq!(recap.check(check_at, Some(1)), Some(1));
    recap.update(1, true, check_at);
    assert!(recap.visible(Some(1)));
    assert!(!recap.visible(None));
    recap.identify(2, check_at);
    recap.update(1, true, check_at);
    assert!(!recap.visible(Some(2)));
    assert_eq!(recap.check(check_at, Some(2)), None);
    recap.update(2, true, check_at);
    recap.seen(2, check_at);
    assert!(!recap.visible(Some(2)));
    assert_eq!(recap.check(check_at, Some(2)), Some(2));
    assert_eq!(
        recap.check(check_at + Duration::from_secs(600), Some(2)),
        None
    );
}
