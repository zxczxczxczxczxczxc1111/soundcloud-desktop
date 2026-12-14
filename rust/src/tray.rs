use std::{cell::Cell, io, mem::size_of, thread, time::Duration};

use tao::{event_loop::EventLoopProxy, platform::windows::WindowExtWindows, window::Window};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, POINT, WPARAM},
        System::{DataExchange::COPYDATASTRUCT, LibraryLoader::GetModuleHandleW},
        UI::{
            Shell::{
                DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass, Shell_NotifyIconW,
                NIF_ICON, NIF_MESSAGE, NIF_SHOWTIP, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_SETVERSION,
                NIN_SELECT, NOTIFYICONDATAW, NOTIFYICON_VERSION_4,
            },
            WindowsAndMessaging::{
                AllowSetForegroundWindow, AppendMenuW, CreatePopupMenu, DestroyMenu, FindWindowW,
                GetCursorPos, GetWindowThreadProcessId, IsWindowVisible, LoadIconW, PostMessageW,
                RegisterWindowMessageW, SendMessageTimeoutW, SetForegroundWindow, TrackPopupMenu,
                MF_CHECKED, MF_GRAYED, MF_SEPARATOR, MF_STRING, SMTO_ABORTIFHUNG, TPM_NONOTIFY,
                TPM_RETURNCMD, TPM_RIGHTBUTTON, WM_APP, WM_CONTEXTMENU, WM_COPYDATA, WM_NCDESTROY,
                WM_NULL,
            },
        },
    },
};

use crate::{browser::OpenAction, profile::Instance, windowing, HostEvent};

const SUBCLASS_ID: usize = 0x5343_5452;
const ICON_ID: u32 = 1;
const TRAY_MESSAGE: u32 = WM_APP + 31;
const SHOW_MESSAGE: u32 = WM_APP + 32;
const NIN_KEYSELECT: u32 = NIN_SELECT + 1;
const LINK_MESSAGE: usize = 0x5343_4c4b;
const MAX_LINK: usize = 2048;

#[derive(Clone, Copy)]
pub enum Action {
    Show,
    Hide,
    Settings,
    Incognito,
    Exit,
    Playback(OpenAction),
}

pub struct Tray {
    hwnd: HWND,
    state: Box<State>,
}

struct State {
    proxy: EventLoopProxy<HostEvent>,
    taskbar_created: u32,
    labels: Cell<(bool, bool)>,
    incognito: Cell<Option<bool>>,
}

impl Tray {
    pub fn attach(window: &Window, proxy: EventLoopProxy<HostEvent>) -> io::Result<Self> {
        let hwnd = window.hwnd() as HWND;
        let state = Box::new(State {
            proxy,
            taskbar_created: unsafe { RegisterWindowMessageW(w!("TaskbarCreated")) },
            labels: Cell::new((false, false)),
            incognito: Cell::new(None),
        });
        if unsafe {
            SetWindowSubclass(
                hwnd,
                Some(tray_proc),
                SUBCLASS_ID,
                &*state as *const _ as usize,
            )
        } == 0
        {
            return Err(io::Error::other("Не удалось подключить системный трей"));
        }
        unsafe { add_icon(hwnd) };
        Ok(Self { hwnd, state })
    }

    pub fn update(&self, english: bool, playing: bool) {
        self.state.labels.set((english, playing));
    }

    pub fn set_incognito(&self, confirmed: bool) {
        self.state.incognito.set(Some(confirmed));
    }

    pub fn init_incognito(&self, confirmed: bool) {
        if self.state.incognito.get().is_none() {
            self.set_incognito(confirmed);
        }
    }
}

impl Drop for Tray {
    fn drop(&mut self) {
        unsafe {
            RemoveWindowSubclass(self.hwnd, Some(tray_proc), SUBCLASS_ID);
            Shell_NotifyIconW(NIM_DELETE, &icon_data(self.hwnd));
        }
    }
}

pub fn request_existing(instance: Instance, link: Option<&str>) -> bool {
    let class = instance
        .window_class()
        .encode_utf16()
        .chain([0])
        .collect::<Vec<_>>();
    // У только что начавшего запуск экземпляра mutex может появиться раньше окна.
    for _ in 0..15 {
        unsafe {
            let hwnd = FindWindowW(class.as_ptr(), std::ptr::null());
            if !hwnd.is_null() {
                let mut process = 0;
                GetWindowThreadProcessId(hwnd, &mut process);
                if process != 0 {
                    AllowSetForegroundWindow(process);
                    if PostMessageW(hwnd, SHOW_MESSAGE, 0, 0) == 0 {
                        return false;
                    }
                    if let Some(link) = link.filter(|link| valid_link(link)) {
                        let data = COPYDATASTRUCT {
                            dwData: LINK_MESSAGE,
                            cbData: link.len() as u32,
                            lpData: link.as_ptr().cast_mut().cast(),
                        };
                        SendMessageTimeoutW(
                            hwnd,
                            WM_COPYDATA,
                            0,
                            &data as *const _ as LPARAM,
                            SMTO_ABORTIFHUNG,
                            350,
                            std::ptr::null_mut(),
                        );
                    }
                    return true;
                }
            }
        }
        thread::sleep(Duration::from_millis(40));
    }
    false
}

pub fn valid_link(value: &str) -> bool {
    !cfg!(feature = "qa")
        && value.len() <= MAX_LINK
        && (crate::platform::music_link(value).is_some() || crate::platform::is_short_link(value))
}

