mod glyph;
mod tips;

use std::{cell::Cell, io, mem::size_of};

use tao::{
    dpi::{PhysicalPosition, PhysicalSize},
    event::ElementState,
    platform::windows::WindowExtWindows,
    window::Window,
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, CreateFontW, CreateSolidBrush,
            DeleteDC, DeleteObject, DrawTextW, Ellipse, FillRect, GetDC, GetStockObject, ReleaseDC,
            ScreenToClient, SelectObject, SetBkMode, SetDIBitsToDevice, SetTextColor, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, CLEARTYPE_QUALITY, DEFAULT_CHARSET, DIB_RGB_COLORS,
            DT_CENTER, DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_NORMAL, HBITMAP,
            HDC, HGDIOBJ, NULL_PEN, SRCCOPY, TRANSPARENT,
        },
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                GetClientRect, GetCursorPos, HTCAPTION, HTCLIENT, HTSIZEFIRST, HTSIZELAST,
                WM_ERASEBKGND, WM_NCDESTROY, WM_NCHITTEST,
            },
        },
    },
};
use wry::Rect;

const SUBCLASS_ID: usize = 0x564f_4c4e;
const HEIGHT: f64 = 34.0;
const BUTTON_WIDTH: f64 = 44.0;
const ACTION_WIDTH: f64 = 34.0;
const BACKGROUND: COLORREF = rgb(18, 18, 18);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Button {
    Back,
    Forward,
    Reload,
    Queue,
    History,
    Settings,
    Minimize,
    Maximize,
    Close,
    StopLoading,
}

const BUTTONS: [Button; 9] = [
    Button::Back,
    Button::Forward,
    Button::Reload,
    Button::Queue,
    Button::History,
    Button::Settings,
    Button::Minimize,
    Button::Maximize,
    Button::Close,
];

#[derive(Clone, Copy, PartialEq)]
struct Layout {
    width: i32,
    height: i32,
    scale: f64,
}

impl Layout {
    fn new(size: PhysicalSize<u32>, scale: f64) -> Self {
        Self {
            width: size.width as i32,
            height: pixels(HEIGHT, scale).min(size.height as i32),
            scale,
        }
    }

    fn bounds(self, button: Button) -> RECT {
        let system = pixels(BUTTON_WIDTH, self.scale);
        let action = pixels(ACTION_WIDTH, self.scale);
        let (right, width) = match button {
            Button::Back => (action, action),
            Button::Forward => (action * 2, action),
            Button::Reload | Button::StopLoading => (action * 3, action),
            Button::Queue => (self.width - system * 3 - action * 2, action),
            Button::History => (self.width - system * 3 - action, action),
            Button::Settings => (self.width - system * 3, action),
            Button::Close => (self.width, system),
            Button::Maximize => (self.width - system, system),
            Button::Minimize => (self.width - system * 2, system),
        };
        let right = right.clamp(0, self.width);
        RECT {
            left: (right - width).max(0),
            top: 0,
            right,
            bottom: self.height,
        }
    }

    fn button_at(self, x: i32, y: i32, navigation: bool) -> Option<Button> {
        BUTTONS.into_iter().find(|&button| {
            if !navigation && is_navigation(button) {
                return false;
            }
            let rect = self.bounds(button);
            (rect.left..rect.right).contains(&x) && (0..rect.bottom).contains(&y)
        })
    }

    fn hit(self, native: LRESULT, x: i32, y: i32, navigation: bool) -> LRESULT {
        if (HTSIZEFIRST as isize..=HTSIZELAST as isize).contains(&native)
            || !(0..self.width).contains(&x)
            || !(0..self.height).contains(&y)
        {
            return native;
        }
        if self.button_at(x, y, navigation).is_some() {
            HTCLIENT as isize
        } else {
            HTCAPTION as isize
        }
    }
}

fn is_navigation(button: Button) -> bool {
    matches!(
        button,
        Button::Back | Button::Forward | Button::Reload | Button::StopLoading
    )
}

fn pixels(logical: f64, scale: f64) -> i32 {
    (logical * scale).round() as i32
}

pub fn web_bounds(size: PhysicalSize<u32>, scale: f64) -> Rect {
    let top = Layout::new(size, scale).height as u32;
    Rect {
        position: PhysicalPosition::new(0, top as i32).into(),
        size: PhysicalSize::new(size.width.max(1), size.height.saturating_sub(top).max(1)).into(),
    }
}

