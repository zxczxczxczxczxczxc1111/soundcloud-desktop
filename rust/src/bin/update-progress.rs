#![cfg_attr(not(test), windows_subsystem = "windows")]

use std::{
    cell::{Cell, RefCell},
    ffi::OsString,
    mem::size_of,
    os::windows::{
        ffi::OsStrExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::Path,
    ptr::{null, null_mut},
    time::{Duration, Instant},
};

use windows_sys::Win32::{
    Foundation::{
        COLORREF, HANDLE, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WAIT_OBJECT_0, WAIT_TIMEOUT,
        WPARAM,
    },
    Globalization::GetUserDefaultUILanguage,
    Graphics::{
        Dwm::{
            DwmExtendFrameIntoClientArea, DwmSetWindowAttribute, DWMWA_BORDER_COLOR,
            DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
        },
        Gdi::{
            BeginPaint, CreateFontW, CreateRoundRectRgn, CreateSolidBrush, DeleteObject, DrawTextW,
            EndPaint, FillRect, FillRgn, GetMonitorInfoW, GradientFill, InvalidateRect,
            MonitorFromWindow, SelectObject, SetBkMode, SetTextColor, UpdateWindow,
            CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH,
            DT_END_ELLIPSIS, DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_MEDIUM, FW_NORMAL,
            FW_SEMIBOLD, GRADIENT_FILL_RECT_H, GRADIENT_RECT, HDC, HFONT, MONITORINFO,
            MONITOR_DEFAULTTOPRIMARY, OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT, TRIVERTEX,
        },
    },
    Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, INVALID_FILE_ATTRIBUTES, SYNCHRONIZE,
    },
    System::{
        LibraryLoader::GetModuleHandleW,
        Threading::{OpenProcess, WaitForSingleObject},
    },
    UI::{
        Controls::MARGINS,
        HiDpi::{
            GetDpiForWindow, SetProcessDpiAwarenessContext,
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        },
        WindowsAndMessaging::{
            CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW,
            DrawIconEx, GetClientRect, GetForegroundWindow, GetWindowLongPtrW, IsWindow,
            LoadImageW, MsgWaitForMultipleObjectsEx, PeekMessageW, PostQuitMessage, RegisterClassW,
            SetWindowLongPtrW, SetWindowPos, SystemParametersInfoW, UnregisterClassW,
            CREATESTRUCTW, DI_NORMAL, GWLP_USERDATA, HICON, HWND_TOP, IMAGE_ICON, MA_NOACTIVATE,
            MSG, MWMO_INPUTAVAILABLE, PM_REMOVE, QS_ALLINPUT, SPI_GETCLIENTAREAANIMATION,
            SPI_GETWORKAREA, SWP_NOACTIVATE, SWP_NOZORDER, SWP_SHOWWINDOW, WM_CLOSE, WM_DPICHANGED,
            WM_ERASEBKGND, WM_MOUSEACTIVATE, WM_NCCREATE, WM_NCDESTROY, WM_PAINT, WM_QUIT,
            WM_SETTINGCHANGE, WNDCLASSW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        },
    },
};

const WIDTH: i32 = 398;
const HEIGHT: i32 = 168;
const MARGIN: i32 = 26;
const BAR_TOP: i32 = 135;
const BAR_HEIGHT: i32 = 5;
const POLL: Duration = Duration::from_millis(55);
const FRAME: Duration = Duration::from_millis(40);
const DONE_HOLD: Duration = Duration::from_millis(250);
const LIFETIME: Duration = Duration::from_secs(15 * 60);

const BACKGROUND: COLORREF = rgb(18, 18, 18);
const EDGE: COLORREF = rgb(48, 48, 48);
const BRAND: COLORREF = rgb(250, 250, 250);
const VERSION: COLORREF = rgb(171, 171, 171);
const STATUS: COLORREF = rgb(225, 225, 225);
const TRACK: COLORREF = rgb(49, 49, 49);
const ACCENT: COLORREF = rgb(255, 85, 0);
const GLEAM: COLORREF = rgb(255, 137, 79);

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
enum Phase {
    Preparing,
    Installing,
    Finishing,
    Done,
}

