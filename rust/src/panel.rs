use std::{
    cell::Cell,
    error::Error,
    fs,
    io::{self, Write},
    path::Path,
    rc::Rc,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};
use tao::{event_loop::EventLoopProxy, window::Window};
use webview2_com::{
    take_pwstr, NavigationCompletedEventHandler, NavigationStartingEventHandler,
    WebMessageReceivedEventHandler,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
};
use wry::{
    NewWindowResponse, PermissionResponse, Rect, WebContext, WebView, WebViewBuilder,
    WebViewBuilderExtWindows, WebViewExtWindows,
};

use crate::{assets, browser, site_state::SiteState, transport, HostEvent};

const DOCUMENT: &str = "about:blank";

#[derive(Clone, Default)]
pub struct Trace(Option<Rc<fs::File>>);

impl Trace {
    pub fn new(profile: &Path) -> Self {
        if !cfg!(feature = "qa") {
            return Self::default();
        }
        let file = profile.parent().and_then(|parent| {
            fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(parent.join("panel-events.log"))
                .ok()
                .map(Rc::new)
        });
        Self(file)
    }

    pub fn mark(&self, marker: &'static str) {
        if let Some(file) = &self.0 {
            let _ = writeln!(&**file, "{marker}");
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Settings,
    History,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Scope {
    pub generation: u64,
    pub session: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub enum Message {
    Ready,
    Close {
        session: u64,
    },
    Apply {
        session: u64,
        key: String,
        value: Value,
    },
    Action {
        session: u64,
        command: Action,
        #[serde(default)]
        data: Value,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    #[serde(rename = "type")]
    _kind: RequestKind,
    pub session: u64,
    pub id: u64,
    pub channel: String,
    pub args: Box<RawValue>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum RequestKind {
    Request,
}

impl Message {
    fn parse(raw: &str) -> Option<HostEvent> {
        if let Ok(request) = serde_json::from_str::<Request>(raw) {
            return Some(HostEvent::PanelRequest(request));
        }
        serde_json::from_str::<Self>(raw).ok().map(HostEvent::Panel)
    }

    pub fn session(&self) -> Option<u64> {
        match self {
            Self::Ready => None,
            Self::Close { session }
            | Self::Apply { session, .. }
            | Self::Action { session, .. } => Some(*session),
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Navigate,
    Reload,
    RefreshMarks,
}

pub struct Panel {
    webview: WebView,
    _context: WebContext,
    ready: Rc<Cell<bool>>,
    load_failed: Rc<Cell<bool>>,
    visible: Cell<Option<bool>>,
    trace: Trace,
}

impl Panel {
    pub fn create(
        window: &Window,
        bounds: Rect,
        profile: &Path,
        proxy: &EventLoopProxy<HostEvent>,
        block_images: bool,
        trace: Trace,
    ) -> Result<Self, Box<dyn Error>> {
        let parent = profile
            .parent()
            .ok_or_else(|| io::Error::other("Неверная папка панели"))?;
        if profile.exists()
            && fs::canonicalize(profile)? != parent.canonicalize()?.join("PanelWebView2")
        {
            return Err(io::Error::other("Папка панели перенаправлена в другое место").into());
        }
        let html = if block_images {
            let html = assets::panel_html().replacen("img-src https://*.sndcdn.com", "img-src", 1);
            if html == assets::panel_html() {
                trace.mark("csp-proxy-failed");
                return Err("Не удалось ограничить загрузку обложек".into());
            }
            html
        } else {
            assets::panel_html().to_owned()
        };
        let own_data = Rc::new(STANDARD.encode(html.as_bytes()));
        let mut context = WebContext::new(Some(profile.to_path_buf()));
        trace.mark("create-start");
        let builder = WebViewBuilder::new_with_web_context(&mut context)
            .with_bounds(bounds)
            .with_visible(false)
            .with_focused(false)
            .with_incognito(true)
            .with_devtools(false)
            .with_hotkeys_zoom(false)
            .with_general_autofill_enabled(false)
            .with_additional_browser_args("--no-proxy-server")
            .with_transparent(true)
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_download_started_handler(|_, _| false)
            .with_permission_handler(|_| PermissionResponse::Deny);
        #[cfg(feature = "qa")]
        let builder = builder.with_initialization_script_for_main_only(
            r#"(() => {
                const post = window.chrome?.webview?.postMessage?.bind(window.chrome.webview);
                if (!post) return;
                post('qa-panel-document');
                window.addEventListener('securitypolicyviolation', () => post('qa-panel-csp'));
                window.addEventListener('error', () => post('qa-panel-script-error'));
            })();"#,
            true,
        );
        let webview = builder
            .build_as_child(window)
            .inspect_err(|_| trace.mark("create-failed"))?;
        trace.mark("created");
        let core = webview.webview();
        if let Err(error) = crate::context_menu::install(&core) {
            trace.mark("context-menu-unavailable");
            eprintln!("Не удалось настроить контекстное меню панели: {error}");
        }
        let first = Rc::new(Cell::new(true));
        let accepted_navigation = Rc::new(Cell::new(None));
        let loading_navigation = accepted_navigation.clone();
        let load_failed = Rc::new(Cell::new(false));
        let failed = load_failed.clone();
        let ready = Rc::new(Cell::new(false));
        let document_ready = ready.clone();
        let load_events = proxy.clone();
        let events = proxy.clone();
        let navigation_data = own_data.clone();
        let nav_trace = trace.clone();
        let load_trace = trace.clone();
        let message_trace = trace.clone();
        let mut token = 0;
        // Локальный документ создаётся после подписок, поэтому ранний ready тоже виден хосту.
        unsafe {
            core.add_NavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut uri = Default::default();
                    args.Uri(&mut uri)?;
                    if own_document(&take_pwstr(uri), &navigation_data) && first.replace(false) {
                        let mut id = 0;
                        args.NavigationId(&mut id)?;
                        accepted_navigation.set(Some(id));
                        nav_trace.mark("navigation-allowed");
                    } else {
                        nav_trace.mark("navigation-blocked");
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            core.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut id = 0;
                        args.NavigationId(&mut id)?;
                        if loading_navigation.get() != Some(id) {
                            return Ok(());
                        }
                        let mut success = Default::default();
                        args.IsSuccess(&mut success)?;
                        load_trace.mark(if success.as_bool() {
                            "navigation-loaded"
                        } else {
                            "navigation-failed"
                        });
                        if !success.as_bool() {
                            failed.set(true);
                            let _ = load_events.send_event(HostEvent::PanelLoadFailed);
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            core.add_FrameNavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(|_, args| {
                    if let Some(args) = args {
                        args.SetCancel(true)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            core.add_WebMessageReceived(
                &WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut source = Default::default();
                    args.Source(&mut source)?;
                    if own_document(&take_pwstr(source), &own_data) {
                        if let Some(raw) = transport::read_web_message(&args, transport::MAX_BODY) {
                            if cfg!(feature = "qa") {
                                match raw.as_str() {
                                    "qa-panel-document" => message_trace.mark("document-start"),
                                    "qa-panel-csp" => message_trace.mark("csp-violation"),
                                    "qa-panel-script-error" => message_trace.mark("script-error"),
                                    _ => {}
                                }
                            }
                            if let Some(message) = Message::parse(&raw) {
                                if matches!(message, HostEvent::Panel(Message::Ready)) {
                                    document_ready.set(true);
                                    message_trace.mark("ready-message");
                                }
                                let _ = events.send_event(message);
                            }
                        }
                    } else {
                        message_trace.mark("message-origin-blocked");
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
        browser::install_panel_shortcuts(&webview, proxy.clone())?;
        webview
            .load_html(&html)
            .inspect_err(|_| trace.mark("load-call-failed"))?;
        trace.mark("load-requested");
        Ok(Self {
            webview,
            _context: context,
            ready,
            load_failed,
            visible: Cell::new(Some(false)),
            trace,
        })
    }

    pub fn load_failed(&self) -> bool {
        self.load_failed.get()
    }

    pub fn ready(&self) -> bool {
        self.ready.get() && !self.load_failed()
    }

    pub fn resize(&self, bounds: Rect) {
        let _ = self.webview.set_bounds(bounds);
    }

    pub fn focus(&self) {
        if self.visible.get() == Some(true) {
            let _ = self.webview.focus();
        }
    }

    pub fn open(
        &self,
        scope: Scope,
        kind: Kind,
        status: &SiteState,
        proxy_recovery: bool,
        visible: bool,
    ) -> Result<(), Box<dyn Error>> {
        self.post(&open_payload(scope, kind, status, proxy_recovery))
            .inspect_err(|_| self.trace.mark("open-message-failed"))?;
        if let Err(error) = self.visibility(visible).and_then(|_| {
            if visible {
                self.webview
                    .focus()
                    .inspect_err(|_| self.trace.mark("focus-failed"))?;
            }
            Ok(())
        }) {
            self.close(None);
            return Err(error.into());
        }
        Ok(())
    }

    pub fn visibility(&self, visible: bool) -> wry::Result<bool> {
        if self.visible.get() == Some(visible) {
            return Ok(false);
        }
        self.visible.set(None);
        self.webview.set_visible(visible).inspect_err(|_| {
            self.trace.mark(if visible {
                "show-failed"
            } else {
                "hide-failed"
            });
        })?;
        self.visible.set(Some(visible));
        if visible {
            unsafe {
                SetWindowPos(
                    self.webview.hwnd().0,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
            self.trace.mark("shown");
        }
        Ok(true)
    }

    pub fn state(&self, status: &SiteState) {
        let _ = self.post(&serde_json::json!({
            "type": "state", "user": status.user, "settings": status.settings, "track": status.track,
        }));
    }

    pub fn close(&self, site: Option<&WebView>) {
        let _ = self.post(&serde_json::json!({ "type": "close" }));
        let was_visible = self.visible.get() == Some(true);
        let _ = self.visibility(false);
        if let Some(site) = site.filter(|_| was_visible) {
            let _ = site.focus();
        }
    }

    pub fn reply(&self, message: &str) {
        let _ = transport::deliver(&self.webview, message);
    }

    pub fn incognito(&self, enabled: bool) {
        let _ = self.post(&serde_json::json!({ "type": "incognito", "enabled": enabled }));
    }

    fn post(&self, message: &Value) -> Result<(), Box<dyn Error>> {
        transport::deliver(&self.webview, &serde_json::to_string(message)?)
    }
}

fn own_document(uri: &str, data: &str) -> bool {
    if uri == DOCUMENT {
        return true;
    }
    let Some((kind, payload)) = uri.split_once(',') else {
        return false;
    };
    (kind.eq_ignore_ascii_case("data:text/html;base64")
        || kind.eq_ignore_ascii_case("data:text/html;charset=utf-8;base64"))
        && payload == data
}

fn open_payload(scope: Scope, kind: Kind, status: &SiteState, proxy_recovery: bool) -> Value {
    let offline = SiteState::default();
    let status = if proxy_recovery { &offline } else { status };
    let mut payload = serde_json::json!({
        "type": "open", "session": scope.session, "kind": kind, "user": status.user,
        "profile": if kind == Kind::History { status.profile.as_ref() } else { None },
        "settings": status.settings, "track": status.track, "qa": cfg!(feature = "qa"),
    });
    if proxy_recovery {
        payload["proxyRecovery"] = Value::Bool(true);
    }
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_recovery_open_has_no_account_and_closes_with_the_same_session() {
        let scope = Scope {
            generation: 4,
            session: 8,
        };
        let signed_in = SiteState {
            user: 21,
            ..SiteState::default()
        };
        let ordinary = open_payload(scope, Kind::Settings, &signed_in, false);
        assert!(ordinary.get("proxyRecovery").is_none());
        assert_eq!(ordinary["user"], 21);
        let recovery = open_payload(scope, Kind::Settings, &signed_in, true);
        assert_eq!(recovery["proxyRecovery"], true);
        assert_eq!(recovery["session"], 8);
        assert_eq!(recovery["kind"], "settings");
        assert_eq!(recovery["user"], 0);
        assert!(recovery["profile"].is_null());
        assert!(recovery["track"].is_null());
        assert!(matches!(
            Message::parse(r#"{"type":"close","session":8}"#),
            Some(HostEvent::Panel(message @ Message::Close { .. }))
                if message.session() == Some(scope.session)
        ));
    }

    #[test]
    fn allows_only_the_single_embedded_document_source() {
        assert!(own_document("about:blank", "YWJj"));
        assert!(own_document("data:text/html;base64,YWJj", "YWJj"));
        assert!(own_document(
            "data:text/html;charset=UTF-8;base64,YWJj",
            "YWJj"
        ));
        assert!(!own_document("data:text/html;base64,ZGVm", "YWJj"));
        assert!(!own_document("https://soundcloud.com/", "YWJj"));
    }

    #[test]
    fn parses_local_requests_without_losing_raw_arguments() {
        let input = r#"{"type":"request","session":7,"id":2,"channel":"platform:get","args":[]}"#;
        let Some(HostEvent::PanelRequest(request)) = Message::parse(input) else {
            panic!("request must be parsed without buffering RawValue");
        };
        assert_eq!(request.args.get(), "[]");
        assert_eq!(request.session, 7);
        assert_eq!(request.id, 2);
        assert_eq!(request.channel, "platform:get");
    }
}