pub struct Chrome {
    hwnd: HWND,
    hover: Option<Button>,
    pressed: Option<Button>,
    can_back: bool,
    can_forward: bool,
    glyphs: glyph::Glyphs,
    navigation: Box<Cell<bool>>,
    loading: bool,
    recap: bool,
    english: bool,
    tips: Option<tips::Tips>,
}

impl Chrome {
    pub fn attach(window: &Window) -> io::Result<Self> {
        let hwnd = window.hwnd() as HWND;
        let navigation = Box::new(Cell::new(true));
        // Подкласс добавляет область заголовка поверх штатного определения краёв Tao.
        if unsafe {
            SetWindowSubclass(
                hwnd,
                Some(chrome_proc),
                SUBCLASS_ID,
                &*navigation as *const Cell<bool> as usize,
            )
        } == 0
        {
            return Err(io::Error::other(
                "Не удалось подключить управление безрамочным окном",
            ));
        }
        Ok(Self {
            hwnd,
            hover: None,
            pressed: None,
            can_back: false,
            can_forward: false,
            glyphs: glyph::Glyphs::default(),
            navigation,
            loading: false,
            recap: false,
            english: false,
            tips: tips::Tips::attach(hwnd),
        })
    }

    pub fn moved(&mut self, window: &Window, cursor: PhysicalPosition<f64>) {
        let layout = Layout::new(window.inner_size(), window.scale_factor());
        let button = layout.button_at(
            cursor.x.floor() as i32,
            cursor.y.floor() as i32,
            self.navigation.get(),
        );
        self.set_hover(window, button.filter(|&button| self.enabled(button)));
    }

    pub fn left(&mut self, window: &Window) {
        self.set_hover(window, None);
    }

    pub fn unfocused(&mut self, window: &Window) {
        self.pressed = None;
        self.hover = None;
        window.request_redraw();
    }

    pub fn history(&mut self, window: &Window, back: bool, forward: bool) {
        self.can_back = back;
        self.can_forward = forward;
        self.hover = self.hover.filter(|&button| self.enabled(button));
        self.pressed = self.pressed.filter(|&button| self.enabled(button));
        window.request_redraw();
    }

    pub fn loading(&self) -> bool {
        self.loading
    }

    pub fn set_loading(&mut self, window: &Window, loading: bool) {
        if self.loading != loading {
            self.loading = loading;
            if self.pressed == Some(Button::Reload) {
                self.pressed = None;
            }
            window.request_redraw();
        }
    }

    pub fn set_recap(&mut self, window: &Window, recap: bool) {
        if self.recap != recap {
            self.recap = recap;
            window.request_redraw();
        }
    }

    pub fn set_english(&mut self, window: &Window, english: bool) {
        if self.english != english {
            self.english = english;
            window.request_redraw();
        }
    }

    pub fn set_navigation(&mut self, window: &Window, visible: bool) {
        if self.navigation.replace(visible) != visible {
            self.hover = self
                .hover
                .filter(|&button| visible || !is_navigation(button));
            self.pressed = self
                .pressed
                .filter(|&button| visible || !is_navigation(button));
            window.request_redraw();
        }
    }

    fn enabled(&self, button: Button) -> bool {
        match button {
            Button::Back => self.can_back,
            Button::Forward => self.can_forward,
            _ => true,
        }
    }

    fn set_hover(&mut self, window: &Window, next: Option<Button>) {
        if self.hover != next {
            self.hover = next;
            window.request_redraw();
        }
    }

    pub fn mouse(&mut self, window: &Window, state: ElementState) -> Option<Button> {
        let mut point = POINT::default();
        let layout = Layout::new(window.inner_size(), window.scale_factor());
        let over = if unsafe {
            GetCursorPos(&mut point) != 0 && ScreenToClient(self.hwnd, &mut point) != 0
        } {
            layout
                .button_at(point.x, point.y, self.navigation.get())
                .filter(|&button| self.enabled(button))
        } else {
            None
        };
        self.hover = over;
        let action = if state == ElementState::Pressed {
            self.pressed = over;
            None
        } else {
            self.pressed.take().filter(|button| Some(*button) == over)
        };
        window.request_redraw();
        action
    }

