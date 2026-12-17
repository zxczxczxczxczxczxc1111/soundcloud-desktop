use std::{
    cell::Cell,
    collections::VecDeque,
    error::Error,
    rc::Rc,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use tao::{event_loop::EventLoopProxy, window::Window};
use url::Url;
use webview2_com::{
    take_pwstr, AcceleratorKeyPressedEventHandler, ContentLoadingEventHandler,
    HistoryChangedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN,
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_WEB_ERROR_STATUS, COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT,
        COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED,
        COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET, COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED,
        COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED,
        COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED,
        COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE, COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT,
        COREWEBVIEW2_WEB_ERROR_STATUS_VALID_PROXY_AUTHENTICATION_REQUIRED,
    },
    NavigationCompletedEventHandler, NavigationStartingEventHandler, ProcessFailedEventHandler,
    SourceChangedEventHandler,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyState, VK_0, VK_ADD, VK_B, VK_CONTROL, VK_ESCAPE, VK_F, VK_F1, VK_F5, VK_H, VK_LEFT,
    VK_LWIN, VK_N, VK_NUMPAD0, VK_OEM_MINUS, VK_OEM_PLUS, VK_P, VK_R, VK_RIGHT, VK_RWIN, VK_SHIFT,
    VK_SUBTRACT,
};
use wry::{
    NewWindowResponse, PermissionKind, PermissionResponse, Rect, WebContext, WebView,
    WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows,
};

use crate::{assets, panel, platform, profile::Instance, windowing::Zoom, HostEvent};

pub struct SiteView {
    pub webview: WebView,
    pub network: Rc<Cell<NetworkPage>>,
}

