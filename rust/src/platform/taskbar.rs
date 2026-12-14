use std::{
    mem::size_of,
    ptr::{null, null_mut},
    sync::Arc,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::HWND as ComHwnd,
    System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER},
    UI::{
        Shell::{
            ITaskbarList3, TaskbarList, THBF_DISABLED, THBF_ENABLED, THBN_CLICKED, THB_FLAGS,
            THB_ICON, THB_TOOLTIP, THUMBBUTTON,
        },
        WindowsAndMessaging::HICON as ComIcon,
    },
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, LPARAM, RECT, SIZE, WPARAM},
        Graphics::{Dwm::*, Gdi::*},
        Storage::Xps::{PrintWindow, PW_CLIENTONLY},
        UI::{
            HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
            WindowsAndMessaging::{
                CreateIconIndirect, DestroyIcon, GetClientRect, GetShellWindow,
                SystemParametersInfoW, HICON, ICONINFO, PW_RENDERFULLCONTENT, SM_CXSMICON,
                SPI_GETCLIENTAREAANIMATION,
            },
        },
    },
};

const FIRST_BUTTON: u32 = 0x5640;
const COVER_SIDE: usize = 64;
const COVER_BYTES: usize = COVER_SIDE * COVER_SIDE * 4;
const CARD_GRAY: u8 = 0x18;
const SCROLL_PAUSE_MS: u64 = 1500;
const HOVER_IDLE: Duration = Duration::from_millis(450);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskbarAction {
    Previous,
    Toggle,
    Next,
    Like { revision: u64 },
}

#[derive(Clone, Debug, Default)]
pub struct TaskbarState {
    /// Assigned by the host for the current account and track. Zero disables liking.
    pub revision: u64,
    pub english: bool,
    pub reduce_motion: bool,
    pub title: String,
    pub artist: String,
    pub cover: Option<Arc<[u8]>>,
    pub time: f64,
    pub duration: f64,
    pub playing: bool,
    pub liked: bool,
    pub can_play: bool,
    pub can_prev: bool,
    pub can_next: bool,
    pub can_like: bool,
}

impl TaskbarState {
    fn cover_pixels(&self) -> Option<&[u8; COVER_BYTES]> {
        self.cover.as_deref()?.try_into().ok()
    }

    fn preview_changed(&self, next: &Self) -> bool {
        self.title != next.title
            || self.artist != next.artist
            || self.english != next.english
            || self.reduce_motion != next.reduce_motion
            || self.playing != next.playing
            || self.time.floor() != next.time.floor()
            || self.duration.floor() != next.duration.floor()
            || self.cover_pixels() != next.cover_pixels()
    }

    fn buttons(&self) -> Buttons {
        Buttons {
            playing: self.playing,
            liked: self.liked,
            english: self.english,
            actions: [
                self.can_prev.then_some(TaskbarAction::Previous),
                self.can_play.then_some(TaskbarAction::Toggle),
                self.can_next.then_some(TaskbarAction::Next),
                (self.can_like && self.revision != 0).then_some(TaskbarAction::Like {
                    revision: self.revision,
                }),
            ],
        }
    }

