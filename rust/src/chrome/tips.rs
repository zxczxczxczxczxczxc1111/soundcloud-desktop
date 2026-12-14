use std::{
    mem::size_of,
    ptr::{null, null_mut},
};

use windows_sys::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{HWND, LPARAM, RECT},
        UI::{
            Controls::{
                InitCommonControlsEx, ICC_WIN95_CLASSES, INITCOMMONCONTROLSEX, TOOLTIPS_CLASSW,
                TTF_CENTERTIP, TTF_SUBCLASS, TTM_ADDTOOLW, TTM_NEWTOOLRECTW, TTM_UPDATETIPTEXTW,
                TTS_ALWAYSTIP, TTS_NOPREFIX, TTTOOLINFOW,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, SendMessageW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
                WS_EX_TOPMOST, WS_POPUP,
            },
        },
    },
};

use super::{is_navigation, Button, Layout, BUTTONS};

#[derive(Clone, Copy, PartialEq)]
pub(super) struct Appearance {
    pub layout: Layout,
    pub english: bool,
    pub maximized: bool,
    pub recap: bool,
    pub loading: bool,
    pub navigation: bool,
}

pub(super) struct Tips {
    owner: HWND,
    window: HWND,
    current: Option<Appearance>,
}

impl Tips {
    pub(super) fn attach(owner: HWND) -> Option<Self> {
        let init = INITCOMMONCONTROLSEX {
            dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32,
            dwICC: ICC_WIN95_CLASSES,
        };
        unsafe {
            if InitCommonControlsEx(&init) == 0 {
                return None;
            }
            let window = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                TOOLTIPS_CLASSW,
                null(),
                WS_POPUP | TTS_ALWAYSTIP | TTS_NOPREFIX,
                0,
                0,
                0,
                0,
                owner,
                null_mut(),
                null_mut(),
                null(),
            );
            if window.is_null() {
                return None;
            }
            let tips = Self {
                owner,
                window,
                current: None,
            };
            for (index, _) in BUTTONS.iter().enumerate() {
                let info = tips.info(index, RECT::default(), w!(""));
                if SendMessageW(window, TTM_ADDTOOLW, 0, &info as *const _ as LPARAM) == 0 {
                    return None;
                }
            }
            Some(tips)
        }
    }

    pub(super) fn update(&mut self, appearance: Appearance) {
        if self.current == Some(appearance) {
            return;
        }
        self.current = Some(appearance);
        for (index, button) in BUTTONS.into_iter().enumerate() {
            let bounds = if appearance.navigation || !is_navigation(button) {
                appearance.layout.bounds(button)
            } else {
                RECT::default()
            };
            let info = self.info(index, bounds, label(button, appearance));
            let data = &info as *const _ as LPARAM;
            unsafe {
                SendMessageW(self.window, TTM_NEWTOOLRECTW, 0, data);
                SendMessageW(self.window, TTM_UPDATETIPTEXTW, 0, data);
            }
        }
    }

    fn info(&self, index: usize, rect: RECT, label: PCWSTR) -> TTTOOLINFOW {
        TTTOOLINFOW {
            cbSize: size_of::<TTTOOLINFOW>() as u32,
            uFlags: TTF_SUBCLASS | TTF_CENTERTIP,
            hwnd: self.owner,
            uId: index + 1,
            rect,
            lpszText: label.cast_mut(),
            ..Default::default()
        }
    }
}

impl Drop for Tips {
    fn drop(&mut self) {
        unsafe { DestroyWindow(self.window) };
    }
}

fn label(button: Button, appearance: Appearance) -> PCWSTR {
    let (ru, en) = match button {
        Button::Back => (w!("Назад"), w!("Back")),
        Button::Forward => (w!("Вперёд"), w!("Forward")),
        Button::Reload if appearance.loading => (w!("Остановить загрузку"), w!("Stop loading")),
        Button::Reload => (w!("Обновить (Ctrl+R)"), w!("Refresh (Ctrl+R)")),
        Button::Queue => (w!("Очередь"), w!("Queue")),
        Button::History if appearance.recap => {
            (w!("История · новая сводка"), w!("History · new recap"))
        }
        Button::History => (w!("История (Ctrl+H)"), w!("Listening history (Ctrl+H)")),
        Button::Settings => (w!("Настройки (F1)"), w!("Settings (F1)")),
        Button::Minimize => (w!("Свернуть"), w!("Minimize")),
        Button::Maximize if appearance.maximized => (w!("Восстановить"), w!("Restore")),
        Button::Maximize => (w!("Развернуть"), w!("Maximize")),
        Button::Close => (w!("Закрыть"), w!("Close")),
        Button::StopLoading => (w!("Остановить загрузку"), w!("Stop loading")),
    };
    if appearance.english {
        en
    } else {
        ru
    }
}