pub fn create(
    window: &Window,
    context: &mut WebContext,
    bounds: Rect,
    proxy: &EventLoopProxy<HostEvent>,
    generation: Arc<AtomicU64>,
    platform: &platform::Platform,
    instance: Instance,
) -> Result<SiteView, Box<dyn Error>> {
    let popup_proxy = proxy.clone();
    let guest = instance.guest();
    let proxy_args = platform.proxy().browser_arguments();
    let browser_args = if cfg!(feature = "qa") {
        "--mute-audio".to_owned()
    } else {
        proxy_args
    };
    let webview = WebViewBuilder::new_with_web_context(context)
        .with_bounds(bounds)
        .with_visible(false)
        .with_devtools(false)
        .with_hotkeys_zoom(false)
        .with_background_color((18, 18, 18, 255))
        // Явная строка аргументов оставляет штатные защиты WebView2 включёнными.
        .with_additional_browser_args(browser_args)
        .with_general_autofill_enabled(false)
        .with_initialization_script_for_main_only(
            assets::initialization_script(&platform.site_defaults()),
            true,
        )
        .with_permission_handler(|kind| match kind {
            PermissionKind::FileSystemAccess => PermissionResponse::Deny,
            _ => PermissionResponse::Default,
        })
        .with_download_started_handler(|_, _| false)
        .with_new_window_req_handler(move |url, _| {
            let event = if navigation_allowed(&url, guest) {
                HostEvent::OpenApproved(url)
            } else {
                HostEvent::NavigationBlocked
            };
            let _ = popup_proxy.send_event(event);
            NewWindowResponse::Deny
        })
        .build_as_child(window)?;
    #[cfg(feature = "qa")]
    crate::qa_filter::install(&webview, guest)?;
    platform::install_network(&webview, platform)?;

    let core = webview.webview();
    if let Err(error) = crate::context_menu::install(&core) {
        eprintln!("Не удалось настроить контекстное меню сайта: {error}");
    }
    let nav_proxy = proxy.clone();
    let network = Rc::new(Cell::new(NetworkPage::default()));
    let navigation_network = network.clone();
    let content_network = network.clone();
    let completion_network = network.clone();
    let completion_proxy = proxy.clone();
    let history_proxy = proxy.clone();
    let source_proxy = proxy.clone();
    let source_generation = generation.clone();
    let failed_generation = generation.clone();
    let failed_proxy = proxy.clone();
    let mut token = 0;
    // Подписки работают в потоке окна и освобождаются вместе с контроллером WebView2.
    unsafe {
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut uri = Default::default();
                args.Uri(&mut uri)?;
                let url = take_pwstr(uri);
                if !navigation_allowed(&url, guest) {
                    args.SetCancel(true)?;
                    let _ = nav_proxy.send_event(HostEvent::NavigationBlocked);
                    return Ok(());
                }
                let mut id = 0;
                args.NavigationId(&mut id)?;
                navigation_network.update(|page| page.begin(id, is_music_page(&url)));
                generation.store(id, Ordering::Release);
                let _ = nav_proxy.send_event(HostEvent::NavigationStarted(id));
                Ok(())
            })),
            &mut token,
        )?;
        core.add_ContentLoading(
            &ContentLoadingEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut id = 0;
                let mut error_page = Default::default();
                args.NavigationId(&mut id)?;
                args.IsErrorPage(&mut error_page)?;
                content_network.update(|page| page.content(id, error_page.as_bool()));
                Ok(())
            })),
            &mut token,
        )?;
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut id = 0;
                let mut success = Default::default();
                let mut error = Default::default();
                args.NavigationId(&mut id)?;
                args.IsSuccess(&mut success)?;
                args.WebErrorStatus(&mut error)?;
                completion_network
                    .update(|page| page.complete(id, success.as_bool(), is_network_error(error)));
                let _ = completion_proxy.send_event(HostEvent::NavigationFinished {
                    id,
                    success: success.as_bool(),
                    cancelled: error == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED,
                });
                Ok(())
            })),
            &mut token,
        )?;
        core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |sender, _| {
                let Some(sender) = sender else { return Ok(()) };
                let mut back = Default::default();
                let mut forward = Default::default();
                sender.CanGoBack(&mut back)?;
                sender.CanGoForward(&mut forward)?;
                let _ = history_proxy.send_event(HostEvent::HistoryChanged {
                    back: back.as_bool(),
                    forward: forward.as_bool(),
                });
                Ok(())
            })),
            &mut token,
        )?;
        core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |sender, _| {
                let Some(sender) = sender else { return Ok(()) };
                let mut uri = Default::default();
                sender.Source(&mut uri)?;
                let _ = source_proxy.send_event(HostEvent::SourceChanged {
                    generation: source_generation.load(Ordering::Acquire),
                    url: take_pwstr(uri),
                });
                Ok(())
            })),
            &mut token,
        )?;
        core.add_ProcessFailed(
            &ProcessFailedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.ProcessFailedKind(&mut kind)?;
                let failure = match kind {
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => Failure::Renderer,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => Failure::Browser,
                    COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => {
                        Failure::Unresponsive
                    }
                    _ => return Ok(()),
                };
                let url = sender.and_then(|sender| {
                    let mut source = Default::default();
                    sender.Source(&mut source).ok()?;
                    Some(take_pwstr(source))
                });
                let _ = failed_proxy.send_event(HostEvent::BrowserFailed {
                    generation: failed_generation.load(Ordering::Acquire),
                    failure,
                    url,
                });
                Ok(())
            })),
            &mut token,
        )?;
    }
    install_shortcuts(&webview, proxy.clone(), false)?;
    Ok(SiteView { webview, network })
}

#[derive(Clone, Copy, Default)]
pub struct NetworkPage {
    navigation: u64,
    music: bool,
    error_document: bool,
    network_failure: bool,
    completed_music: bool,
    // A previous music document can have written state even if the current one is an error page.
    had_music_document: bool,
}

impl NetworkPage {
    fn begin(self, navigation: u64, music: bool) -> Self {
        Self {
            navigation,
            music,
            had_music_document: self.had_music_document,
            ..Self::default()
        }
    }

    fn content(mut self, navigation: u64, error_document: bool) -> Self {
        if self.navigation == navigation && self.music {
            self.error_document = error_document;
            self.had_music_document |= !error_document;
        }
        self
    }

    fn complete(mut self, navigation: u64, success: bool, network_error: bool) -> Self {
        if self.navigation == navigation && self.music {
            self.had_music_document |= success;
            self.network_failure = !success && network_error;
            self.completed_music = success;
        }
        self
    }

    pub fn session_seen(mut self) -> Self {
        self.had_music_document = true;
        self
    }

    pub fn can_repair_proxy(self, navigation: u64) -> bool {
        navigation != 0
            && self.navigation == navigation
            && self.music
            && self.error_document
            && self.network_failure
            && !self.had_music_document
    }

    pub fn music_loaded(self, navigation: u64) -> bool {
        navigation != 0
            && self.navigation == navigation
            && self.music
            && self.completed_music
            && !self.error_document
    }
}