    fn elapsed_fraction(&self) -> f64 {
        if self.duration.is_finite() && self.time.is_finite() && self.duration > 0.0 {
            (self.time / self.duration).clamp(0.0, 1.0)
        } else {
            0.0
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Buttons {
    playing: bool,
    liked: bool,
    english: bool,
    actions: [Option<TaskbarAction>; 4],
}

impl Buttons {
    fn action(&self, id: u32) -> Option<TaskbarAction> {
        self.actions
            .get(id.checked_sub(FIRST_BUTTON)? as usize)
            .copied()
            .flatten()
    }

    fn labels(self) -> [&'static str; 4] {
        let previous = if self.english {
            "Previous track"
        } else {
            "Предыдущий трек"
        };
        let next = if self.english {
            "Next track"
        } else {
            "Следующий трек"
        };
        let toggle = match (self.english, self.playing) {
            (true, true) => "Pause",
            (true, false) => "Play",
            (false, true) => "На паузу",
            (false, false) => "Воспроизвести",
        };
        let like = match (self.english, self.liked) {
            (true, true) => "Unlike",
            (true, false) => "Like",
            (false, true) => "Убрать отметку «Нравится»",
            (false, false) => "Нравится",
        };
        [previous, toggle, next, like]
    }
}

pub(super) struct Taskbar {
    hwnd: HWND,
    state: TaskbarState,
    icons: [HICON; 6],
    icon_size: i32,
    explorer_window: HWND,
    shell: Option<ITaskbarList3>,
    published: Option<Buttons>,
    preview_enabled: bool,
    invalidate_preview: bool,
    system_motion: bool,
    hover: Option<Hover>,
    preview: Option<CachedFrame>,
}

struct Hover {
    opened: Instant,
    last_request: Instant,
}

impl Hover {
    fn request(previous: Option<Self>, now: Instant) -> Self {
        let opened = previous
            .filter(|hover| now.duration_since(hover.last_request) < HOVER_IDLE)
            .map_or(now, |hover| hover.opened);
        Self {
            opened,
            last_request: now,
        }
    }

    fn phase(&self) -> u64 {
        self.last_request.duration_since(self.opened).as_millis() as u64
    }
}

struct CachedFrame {
    width: i32,
    height: i32,
    phase: u64,
    frame: Frame,
}

impl Taskbar {
    pub(super) fn new(hwnd: HWND) -> Self {
        Self {
            hwnd,
            state: TaskbarState::default(),
            icons: [null_mut(); 6],
            icon_size: 0,
            explorer_window: null_mut(),
            shell: None,
            published: None,
            preview_enabled: false,
            invalidate_preview: false,
            system_motion: false,
            hover: None,
            preview: None,
        }
    }

    pub(super) fn reset_registration(&mut self) {
        self.shell = None;
        self.published = None;
        self.preview_enabled = false;
        self.hover = None;
        self.preview = None;
    }

    pub(super) fn publish(&mut self) -> bool {
        self.observe_explorer(unsafe { GetShellWindow() });
        let dpi = unsafe { GetDpiForWindow(self.hwnd) }.max(96);
        let size = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, dpi) }.clamp(16, 64);
        let new_icons = size != self.icon_size;
        if new_icons {
            self.free_icons();
            self.icons = std::array::from_fn(|kind| icon(kind, size));
            self.icon_size = size;
        }
        let motion = animations_enabled();
        if self.system_motion != motion {
            self.system_motion = motion;
            self.invalidate();
        }
        if !self.preview_enabled {
            self.preview_enabled = iconic(self.hwnd, true);
            self.invalidate();
        }
        let hwnd = ComHwnd(self.hwnd);
        let buttons = self.state.buttons();
        if let Some(shell) = &self.shell {
            if self.published == Some(buttons) && !new_icons {
                return true;
            }
            if unsafe { shell.ThumbBarUpdateButtons(hwnd, &self.native_buttons(buttons)) }.is_ok() {
                self.published = Some(buttons);
                return true;
            }
            self.shell = None;
        }

        let Ok(shell) = (unsafe {
            CoCreateInstance::<_, ITaskbarList3>(&TaskbarList, None, CLSCTX_INPROC_SERVER)
        }) else {
            return false;
        };
        if unsafe { shell.HrInit() }.is_err() {
            return false;
        }
        let native_buttons = self.native_buttons(buttons);
        if unsafe { shell.ThumbBarAddButtons(hwnd, &native_buttons) }.is_ok()
            || unsafe { shell.ThumbBarUpdateButtons(hwnd, &native_buttons) }.is_ok()
        {
            self.shell = Some(shell);
            self.published = Some(buttons);
            true
        } else {
            false
        }
    }

    fn observe_explorer(&mut self, current: HWND) {
        if self.explorer_window != current {
            self.explorer_window = current;
            self.reset_registration();
        }
    }

    pub(super) fn update(&mut self, next: TaskbarState) {
        let changed = self.state.preview_changed(&next);
        if self.state.title != next.title
            || self.state.artist != next.artist
            || self.state.revision != next.revision
        {
            self.hover = None;
        }
        self.state = next;
        if changed {
            self.invalidate();
        }
    }

    fn invalidate(&mut self) {
        self.preview = None;
        if self.preview_enabled {
            self.invalidate_preview = true;
        }
    }

    pub(super) fn take_invalidation(&mut self) -> bool {
        std::mem::take(&mut self.invalidate_preview)
    }

    pub(super) fn click(&self, wparam: WPARAM, lparam: LPARAM) -> Option<TaskbarAction> {
        if lparam != 0 || (wparam as u32 >> 16) != THBN_CLICKED {
            return None;
        }
        self.published?.action(wparam as u16 as u32)
    }

    fn native_buttons(&self, buttons: Buttons) -> [THUMBBUTTON; 4] {
        let kinds = [
            0,
            if buttons.playing { 2 } else { 1 },
            3,
            if buttons.liked { 5 } else { 4 },
        ];
        let labels = buttons.labels();
        std::array::from_fn(|index| {
            let mut button = THUMBBUTTON {
                dwMask: THB_ICON | THB_FLAGS | THB_TOOLTIP,
                iId: FIRST_BUTTON + index as u32,
                hIcon: ComIcon(self.icons[kinds[index]]),
                dwFlags: if buttons.actions[index].is_some() {
                    THBF_ENABLED
                } else {
                    THBF_DISABLED
                },
                ..Default::default()
            };
            for (dst, unit) in button.szTip.iter_mut().zip(labels[index].encode_utf16()) {
                *dst = unit;
            }
            button
        })
    }

    pub(super) fn thumbnail(&mut self, lparam: LPARAM) -> Option<u32> {
        if !self.preview_enabled {
            return None;
        }
        let (width, height) = thumbnail_size(lparam);
        let now = Instant::now();
        let scrolling = self.system_motion && !self.state.reduce_motion;
        let phase = if scrolling {
            let hover = Hover::request(self.hover.take(), now);
            let phase = hover.phase();
            self.hover = Some(hover);
            phase
        } else {
            self.hover = None;
            0
        };
        let phase_key = if phase < SCROLL_PAUSE_MS { 0 } else { phase };
        if self.preview.as_ref().is_none_or(|cached| {
            cached.width != width
                || cached.height != height
                || (cached.frame.moving && phase_key != cached.phase)
        }) {
            self.preview = Some(CachedFrame {
                width,
                height,
                phase: phase_key,
                frame: preview_bitmap(width, height, &self.state, scrolling, phase)?,
            });
        }
        let frame = &self.preview.as_ref()?.frame;
        if unsafe { DwmSetIconicThumbnail(self.hwnd, frame.bitmap.handle, 0) } < 0 {
            self.hover = None;
            return None;
        }
        Some(if !frame.moving {
            0
        } else if phase < SCROLL_PAUSE_MS {
            120
        } else {
            40
        })
    }

    pub(super) fn has_animation_request(&self) -> bool {
        self.preview_enabled
            && self.system_motion
            && !self.state.reduce_motion
            && self
                .hover
                .as_ref()
                .is_some_and(|hover| hover.last_request.elapsed() < HOVER_IDLE)
    }

    pub(super) fn peek(&self) -> bool {
        if !self.preview_enabled {
            return false;
        }
        let mut area = RECT::default();
        if unsafe { GetClientRect(self.hwnd, &mut area) } == 0 {
            return false;
        }
        let (width, height) = (area.right - area.left, area.bottom - area.top);
        if width <= 0 || height <= 0 || i64::from(width) * i64::from(height) > 24_000_000 {
            return false;
        }
        let Some(mut bitmap) = Bitmap::new(width, height) else {
            return false;
        };
        let Some(dc) = BitmapDc::new(&bitmap) else {
            return false;
        };
        if unsafe { PrintWindow(self.hwnd, dc.handle, PW_CLIENTONLY | PW_RENDERFULLCONTENT) } == 0 {
            return false;
        }
        drop(dc);
        let pixels = bitmap.pixels(width, height);
        if !pixels
            .iter()
            .step_by(97)
            .any(|pixel| *pixel & 0x00ff_ffff != 0)
        {
            // Allow the native fallback if the compositor couldn't capture the window.
            return false;
        }
        for pixel in pixels {
            *pixel |= 0xff00_0000;
        }
        unsafe {
            DwmSetIconicLivePreviewBitmap(self.hwnd, bitmap.handle, null(), DWM_SIT_DISPLAYFRAME)
                >= 0
        }
    }

    fn free_icons(&mut self) {
        for handle in &mut self.icons {
            if !handle.is_null() {
                unsafe { DestroyIcon(*handle) };
                *handle = null_mut();
            }
        }
    }
}

fn thumbnail_size(lparam: LPARAM) -> (i32, i32) {
    let width = ((lparam as u32 >> 16) as i32).min(480);
    let height = (lparam as u16 as i32).min(width / 2);
    (width, height)
}

impl Drop for Taskbar {
    fn drop(&mut self) {
        self.free_icons();
    }
}

fn animations_enabled() -> bool {
    let mut enabled = 0i32;
    unsafe {
        SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION,
            0,
            (&mut enabled as *mut i32).cast(),
            0,
        ) != 0
            && enabled != 0
    }
}
fn iconic(hwnd: HWND, enabled: bool) -> bool {
    let enabled = i32::from(enabled);
    let status = |attribute| unsafe {
        DwmSetWindowAttribute(hwnd, attribute as u32, (&enabled as *const i32).cast(), 4) >= 0
    };
    status(DWMWA_HAS_ICONIC_BITMAP) && status(DWMWA_FORCE_ICONIC_REPRESENTATION)
}