impl Phase {
    fn text(self, russian: bool) -> &'static str {
        match (self, russian) {
            (Self::Preparing, true) => "Подготовка обновления",
            (Self::Installing, true) => "Установка обновления",
            (Self::Finishing, true) => "Завершение установки",
            (Self::Done, true) => "Запуск SoundCloud",
            (Self::Preparing, false) => "Preparing update",
            (Self::Installing, false) => "Installing update",
            (Self::Finishing, false) => "Finishing installation",
            (Self::Done, false) => "Launching SoundCloud",
        }
    }

    fn fill(self, width: i32) -> i32 {
        // Each length represents a milestone, never elapsed time or bytes.
        match self {
            Self::Preparing => width / 5,
            Self::Installing => width / 2,
            Self::Finishing => width * 4 / 5,
            Self::Done => width,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Signal {
    Stop,
    Phase(Phase),
}

#[derive(Default)]
struct Markers {
    failed: bool,
    done: bool,
    finishing: bool,
    installing: bool,
}

impl Markers {
    fn read(folder: &Path) -> Self {
        Self {
            failed: marker_exists(folder, "sc-failed.flag"),
            done: marker_exists(folder, "sc-done.flag"),
            finishing: marker_exists(folder, "sc-finishing.flag"),
            installing: marker_exists(folder, "sc-installing.flag"),
        }
    }

    fn signal(self, parent_running: bool) -> Signal {
        if !parent_running || self.failed {
            Signal::Stop
        } else if self.done {
            Signal::Phase(Phase::Done)
        } else if self.finishing {
            Signal::Phase(Phase::Finishing)
        } else if self.installing {
            Signal::Phase(Phase::Installing)
        } else {
            Signal::Phase(Phase::Preparing)
        }
    }
}

fn marker_exists(folder: &Path, name: &str) -> bool {
    let path: Vec<u16> = folder
        .join(name)
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    let attributes = unsafe { GetFileAttributesW(path.as_ptr()) };
    attributes != INVALID_FILE_ATTRIBUTES && attributes & FILE_ATTRIBUTE_DIRECTORY == 0
}

fn parse_arguments(mut arguments: impl Iterator<Item = OsString>) -> Option<(u32, String)> {
    let pid = arguments.next()?.into_string().ok()?;
    let version = arguments.next()?.into_string().ok()?;
    if arguments.next().is_some() || !decimal(&pid) {
        return None;
    }
    let pid: u32 = pid.parse().ok()?;
    if pid == 0 {
        return None;
    }
    let mut parts = version.split('.');
    for _ in 0..3 {
        let part = parts.next()?;
        if part.len() > 5 || !decimal(part) {
            return None;
        }
    }
    parts.next().is_none().then_some((pid, version))
}

fn decimal(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn main() {
    let Some((pid, version)) = parse_arguments(std::env::args_os().skip(1)) else {
        return;
    };
    // A wait-only handle cannot alter the installer process.
    let parent = unsafe { OpenProcess(SYNCHRONIZE, 0, pid) };
    if parent.is_null() {
        return;
    }
    let parent = unsafe { OwnedHandle::from_raw_handle(parent) };
    if !parent_running(&parent) {
        return;
    }
    let Ok(executable) = std::env::current_exe() else {
        return;
    };
    let Some(folder) = executable.parent() else {
        return;
    };
    let Signal::Phase(phase) = Markers::read(folder).signal(parent_running(&parent)) else {
        return;
    };
    unsafe { show_progress(&parent, folder, &version, phase) };
}

fn parent_running(parent: &OwnedHandle) -> bool {
    unsafe { WaitForSingleObject(parent.as_raw_handle(), 0) == WAIT_TIMEOUT }
}

struct Progress {
    phase: Cell<Phase>,
    reduced_motion: Cell<bool>,
    prefer_reduced_motion: bool,
    started: Instant,
    version: Vec<u16>,
    russian: bool,
    artwork: RefCell<Option<Artwork>>,
    native_border: Cell<bool>,
}

struct Window {
    hwnd: HWND,
    module: HINSTANCE,
    class: *const u16,
}

impl Drop for Window {
    fn drop(&mut self) {
        unsafe {
            if !self.hwnd.is_null() && IsWindow(self.hwnd) != 0 {
                DestroyWindow(self.hwnd);
            }
            UnregisterClassW(self.class, self.module);
        }
    }
}

unsafe fn show_progress(parent: &OwnedHandle, folder: &Path, version: &str, phase: Phase) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    let module = GetModuleHandleW(null());
    if module.is_null() {
        return;
    }
    let russian = match std::env::var("SC_UPDATE_UI_LANG").as_deref() {
        Ok("ru") => true,
        Ok("en") => false,
        _ => GetUserDefaultUILanguage() & 0x03ff == 0x19,
    };
    let prefer_reduced_motion = std::env::var("SC_UPDATE_REDUCE_MOTION").as_deref() == Ok("1");
    let class = windows_sys::w!("SoundCloud.UpdateProgress.v1");
    let title = if russian {
        windows_sys::w!("Обновление SoundCloud")
    } else {
        windows_sys::w!("SoundCloud update")
    };
    let mut window_class = WNDCLASSW {
        lpfnWndProc: Some(window_proc),
        hInstance: module,
        lpszClassName: class,
        ..Default::default()
    };
    window_class.hCursor = windows_sys::Win32::UI::WindowsAndMessaging::LoadCursorW(
        null_mut(),
        windows_sys::Win32::UI::WindowsAndMessaging::IDC_ARROW,
    );
    if RegisterClassW(&window_class) == 0 {
        return;
    }

    let state = Progress {
        phase: Cell::new(phase),
        reduced_motion: Cell::new(prefer_reduced_motion || !animations_enabled()),
        prefer_reduced_motion,
        started: Instant::now(),
        version: version.encode_utf16().collect(),
        russian,
        artwork: RefCell::new(None),
        native_border: Cell::new(false),
    };
    let work_area = work_area();
    let center = centered_rect(work_area, 1, 1);
    // Create a hidden window on the chosen monitor first, so its initial DPI is correct.
    let hwnd = CreateWindowExW(
        WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
        class,
        title,
        WS_POPUP,
        center.left,
        center.top,
        1,
        1,
        null_mut(),
        null_mut(),
        module,
        (&state as *const Progress).cast(),
    );
    let _window = Window {
        hwnd,
        module,
        class,
    };
    if hwnd.is_null() || !parent_running(parent) {
        return;
    }
    apply_window_frame(hwnd, &state);
    let dpi = window_dpi(hwnd);
    let frame = centered_rect(work_area, pixels(WIDTH, dpi), pixels(HEIGHT, dpi));
    // SetWindowPos shows without activation even if the launcher requests SW_HIDE in STARTUPINFO.
    if SetWindowPos(
        hwnd,
        HWND_TOP,
        frame.left,
        frame.top,
        frame.right - frame.left,
        frame.bottom - frame.top,
        SWP_SHOWWINDOW | SWP_NOACTIVATE,
    ) == 0
    {
        return;
    }
    UpdateWindow(hwnd);
    watch(parent, folder, hwnd, &state);
}

unsafe fn watch(parent: &OwnedHandle, folder: &Path, hwnd: HWND, state: &Progress) {
    let parent_handle: HANDLE = parent.as_raw_handle();
    let mut next_poll = Instant::now();
    let mut next_frame = next_poll;
    let deadline = state.started + LIFETIME;
    let mut close_at = (state.phase.get() == Phase::Done).then(|| next_poll + DONE_HOLD);

    loop {
        let now = Instant::now();
        if now >= deadline || close_at.is_some_and(|end| now >= end) {
            return;
        }

        if now >= next_poll {
            next_poll = now + POLL;
            let Signal::Phase(observed) = Markers::read(folder).signal(parent_running(parent))
            else {
                return;
            };
            if observed > state.phase.get() {
                state.phase.set(observed);
                InvalidateRect(hwnd, null(), 0);
                UpdateWindow(hwnd);
                if observed == Phase::Done {
                    close_at = Some(Instant::now() + DONE_HOLD);
                }
            }
        }

        let animate = !state.reduced_motion.get() && state.phase.get() != Phase::Done;
        if animate && now >= next_frame {
            next_frame = now + FRAME;
            let mut strip = RECT::default();
            GetClientRect(hwnd, &mut strip);
            let dpi = window_dpi(hwnd);
            strip.left = pixels(MARGIN, dpi);
            strip.right -= strip.left;
            strip.top = pixels(BAR_TOP, dpi);
            strip.bottom = pixels(BAR_TOP + BAR_HEIGHT, dpi);
            InvalidateRect(hwnd, &strip, 0);
        }

        let mut wake_at = next_poll.min(close_at.unwrap_or(deadline));
        if animate {
            wake_at = wake_at.min(next_frame);
        }
        let wait = wake_at
            .saturating_duration_since(Instant::now())
            .as_millis()
            .max(1) as u32;
        let result =
            MsgWaitForMultipleObjectsEx(1, &parent_handle, wait, QS_ALLINPUT, MWMO_INPUTAVAILABLE);
        if result == WAIT_OBJECT_0 + 1 {
            let mut message = MSG::default();
            // Return to the time and parent checks even if the desktop is busy.
            for _ in 0..32 {
                if PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) == 0 {
                    break;
                }
                if message.message == WM_QUIT {
                    return;
                }
                DispatchMessageW(&message);
            }
        } else if result != WAIT_TIMEOUT {
            return;
        }
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_NCCREATE {
        let create = &*(lparam as *const CREATESTRUCTW);
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
        return DefWindowProcW(hwnd, message, wparam, lparam);
    }

    let state = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const Progress;
    let Some(state) = state.as_ref() else {
        return DefWindowProcW(hwnd, message, wparam, lparam);
    };

    match message {
        WM_MOUSEACTIVATE => MA_NOACTIVATE as LRESULT,
        WM_ERASEBKGND => 1,
        WM_CLOSE => {
            PostQuitMessage(0);
            0
        }
        WM_NCDESTROY => {
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_SETTINGCHANGE => {
            state
                .reduced_motion
                .set(state.prefer_reduced_motion || !animations_enabled());
            InvalidateRect(hwnd, null(), 0);
            0
        }
        WM_DPICHANGED => {
            if let Some(frame) = (lparam as *const RECT).as_ref() {
                SetWindowPos(
                    hwnd,
                    null_mut(),
                    frame.left,
                    frame.top,
                    frame.right - frame.left,
                    frame.bottom - frame.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                InvalidateRect(hwnd, null(), 0);
            }
            0
        }
        WM_PAINT => {
            let mut paint = PAINTSTRUCT::default();
            let dc = BeginPaint(hwnd, &mut paint);
            if !dc.is_null() {
                paint_progress(hwnd, dc, paint.rcPaint, state);
            }
            EndPaint(hwnd, &paint);
            0
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

unsafe fn apply_window_frame(hwnd: HWND, state: &Progress) {
    let rounding = DWMWCP_ROUND;
    let radius_set = DwmSetWindowAttribute(
        hwnd,
        DWMWA_WINDOW_CORNER_PREFERENCE as u32,
        (&rounding as *const i32).cast(),
        size_of::<i32>() as u32,
    ) >= 0;
    let border_set = DwmSetWindowAttribute(
        hwnd,
        DWMWA_BORDER_COLOR as u32,
        (&EDGE as *const COLORREF).cast(),
        size_of::<COLORREF>() as u32,
    ) >= 0;
    // A thin compositor frame lets Windows supply its own shadow on supported systems.
    let frame = MARGINS {
        cxLeftWidth: 1,
        cxRightWidth: 1,
        cyTopHeight: 1,
        cyBottomHeight: 1,
    };
    state
        .native_border
        .set(DwmExtendFrameIntoClientArea(hwnd, &frame) >= 0 && radius_set && border_set);
}

unsafe fn work_area() -> RECT {
    let monitor = MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTOPRIMARY);
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(monitor, &mut info) != 0 {
        return info.rcWork;
    }
    let mut fallback = RECT::default();
    SystemParametersInfoW(SPI_GETWORKAREA, 0, (&mut fallback as *mut RECT).cast(), 0);
    fallback
}

fn centered_rect(area: RECT, width: i32, height: i32) -> RECT {
    let left = area.left + (area.right - area.left - width).max(0) / 2;
    let top = area.top + (area.bottom - area.top - height).max(0) / 2;
    RECT {
        left,
        top,
        right: left + width,
        bottom: top + height,
    }
}

unsafe fn window_dpi(hwnd: HWND) -> u32 {
    let dpi = GetDpiForWindow(hwnd);
    if dpi == 0 {
        96
    } else {
        dpi
    }
}

fn pixels(dip: i32, dpi: u32) -> i32 {
    (dip * dpi as i32 + 48) / 96
}

unsafe fn animations_enabled() -> bool {
    let mut value = 0i32;
    SystemParametersInfoW(
        SPI_GETCLIENTAREAANIMATION,
        0,
        (&mut value as *mut i32).cast(),
        0,
    ) != 0
        && value != 0
}

struct Artwork {
    dpi: u32,
    logo: HICON,
    brand: HFONT,
    version: HFONT,
    status: HFONT,
}

impl Artwork {
    unsafe fn new(dpi: u32) -> Self {
        let edge = pixels(44, dpi);
        let logo = LoadImageW(
            GetModuleHandleW(null()),
            std::ptr::without_provenance(1),
            IMAGE_ICON,
            edge,
            edge,
            0,
        );
        Self {
            dpi,
            logo,
            brand: create_font(pixels(24, dpi), FW_SEMIBOLD),
            version: create_font(pixels(13, dpi), FW_NORMAL),
            status: create_font(pixels(15, dpi), FW_MEDIUM),
        }
    }
}

impl Drop for Artwork {
    fn drop(&mut self) {
        unsafe {
            if !self.logo.is_null() {
                DestroyIcon(self.logo);
            }
            for font in [self.brand, self.version, self.status] {
                if !font.is_null() {
                    DeleteObject(font);
                }
            }
        }
    }
}

unsafe fn create_font(height: i32, weight: u32) -> HFONT {
    CreateFontW(
        -height,
        0,
        0,
        0,
        weight as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET as u32,
        OUT_DEFAULT_PRECIS as u32,
        CLIP_DEFAULT_PRECIS as u32,
        CLEARTYPE_QUALITY as u32,
        DEFAULT_PITCH as u32,
        windows_sys::w!("Segoe UI"),
    )
}

const fn rgb(red: u8, green: u8, blue: u8) -> COLORREF {
    red as COLORREF | (green as COLORREF) << 8 | (blue as COLORREF) << 16
}

unsafe fn paint_progress(hwnd: HWND, dc: HDC, dirty: RECT, state: &Progress) {
    let mut client = RECT::default();
    if GetClientRect(hwnd, &mut client) == 0 {
        return;
    }
    let dpi = window_dpi(hwnd);
    let px = |dip| pixels(dip, dpi);
    let margin = px(MARGIN);
    let track = RECT {
        left: margin,
        top: px(BAR_TOP),
        right: client.right - margin,
        bottom: px(BAR_TOP + BAR_HEIGHT),
    };
    fill_rect(dc, &dirty, BACKGROUND);
    if dirty.top < track.top || dirty.bottom > track.bottom {
        if !state.native_border.get() {
            let top = RECT {
                bottom: 1,
                ..client
            };
            let bottom = RECT {
                top: client.bottom - 1,
                ..client
            };
            let left = RECT { right: 1, ..client };
            let right = RECT {
                left: client.right - 1,
                ..client
            };
            for edge in [top, bottom, left, right] {
                fill_rect(dc, &edge, EDGE);
            }
        }
        let mut artwork = state.artwork.borrow_mut();
        if artwork.as_ref().is_none_or(|art| art.dpi != dpi) {
            *artwork = Some(Artwork::new(dpi));
        }
        if let Some(art) = artwork.as_ref() {
            if !art.logo.is_null() {
                DrawIconEx(
                    dc,
                    margin,
                    px(24),
                    art.logo,
                    px(44),
                    px(44),
                    0,
                    null_mut(),
                    DI_NORMAL,
                );
            }
            let name_left = if art.logo.is_null() { margin } else { px(84) };
            let end = client.right - margin;
            SetBkMode(dc, TRANSPARENT as i32);
            draw_text(
                dc,
                art.brand,
                BRAND,
                &"SoundCloud".encode_utf16().collect::<Vec<_>>(),
                RECT {
                    left: name_left,
                    top: px(22),
                    right: end,
                    bottom: px(52),
                },
            );
            draw_text(
                dc,
                art.version,
                VERSION,
                &state.version,
                RECT {
                    left: name_left,
                    top: px(52),
                    right: end,
                    bottom: px(70),
                },
            );
            draw_text(
                dc,
                art.status,
                STATUS,
                &state
                    .phase
                    .get()
                    .text(state.russian)
                    .encode_utf16()
                    .collect::<Vec<_>>(),
                RECT {
                    left: margin,
                    top: px(100),
                    right: end,
                    bottom: px(122),
                },
            );
        }
    }

    let width = track.right - track.left;
    if width <= 0 {
        return;
    }
    let phase = state.phase.get();
    round_fill(dc, track, TRACK);
    let filled = phase.fill(width);
    round_fill(
        dc,
        RECT {
            right: track.left + filled,
            ..track
        },
        ACCENT,
    );
    if phase != Phase::Done && !state.reduced_motion.get() {
        let half = px(15);
        let inset = px(4);
        let travel = filled - 2 * (half + inset);
        if travel > 0 {
            let angle = state.started.elapsed().as_secs_f64() * std::f64::consts::TAU / 2.8;
            let wave = (1.0 - angle.cos()) / 2.0;
            let center = track.left + inset + half + (f64::from(travel) * wave) as i32;
            shine(dc, track, center, half);
        }
    }
}

unsafe fn fill_rect(dc: HDC, rect: &RECT, color: COLORREF) {
    let brush = CreateSolidBrush(color);
    if !brush.is_null() {
        FillRect(dc, rect, brush);
        DeleteObject(brush);
    }
}

unsafe fn round_fill(dc: HDC, rect: RECT, color: COLORREF) {
    let diameter = rect.bottom - rect.top;
    let shape = CreateRoundRectRgn(
        rect.left,
        rect.top,
        rect.right,
        rect.bottom,
        diameter,
        diameter,
    );
    if !shape.is_null() {
        let brush = CreateSolidBrush(color);
        if !brush.is_null() {
            FillRgn(dc, shape, brush);
            DeleteObject(brush);
        }
        DeleteObject(shape);
    }
}

unsafe fn draw_text(dc: HDC, font: HFONT, color: COLORREF, text: &[u16], mut rect: RECT) {
    let previous = if font.is_null() {
        null_mut()
    } else {
        SelectObject(dc, font)
    };
    SetTextColor(dc, color);
    DrawTextW(
        dc,
        text.as_ptr(),
        text.len() as i32,
        &mut rect,
        DT_LEFT | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_END_ELLIPSIS,
    );
    if !previous.is_null() {
        SelectObject(dc, previous);
    }
}

unsafe fn shine(dc: HDC, rect: RECT, center: i32, half: i32) {
    let vertex = |x, y, color: COLORREF| TRIVERTEX {
        x,
        y,
        Red: ((color & 0xff) << 8) as u16,
        Green: (color & 0xff00) as u16,
        Blue: ((color >> 8) & 0xff00) as u16,
        Alpha: 0,
    };
    let stops = [
        vertex(center - half, rect.top, ACCENT),
        vertex(center, rect.bottom, GLEAM),
        vertex(center, rect.top, GLEAM),
        vertex(center + half, rect.bottom, ACCENT),
    ];
    let gradients = [
        GRADIENT_RECT {
            UpperLeft: 0,
            LowerRight: 1,
        },
        GRADIENT_RECT {
            UpperLeft: 2,
            LowerRight: 3,
        },
    ];
    GradientFill(
        dc,
        stops.as_ptr(),
        4,
        gradients.as_ptr().cast(),
        2,
        GRADIENT_FILL_RECT_H,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Option<(u32, String)> {
        parse_arguments(args.iter().map(OsString::from))
    }

    #[test]
    fn only_a_pid_and_a_three_part_version_are_accepted() {
        assert_eq!(parse(&["123", "0.17.4"]), Some((123, "0.17.4".into())));
        for args in [
            &[][..],
            &["123"],
            &["123", "0.17.4", "ru"],
            &["0", "0.17.4"],
            &["4294967296", "0.17.4"],
            &["+123", "0.17.4"],
            &["123", "0.17"],
            &["123", "0..4"],
            &["123", "0.17.4.0"],
            &["123", "x/y.exe"],
            &["123", "0.17.4-beta"],
            &["123", "0.17.４"],
            &["123", "0.17.999999"],
        ] {
            assert!(parse(args).is_none(), "{args:?}");
        }
    }

    #[test]
    fn markers_use_installer_order_and_stop_wins_over_success() {
        use Phase::*;
        assert_eq!(Markers::default().signal(true), Signal::Phase(Preparing));
        let mut markers = Markers {
            installing: true,
            ..Default::default()
        };
        assert_eq!(
            Markers { ..markers }.signal(true),
            Signal::Phase(Installing)
        );
        markers.finishing = true;
        assert_eq!(Markers { ..markers }.signal(true), Signal::Phase(Finishing));
        markers.done = true;
        assert_eq!(Markers { ..markers }.signal(true), Signal::Phase(Done));
        assert_eq!(Markers { ..markers }.signal(false), Signal::Stop);
        markers.failed = true;
        assert_eq!(markers.signal(true), Signal::Stop);
    }

    #[test]
    fn window_is_centered_in_physical_pixels_at_mixed_dpi() {
        let area = RECT {
            left: -1920,
            top: 0,
            right: 0,
            bottom: 1040,
        };
        let frame = centered_rect(area, pixels(WIDTH, 144), pixels(HEIGHT, 144));
        assert_eq!(
            (frame.left, frame.top, frame.right, frame.bottom),
            (-1259, 394, -662, 646)
        );
        assert_eq!(pixels(5, 120), 6);
        assert!(Phase::Finishing.fill(346) < 346);
        assert_eq!(Phase::Done.fill(346), 346);
    }
}