fn is_network_error(error: COREWEBVIEW2_WEB_ERROR_STATUS) -> bool {
    matches!(
        error,
        COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
            | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED
            | COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_RESET
            | COREWEBVIEW2_WEB_ERROR_STATUS_DISCONNECTED
            | COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED
            | COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE
            | COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT
            | COREWEBVIEW2_WEB_ERROR_STATUS_VALID_PROXY_AUTHENTICATION_REQUIRED
    )
}

fn soundcloud_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    (url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("soundcloud.com" | "secure.soundcloud.com")
        ))
    .then_some(url)
}

fn allowed_navigation(raw: &str) -> bool {
    soundcloud_url(raw).is_some()
}

fn navigation_allowed(raw: &str, guest: bool) -> bool {
    if guest {
        is_music_page(raw)
    } else {
        allowed_navigation(raw)
    }
}

#[derive(Clone, Copy)]
pub enum Failure {
    Browser,
    Renderer,
    Unresponsive,
}

#[derive(Default)]
pub struct Recovery {
    pending: Option<Retry>,
    attempts: VecDeque<Instant>,
    browser_exited: bool,
}

struct Retry {
    generation: u64,
    url: String,
    deadline: Instant,
}

impl Recovery {
    pub fn schedule(&mut self, generation: u64, url: String, now: Instant) -> bool {
        if self.browser_exited || generation == 0 || !is_music_page(&url) {
            return false;
        }
        self.attempts
            .retain(|attempt| now.duration_since(*attempt) < Duration::from_secs(60));
        if self.attempts.len() >= 2 {
            return false;
        }
        if self.pending.is_none() {
            self.pending = Some(Retry {
                generation,
                url,
                deadline: now + Duration::from_millis(450),
            });
        }
        true
    }

    pub fn next_wake(&self) -> Option<Instant> {
        self.pending.as_ref().map(|retry| retry.deadline)
    }

    pub fn cancel(&mut self) {
        self.pending = None;
    }

    pub fn browser_exited(&mut self) {
        self.cancel();
        self.browser_exited = true;
    }

    pub fn take_retry(&mut self, now: Instant, generation: u64, current_url: Option<&str>) -> bool {
        if self.next_wake().is_none_or(|deadline| now < deadline) {
            return false;
        }
        let Some(retry) = self.pending.take() else {
            return false;
        };
        if generation != retry.generation || Some(retry.url.as_str()) != current_url {
            return false;
        }
        self.attempts.push_back(now);
        true
    }
}

pub fn on_music_host(webview: &WebView) -> bool {
    webview.url().is_ok_and(|url| is_music_page(&url))
}

pub fn is_music_page(raw: &str) -> bool {
    let Some(url) = soundcloud_url(raw) else {
        return false;
    };
    if url.host_str() != Some("soundcloud.com") {
        return false;
    }
    let mut parts = url.path().split('/').skip(1);
    let first = parts.next().unwrap_or_default().to_ascii_lowercase();
    let private_track = parts
        .nth(1)
        .and_then(|part| part.get(..2))
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("s-"));
    let private_query = url.query_pairs().any(|(key, _)| {
        let key = key.to_ascii_lowercase();
        key == "sig" || key.contains("token") || key.contains("secret") || key.contains("signature")
    });
    !private_track
        && !private_query
        && !first.contains('%')
        && !matches!(
            first.as_str(),
            "account"
                | "activate"
                | "auth"
                | "authorize"
                | "callback"
                | "connect"
                | "embed"
                | "login"
                | "logout"
                | "messages"
                | "notifications"
                | "oauth"
                | "oauth2"
                | "password"
                | "recover"
                | "register"
                | "reset"
                | "settings"
                | "signin"
                | "sign-in"
                | "signup"
                | "sign-up"
                | "upload"
                | "verify"
                | "widgets"
        )
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Shortcut {
    Reload,
    Stop,
    Zoom(Zoom),
    Back,
    Forward,
    Open(OpenAction),
    Panel(panel::Kind),
    ClosePanel,
    Incognito,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum OpenAction {
    Queue,
    Previous,
    Toggle,
    Next,
}

impl OpenAction {
    fn name(self) -> &'static str {
        match self {
            Self::Queue => "queue",
            Self::Previous => "prev",
            Self::Toggle => "toggle",
            Self::Next => "next",
        }
    }
}