struct Bitmap {
    handle: HBITMAP,
    pixels: *mut u32,
}

impl Bitmap {
    fn new(width: i32, height: i32) -> Option<Self> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = null_mut();
        let handle = unsafe {
            CreateDIBSection(
                null_mut(),
                &info,
                DIB_RGB_COLORS,
                &mut pixels,
                null_mut(),
                0,
            )
        };
        if handle.is_null() || pixels.is_null() {
            if !handle.is_null() {
                unsafe { DeleteObject(handle) };
            }
            return None;
        }
        Some(Self {
            handle,
            pixels: pixels.cast(),
        })
    }

    fn pixels(&mut self, width: i32, height: i32) -> &mut [u32] {
        unsafe { std::slice::from_raw_parts_mut(self.pixels, width as usize * height as usize) }
    }
}

impl Drop for Bitmap {
    fn drop(&mut self) {
        unsafe { DeleteObject(self.handle) };
    }
}

struct BitmapDc {
    handle: HDC,
    old: HGDIOBJ,
}

impl BitmapDc {
    fn new(bitmap: &Bitmap) -> Option<Self> {
        unsafe {
            let handle = CreateCompatibleDC(null_mut());
            if handle.is_null() {
                return None;
            }
            let old = SelectObject(handle, bitmap.handle);
            if old.is_null() || old as isize == -1 {
                DeleteDC(handle);
                return None;
            }
            Some(Self { handle, old })
        }
    }
}

impl Drop for BitmapDc {
    fn drop(&mut self) {
        unsafe {
            GdiFlush();
            SelectObject(self.handle, self.old);
            DeleteDC(self.handle);
        }
    }
}

fn icon(kind: usize, side: i32) -> HICON {
    let Some(mut bitmap) = Bitmap::new(side, side) else {
        return null_mut();
    };
    let stride = (side as usize).div_ceil(16) * 2;
    let mut mask = vec![0xffu8; stride * side as usize];
    let color = if kind == 5 {
        [255, 85, 0]
    } else {
        [242, 242, 242]
    };
    for (y, row) in bitmap
        .pixels(side, side)
        .chunks_exact_mut(side as usize)
        .enumerate()
    {
        for (x, pixel) in row.iter_mut().enumerate() {
            let samples = (0..16)
                .filter(|sample| {
                    let x = (x as f32 + (sample % 4) as f32 * 0.25 + 0.125) / side as f32;
                    let y = (y as f32 + (sample / 4) as f32 * 0.25 + 0.125) / side as f32;
                    glyph(kind, x, y)
                })
                .count() as u32;
            let convert = |channel: u8| (u32::from(channel) * samples / 16) as u8;
            *pixel = u32::from_be_bytes([
                convert(255),
                convert(color[0]),
                convert(color[1]),
                convert(color[2]),
            ]);
            if samples > 0 {
                mask[y * stride + x / 8] &= !(0x80 >> (x % 8));
            }
        }
    }
    unsafe {
        let mask = CreateBitmap(side, side, 1, 1, mask.as_ptr().cast());
        if mask.is_null() {
            return null_mut();
        }
        let icon = CreateIconIndirect(&ICONINFO {
            fIcon: 1,
            hbmMask: mask,
            hbmColor: bitmap.handle,
            ..Default::default()
        });
        DeleteObject(mask);
        icon
    }
}