unsafe fn forward_link(state: &State, data: LPARAM) -> bool {
    if data == 0 || cfg!(feature = "qa") {
        return false;
    }
    let copy = &*(data as *const COPYDATASTRUCT);
    if copy.dwData != LINK_MESSAGE
        || copy.cbData == 0
        || copy.cbData as usize > MAX_LINK
        || copy.lpData.is_null()
    {
        return false;
    }
    // Указатель WM_COPYDATA действует только до выхода из обработчика.
    let bytes = std::slice::from_raw_parts(copy.lpData.cast(), copy.cbData as usize);
    std::str::from_utf8(bytes).is_ok_and(|link| {
        valid_link(link)
            && state
                .proxy
                .send_event(HostEvent::ExternalLink(link.to_owned()))
                .is_ok()
    })
}

unsafe extern "system" fn tray_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    let state = &*(data as *const State);
    if message == WM_COPYDATA {
        return isize::from(forward_link(state, lparam));
    }
    let action = match message {
        SHOW_MESSAGE => Some(Action::Show),
        TRAY_MESSAGE if (lparam as u32) >> 16 == ICON_ID => match u32::from(lparam as u16) {
            NIN_SELECT | NIN_KEYSELECT => Some(Action::Show),
            WM_CONTEXTMENU => menu(
                hwnd,
                wparam,
                state.labels.get(),
                state.incognito.get() == Some(true),
            ),
            _ => None,
        },
        WM_NCDESTROY => {
            Shell_NotifyIconW(NIM_DELETE, &icon_data(hwnd));
            RemoveWindowSubclass(hwnd, Some(tray_proc), id);
            None
        }
        _ if message == state.taskbar_created && state.taskbar_created != 0 => {
            add_icon(hwnd);
            None
        }
        _ => None,
    };
    if let Some(action) = action {
        let _ = state.proxy.send_event(HostEvent::Tray(action));
        return 0;
    }
    DefSubclassProc(hwnd, message, wparam, lparam)
}

fn icon_data(hwnd: HWND) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: ICON_ID,
        ..Default::default()
    }
}

unsafe fn add_icon(hwnd: HWND) {
    let mut icon = icon_data(hwnd);
    icon.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_SHOWTIP;
    icon.uCallbackMessage = TRAY_MESSAGE;
    let module = GetModuleHandleW(std::ptr::null());
    icon.hIcon = LoadIconW(module, usize::from(windowing::ICON_RESOURCE) as *const u16);
    if icon.hIcon.is_null() {
        return;
    }
    for (out, unit) in icon
        .szTip
        .iter_mut()
        .zip("SoundCloud Desktop".encode_utf16())
    {
        *out = unit;
    }
    if Shell_NotifyIconW(NIM_ADD, &icon) != 0 {
        icon.Anonymous.uVersion = NOTIFYICON_VERSION_4;
        Shell_NotifyIconW(NIM_SETVERSION, &icon);
    }
}

unsafe fn menu(
    hwnd: HWND,
    packed: WPARAM,
    (english, playing): (bool, bool),
    incognito: bool,
) -> Option<Action> {
    let mut point = POINT {
        x: i32::from(packed as u16 as i16),
        y: i32::from((packed >> 16) as u16 as i16),
    };
    if point.x == -1 && point.y == -1 && GetCursorPos(&mut point) == 0 {
        return None;
    }
    let menu = CreatePopupMenu();
    if menu.is_null() {
        return None;
    }
    let hide = if IsWindowVisible(hwnd) == 0 {
        MF_GRAYED
    } else {
        0
    };
    let label = |ru, en| if english { en } else { ru };
    AppendMenuW(menu, MF_STRING, 1, label(w!("Показать"), w!("Show")));
    AppendMenuW(menu, MF_STRING | hide, 2, label(w!("Скрыть"), w!("Hide")));
    AppendMenuW(menu, MF_STRING, 7, label(w!("Настройки"), w!("Settings")));
    let checked = if incognito { MF_CHECKED } else { 0 };
    AppendMenuW(
        menu,
        MF_STRING | checked,
        8,
        label(w!("Инкогнито Discord"), w!("Discord Incognito")),
    );
    AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
    AppendMenuW(
        menu,
        MF_STRING,
        3,
        label(w!("Предыдущий трек"), w!("Previous track")),
    );
    let playback = if playing {
        label(w!("Пауза"), w!("Pause"))
    } else {
        label(w!("Воспроизвести"), w!("Play"))
    };
    AppendMenuW(menu, MF_STRING, 4, playback);
    AppendMenuW(
        menu,
        MF_STRING,
        5,
        label(w!("Следующий трек"), w!("Next track")),
    );
    AppendMenuW(menu, MF_SEPARATOR, 0, std::ptr::null());
    AppendMenuW(menu, MF_STRING, 6, label(w!("Выход"), w!("Exit")));
    SetForegroundWindow(hwnd);
    let command = TrackPopupMenu(
        menu,
        TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
        point.x,
        point.y,
        0,
        hwnd,
        std::ptr::null(),
    );
    PostMessageW(hwnd, WM_NULL, 0, 0);
    DestroyMenu(menu);
    match command {
        1 => Some(Action::Show),
        2 => Some(Action::Hide),
        3 => Some(Action::Playback(OpenAction::Previous)),
        4 => Some(Action::Playback(OpenAction::Toggle)),
        5 => Some(Action::Playback(OpenAction::Next)),
        6 => Some(Action::Exit),
        7 => Some(Action::Settings),
        8 => Some(Action::Incognito),
        _ => None,
    }
}