pub fn shortcut(key: u32, alt: bool, (ctrl, shift, win): (bool, bool, bool)) -> Option<Shortcut> {
    let key = u16::try_from(key).ok()?;
    if !alt && ctrl && shift && !win && key == VK_N {
        return Some(Shortcut::Incognito);
    }
    if !alt && ctrl && !win {
        let zoom = match key {
            VK_OEM_PLUS | VK_ADD => Some(Zoom::In),
            VK_OEM_MINUS | VK_SUBTRACT if !shift => Some(Zoom::Out),
            VK_0 | VK_NUMPAD0 if !shift => Some(Zoom::Reset),
            _ => None,
        };
        if let Some(zoom) = zoom {
            return Some(Shortcut::Zoom(zoom));
        }
    }
    if shift || win || (alt && ctrl) {
        return None;
    }
    match (key, alt, ctrl) {
        (VK_F5, false, false) | (VK_R, false, true) => Some(Shortcut::Reload),
        (VK_LEFT, true, false) | (VK_B | VK_P, false, true) => Some(Shortcut::Back),
        (VK_RIGHT, true, false) | (VK_F | VK_N, false, true) => Some(Shortcut::Forward),
        (VK_F1, false, false) => Some(Shortcut::Panel(panel::Kind::Settings)),
        (VK_H, false, true) => Some(Shortcut::Panel(panel::Kind::History)),
        (VK_ESCAPE, false, false) => Some(Shortcut::ClosePanel),
        _ => None,
    }
}

pub fn modifiers_pressed() -> (bool, bool, bool) {
    let pressed = |key| unsafe { GetKeyState(i32::from(key)) < 0 };
    (
        pressed(VK_CONTROL),
        pressed(VK_SHIFT),
        pressed(VK_LWIN) || pressed(VK_RWIN),
    )
}

pub fn install_panel_shortcuts(
    webview: &WebView,
    proxy: EventLoopProxy<HostEvent>,
) -> Result<(), Box<dyn Error>> {
    install_shortcuts(webview, proxy, true)
}

// Some(false) reports the shortcut without taking the key away from the document.
fn accelerator_handled(action: Shortcut, local_panel: bool) -> Option<bool> {
    match action {
        Shortcut::ClosePanel => (!local_panel).then_some(false),
        Shortcut::Panel(_) | Shortcut::Incognito | Shortcut::Zoom(_) => Some(true),
        _ => (!local_panel).then_some(true),
    }
}