fn glyph(kind: usize, x: f32, y: f32) -> bool {
    let triangle = |x: f32, start: f32, end: f32| {
        (start..=end).contains(&x) && (y - 0.5).abs() <= 0.29 * (end - x) / (end - start)
    };
    let solid_y = (0.25..=0.75).contains(&y);
    match kind {
        0 => glyph(3, 1.0 - x, y),
        1 => triangle(x, 0.31, 0.79),
        2 => solid_y && ((0.29..=0.43).contains(&x) || (0.57..=0.71).contains(&x)),
        3 => triangle(x, 0.22, 0.66) || (solid_y && (0.68..=0.79).contains(&x)),
        4 | 5 => {
            let inside = |scale: f32| {
                let x = (x - 0.5) * 3.2 * scale;
                let y = (0.56 - y) * 3.2 * scale;
                (x * x + y * y - 1.0).powi(3) - x * x * y.powi(3) <= 0.0
            };
            inside(1.0) && (kind == 5 || !inside(1.42))
        }
        _ => false,
    }
}

fn rgb(red: u8, green: u8, blue: u8) -> u32 {
    u32::from_le_bytes([red, green, blue, 0])
}

fn rect(left: i32, top: i32, right: i32, bottom: i32) -> RECT {
    RECT {
        left,
        top,
        right,
        bottom,
    }
}

struct Frame {
    bitmap: Bitmap,
    moving: bool,
}

struct Card {
    cover: RECT,
    left: i32,
    right: i32,
    title: i32,
    artist: i32,
    clock: i32,
    bar: RECT,
    clock_top: i32,
    radius: f32,
}

impl Card {
    fn new(width: i32, height: i32) -> Option<Self> {
        if !(96..=480).contains(&width) || !(30..=288).contains(&height) {
            return None;
        }
        let pad = (width / 22).max(5).min(height / 5);
        let gap = (width / 20).max(6);
        let side = (height - 2 * pad).min(width * 37 / 100);
        let top = (height - side) / 2;
        let cover = rect(pad, top, pad + side, top + side);
        let left = cover.right + gap;
        let right = width - pad;
        let title = ((width * 14 + 100) / 200).clamp(10, (side / 4).max(10));
        let artist = (title * 4 / 5).max(8);
        let clock = (title * 3 / 4).max(8);
        let bar_height = (width / 82).max(2);
        let bar = rect(left, cover.bottom - bar_height, right, cover.bottom);
        let clock_top = bar.top - (width / 42).max(3) - clock;
        let radius = (width as f32 * 0.031).min(side as f32 * 0.2);
        Some(Self {
            cover,
            left,
            right,
            title,
            artist,
            clock,
            bar,
            clock_top,
            radius,
        })
    }
}

#[derive(Clone, Copy)]
struct Fade {
    area: RECT,
    edge: i32,
    left: bool,
}