    pub fn paint(&mut self, window: &Window) {
        let layout = Layout::new(window.inner_size(), window.scale_factor());
        if layout.width <= 0 || layout.height <= 0 {
            return;
        }
        if let Some(tips) = &mut self.tips {
            tips.update(tips::Appearance {
                layout,
                english: self.english,
                maximized: window.is_maximized(),
                recap: self.recap,
                loading: self.loading,
                navigation: self.navigation.get(),
            });
        }
        // За один Blt выводим только верхние 34 логических пикселя.
        unsafe {
            let target = GetDC(self.hwnd);
            if target.is_null() {
                return;
            }
            let buffer = Buffer::new(target, layout);
            let dc = buffer.as_ref().map_or(target, |buffer| buffer.dc);
            self.draw(dc, layout, window.is_maximized());
            if let Some(status) = window
                .title()
                .strip_prefix(crate::TITLE)
                .and_then(|suffix| suffix.strip_prefix(" · "))
            {
                draw_status(dc, layout, status);
            }
            if buffer.is_some() {
                BitBlt(target, 0, 0, layout.width, layout.height, dc, 0, 0, SRCCOPY);
            }
            ReleaseDC(self.hwnd, target);
        }
    }

    unsafe fn draw(&mut self, dc: HDC, layout: Layout, maximized: bool) {
        let background = RECT {
            left: 0,
            top: 0,
            right: layout.width,
            bottom: layout.height,
        };
        fill(dc, &background, BACKGROUND);
        fill(
            dc,
            &RECT {
                top: layout.height - 1,
                ..background
            },
            rgb(30, 30, 30),
        );

        for button in BUTTONS {
            if !self.navigation.get() && is_navigation(button) {
                continue;
            }
            let bounds = layout.bounds(button);
            let paper = if self.hover == Some(button) {
                let down = self.pressed == Some(button);
                let color = match (button, down) {
                    (Button::Close, false) => rgb(196, 43, 28),
                    (Button::Close, true) => rgb(158, 37, 26),
                    (_, false) => rgb(39, 39, 39),
                    (_, true) => rgb(53, 53, 53),
                };
                fill(dc, &bounds, color);
                color
            } else {
                BACKGROUND
            };
            let ink = if self.enabled(button) {
                rgb(233, 233, 233)
            } else {
                rgb(94, 94, 94)
            };
            let glyph = if self.loading && button == Button::Reload {
                Button::StopLoading
            } else {
                button
            };
            let (size, bitmap) = self
                .glyphs
                .bitmap(glyph, maximized, layout.scale, ink, paper);
            draw_glyph(dc, bounds, size, bitmap);
            if button == Button::History && self.recap {
                draw_recap(dc, bounds, layout.scale);
            }
        }
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        unsafe { RemoveWindowSubclass(self.hwnd, Some(chrome_proc), SUBCLASS_ID) };
    }
}

unsafe extern "system" fn chrome_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    navigation: usize,
) -> LRESULT {
    match message {
        // Содержимое перекрыто дочерним WebView2, а заголовок целиком закрашивается из буфера.
        WM_ERASEBKGND => 1,
        WM_NCHITTEST => {
            let native = DefSubclassProc(hwnd, message, wparam, lparam);
            let mut cursor = POINT {
                x: i32::from(lparam as u16 as i16),
                y: i32::from((lparam >> 16) as u16 as i16),
            };
            let mut rect = RECT::default();
            if ScreenToClient(hwnd, &mut cursor) == 0 || GetClientRect(hwnd, &mut rect) == 0 {
                return native;
            }
            let scale = f64::from(GetDpiForWindow(hwnd).max(96)) / 96.0;
            let layout = Layout::new(
                PhysicalSize::new(rect.right.max(0) as u32, rect.bottom.max(0) as u32),
                scale,
            );
            let visible = (&*(navigation as *const Cell<bool>)).get();
            layout.hit(native, cursor.x, cursor.y, visible)
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(chrome_proc), id);
            DefSubclassProc(hwnd, message, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, message, wparam, lparam),
    }
}

struct Buffer {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}

impl Buffer {
    unsafe fn new(target: HDC, layout: Layout) -> Option<Self> {
        let dc = CreateCompatibleDC(target);
        if dc.is_null() {
            return None;
        }
        let bitmap = CreateCompatibleBitmap(target, layout.width, layout.height);
        if bitmap.is_null() {
            DeleteDC(dc);
            return None;
        }
        let previous = SelectObject(dc, bitmap);
        if previous.is_null() {
            DeleteObject(bitmap);
            DeleteDC(dc);
            return None;
        }
        Some(Self {
            dc,
            bitmap,
            previous,
        })
    }
}