fn install_shortcuts(
    webview: &WebView,
    proxy: EventLoopProxy<HostEvent>,
    local_panel: bool,
) -> Result<(), Box<dyn Error>> {
    let mut token = 0;
    // WebView2 ждёт завершения обработчика клавиши. Изменяем окно только из цикла Tao.
    unsafe {
        webview.controller().add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut kind = Default::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN
                    && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN
                {
                    return Ok(());
                }
                let mut key = 0;
                let mut status = Default::default();
                args.VirtualKey(&mut key)?;
                args.PhysicalKeyStatus(&mut status)?;
                if let Some((action, handled)) =
                    shortcut(key, status.IsMenuKeyDown.as_bool(), modifiers_pressed()).and_then(
                        |action| {
                            accelerator_handled(action, local_panel)
                                .map(|handled| (action, handled))
                        },
                    )
                {
                    if handled {
                        args.SetHandled(true)?;
                    }
                    if !status.WasKeyDown.as_bool() {
                        let event = if handled {
                            HostEvent::Shortcut(action)
                        } else {
                            HostEvent::CancelPanelOpening
                        };
                        let _ = proxy.send_event(event);
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
    }
    Ok(())
}

pub fn perform(webview: &WebView, action: Shortcut) -> Result<(), Box<dyn Error>> {
    match action {
        Shortcut::Reload if on_music_host(webview) && !crate::transport::nonce().is_empty() => {
            let nonce = serde_json::to_string(crate::transport::nonce())?;
            music_script(
                webview,
                &format!(
                    "if (!window.__scDesktop?.control('reload', null, {nonce})) location.reload()"
                ),
            )?;
        }
        Shortcut::Reload => webview.reload()?,
        Shortcut::Stop => unsafe { webview.webview().Stop()? },
        Shortcut::Back | Shortcut::Forward => move_history(webview, action == Shortcut::Back)?,
        Shortcut::Open(action) => {
            if !crate::transport::nonce().is_empty() {
                let nonce = serde_json::to_string(crate::transport::nonce())?;
                music_script(
                    webview,
                    &format!("window.__scDesktop?.open('{}', {nonce})", action.name()),
                )?;
            }
        }
        Shortcut::Panel(_) | Shortcut::ClosePanel | Shortcut::Incognito | Shortcut::Zoom(_) => {}
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub enum Control {
    Apply,
    HistoryQuery,
    ExternalTrack,
    Navigate,
    Reload,
    RefreshMarks,
    Shuffle,
    Repeat,
    Resume,
    PreShutdown,
    Sync,
    WindowHidden,
}

pub fn control(
    webview: &WebView,
    command: Control,
    data: &serde_json::Value,
) -> Result<(), Box<dyn Error>> {
    if crate::transport::nonce().is_empty() {
        return Ok(());
    }
    let name = match command {
        Control::Apply => "apply",
        Control::HistoryQuery => "historyQuery",
        Control::ExternalTrack => "externalTrack",
        Control::Navigate => "navigate",
        Control::Reload => "reload",
        Control::RefreshMarks => "refreshMarks",
        Control::Shuffle => "shuffle",
        Control::Repeat => "repeat",
        Control::Resume => "resume",
        Control::PreShutdown => "preShutdown",
        Control::Sync => "sync",
        Control::WindowHidden => "windowHidden",
    };
    let nonce = serde_json::to_string(crate::transport::nonce())?;
    let data = serde_json::to_string(data)?;
    music_script(
        webview,
        &format!("window.__scDesktop?.control('{name}', {data}, {nonce})"),
    )
}

pub fn report_window_hidden(webview: &WebView, hidden: bool) {
    let _ = control(
        webview,
        Control::WindowHidden,
        &serde_json::Value::Bool(hidden),
    );
}

pub fn flush(webview: &WebView, ticket: u64) -> Result<(), Box<dyn Error>> {
    let nonce = serde_json::to_string(crate::transport::nonce())?;
    music_script(
        webview,
        &format!("window.__scDesktop?.flush({nonce}, {ticket})"),
    )
}

fn music_script(webview: &WebView, script: &str) -> Result<(), Box<dyn Error>> {
    let url = webview.url()?;
    if is_music_page(&url) {
        let expected = serde_json::to_string(&url)?;
        webview.evaluate_script(&format!(
            "if (window.location.href === {expected}) {{ {script}; }}"
        ))?;
    }
    Ok(())
}

fn move_history(webview: &WebView, back: bool) -> Result<(), Box<dyn Error>> {
    let core = webview.webview();
    let mut available = Default::default();
    // История принадлежит тому же WebView, что и текущая музыкальная страница.
    unsafe {
        if back {
            core.CanGoBack(&mut available)?;
            if available.as_bool() {
                core.GoBack()?;
            }
        } else {
            core.CanGoForward(&mut available)?;
            if available.as_bool() {
                core.GoForward()?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_recovery_requires_current_network_error_document() {
        let starting = NetworkPage::default().begin(10, true);
        assert!(!starting.complete(10, false, true).can_repair_proxy(10));
        assert!(!starting.content(10, true).can_repair_proxy(10));
        let error_document = starting.content(10, true);
        assert!(!error_document
            .complete(10, false, false)
            .can_repair_proxy(10));
        let offline = error_document.complete(10, false, true);
        assert!(offline.can_repair_proxy(10));
        assert!(!offline.can_repair_proxy(9));
        assert!(!offline.music_loaded(10));
        let next = offline.begin(11, true);
        assert!(!next
            .content(10, true)
            .complete(10, false, true)
            .can_repair_proxy(11));
        assert!(!offline
            .begin(12, false)
            .content(12, true)
            .complete(12, false, true)
            .can_repair_proxy(12));
    }

    #[test]
    fn any_prior_music_document_requires_the_regular_save_path() {
        let entered = NetworkPage::default().begin(10, true);
        let loaded = entered.content(10, false).complete(10, true, false);
        assert!(loaded.music_loaded(10));
        assert!(!loaded.music_loaded(11));
        for previous in [entered.content(10, false), loaded, entered.session_seen()] {
            assert!(!previous
                .begin(11, true)
                .content(11, true)
                .complete(11, false, true)
                .can_repair_proxy(11));
        }
    }

    #[test]
    fn panel_owns_escape_and_ctrl_f_when_it_has_focus() {
        assert_eq!(
            accelerator_handled(Shortcut::ClosePanel, false),
            Some(false)
        );
        assert_eq!(accelerator_handled(Shortcut::ClosePanel, true), None);
        let search = shortcut(VK_F.into(), false, (true, false, false)).unwrap();
        assert_eq!(accelerator_handled(search, true), None);
        assert_eq!(
            accelerator_handled(Shortcut::Panel(panel::Kind::Settings), true),
            Some(true),
        );
    }

    #[test]
    fn renderer_retries_only_the_same_music_document_and_stops_after_two() {
        let path = "https://soundcloud.com/forss/tracks";
        let now = Instant::now();
        let mut recovery = Recovery::default();
        assert!(!recovery.schedule(1, "https://secure.soundcloud.com/signin".into(), now));
        assert!(!recovery.schedule(
            1,
            "https://soundcloud.com/track?secret_token=anything".into(),
            now
        ));
        assert!(recovery.schedule(1, path.into(), now));
        let due = recovery.next_wake().unwrap();
        assert!(!recovery.take_retry(due, 2, Some(path)));
        for generation in 2..4 {
            assert!(recovery.schedule(
                generation,
                path.into(),
                now + Duration::from_secs(generation)
            ));
            let due = recovery.next_wake().unwrap();
            assert!(recovery.take_retry(due, generation, Some(path)));
        }
        assert!(!recovery.schedule(4, path.into(), now + Duration::from_secs(4)));
        recovery.browser_exited();
        assert!(!recovery.schedule(5, path.into(), now + Duration::from_secs(70)));
    }

    #[test]
    fn allows_site_routes_but_no_external_documents() {
        for path in [
            "/discover",
            "/you/likes",
            "/settings",
            "/forss/albums",
            "/other/track",
        ] {
            assert!(allowed_navigation(&format!("https://soundcloud.com{path}")));
        }
        assert!(allowed_navigation("https://secure.soundcloud.com/signin"));
        assert!(!navigation_allowed(
            "https://secure.soundcloud.com/signin",
            true
        ));
        assert!(!navigation_allowed("https://soundcloud.com/sign-in", true));
        assert!(navigation_allowed(
            "https://soundcloud.com/forss/tracks",
            true
        ));
        assert!(is_music_page("https://soundcloud.com/you/likes"));
        assert!(!is_music_page("https://soundcloud.com/messages"));
        assert!(!is_music_page("https://soundcloud.com/%73ettings"));
        assert!(!is_music_page("https://secure.soundcloud.com/signin"));
        assert!(!is_music_page(
            "https://soundcloud.com/forss/track/s-private"
        ));
        assert!(!is_music_page(
            "https://soundcloud.com/forss/track?access%5ftoken=placeholder"
        ));
        for url in [
            "https://soundcloud.com.example.org/",
            "http://soundcloud.com/discover",
            "https://soundcloud.com:9443/discover",
            "https://guest@soundcloud.com/discover",
            "file:///C:/Windows/win.ini",
        ] {
            assert!(!allowed_navigation(url));
        }
    }

    #[test]
    fn intercepts_only_local_host_shortcuts() {
        assert!(shortcut(VK_F5.into(), false, (false, false, false)) == Some(Shortcut::Reload));
        assert!(shortcut(VK_LEFT.into(), true, (false, false, false)) == Some(Shortcut::Back));
        assert!(shortcut(VK_RIGHT.into(), true, (false, false, false)) == Some(Shortcut::Forward));
        assert!(shortcut(VK_P.into(), false, (true, false, false)) == Some(Shortcut::Back));
        assert!(shortcut(VK_N.into(), false, (true, false, false)) == Some(Shortcut::Forward));
        assert!(shortcut(VK_R.into(), false, (true, false, false)) == Some(Shortcut::Reload));
        assert!(
            shortcut(VK_OEM_PLUS.into(), false, (true, false, false))
                == Some(Shortcut::Zoom(Zoom::In))
        );
        assert!(
            shortcut(VK_OEM_MINUS.into(), false, (true, false, false))
                == Some(Shortcut::Zoom(Zoom::Out))
        );
        assert!(
            shortcut(VK_0.into(), false, (true, false, false)) == Some(Shortcut::Zoom(Zoom::Reset))
        );
        assert!(shortcut(VK_OEM_PLUS.into(), false, (true, true, true)).is_none());
        assert!(
            shortcut(VK_F1.into(), false, (false, false, false))
                == Some(Shortcut::Panel(panel::Kind::Settings))
        );
        assert!(
            shortcut(VK_H.into(), false, (true, false, false))
                == Some(Shortcut::Panel(panel::Kind::History))
        );
        assert!(shortcut(VK_LEFT.into(), false, (false, false, false)).is_none());
        assert!(shortcut(VK_F5.into(), false, (true, false, false)).is_none());
        assert!(shortcut(VK_H.into(), true, (true, false, false)).is_none());
        assert!(shortcut(65, false, (false, false, false)).is_none());
    }
}