fn preview_bitmap(
    width: i32,
    height: i32,
    state: &TaskbarState,
    motion: bool,
    phase: u64,
) -> Option<Frame> {
    let card = Card::new(width, height)?;
    let mut bitmap = Bitmap::new(width, height)?;
    let dc = BitmapDc::new(&bitmap)?;
    let motion = motion && !state.reduce_motion;
    let playing = state.playing;
    let has_track = !state.title.trim().is_empty();
    let title = if has_track {
        &state.title
    } else {
        "SoundCloud Desktop"
    };
    let artist = if has_track {
        &state.artist
    } else if state.english {
        "Nothing playing"
    } else {
        "Ничего не играет"
    };
    let timing = has_track
        && state.duration.is_finite()
        && state.duration > 0.0
        && card.clock_top - card.cover.top >= card.title + 4;
    let title = clean_text(title);
    let artist = clean_text(artist);
    let hdc = dc.handle;
    let fades = unsafe {
        SetBkMode(hdc, TRANSPARENT as i32);
        fill(
            hdc,
            rect(0, 0, width, height),
            rgb(CARD_GRAY, CARD_GRAY, CARD_GRAY),
        );
        let lower = if timing {
            card.clock_top - 4
        } else {
            card.cover.bottom
        };
        let available = (lower - card.cover.top).max(card.title);
        let show_artist = !artist.is_empty() && available >= card.title + card.artist + 4;
        let title_step = card.title + 3;
        let mut lines = vec![title.as_str()];
        if !motion && available >= 2 * title_step + if show_artist { card.artist + 3 } else { 0 } {
            lines = in_font(hdc, card.title, FW_SEMIBOLD as i32, || {
                wrap_title(hdc, &title, card.right - card.left)
            });
        }
        let block = lines.len() as i32 * title_step + if show_artist { card.artist + 2 } else { 0 };
        let mut top = card.cover.top + ((available - block) / 2).max(0);
        let title_color = rgb(251, 250, 249);
        let artist_color = rgb(177, 174, 173);
        let mut fades = Vec::new();
        in_font(hdc, card.title, FW_SEMIBOLD as i32, || {
            SetTextColor(hdc, title_color);
            for line in lines {
                let area = rect(card.left, top, card.right, (top + title_step).min(lower));
                fades.extend(draw_line(hdc, line, area, width, motion, phase));
                top += title_step;
            }
        });
        if show_artist {
            let area = rect(
                card.left,
                top + 1,
                card.right,
                (top + card.artist + 4).min(lower),
            );
            in_font(hdc, card.artist, FW_NORMAL as i32, || {
                SetTextColor(hdc, artist_color);
                fades.extend(draw_line(hdc, &artist, area, width, motion, phase));
            });
        }
        if timing {
            let prefix = if playing { 0 } else { card.clock + 3 };
            if !playing {
                let pause_height = (card.clock * 2 / 3).max(5);
                let pause_top = card.clock_top + (card.clock - pause_height) / 2 + 1;
                let stroke = (card.clock / 5).max(2);
                for x in [card.left, card.left + stroke + 2] {
                    fill(
                        hdc,
                        rect(x, pause_top, x + stroke, pause_top + pause_height),
                        artist_color,
                    );
                }
            }
            let clock = format!(
                "{} / {}",
                clock_text(state.time.clamp(0.0, state.duration)),
                clock_text(state.duration)
            );
            in_font(hdc, card.clock, FW_NORMAL as i32, || {
                SetTextColor(hdc, artist_color);
                let area = rect(card.left + prefix, card.clock_top, card.right, card.bar.top);
                draw_line(hdc, &clock, area, width, false, 0);
            });
            fill(hdc, card.bar, rgb(64, 62, 61));
            let completed =
                ((card.right - card.left) as f64 * state.elapsed_fraction()).round() as i32;
            let accent = if playing {
                rgb(255, 85, 0)
            } else {
                rgb(193, 111, 76)
            };
            fill(
                hdc,
                rect(
                    card.left,
                    card.bar.top,
                    card.left + completed,
                    card.bar.bottom,
                ),
                accent,
            );
        }
        fades
    };
    drop(dc);
    let pixels = bitmap.pixels(width, height);
    for pixel in &mut *pixels {
        *pixel |= 0xff00_0000;
    }
    for fade in &fades {
        fade_line(pixels, width as usize, *fade);
    }
    draw_cover(pixels, width as usize, &card, state.cover_pixels());
    Some(Frame {
        bitmap,
        moving: !fades.is_empty(),
    })
}

fn clock_text(seconds: f64) -> String {
    let seconds = if seconds.is_finite() {
        seconds.max(0.0) as u64
    } else {
        0
    };
    if seconds >= 3600 {
        format!(
            "{}:{:02}:{:02}",
            seconds / 3600,
            seconds / 60 % 60,
            seconds % 60
        )
    } else {
        format!("{}:{:02}", seconds / 60, seconds % 60)
    }
}

fn clean_text(text: &str) -> String {
    text.chars()
        .filter(|ch| !ch.is_control())
        .take(200)
        .collect()
}

unsafe fn fill(dc: HDC, area: RECT, color: u32) {
    if area.right <= area.left || area.bottom <= area.top {
        return;
    }
    let brush = unsafe { CreateSolidBrush(color) };
    if !brush.is_null() {
        unsafe {
            FillRect(dc, &area, brush);
            DeleteObject(brush);
        }
    }
}

unsafe fn in_font<T>(dc: HDC, size: i32, weight: i32, draw: impl FnOnce() -> T) -> T {
    let font = unsafe {
        CreateFontW(
            -size,
            0,
            0,
            0,
            weight,
            0,
            0,
            0,
            DEFAULT_CHARSET.into(),
            0,
            0,
            ANTIALIASED_QUALITY.into(),
            0,
            w!("Segoe UI"),
        )
    };
    if font.is_null() {
        return draw();
    }
    let old = unsafe { SelectObject(dc, font) };
    let output = draw();
    unsafe {
        if !old.is_null() && old as isize != -1 {
            SelectObject(dc, old);
        }
        DeleteObject(font);
    }
    output
}

unsafe fn span(dc: HDC, text: &[u16]) -> i32 {
    let mut size = SIZE::default();
    unsafe { GetTextExtentPoint32W(dc, text.as_ptr(), text.len() as i32, &mut size) };
    size.cx
}

unsafe fn wrap_title(dc: HDC, title: &str, width: i32) -> Vec<&str> {
    if unsafe { span(dc, &title.encode_utf16().collect::<Vec<_>>()) } <= width {
        return vec![title];
    }
    let Some((end, _)) = title.match_indices(char::is_whitespace)
        .take_while(|(end, _)| unsafe { span(dc, &title[..*end].encode_utf16().collect::<Vec<_>>()) } <= width)
        .last()
    else { return vec![title] };
    if end == 0 {
        return vec![title];
    }
    vec![title[..end].trim_end(), title[end..].trim_start()]
}

unsafe fn draw_line(
    dc: HDC,
    text: &str,
    mut area: RECT,
    width: i32,
    motion: bool,
    phase: u64,
) -> Option<Fade> {
    let room = area.right - area.left;
    if text.is_empty() || room <= 0 || area.bottom <= area.top {
        return None;
    }
    let text: Vec<u16> = text.encode_utf16().collect();
    let measured = unsafe { span(dc, &text) };
    if !motion || measured <= room {
        unsafe {
            DrawTextW(
                dc,
                text.as_ptr(),
                text.len() as i32,
                &mut area,
                DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX,
            );
        }
        return None;
    }
    let speed = width as f64 * 30.0 / 200.0;
    let repeat = measured + (width * 32 / 200);
    let cycle = SCROLL_PAUSE_MS + (f64::from(repeat) * 1000.0 / speed).ceil() as u64;
    let elapsed = (phase % cycle).saturating_sub(SCROLL_PAUSE_MS);
    let shift = (elapsed as f64 * speed / 1000.0).round() as i32;
    for start in [area.left - shift, area.left - shift + repeat] {
        unsafe {
            ExtTextOutW(
                dc,
                start,
                area.top,
                ETO_CLIPPED,
                &area,
                text.as_ptr(),
                text.len() as u32,
                null(),
            )
        };
    }
    Some(Fade {
        area,
        edge: (width / 25).min(room / 3),
        left: shift > 0,
    })
}