impl Drop for Buffer {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

const fn rgb(red: u8, green: u8, blue: u8) -> COLORREF {
    red as u32 | ((green as u32) << 8) | ((blue as u32) << 16)
}

unsafe fn fill(dc: HDC, rect: &RECT, color: COLORREF) {
    let brush = CreateSolidBrush(color);
    if !brush.is_null() {
        FillRect(dc, rect, brush);
        DeleteObject(brush);
    }
}

unsafe fn draw_recap(dc: HDC, bounds: RECT, scale: f64) {
    let brush = CreateSolidBrush(rgb(255, 107, 46));
    if brush.is_null() {
        return;
    }
    let old_brush = SelectObject(dc, brush);
    let old_pen = SelectObject(dc, GetStockObject(NULL_PEN));
    let left = (bounds.left + bounds.right) / 2 + pixels(7.0, scale);
    let top = bounds.bottom / 2 - pixels(10.0, scale);
    let size = pixels(5.0, scale).max(3);
    Ellipse(dc, left, top, left + size, top + size);
    SelectObject(dc, old_pen);
    SelectObject(dc, old_brush);
    DeleteObject(brush);
}

unsafe fn draw_status(dc: HDC, layout: Layout, status: &str) {
    let gap = pixels(10.0, layout.scale);
    let mut bounds = RECT {
        left: layout.bounds(Button::Reload).right + gap,
        top: 0,
        right: layout.bounds(Button::Queue).left - gap,
        bottom: layout.height,
    };
    if bounds.right <= bounds.left {
        return;
    }
    let units: Vec<_> = status.encode_utf16().collect();
    let font = CreateFontW(
        -pixels(13.0, layout.scale),
        0,
        0,
        0,
        FW_NORMAL as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET.into(),
        0,
        0,
        CLEARTYPE_QUALITY.into(),
        0,
        w!("Segoe UI"),
    );
    if font.is_null() {
        return;
    }
    let previous = SelectObject(dc, font);
    if !previous.is_null() {
        SetBkMode(dc, TRANSPARENT as i32);
        SetTextColor(dc, rgb(182, 182, 182));
        DrawTextW(
            dc,
            units.as_ptr(),
            units.len() as i32,
            &mut bounds,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
        SelectObject(dc, previous);
    }
    DeleteObject(font);
}

unsafe fn draw_glyph(dc: HDC, bounds: RECT, size: u32, bitmap: &[u32]) {
    let side = size as i32;
    if bounds.right - bounds.left < side || bounds.bottom - bounds.top < side {
        return;
    }
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: side,
            biHeight: -side,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..Default::default()
        },
        ..Default::default()
    };
    SetDIBitsToDevice(
        dc,
        bounds.left + (bounds.right - bounds.left - side) / 2,
        bounds.top + (bounds.bottom - bounds.top - side) / 2,
        size,
        size,
        0,
        0,
        0,
        size,
        bitmap.as_ptr().cast(),
        &info,
        DIB_RGB_COLORS,
    );
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titlebar_is_outside_the_site_and_buttons_scale_with_dpi() {
        let size = PhysicalSize::new(1200, 800);
        let layout = Layout::new(size, 1.5);
        assert_eq!(layout.height, 51);
        assert_eq!(layout.button_at(1199, 20, true), Some(Button::Close));
        assert_eq!(layout.button_at(1100, 20, true), Some(Button::Maximize));
        assert_eq!(layout.button_at(1002, 20, true), Some(Button::Minimize));
        assert_eq!(layout.button_at(977, 20, true), Some(Button::Settings));
        assert_eq!(layout.button_at(925, 20, true), Some(Button::History));
        assert_eq!(layout.button_at(874, 20, true), Some(Button::Queue));
        assert_eq!(layout.button_at(10, 20, true), Some(Button::Back));
        assert_eq!(layout.button_at(55, 20, true), Some(Button::Forward));
        assert_eq!(layout.button_at(115, 20, true), Some(Button::Reload));
        assert_eq!(layout.button_at(1199, 51, true), None);
        let content = web_bounds(size, 1.5);
        assert_eq!(content.position.to_physical::<i32>(1.5).y, 51);
        assert_eq!(content.size.to_physical::<u32>(1.5).height, 749);
    }

    #[test]
    fn caption_keeps_native_resize_edges_and_gives_buttons_client_input() {
        let layout = Layout::new(PhysicalSize::new(900, 600), 1.0);
        assert_eq!(
            layout.hit(HTCLIENT as isize, 200, 14, true),
            HTCAPTION as isize
        );
        assert_eq!(
            layout.hit(HTCAPTION as isize, 12, 14, true),
            HTCLIENT as isize
        );
        assert_eq!(
            layout.hit(HTCAPTION as isize, 896, 14, true),
            HTCLIENT as isize
        );
        assert_eq!(
            layout.hit(HTSIZEFIRST as isize, 899, 1, true),
            HTSIZEFIRST as isize
        );
        assert_eq!(
            layout.hit(HTCLIENT as isize, 12, 360, true),
            HTCLIENT as isize
        );
    }
}
