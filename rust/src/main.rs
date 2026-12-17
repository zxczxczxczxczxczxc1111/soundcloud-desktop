#![windows_subsystem = "windows"]

mod assets;
mod browser;
mod chrome;
mod clipboard;
mod context_menu;
mod desktop_host;
#[cfg(not(feature = "qa"))]
mod migration;
mod panel;
mod panel_commands;
mod performance;
mod platform;
mod profile;
#[cfg(feature = "qa")]
mod qa;
#[cfg(feature = "qa")]
mod qa_filter;
mod site_state;
mod transport;
mod tray;
mod update;
mod visibility;
mod windowing;

use std::{
    error::Error,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use browser::{OpenAction, Shortcut};
use desktop_host::{Access, Desktop, InstallRequest, NetworkChange, PanelExit};
use profile::Config;
use tao::{
    dpi::PhysicalSize,
    event::{ElementState, Event, MouseButton, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
    keyboard::KeyCode,
    platform::run_return::EventLoopExtRunReturn,
    platform::windows::WindowExtWindows,
    window::Window,
};
use visibility::Visibility;
use windows_sys::Win32::UI::{
    Input::KeyboardAndMouse::{
        GetKeyState, VK_0, VK_ADD, VK_B, VK_ESCAPE, VK_F, VK_F1, VK_F5, VK_H, VK_LEFT, VK_MENU,
        VK_N, VK_NUMPAD0, VK_OEM_MINUS, VK_OEM_PLUS, VK_P, VK_R, VK_RIGHT, VK_SUBTRACT,
    },
    WindowsAndMessaging::{MessageBoxW, MB_ICONERROR},
};
use wry::{WebContext, WebView};

#[cfg(not(feature = "qa"))]
const TITLE: &str = "SoundCloud";
#[cfg(feature = "qa")]
const TITLE: &str = "SoundCloud · Беззвучная проверка";

enum HostEvent {
    NavigationStarted(u64),
    NavigationFinished {
        id: u64,
        success: bool,
        cancelled: bool,
    },
    NavigationBlocked,
    BrowserFailed {
        generation: u64,
        failure: browser::Failure,
        url: Option<String>,
    },
    OpenApproved(String),
    ExternalLink(String),
    SourceChanged {
        generation: u64,
        url: String,
    },
    Shortcut(Shortcut),
    CancelPanelOpening,
    PanelLoadFailed,
    HistoryChanged {
        back: bool,
        forward: bool,
    },
    Tray(tray::Action),
    StorageReply {
        generation: u64,
        message: String,
    },
    StorageFlushed {
        generation: u64,
        ticket: u64,
    },
    SiteState {
        generation: u64,
        url: String,
        sync: Option<u64>,
        state: Box<site_state::SiteState>,
    },
    PlaybackWake {
        generation: u64,
        url: String,
        signal: visibility::PlaybackSignal,
    },
    PlaybackModes {
        generation: u64,
        url: String,
        modes: site_state::PlaybackModes,
    },
    Cover {
        generation: u64,
        url: String,
        user: u64,
        track: String,
        artwork: String,
        rgba: std::sync::Arc<[u8]>,
    },
    SiteHistory {
        generation: u64,
        url: String,
    },
    Panel(panel::Message),
    PanelRequest(panel::Request),
    HistoryResult(u64, Box<panel_commands::ResultMessage>),
    RecapPending {
        user: u64,
        pending: bool,
    },
    RecapSeen(u64),
    ReloadFailed(u64),
    PanelReply {
        scope: panel::Scope,
        message: String,
    },
    IncognitoResult(Option<bool>),
    IncognitoInitial(bool),
    UpdateStatus(Option<update::Ready>),
    UpdatePause {
        final_check: bool,
        paused: bool,
    },
    System(platform::SystemEvent),
    #[cfg(feature = "qa")]
    Diagnostics {
        generation: u64,
        sequence: u64,
        raw: String,
    },
}

enum RunExit {
    Quit,
    Profile,
    UpdateRecovery,
}

fn run(mut config: Config) -> Result<RunExit, Box<dyn Error>> {
    let update_until = Instant::now() + update::STARTUP_WINDOW;
    let site_profile = profile::site_webview_path(&config.profile)?;
    windowing::isolate_taskbar(config.instance, config.installed.is_some())?;
    let mut event_loop = EventLoopBuilder::<HostEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    let generation = Arc::new(AtomicU64::new(0));
    let mut window_state = windowing::WindowState::load(
        (!cfg!(feature = "qa")).then(|| config.storage.join("WindowV1.json")),
    );
    let window = windowing::create(&event_loop, TITLE, config.instance, &window_state)?;
    let mut chrome = chrome::Chrome::attach(&window)?;
    let tray = tray::Tray::attach(&window, proxy.clone())?;
    chrome.set_navigation(&window, config.platform.navigation_controls());
    #[cfg(feature = "qa")]
    let dwm_trace = config
        .instance
        .guest()
        .then(|| config.diagnostic_path.with_file_name("dwm-events.jsonl"));
    #[cfg(not(feature = "qa"))]
    let dwm_trace = None;
    let mut desktop = Desktop::new(
        &window,
        config.panel_profile.clone(),
        proxy.clone(),
        config.instance.taskbar_mode(),
        dwm_trace,
    )?;
    let mut context = WebContext::new(Some(site_profile));
    let browser::SiteView {
        webview,
        network: network_page,
    } = browser::create(
        &window,
        &mut context,
        chrome::web_bounds(window.inner_size(), window.scale_factor()),
        &proxy,
        generation.clone(),
        &config.platform,
        config.instance,
    )?;
    let transport = transport::install(
        &webview,
        &proxy,
        generation.clone(),
        config.storage.clone(),
        window.hwnd(),
    )?;
    #[cfg(feature = "qa")]
    let mut qa = qa::Qa::new(&config.diagnostic_path)?;
    let mut zoom = windowing::ResponsiveZoom::default();
    if zoom
        .adjust(&webview, window.inner_size(), window.scale_factor())
        .is_err()
    {
        show_status(&window, desktop.english(), "Не удалось изменить масштаб");
    }
    window.set_visible(true);
    if window_state.start_maximized() {
        window.set_maximized(true);
    }
    let mut visibility = Visibility::default();
    observe_window(&mut visibility, &window, false);
    visibility.apply(&webview, Instant::now());
    window_state.observe(&window);
    desktop.window_shown();
    window.request_redraw();
    webview.load_url(&config.start_url)?;
    let mut launch_track = config.play_path.take().map(|path| (path, Instant::now()));
    let mut migration_notice = config
        .platform
        .migration_status()
        .and_then(|status| match status {
            "activated" => Some("История перенесена. Войди в тот же аккаунт SoundCloud"),
            "added" => Some("Старая библиотека добавлена в F1 → Аккаунт"),
            "busy" => Some("Для переноса закрой старый клиент и перезапусти этот"),
            "failed" | "damaged" => {
                Some("Пока не удалось перенести библиотеку. Подробнее в F1 → Аккаунт")
            }
            _ => None,
        });
    transport.notify(0, "desktop:get", &[] as &[serde_json::Value; 0]);
    if let Some(link) = config.short_link.take() {
        resolve_external_link(link, config.platform.proxy(), proxy.clone());
    }

    let mut closing: Option<Closing> = None;
    let mut profile_change: Option<NetworkChange> = None;
    let mut manual_update: Option<(InstallRequest, String)> = None;
    let mut startup_update = (config.installed.is_some() && !config.skip_update_at_start)
        .then(|| StartupUpdate::new(update_until));
    let mut update_exit = None;
    let mut incognito_status: Option<(Instant, &str)> = None;
    let mut recovery = browser::Recovery::default();
    let mut exit = RunExit::Quit;
    event_loop.run_return(|event, _, flow| {
        let current = generation.load(Ordering::Acquire);
        let mut access = Access {
            window: &window,
            site: &webview,
            transport: &transport,
            platform: &mut config.platform,
            generation: current,
            music_loaded: network_page.get().music_loaded(current),
            proxy_recovery: !cfg!(feature = "qa") && network_page.get().can_repair_proxy(current),
        };
        let now = Instant::now();
        if let Some(deadline) = update_exit {
            *flow = if now >= deadline { ControlFlow::Exit } else { ControlFlow::WaitUntil(deadline) };
            return;
        }
        visibility.generation(current);
        let mut check_window = false;
        if let Some((_, label)) = incognito_status.filter(|(deadline, _)| now >= *deadline) {
            incognito_status = None;
            if window.title().strip_prefix(TITLE).and_then(|tail| tail.strip_prefix(" · ")) == Some(label) {
                window.set_title(TITLE);
                window.request_redraw();
            }
        }
        let acknowledged = closing.is_some_and(|state| {
            now < state.deadline
                && matches!(&event, Event::UserEvent(HostEvent::StorageFlushed { generation, ticket })
                    if state.accepts(*generation, current, *ticket) && browser::on_music_host(&webview))
        });
        if let Some(state) = closing.filter(|state| acknowledged || now >= state.deadline) {
            transport.cancel_flush(state.ticket);
            if let Some(change) = profile_change.take() {
                let result = if acknowledged {
                    let reply = access.platform.request(change.channel, &change.args);
                    if reply.as_ref().is_ok_and(|reply| reply.restart) {
                        exit = RunExit::Profile;
                    }
                    reply.map(|reply| reply.value).map_err(|error| error.code())
                } else {
                    Err("save-before-restart-failed")
                };
                let failed = result.is_err();
                desktop.reply(change.scope, &transport::panel_reply(change.id, result));
                if matches!(exit, RunExit::Quit) {
                    closing = None;
                    window.set_visible(true);
                    check_window = true;
                    desktop.window_shown();
                    desktop.restore_playback(&access);
                    let _ = browser::control(&webview, browser::Control::Sync, &serde_json::Value::Null);
                    if failed {
                        show_status(&window, desktop.english(), if acknowledged { "Не удалось применить настройку" } else { "Не удалось сохранить сессию" });
                    } else {
                        window.request_redraw();
                    }
                }
            } else if let Some((request, route)) = manual_update.take() {
                let accepted = acknowledged && webview.url().is_ok_and(|url| url == route)
                    && config.installed.as_ref().is_some_and(|installed| {
                        if !installed.pending(&config.storage) || window_state.save().is_err()
                            || !transport.finish_worker()
                        {
                            return false;
                        }
                        transport::apply_update(installed, &config.storage, update::Mode::Manual, desktop.update_appearance(current),
                            Instant::now() + Duration::from_secs(8)).is_ok_and(|helper| { helper.commit(); true })
                    });
                let reply = if accepted { Ok(serde_json::json!({"accepted":true})) }
                    else { Err("update-install-failed") };
                desktop.reply(request.scope, &transport::panel_reply(request.id, reply));
                if accepted {
                    // Дать панели принять ответ после подтверждённого запуска помощника.
                    let deadline = Instant::now() + Duration::from_millis(120);
                    update_exit = Some(deadline);
                    *flow = ControlFlow::WaitUntil(deadline);
                    return;
                }
                closing = None;
                if !restore_after_update(&desktop, &access) {
                    exit = RunExit::UpdateRecovery;
                    *flow = ControlFlow::Exit;
                    return;
                }
                check_window = true;
            } else if acknowledged {
                if let Some(installed) = config.installed.as_ref().filter(|installed| installed.pending(&config.storage)) {
                    if window_state.save().is_ok() && transport.finish_worker() {
                        if let Ok(helper) = transport::apply_update(installed, &config.storage, update::Mode::Quit, desktop.update_appearance(current),
                            Instant::now() + Duration::from_secs(8)) {
                            helper.commit();
                        }
                    }
                }
            }
            if closing.is_some() {
                *flow = ControlFlow::Exit;
                return;
            }
        }
        if let (Some(startup), Some(installed)) = (startup_update.as_mut(), config.installed.as_ref()) {
            let context = UpdateContext { installed, storage: &config.storage, desktop: &desktop, access: &access, proxy: &proxy };
            let decision = startup.step(&event, &context, closing.is_some());
            match decision {
                UpdateDecision::Continue => {}
                UpdateDecision::Stop => {
                    startup.cancel(&transport);
                    let stopped = startup.worker_stopped;
                    startup_update = None;
                    if stopped && !restore_after_update(&desktop, &access) {
                        exit = RunExit::UpdateRecovery;
                        *flow = ControlFlow::Exit;
                        return;
                    }
                    check_window |= stopped;
                }
                UpdateDecision::Prepare => {
                    desktop.clear_playback(&access);
                    let prepared = if window_state.save().is_ok() {
                        startup.worker_stopped = true;
                        transport.finish_worker().then(|| {
                            transport::apply_update(installed, &config.storage, update::Mode::Restart, desktop.update_appearance(current), update_until)
                                .ok()
                        }).flatten()
                    } else {
                        None
                    };
                    if let Some(helper) = prepared.filter(|_| {
                        Instant::now() < update_until && update::paused(&webview)
                            && startup.begin_probe(&context, true)
                    }) {
                        startup.prepared = Some(helper);
                        startup.phase = StartupPhase::BeforeLaunch(Instant::now() + Duration::from_secs(1));
                    } else {
                        startup_update = None;
                        if !restore_after_update(&desktop, &access) {
                            exit = RunExit::UpdateRecovery;
                            *flow = ControlFlow::Exit;
                            return;
                        }
                        check_window = true;
                        show_status(&window, desktop.english(), "Обновление отложено");
                        incognito_status = Some((
                            Instant::now() + Duration::from_secs(5),
                            status_text(desktop.english(), "Обновление отложено"),
                        ));
                    }
                }
                UpdateDecision::Launch => {
                    if let Some(helper) = startup.prepared.take()
                    {
                        helper.commit();
                        *flow = ControlFlow::Exit;
                        return;
                    }
                }
            }
        }
        match event {
            Event::WindowEvent {
                window_id, event, ..
            } if window_id == window.id() => match event {
                WindowEvent::CloseRequested => {
                    close_window(&mut desktop, &access, &mut closing, &mut visibility);
                    check_window = true;
                }
                WindowEvent::Destroyed => {
                    *flow = ControlFlow::Exit;
                    return;
                }
                WindowEvent::Resized(size) => {
                    check_window = true;
                    if window.is_minimized() {
                        if closing.is_none() && access.platform.close_to_tray() {
                            desktop.close(None);
                            window.set_visible(false);
                        }
                    } else if size.width != 0 && size.height != 0 {
                        resize_site(&window, &webview, &mut zoom, size, window.scale_factor(), desktop.english());
                        desktop.resize(chrome::web_bounds(size, window.scale_factor()));
                        window_state.observe(&window);
                    }
                }
                WindowEvent::Moved(_) => window_state.observe(&window),
                WindowEvent::ScaleFactorChanged {
                    scale_factor,
                    new_inner_size,
                    ..
                } => {
                    check_window = true;
                    if !window.is_minimized() && new_inner_size.width != 0 && new_inner_size.height != 0 {
                        resize_site(&window, &webview, &mut zoom, *new_inner_size, scale_factor, desktop.english());
                        desktop.resize(chrome::web_bounds(*new_inner_size, scale_factor));
                        window_state.observe(&window);
                    }
                }
                WindowEvent::CursorMoved { position, .. } => chrome.moved(&window, position),
                WindowEvent::CursorLeft { .. } => chrome.left(&window),
                WindowEvent::Focused(false) => chrome.unfocused(&window),
                WindowEvent::Focused(true) if closing.is_none() => desktop.focus_panel(),
                WindowEvent::MouseInput {
                    state,
                    button: MouseButton::Left,
                    ..
                } => match chrome.mouse(&window, state) {
                    Some(chrome::Button::Minimize) => {
                        if access.platform.close_to_tray() {
                            desktop.close(None);
                            window.set_visible(false);
                        } else {
                            window.set_minimized(true);
                        }
                        check_window = true;
                    }
                    Some(chrome::Button::Maximize) => window.set_maximized(!window.is_maximized()),
                    Some(chrome::Button::Close) => {
                        close_window(&mut desktop, &access, &mut closing, &mut visibility);
                        check_window = true;
                    }
                    Some(button) if closing.is_none() => {
                        let action = match button {
                            chrome::Button::Back => Shortcut::Back,
                            chrome::Button::Forward => Shortcut::Forward,
                            chrome::Button::Reload if chrome.loading() => Shortcut::Stop,
                            chrome::Button::Reload => Shortcut::Reload,
                            chrome::Button::Queue => Shortcut::Open(OpenAction::Queue),
                            chrome::Button::History => Shortcut::Panel(panel::Kind::History),
                            chrome::Button::Settings => Shortcut::Panel(panel::Kind::Settings),
                            _ => unreachable!("Window actions are handled above"),
                        };
                        perform_shortcut(&mut desktop, &access, action);
                    }
                    _ => {}
                },
                WindowEvent::KeyboardInput { event, .. }
                    if event.state == ElementState::Pressed
                        && !event.repeat
                        && closing.is_none() =>
                {
                    if let Some(shortcut) = window_shortcut(event.physical_key) {
                        perform_shortcut(&mut desktop, &access, shortcut);
                    }
                }
                _ => {}
            },
            Event::RedrawRequested(id) if id == window.id() => chrome.paint(&window),
            Event::UserEvent(event) => match event {
                HostEvent::NavigationStarted(id) if id == generation.load(Ordering::Relaxed) => {
                    recovery.cancel();
                    chrome.set_loading(&window, true);
                    desktop.navigation_started(&webview, &transport);
                    window.set_title(TITLE);
                    window.request_redraw();
                    #[cfg(feature = "qa")]
                    qa.navigate(None);
                }
                HostEvent::NavigationFinished {
                    id,
                    success,
                    cancelled,
                } if id == generation.load(Ordering::Relaxed) => {
                    chrome.set_loading(&window, false);
                    if success {
                        browser::report_window_hidden(&webview, visibility.window_hidden());
                        window.set_title(TITLE);
                        window.request_redraw();
                        if let Some(label) = migration_notice.take() {
                            let label = status_text(desktop.english(), label);
                            show_status(&window,false,label);
                            incognito_status=Some((Instant::now()+Duration::from_secs(12),label));
                        }
                        let _ = browser::control(
                            &webview,
                            browser::Control::Sync,
                            &serde_json::Value::Null,
                        );
                    } else if !cancelled {
                        let status = if access.proxy_recovery {
                            "Страница не загрузилась. Настройки прокси: F1"
                        } else {
                            "Страница не загрузилась"
                        };
                        show_status(&window, desktop.english(), status);
                    }
                    #[cfg(feature = "qa")]
                    qa.navigate(success.then_some(id));
                }
                HostEvent::NavigationBlocked => {
                    show_status(&window, desktop.english(), "Внешняя ссылка заблокирована")
                }
                HostEvent::BrowserFailed { generation: source, failure, url } if closing.is_none() && source == current => {
                    match failure {
                        browser::Failure::Renderer => {
                            visibility.clear_playback();
                            chrome.set_loading(&window, false);
                            desktop.navigation_started(&webview, &transport);
                            let retry = url.is_some_and(|url| recovery.schedule(source, url, Instant::now()));
                            show_status(&window, desktop.english(), if retry { "Восстанавливаю страницу" } else { "Страница закрылась. Обнови её вручную" });
                        }
                        browser::Failure::Browser => {
                            visibility.clear_playback();
                            recovery.browser_exited();
                            chrome.set_loading(&window, false);
                            desktop.navigation_started(&webview, &transport);
                            show_status(&window, desktop.english(), "Браузер завершился. Открой клиент заново");
                        }
                        browser::Failure::Unresponsive => show_status(&window, desktop.english(), "Страница не отвечает"),
                    }
                }
                HostEvent::OpenApproved(url) if closing.is_none() => {
                    if webview.load_url(&url).is_err() {
                        show_status(&window, desktop.english(), "Страница не загрузилась");
                    }
                }
                HostEvent::ExternalLink(url) if closing.is_none() => {
                    launch_track = None;
                    if let Some(approved) = platform::music_link(&url) {
                        if let Some(path) = profile::protocol_path(&url) {
                            if browser::on_music_host(&webview) && desktop.signed_in(current) {
                                let _ = browser::control(&webview, browser::Control::ExternalTrack, &serde_json::Value::String(path));
                                return;
                            }
                            launch_track = Some((path, Instant::now()));
                        }
                        if webview.load_url(approved.as_str()).is_err() {
                            show_status(&window, desktop.english(), "Ссылка не открылась");
                        }
                    } else if platform::is_short_link(&url) {
                        resolve_external_link(url, access.platform.proxy(), proxy.clone());
                    }
                }
                HostEvent::SourceChanged {
                    generation: source,
                    url,
                } if source == current => {
                    let sync = desktop.source_changed(&webview, &transport, &url);
                    if browser::is_music_page(&url)
                        && webview.url().is_ok_and(|current| current == url)
                    {
                        // Разрешённый SPA-маршрут может вернуться после показа окна на странице входа.
                        browser::report_window_hidden(&webview, visibility.window_hidden());
                        if sync {
                            let _ = browser::control(
                                &webview,
                                browser::Control::Sync,
                                &serde_json::Value::Null,
                            );
                        }
                    }
                }
                HostEvent::Shortcut(action) if closing.is_none() => {
                    perform_shortcut(&mut desktop, &access, action)
                }
                HostEvent::CancelPanelOpening if closing.is_none() => {
                    desktop.cancel_opening(&webview);
                }
                HostEvent::PanelLoadFailed if closing.is_none() => {
                    if desktop.panel_load_failed(&webview) {
                        show_status(&window, desktop.english(), "Не удалось открыть панель");
                    }
                }
                HostEvent::HistoryChanged { back, forward } => {
                    chrome.history(&window, back, forward)
                }
                HostEvent::Tray(tray::Action::Show) if closing.is_none() => {
                    reveal(&desktop, &access, &mut visibility);
                }
                HostEvent::Tray(tray::Action::Settings) if closing.is_none() => {
                    reveal(&desktop, &access, &mut visibility);
                    if desktop.open(&access, panel::Kind::Settings, false).is_err() {
                        show_status(&window, desktop.english(), "Не удалось открыть настройки");
                    }
                }
                HostEvent::Tray(tray::Action::Incognito) if closing.is_none() => {
                    perform_shortcut(&mut desktop, &access, Shortcut::Incognito);
                }
                HostEvent::Tray(tray::Action::Hide) => {
                    desktop.close(None);
                    window.set_visible(false);
                    check_window = true;
                }
                HostEvent::Tray(tray::Action::Exit) => {
                    request_exit(&desktop, &access, &mut closing, &mut visibility);
                }
                HostEvent::Tray(tray::Action::Playback(action)) if closing.is_none() => {
                    perform_shortcut(&mut desktop, &access, Shortcut::Open(action));
                }
                HostEvent::StorageReply {
                    generation: source,
                    message,
                } => {
                    if source == generation.load(Ordering::Acquire)
                        && browser::on_music_host(&webview)
                    {
                        let _ = transport::deliver(&webview, &message);
                    }
                    transport.acknowledge(message.len());
                }
                HostEvent::SiteState {
                    generation: source,
                    url,
                    sync,
                    state,
                } if closing.is_none()
                    && source == current
                    && webview.url().is_ok_and(|current| current == url) =>
                {
                    visibility.observe(state.track.as_ref(), now);
                    if state.user != 0 {
                        if let Some((path, started)) = launch_track.take() {
                            if started.elapsed() < Duration::from_secs(30) && webview.url().is_ok_and(|u| url::Url::parse(&u).is_ok_and(|p| p.path().eq_ignore_ascii_case(&path))) {
                                let _ = browser::control(&webview, browser::Control::ExternalTrack, &serde_json::Value::String(path));
                            }
                        }
                    }
                    if !access.proxy_recovery && access.music_loaded {
                        transport.backup_site_settings(&state.settings);
                    }
                    network_page.update(browser::NetworkPage::session_seen);
                    access.proxy_recovery = false;
                    desktop.update_site(&access, &tray, url, sync, *state);
                }
                HostEvent::PlaybackModes { generation: source, url, modes }
                    if closing.is_none()
                        && source == current
                        && webview.url().is_ok_and(|current| current == url) =>
                {
                    desktop.playback_modes(&access, &url, modes);
                }
                HostEvent::PlaybackWake { generation: source, url, signal }
                    if closing.is_none()
                        && source == current
                        && webview.url().is_ok_and(|current| current == url) =>
                {
                    visibility.signal(signal, now);
                }
                HostEvent::Cover {
                    generation,
                    url,
                    user,
                    track,
                    artwork,
                    rgba,
                } if closing.is_none()
                    && generation == current
                    && webview.url().is_ok_and(|current| current == url) =>
                {
                    desktop.cover(user, &track, &artwork, rgba);
                }
                HostEvent::SiteHistory {
                    generation: source,
                    url,
                } if closing.is_none()
                    && source == current
                    && webview.url().is_ok_and(|current| current == url) =>
                {
                    if desktop.open(&access, panel::Kind::History, false).is_err() {
                        show_status(&window, desktop.english(), "Не удалось открыть историю");
                    }
                }
                HostEvent::HistoryResult(source, reply) if closing.is_none() && source == current && browser::on_music_host(&webview) => {
                    desktop.history_result(current,*reply);
                }
                HostEvent::ReloadFailed(source) if closing.is_none() && source == current => {
                    show_status(&window, desktop.english(), "Не удалось сохранить позицию. Обновление отменено");
                }
                HostEvent::Panel(message) if closing.is_none() => {
                    if desktop.handle(&access, message).is_err() {
                        show_status(&window, desktop.english(), "Команда панели не выполнена");
                    }
                }
                HostEvent::PanelRequest(request) if closing.is_none() => {
                    match desktop.panel_request(&mut access, request) {
                        Some(PanelExit::Network(change)) => {
                            profile_change = Some(change);
                            request_exit(&desktop, &access, &mut closing, &mut visibility);
                        }
                        Some(PanelExit::ProxyRestart) => {
                            exit = RunExit::Profile;
                            *flow = ControlFlow::Exit;
                            return;
                        }
                        Some(PanelExit::Update(request)) => {
                            if let Some(route) = webview.url().ok().filter(|route| browser::is_music_page(route))
                                .filter(|_| config.installed.as_ref().is_some_and(|i| i.pending(&config.storage)))
                            {
                                manual_update = Some((request, route));
                                request_exit(&desktop, &access, &mut closing, &mut visibility);
                            } else {
                                desktop.reply(request.scope, &transport::panel_reply(request.id, Err("update-unavailable")));
                            }
                        }
                        None => chrome.set_navigation(&window, access.platform.navigation_controls()),
                    }
                }
                HostEvent::PanelReply { scope, message } => {
                    if closing.is_none()
                        && scope.generation == current
                        && browser::on_music_host(&webview)
                    {
                        desktop.reply(scope, &message);
                    }
                    transport.acknowledge(message.len());
                }
                HostEvent::RecapPending { user, pending } if closing.is_none() => desktop.recap_pending(user, pending),
                HostEvent::RecapSeen(user) if closing.is_none() => desktop.recap_seen(user),
                HostEvent::IncognitoResult(enabled) if closing.is_none() => {
                    if let Some(enabled) = enabled {
                        tray.set_incognito(enabled);
                    }
                    let label = desktop.incognito_result(&access, enabled);
                    show_status(&window, desktop.english(), label);
                    incognito_status = Some((Instant::now() + Duration::from_secs(3), label));
                }
                HostEvent::IncognitoInitial(enabled) if closing.is_none() => tray.init_incognito(enabled),
                HostEvent::System(platform::SystemEvent::VisibilityChanged) => check_window = true,
                HostEvent::System(event) if closing.is_none() => {
                    let _ = desktop.system(&access, event);
                }
                #[cfg(feature = "qa")]
                HostEvent::Diagnostics {
                    generation: source,
                    sequence,
                    raw,
                } if closing.is_none()
                    && source == generation.load(Ordering::Relaxed)
                    && browser::on_music_host(&webview) =>
                {
                    qa.accept(source, sequence, &raw).unwrap_or_else(|_| {
                        show_status(&window, desktop.english(), "Не удалось записать диагностику")
                    });
                }
                _ => {}
            },
            #[cfg(feature = "qa")]
            Event::MainEventsCleared if closing.is_none() => {
                qa.poll(&webview, &proxy, Instant::now())
            }
            _ => {}
        }
        if closing.is_none() && desktop.advance(&access).is_err() {
            show_status(&window, desktop.english(), "Не удалось открыть панель");
        }
        if closing.is_none() && recovery.next_wake().is_some_and(|due| Instant::now() >= due) {
            let url = webview.url().ok();
            if recovery.take_retry(Instant::now(), generation.load(Ordering::Acquire), url.as_deref())
                && webview.reload().is_err()
            {
                show_status(&window, desktop.english(), "Не удалось восстановить страницу");
            }
        }
        if closing.is_none() {
            desktop.recap_tick(&access);
            chrome.set_recap(&window, desktop.recap_visible(current));
            chrome.set_english(&window, desktop.english());
        }
        if check_window {
            sync_window_views(&mut visibility, &desktop, &access, closing.is_some());
        } else {
            visibility.apply(&webview, Instant::now());
        }
        let next = closing
            .map(|state| state.deadline)
            .or_else(|| desktop.next_wake().into_iter()
                .chain(incognito_status.map(|(deadline, _)| deadline))
                .chain(recovery.next_wake())
                .chain(startup_update.as_ref().map(StartupUpdate::next_wake))
                .chain(desktop.recap_wake()).min())
            .into_iter().chain(visibility.next_wake()).min();
        #[cfg(feature = "qa")]
        let next = if closing.is_some() {
            next
        } else {
            next.into_iter().chain(qa.next_wake()).min()
        };
        *flow = next.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
    });
    let _ = window_state.save();
    Ok(exit)
}

fn window_shortcut(key: KeyCode) -> Option<Shortcut> {
    let code = match key {
        KeyCode::F1 => VK_F1,
        KeyCode::Escape => VK_ESCAPE,
        KeyCode::F5 => VK_F5,
        KeyCode::Equal => VK_OEM_PLUS,
        KeyCode::Minus => VK_OEM_MINUS,
        KeyCode::Digit0 => VK_0,
        KeyCode::NumpadAdd => VK_ADD,
        KeyCode::NumpadSubtract => VK_SUBTRACT,
        KeyCode::Numpad0 => VK_NUMPAD0,
        KeyCode::ArrowLeft => VK_LEFT,
        KeyCode::ArrowRight => VK_RIGHT,
        KeyCode::KeyB => VK_B,
        KeyCode::KeyF => VK_F,
        KeyCode::KeyH => VK_H,
        KeyCode::KeyN => VK_N,
        KeyCode::KeyP => VK_P,
        KeyCode::KeyR => VK_R,
        _ => return None,
    };
    let alt = unsafe { GetKeyState(i32::from(VK_MENU)) < 0 };
    browser::shortcut(u32::from(code), alt, browser::modifiers_pressed())
}

#[derive(Clone, Copy)]
struct Closing {
    deadline: Instant,
    generation: u64,
    ticket: u64,
}

impl Closing {
    fn accepts(self, source: u64, current: u64, ticket: u64) -> bool {
        self.ticket != 0 && self.ticket == ticket && source == self.generation && source == current
    }
}

enum UpdateDecision {
    Continue,
    Stop,
    Prepare,
    Launch,
}

enum StartupPhase {
    Waiting,
    BeforePrompt(Instant),
    Saving(Closing),
    BeforeExit(Instant),
    BeforeLaunch(Instant),
}

struct StartupUpdate {
    expires: Instant,
    poll: Instant,
    ready: bool,
    route: Option<(u64, String)>,
    phase: StartupPhase,
    prepared: Option<transport::PreparedUpdate>,
    worker_stopped: bool,
}

struct UpdateContext<'a, 'b> {
    installed: &'a update::Installed,
    storage: &'a std::path::Path,
    desktop: &'a Desktop,
    access: &'a Access<'b>,
    proxy: &'a tao::event_loop::EventLoopProxy<HostEvent>,
}

impl StartupUpdate {
    fn new(expires: Instant) -> Self {
        Self {
            expires,
            poll: Instant::now(),
            ready: false,
            route: None,
            phase: StartupPhase::Waiting,
            prepared: None,
            worker_stopped: false,
        }
    }

    fn next_wake(&self) -> Instant {
        let next = match self.phase {
            StartupPhase::Waiting => self.poll,
            StartupPhase::BeforePrompt(when)
            | StartupPhase::BeforeExit(when)
            | StartupPhase::BeforeLaunch(when) => when,
            StartupPhase::Saving(flush) => flush.deadline,
        };
        next.min(self.expires)
    }

    fn cancel(&self, transport: &transport::Transport) {
        if let StartupPhase::Saving(flush) = self.phase {
            transport.cancel_flush(flush.ticket);
        }
    }

    fn begin_probe(&self, context: &UpdateContext<'_, '_>, final_check: bool) -> bool {
        let Some((_, route)) = self.route.as_ref() else {
            return false;
        };
        let proxy = context.proxy.clone();
        update::probe(context.access.site, route, move |paused| {
            let _ = proxy.send_event(HostEvent::UpdatePause {
                final_check,
                paused,
            });
        })
    }

    fn step(
        &mut self,
        event: &Event<'_, HostEvent>,
        context: &UpdateContext<'_, '_>,
        closing: bool,
    ) -> UpdateDecision {
        use UpdateDecision::{Continue, Launch, Prepare, Stop};
        let now = Instant::now();
        let access = context.access;
        if closing || now >= self.expires || interrupts_startup_update(event) {
            return Stop;
        }
        let route = access.site.url().ok();
        if let Some((source, expected)) = self.route.as_ref() {
            if access.generation != *source
                || route.as_ref() != Some(expected)
                || !context.desktop.paused_for_update(*source)
            {
                return Stop;
            }
        }
        let visible = || access.window.is_visible() && !access.window.is_minimized();
        let idle = || visible() && update::paused(access.site);
        match self.phase {
            StartupPhase::Waiting => {
                if let Event::UserEvent(HostEvent::UpdateStatus(status)) = event {
                    self.ready = status.as_ref().is_some_and(|status| {
                        status.auto_restart && context.installed.accepts(status)
                    });
                }
                if now >= self.poll {
                    self.poll = now + Duration::from_secs(1);
                    if !self.ready && context.installed.pending(context.storage) {
                        access.transport.notify(0, "desktop:updates", &["get"]);
                    }
                }
                if self.expires - now <= update::PROMPT_TIME + Duration::from_secs(2) {
                    return Stop;
                }
                if self.ready
                    && access.window.is_focused()
                    && idle()
                    && context.desktop.paused_for_update(access.generation)
                {
                    if let Some(route) = route.filter(|route| browser::is_music_page(route)) {
                        self.route = Some((access.generation, route));
                        if !self.begin_probe(context, false) {
                            return Stop;
                        }
                        self.phase = StartupPhase::BeforePrompt(now + Duration::from_secs(1));
                    }
                }
            }
            StartupPhase::BeforePrompt(until) => {
                if now >= until {
                    return Stop;
                }
                if let Event::UserEvent(HostEvent::UpdatePause {
                    final_check: false,
                    paused,
                }) = event
                {
                    if !paused
                        || !idle()
                        || !access.window.is_focused()
                        || self.expires - now <= update::PROMPT_TIME + Duration::from_secs(1)
                        || !update::prompt(
                            access.window.hwnd(),
                            context.desktop.english(),
                            self.expires,
                        )
                    {
                        return Stop;
                    }
                    if Instant::now() >= self.expires || !idle() {
                        return Stop;
                    }
                    self.phase = StartupPhase::Saving(flush_page(access));
                }
            }
            StartupPhase::Saving(flush) => {
                if now >= flush.deadline {
                    return Stop;
                }
                if matches!(event, Event::UserEvent(HostEvent::StorageFlushed { generation, ticket })
                    if flush.accepts(*generation, access.generation, *ticket))
                {
                    if !idle() || !self.begin_probe(context, true) {
                        return Stop;
                    }
                    self.phase = StartupPhase::BeforeExit(now + Duration::from_secs(1));
                }
            }
            StartupPhase::BeforeExit(until) | StartupPhase::BeforeLaunch(until) => {
                if now >= until {
                    return Stop;
                }
                if let Event::UserEvent(HostEvent::UpdatePause {
                    final_check: true,
                    paused,
                }) = event
                {
                    return if *paused
                        && idle()
                        && access.window.is_focused()
                        && context.installed.pending(context.storage)
                    {
                        if self.prepared.is_some() {
                            Launch
                        } else {
                            Prepare
                        }
                    } else {
                        Stop
                    };
                }
            }
        }
        Continue
    }
}

fn interrupts_startup_update(event: &Event<'_, HostEvent>) -> bool {
    matches!(
        event,
        Event::UserEvent(
            HostEvent::ExternalLink(_)
                | HostEvent::OpenApproved(_)
                | HostEvent::Shortcut(_)
                | HostEvent::NavigationBlocked
                | HostEvent::BrowserFailed { .. }
                | HostEvent::Tray(_)
                | HostEvent::SiteHistory { .. }
                | HostEvent::PanelRequest(_)
                | HostEvent::System(
                    platform::SystemEvent::Taskbar(_)
                        | platform::SystemEvent::Activity { locked: true, .. }
                        | platform::SystemEvent::Suspend
                        | platform::SystemEvent::PreShutdown
                )
        ) | Event::WindowEvent {
            event: WindowEvent::CloseRequested
                | WindowEvent::Destroyed
                | WindowEvent::KeyboardInput { .. }
                | WindowEvent::MouseInput { .. },
            ..
        }
    ) || matches!(event, Event::UserEvent(HostEvent::SiteState { state, .. })
        if state.track.as_ref().is_some_and(|track| track.is_playing))
}

fn observe_window(visibility: &mut Visibility, window: &Window, closing: bool) {
    visibility.window(window.is_visible(), window.is_minimized(), closing);
}

fn sync_window_views(
    visibility: &mut Visibility,
    desktop: &Desktop,
    access: &Access<'_>,
    closing: bool,
) {
    let visible = access.window.is_visible();
    let minimized = access.window.is_minimized();
    if visibility.window(visible, minimized, closing) {
        browser::report_window_hidden(access.site, visibility.window_hidden());
    }
    visibility.apply(access.site, Instant::now());
    desktop.window_visibility(access.window, visible && !minimized && !closing);
}

fn close_window(
    desktop: &mut Desktop,
    access: &Access<'_>,
    closing: &mut Option<Closing>,
    visibility: &mut Visibility,
) {
    if closing.is_none() && access.platform.close_to_tray() {
        desktop.close(None);
        access.window.set_visible(false);
    } else {
        request_exit(desktop, access, closing, visibility);
    }
}

fn reveal(desktop: &Desktop, access: &Access<'_>, visibility: &mut Visibility) {
    access.window.set_visible(true);
    access.window.set_minimized(false);
    sync_window_views(visibility, desktop, access, false);
    access.window.set_focus();
    desktop.window_shown();
    desktop.focus_top(access.site);
}

fn request_exit(
    desktop: &Desktop,
    access: &Access<'_>,
    closing: &mut Option<Closing>,
    visibility: &mut Visibility,
) {
    if closing.is_some() {
        return;
    }
    access.window.set_visible(false);
    sync_window_views(visibility, desktop, access, true);
    desktop.clear_playback(access);
    *closing = Some(flush_page(access));
}

fn flush_page(access: &Access<'_>) -> Closing {
    let now = Instant::now();
    let mut state = Closing {
        deadline: now,
        generation: access.generation,
        ticket: 0,
    };
    if access.generation != 0
        && !transport::nonce().is_empty()
        && browser::on_music_host(access.site)
    {
        state.ticket = access.transport.expect_flush(access.generation);
        if browser::flush(access.site, state.ticket).is_ok() {
            state.deadline = now + Duration::from_secs(5);
        }
    }
    state
}

fn restore_after_update(desktop: &Desktop, access: &Access<'_>) -> bool {
    if !access.transport.recover_worker() {
        return false;
    }
    access.window.set_visible(true);
    desktop.window_shown();
    desktop.restore_playback(access);
    let _ = browser::control(
        access.site,
        browser::Control::Sync,
        &serde_json::Value::Null,
    );
    true
}

fn show_status(window: &Window, english: bool, status: &str) {
    let status = status_text(english, status);
    window.set_title(&format!("{TITLE} · {status}"));
    window.request_redraw();
}

fn status_text(english: bool, status: &str) -> &str {
    if !english {
        return status;
    }
    match status {
        "Обновление отложено" => "Update postponed",
        "История перенесена. Войди в тот же аккаунт SoundCloud" => {
            "History imported. Sign in with the same SoundCloud account"
        }
        "Старая библиотека добавлена в F1 → Аккаунт" => {
            "Previous library added under F1 → Account"
        }
        "Для переноса закрой старый клиент и перезапусти этот" => {
            "Close the previous client and restart this one to import your library"
        }
        "Пока не удалось перенести библиотеку. Подробнее в F1 → Аккаунт" => {
            "Library import failed. See F1 → Account"
        }
        "Не удалось изменить размер страницы" => {
            "Could not resize the page"
        }
        "Не удалось изменить масштаб" => "Could not change zoom",
        "Не удалось применить настройку" => {
            "Could not apply the setting"
        }
        "Не удалось сохранить сессию" => "Could not save the session",
        "Страница не загрузилась" => "The page did not load",
        "Страница не загрузилась. Настройки прокси: F1" => {
            "Page unavailable. Proxy settings: F1"
        }
        "Внешняя ссылка заблокирована" => "External link blocked",
        "Восстанавливаю страницу" => "Restoring the page",
        "Страница закрылась. Обнови её вручную" => {
            "The page closed. Reload it to continue"
        }
        "Браузер завершился. Открой клиент заново" => {
            "The browser stopped. Reopen the app"
        }
        "Страница не отвечает" => "The page is not responding",
        "Ссылка не открылась" => "Could not open the link",
        "Не удалось открыть настройки" => "Could not open settings",
        "Не удалось открыть историю" => "Could not open listening history",
        "Не удалось сохранить позицию. Обновление отменено" => {
            "Could not save playback position. Reload cancelled"
        }
        "Команда панели не выполнена" => {
            "Could not complete the panel action"
        }
        "Не удалось записать диагностику" => {
            "Could not write diagnostics"
        }
        "Не удалось открыть панель" => "Could not open the panel",
        "Не удалось восстановить страницу" => {
            "Could not restore the page"
        }
        "Команда браузера не выполнена" => {
            "Could not complete the browser action"
        }
        _ => status,
    }
}

fn resize_site(
    window: &Window,
    webview: &WebView,
    zoom: &mut windowing::ResponsiveZoom,
    size: PhysicalSize<u32>,
    scale: f64,
    english: bool,
) {
    if size.width == 0 || size.height == 0 {
        return;
    }
    if webview.set_bounds(chrome::web_bounds(size, scale)).is_err() {
        show_status(window, english, "Не удалось изменить размер страницы");
    } else if zoom.adjust(webview, size, scale).is_err() {
        show_status(window, english, "Не удалось изменить масштаб");
    } else {
        window.request_redraw();
    }
}

fn perform_shortcut(desktop: &mut Desktop, access: &Access<'_>, action: Shortcut) {
    let action_result = if let Shortcut::Zoom(zoom) = action {
        windowing::change_zoom(access.site, access.window, zoom)
    } else {
        desktop.shortcut(access, action)
    };
    if action_result.is_err() {
        let status = if action == Shortcut::Incognito {
            desktop.incognito_result(access, None)
        } else {
            "Команда браузера не выполнена"
        };
        show_status(access.window, desktop.english(), status);
    }
}

fn resolve_external_link(
    link: String,
    settings: platform::ProxySettings,
    proxy: tao::event_loop::EventLoopProxy<HostEvent>,
) {
    if cfg!(feature = "qa") {
        return;
    }
    let _ = std::thread::Builder::new()
        .name("sc-link".into())
        .spawn(move || {
            if let Some(url) = platform::resolve_short_link(&link, &settings) {
                let _ = proxy.send_event(HostEvent::ExternalLink(url.to_string()));
            }
        });
}

fn main() {
    let result = Config::from_args().and_then(|(instance, config)| match config {
        Some(config) => {
            let outcome = run(config)?;
            if !matches!(outcome, RunExit::Quit) {
                let exe = std::env::current_exe()?.canonicalize()?;
                let mut command = std::process::Command::new(exe);
                if matches!(outcome, RunExit::UpdateRecovery) {
                    command.arg("--updated");
                    announce_recovery();
                }
                command.spawn()?;
            }
            Ok(())
        }
        None => {
            let link = profile::existing_link();
            if tray::request_existing(instance, link.as_deref()) {
                Ok(())
            } else {
                Err("Профиль занят другим экземпляром SoundCloud.".into())
            }
        }
    });
    if let Err(error) = result {
        let text = error
            .to_string()
            .encode_utf16()
            .chain([0])
            .collect::<Vec<_>>();
        let title = TITLE.encode_utf16().chain([0]).collect::<Vec<_>>();
        unsafe {
            MessageBoxW(
                std::ptr::null_mut(),
                text.as_ptr(),
                title.as_ptr(),
                MB_ICONERROR,
            )
        };
        std::process::exit(1);
    }
}

fn announce_recovery() {
    use windows_sys::core::w;
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            w!("Обновление не установлено. SoundCloud откроется заново."),
            w!("SoundCloud"),
            MB_ICONERROR,
        );
    }
}

#[cfg(test)]
mod closing_tests {
    use super::*;

    #[test]
    fn translates_reload_and_recovery_status_using_app_language() {
        let failed = "Не удалось сохранить позицию. Обновление отменено";
        assert_eq!(status_text(false, failed), failed);
        assert_eq!(
            status_text(true, failed),
            "Could not save playback position. Reload cancelled"
        );
        assert_eq!(
            status_text(true, "Восстанавливаю страницу"),
            "Restoring the page"
        );
        assert_eq!(
            status_text(true, "Страница не загрузилась. Настройки прокси: F1"),
            "Page unavailable. Proxy settings: F1",
        );
        assert_eq!(status_text(true, "Incognito off"), "Incognito off");
    }

    #[test]
    fn close_ack_is_rejected_after_navigation() {
        let close = Closing {
            generation: 3,
            deadline: Instant::now(),
            ticket: 11,
        };
        assert!(close.accepts(3, 3, 11));
        assert!(!close.accepts(3, 4, 11));
        assert!(!close.accepts(4, 4, 11));
        assert!(!close.accepts(3, 3, 10));
    }
}