fn fade_line(pixels: &mut [u32], width: usize, fade: Fade) {
    if fade.edge < 2 {
        return;
    }
    for row in pixels
        .chunks_exact_mut(width)
        .skip(fade.area.top as usize)
        .take((fade.area.bottom - fade.area.top) as usize)
    {
        for step in 0..fade.edge {
            let strength = step as f32 / fade.edge as f32;
            let mix = |pixel: u32| {
                let [_, r, g, b] = pixel.to_be_bytes();
                let blend = |channel: u8| mix_channel(CARD_GRAY, f32::from(channel), strength);
                u32::from_be_bytes([255, blend(r), blend(g), blend(b)])
            };
            let right = (fade.area.right - 1 - step) as usize;
            row[right] = mix(row[right]);
            if fade.left {
                let left = (fade.area.left + step) as usize;
                row[left] = mix(row[left]);
            }
        }
    }
}

fn mix_channel(base: u8, top: f32, alpha: f32) -> u8 {
    (f32::from(base) + (top - f32::from(base)) * alpha).round() as u8
}

fn draw_cover(canvas: &mut [u32], width: usize, card: &Card, cover: Option<&[u8; COVER_BYTES]>) {
    let area = card.cover;
    let side = (area.right - area.left) as f32;
    let radius = card.radius;
    for (dy, row) in canvas
        .chunks_exact_mut(width)
        .skip(area.top as usize)
        .take(side as usize)
        .enumerate()
    {
        for (dx, pixel) in row[area.left as usize..area.right as usize]
            .iter_mut()
            .enumerate()
        {
            let x = dx as f32 + 0.5;
            let y = dy as f32 + 0.5;
            let edge_x = x - x.clamp(radius, side - radius);
            let edge_y = y - y.clamp(radius, side - radius);
            let coverage = (radius + 0.5 - edge_x.hypot(edge_y)).clamp(0.0, 1.0);
            if coverage <= 0.0 {
                continue;
            }
            let channels = if let Some(cover) = cover {
                let rgba = sample_cover(cover, x / side, y / side);
                [0, 1, 2].map(|index| f32::from(mix_channel(34, rgba[index], rgba[3] / 255.0)))
            } else {
                let x = x / side - 0.5;
                let y = y / side - 0.5;
                let circle = x.hypot(y);
                let stem = (0.027..0.072).contains(&x) && (-0.19..0.105).contains(&y);
                let flag = (0.035..0.172).contains(&x) && (-0.19..-0.13).contains(&y);
                let note = ((x + 0.026) / 0.10).powi(2) + ((y - 0.106) / 0.063).powi(2) <= 1.0;
                let shade = if stem || flag || note {
                    149.0
                } else if (0.305..=0.319).contains(&circle) {
                    55.0
                } else {
                    34.0
                };
                [shade; 3]
            };
            let [r, g, b] = channels.map(|component| mix_channel(CARD_GRAY, component, coverage));
            *pixel = u32::from_be_bytes([255, r, g, b]);
        }
    }
}

fn sample_cover(cover: &[u8; COVER_BYTES], x: f32, y: f32) -> [f32; 4] {
    let last = (COVER_SIDE - 1) as f32;
    let (x, y) = (
        (x * COVER_SIDE as f32 - 0.5).clamp(0.0, last),
        (y * COVER_SIDE as f32 - 0.5).clamp(0.0, last),
    );
    let (x0, y0) = (x as usize, y as usize);
    let (x1, y1) = ((x0 + 1).min(COVER_SIDE - 1), (y0 + 1).min(COVER_SIDE - 1));
    let (dx, dy) = (x.fract(), y.fract());
    let channel = |x, y, channel| f32::from(cover[(y * COVER_SIDE + x) * 4 + channel]);
    std::array::from_fn(|i| {
        let top = channel(x0, y0, i) * (1.0 - dx) + channel(x1, y0, i) * dx;
        let bottom = channel(x0, y1, i) * (1.0 - dx) + channel(x1, y1, i) * dx;
        top * (1.0 - dy) + bottom * dy
    })
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disabled_actions_cannot_reach_the_site() {
        let state = TaskbarState {
            can_play: true,
            can_like: true,
            ..Default::default()
        };
        let buttons = state.buttons();
        assert_eq!(buttons.action(FIRST_BUTTON), None);
        assert_eq!(
            buttons.action(FIRST_BUTTON + 1),
            Some(TaskbarAction::Toggle)
        );
        assert_eq!(buttons.action(FIRST_BUTTON + 3), None);
        assert_eq!(buttons.action(u32::MAX), None);
    }

    #[test]
    fn queued_like_keeps_the_revision_published_when_the_button_was_clicked() {
        let shown = TaskbarState {
            revision: 42,
            can_like: true,
            ..Default::default()
        };
        let mut taskbar = Taskbar::new(null_mut());
        taskbar.published = Some(shown.buttons());
        taskbar.state = shown;
        let like = ((THBN_CLICKED << 16) | (FIRST_BUTTON + 3)) as WPARAM;
        let queued = taskbar.click(like, 0).unwrap();
        let next = TaskbarState {
            revision: 43,
            can_like: true,
            ..Default::default()
        };
        taskbar.update(next);

        assert_eq!(queued, TaskbarAction::Like { revision: 42 });
        assert_ne!(
            queued,
            TaskbarAction::Like {
                revision: taskbar.state.revision
            }
        );
        // The shell hasn't published the new revision. A click on the old button must
        // carry the old revision even though the next track is already in our model.
        assert_eq!(taskbar.click(like, 0), Some(queued));
        taskbar.published = Some(taskbar.state.buttons());
        assert_eq!(
            taskbar.click(like, 0),
            Some(TaskbarAction::Like { revision: 43 })
        );
        assert_eq!(taskbar.click(like, 1), None);
    }

    #[test]
    fn explorer_restart_discards_old_registration_but_keeps_current_track() {
        let mut taskbar = Taskbar::new(null_mut());
        let mut handles = [0u8; 2];
        let old = (&mut handles[0] as *mut u8).cast();
        let current = (&mut handles[1] as *mut u8).cast();
        taskbar.observe_explorer(old);
        taskbar.state = TaskbarState {
            can_play: true,
            title: "Трек".into(),
            ..Default::default()
        };
        taskbar.published = Some(taskbar.state.buttons());
        taskbar.preview_enabled = true;
        taskbar.observe_explorer(old);
        assert!(taskbar.published.is_some());
        taskbar.observe_explorer(current);
        assert!(taskbar.published.is_none());
        assert!(!taskbar.preview_enabled);
        assert_eq!(taskbar.state.title, "Трек");
        assert!(taskbar.state.buttons().actions[1].is_some());
    }

    #[test]
    fn progress_accepts_only_finite_values() {
        let mut state = TaskbarState {
            time: 23.0,
            duration: 10.0,
            ..Default::default()
        };
        assert_eq!(state.elapsed_fraction(), 1.0);
        state.duration = f64::NAN;
        assert_eq!(state.elapsed_fraction(), 0.0);
    }

    #[test]
    fn preview_invalidates_when_a_valid_cover_changes_or_disappears() {
        let empty = TaskbarState::default();
        let covered = TaskbarState {
            cover: Some(Arc::from(vec![0; COVER_BYTES])),
            ..TaskbarState::default()
        };
        let copy = TaskbarState {
            cover: Some(Arc::from(vec![0; COVER_BYTES])),
            ..TaskbarState::default()
        };
        let replacement = TaskbarState {
            cover: Some(Arc::from(vec![255; COVER_BYTES])),
            ..TaskbarState::default()
        };
        let malformed = TaskbarState {
            cover: Some(Arc::from(vec![255; COVER_BYTES - 1])),
            ..TaskbarState::default()
        };
        assert!(empty.preview_changed(&covered));
        assert!(!covered.preview_changed(&copy));
        assert!(covered.preview_changed(&replacement));
        assert!(covered.preview_changed(&malformed));
        assert!(!empty.preview_changed(&malformed));
    }

    #[test]
    fn offscreen_preview_renders_rgba_within_the_cover_area() {
        let state = TaskbarState {
            title: "Тест".into(),
            cover: Some(Arc::from([255, 85, 0, 255].repeat(COVER_SIDE * COVER_SIDE))),
            time: 60.0,
            duration: 120.0,
            playing: true,
            ..TaskbarState::default()
        };
        let (width, height) = (200, 100);
        let card = Card::new(width, height).unwrap();
        let frame = preview_bitmap(width, height, &state, false, 0).unwrap();
        let pixel = |x, y| unsafe { *frame.bitmap.pixels.add((y * width + x) as usize) };
        assert_eq!(pixel(card.cover.left, card.cover.top), 0xff18_1818);
        assert_eq!(
            pixel(card.cover.left + 10, card.cover.top + 10),
            0xffff_5500
        );
        assert_eq!(pixel(card.cover.left - 1, card.cover.top + 10), 0xff18_1818);
        assert_eq!(pixel(card.bar.left + 4, card.bar.top), 0xffff_5500);
        assert_eq!(pixel(card.bar.right - 4, card.bar.top), 0xff40_3e3d);
        let corner: Vec<_> = (0..8)
            .flat_map(|y| (0..8).map(move |x| pixel(card.cover.left + x, card.cover.top + y)))
            .collect();
        assert!(corner
            .iter()
            .any(|color| *color != 0xff18_1818 && *color != 0xffff_5500));
        assert!(preview_bitmap(481, 280, &state, false, 0).is_none());
    }

    #[test]
    fn thumbnail_fits_requested_pixels_and_keeps_most_width_for_text() {
        for (requested, width, height) in [(200, 200, 100), (300, 300, 150), (640, 480, 240)] {
            let lparam = ((requested << 16) | 270) as LPARAM;
            assert_eq!(thumbnail_size(lparam), (width, height));
            let card = Card::new(width, height).unwrap();
            let side = card.cover.right - card.cover.left;
            assert_eq!(side, card.cover.bottom - card.cover.top);
            assert!((36..=38).contains(&(side * 100 / width)));
            assert!((card.right - card.left) * 100 / width >= 48);
        }
        assert_eq!(thumbnail_size(((300 << 16) | 115) as LPARAM), (300, 115));
    }

    #[test]
    fn marquee_only_moves_after_the_initial_pause_and_respects_reduced_motion() {
        let mut state = TaskbarState {
            title: "A long title with enough words to fill more than two full rows".into(),
            artist: "Example artist".into(),
            time: 15.0,
            duration: 160.0,
            ..TaskbarState::default()
        };
        let (width, height) = (200, 120);
        let mut pause = preview_bitmap(width, height, &state, true, 1200).unwrap();
        let mut start = preview_bitmap(width, height, &state, true, 0).unwrap();
        let mut moving = preview_bitmap(width, height, &state, true, 2150).unwrap();
        assert!(moving.moving);
        assert_eq!(
            start.bitmap.pixels(width, height),
            pause.bitmap.pixels(width, height)
        );
        assert_ne!(
            moving.bitmap.pixels(width, height),
            start.bitmap.pixels(width, height)
        );
        state.reduce_motion = true;
        let mut static_start = preview_bitmap(width, height, &state, true, 0).unwrap();
        let mut static_end = preview_bitmap(width, height, &state, true, 2200).unwrap();
        assert!(!static_start.moving);
        assert_eq!(
            static_start.bitmap.pixels(width, height),
            static_end.bitmap.pixels(width, height)
        );
    }

    #[test]
    fn hover_resets_its_phase_after_windows_stops_requesting_frames() {
        let now = Instant::now();
        let hover = Hover::request(None, now);
        let continued = Hover::request(Some(hover), now + Duration::from_millis(100));
        assert_eq!(continued.phase(), 100);
        let restarted = Hover::request(Some(continued), now + Duration::from_millis(600));
        assert_eq!(restarted.phase(), 0);
    }

    #[test]
    fn buttons_have_english_and_russian_labels_and_aa_glyphs() {
        let russian = TaskbarState {
            playing: true,
            liked: true,
            ..Default::default()
        }
        .buttons();
        let english = TaskbarState {
            playing: true,
            liked: true,
            english: true,
            ..Default::default()
        }
        .buttons();
        assert_eq!(
            russian.labels(),
            [
                "Предыдущий трек",
                "На паузу",
                "Следующий трек",
                "Убрать отметку «Нравится»"
            ]
        );
        assert_eq!(
            english.labels(),
            ["Previous track", "Pause", "Next track", "Unlike"]
        );
        for size in [16, 24, 32] {
            for kind in 0..6 {
                let handle = icon(kind, size);
                assert!(!handle.is_null());
                unsafe { DestroyIcon(handle) };
            }
        }
    }

    #[test]
    fn save_offscreen_card_examples_when_requested() {
        let Some(dir) = std::env::var_os("VOLNA_TASKBAR_RENDER_DIR").map(std::path::PathBuf::from)
        else {
            return;
        };
        let cover: Vec<_> = (0..COVER_SIDE * COVER_SIDE)
            .flat_map(|i| {
                let u = (i % COVER_SIDE) as f32 / 64.0;
                let v = (i / COVER_SIDE) as f32 / 64.0;
                let wave = (v - 0.47 - (u * 10.0).sin() * 0.12).abs();
                let glow = (1.0 - wave * 4.0).max(0.0).powi(3) * (1.0 - u * 0.5);
                [
                    (27.0 + glow * 140.0 + v * 40.0) as u8,
                    (14.0 + glow * 150.0 + u * 45.0) as u8,
                    (65.0 + glow * 158.0) as u8,
                    255,
                ]
            })
            .collect();
        let active = TaskbarState {
            title: "Moonrise".into(),
            artist: "Lunar Arcade".into(),
            cover: Some(Arc::from(cover)),
            time: 98.0,
            duration: 246.0,
            playing: true,
            ..Default::default()
        };
        let paused = TaskbarState {
            title: "После последнего поезда через весь спящий город".into(),
            artist: "Дальний свет".into(),
            playing: false,
            reduce_motion: true,
            cover: None,
            ..active.clone()
        };
        let scrolling = TaskbarState {
            cover: active.cover.clone(),
            reduce_motion: false,
            ..paused.clone()
        };
        for (file, width, height, state, phase) in [
            ("taskbar-200-playing.bmp", 200, 100, &active, 0),
            ("taskbar-300-paused-no-cover.bmp", 300, 150, &paused, 0),
            ("taskbar-480-playing.bmp", 480, 240, &active, 0),
            ("taskbar-300-marquee-start.bmp", 300, 150, &scrolling, 0),
            ("taskbar-300-marquee-shift.bmp", 300, 150, &scrolling, 2500),
        ] {
            let mut frame = preview_bitmap(width, height, state, true, phase).unwrap();
            let pixels = frame.bitmap.pixels(width, height);
            let mut bmp = vec![0; 54];
            bmp[..2].copy_from_slice(b"BM");
            let size = (pixels.len() * 4) as u32;
            bmp[2..6].copy_from_slice(&(54 + size).to_le_bytes());
            bmp[10..14].copy_from_slice(&54u32.to_le_bytes());
            bmp[14..18].copy_from_slice(&40u32.to_le_bytes());
            bmp[18..22].copy_from_slice(&width.to_le_bytes());
            bmp[22..26].copy_from_slice(&(-height).to_le_bytes());
            bmp[26..28].copy_from_slice(&1u16.to_le_bytes());
            bmp[28..30].copy_from_slice(&32u16.to_le_bytes());
            bmp.extend(pixels.iter().flat_map(|pixel| pixel.to_le_bytes()));
            std::fs::write(dir.join(file), bmp).unwrap();
        }
    }
}
