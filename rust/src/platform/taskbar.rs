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

use crate::{
    site_state::{RepeatMode, ShuffleMode},
    transport::{TASKBAR_COVER_BYTES as COVER_BYTES, TASKBAR_COVER_SIDE as COVER_SIDE},
};

const PREVIOUS_BUTTON: u32 = 0x5640;
const TOGGLE_BUTTON: u32 = 0x5641;
const NEXT_BUTTON: u32 = 0x5642;
// 0x5643 used to be Like. A delayed click on it must have no effect.
const SHUFFLE_BUTTON: u32 = 0x5644;
const REPEAT_BUTTON: u32 = 0x5645;
const BUTTON_IDS: [u32; 5] = [
    SHUFFLE_BUTTON,
    PREVIOUS_BUTTON,
    TOGGLE_BUTTON,
    NEXT_BUTTON,
    REPEAT_BUTTON,
];
const SCROLL_PAUSE_MS: u64 = 1500;
const HOVER_IDLE: Duration = Duration::from_millis(450);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskbarAction {
    Previous,
    Toggle,
    Next,
    Shuffle {
        revision: u64,
        expected: ShuffleMode,
    },
    Repeat {
        revision: u64,
        expected: RepeatMode,
    },
}

#[derive(Clone, Debug, Default)]
pub struct TaskbarState {
    /// Assigned by the host for the current player context. Zero disables mode changes.
    pub revision: u64,
    pub english: bool,
    pub reduce_motion: bool,
    pub title: String,
    pub artist: String,
    pub cover: Option<Arc<[u8]>>,
    pub time: f64,
    pub duration: f64,
    pub playing: bool,
    pub shuffle: Option<ShuffleMode>,
    pub repeat: Option<RepeatMode>,
    pub can_play: bool,
    pub can_prev: bool,
    pub can_next: bool,
}

impl TaskbarState {
    fn cover_pixels(&self) -> Option<&[u8; COVER_BYTES]> {
        self.cover.as_deref()?.try_into().ok()
    }

    fn cover_changed(&self, next: &Self) -> bool {
        match (&self.cover, &next.cover) {
            (Some(current), Some(next)) if Arc::ptr_eq(current, next) => false,
            _ => self.cover_pixels() != next.cover_pixels(),
        }
    }

    fn preview_changed(&self, next: &Self) -> bool {
        self.title != next.title
            || self.artist != next.artist
            || self.english != next.english
            || self.reduce_motion != next.reduce_motion
            || self.time.floor() != next.time.floor()
            || self.duration.floor() != next.duration.floor()
    }

    fn buttons(&self) -> Buttons {
        let revision = self.revision;
        Buttons {
            playing: self.playing,
            shuffle: self.shuffle,
            repeat: self.repeat,
            english: self.english,
            actions: [
                self.shuffle
                    .filter(|_| revision != 0)
                    .map(|expected| TaskbarAction::Shuffle { revision, expected }),
                self.can_prev.then_some(TaskbarAction::Previous),
                self.can_play.then_some(TaskbarAction::Toggle),
                self.can_next.then_some(TaskbarAction::Next),
                self.repeat
                    .filter(|_| revision != 0)
                    .map(|expected| TaskbarAction::Repeat { revision, expected }),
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
    shuffle: Option<ShuffleMode>,
    repeat: Option<RepeatMode>,
    english: bool,
    actions: [Option<TaskbarAction>; BUTTON_IDS.len()],
}

impl Buttons {
    fn action(&self, id: u32) -> Option<TaskbarAction> {
        self.actions[BUTTON_IDS.iter().position(|&button| button == id)?]
    }

    fn labels(self) -> [&'static str; BUTTON_IDS.len()] {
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
        let shuffle = match self.shuffle {
            Some(ShuffleMode::Smart) => (
                "Smart shuffle. Play in order",
                "Умное перемешивание. Играть по порядку",
            ),
            Some(ShuffleMode::Shuffle) => (
                "Shuffle. Turn smart shuffle on",
                "Перемешивание. Включить умное перемешивание",
            ),
            Some(ShuffleMode::Order) => (
                "In order. Turn shuffle on",
                "По порядку. Включить перемешивание",
            ),
            Some(ShuffleMode::On) => ("Turn shuffle off", "Выключить перемешивание"),
            Some(ShuffleMode::Off) | None => ("Shuffle queue", "Перемешать очередь"),
        };
        let repeat = match self.repeat {
            Some(RepeatMode::One) => ("Repeat track", "Повтор трека"),
            Some(RepeatMode::All) => ("Repeat queue", "Повтор очереди"),
            Some(RepeatMode::Off) | None => ("Repeat off", "Повтор выключен"),
        };
        let localized = |(en, ru)| if self.english { en } else { ru };
        [
            localized(shuffle),
            previous,
            toggle,
            next,
            localized(repeat),
        ]
    }

    fn glyphs(self) -> [Glyph; BUTTON_IDS.len()] {
        [
            match self.shuffle {
                Some(ShuffleMode::Smart) => Glyph::SmartShuffle,
                Some(ShuffleMode::Shuffle | ShuffleMode::On) => Glyph::ShuffleOn,
                _ => Glyph::ShuffleOff,
            },
            Glyph::Previous,
            if self.playing {
                Glyph::Pause
            } else {
                Glyph::Play
            },
            Glyph::Next,
            match self.repeat {
                Some(RepeatMode::One) => Glyph::RepeatOne,
                Some(RepeatMode::All) => Glyph::RepeatAll,
                _ => Glyph::RepeatOff,
            },
        ]
    }
}

pub(super) struct Taskbar {
    hwnd: HWND,
    state: TaskbarState,
    icons: [HICON; Glyph::ALL.len()],
    icon_size: i32,
    explorer_window: HWND,
    shell: Option<ITaskbarList3>,
    published: Option<Buttons>,
    preview_enabled: bool,
    invalidate_preview: bool,
    system_motion: bool,
    hover: Option<Hover>,
    panorama: Option<Panorama>,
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
            icons: [null_mut(); Glyph::ALL.len()],
            icon_size: 0,
            explorer_window: null_mut(),
            shell: None,
            published: None,
            preview_enabled: false,
            invalidate_preview: false,
            system_motion: false,
            hover: None,
            panorama: None,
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
        if new_icons && !self.load_icons(size) {
            return false;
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
            self.published = None;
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
        let cover_changed = self.state.cover_changed(&next);
        if cover_changed {
            self.panorama = None;
        }
        let changed = cover_changed || self.state.preview_changed(&next);
        if self.state.title != next.title || self.state.artist != next.artist {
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

    fn native_buttons(&self, buttons: Buttons) -> [THUMBBUTTON; BUTTON_IDS.len()] {
        let glyphs = buttons.glyphs();
        let labels = buttons.labels();
        std::array::from_fn(|index| {
            let mut button = THUMBBUTTON {
                dwMask: THB_ICON | THB_FLAGS | THB_TOOLTIP,
                iId: BUTTON_IDS[index],
                hIcon: ComIcon(self.icons[glyphs[index] as usize]),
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
            if self
                .panorama
                .as_ref()
                .is_none_or(|background| background.width != width || background.height != height)
            {
                self.panorama = Some(Panorama::new(width, height, self.state.cover_pixels())?);
            }
            self.preview = Some(CachedFrame {
                width,
                height,
                phase: phase_key,
                frame: self
                    .panorama
                    .as_ref()?
                    .frame(&self.state, scrolling, phase)?,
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

    fn load_icons(&mut self, size: i32) -> bool {
        if size == self.icon_size {
            return true;
        }
        self.free_icons();
        self.icons = Glyph::ALL.map(|glyph| icon(glyph, size));
        if self.icons.iter().any(|handle| handle.is_null()) {
            self.free_icons();
            return false;
        }
        self.icon_size = size;
        true
    }

    fn free_icons(&mut self) {
        self.icon_size = 0;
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(usize)]
enum Glyph {
    ShuffleOff,
    ShuffleOn,
    SmartShuffle,
    Previous,
    Play,
    Pause,
    Next,
    RepeatOff,
    RepeatAll,
    RepeatOne,
}

impl Glyph {
    const ALL: [Self; 10] = [
        Self::ShuffleOff,
        Self::ShuffleOn,
        Self::SmartShuffle,
        Self::Previous,
        Self::Play,
        Self::Pause,
        Self::Next,
        Self::RepeatOff,
        Self::RepeatAll,
        Self::RepeatOne,
    ];

    fn sample(self, point: Point) -> Option<[u8; 3]> {
        let (x, y) = point;
        if matches!(self, Self::Play | Self::Pause) {
            if (x - 12.0).powi(2) + (y - 12.0).powi(2) > 11.5f32.powi(2) {
                return None;
            }
            let ink = ((x - 2.4) / 0.8, (y - 2.4) / 0.8);
            let dark = match self {
                Self::Play => rounded_triangle(ink, [(8.8, 5.8), (18.8, 12.0), (8.8, 18.2)]),
                _ => [8.8, 15.2].into_iter().any(|center| {
                    let dx = ((ink.0 - center).abs() - 0.8).max(0.0);
                    let dy = ((ink.1 - 12.0).abs() - 6.0).max(0.0);
                    dx * dx + dy * dy <= 1.0
                }),
            };
            return Some(if dark { [0x12; 3] } else { [0xff; 3] });
        }

        let covered = match self {
            Self::Previous | Self::Next => {
                let point = if self == Self::Next {
                    (24.0 - x, y)
                } else {
                    point
                };
                rounded_stroke(point, &[(6.0, 6.1), (6.0, 17.9)], 0.825)
                    || rounded_triangle(point, [(19.1, 6.4), (9.9, 12.0), (19.1, 17.6)])
            }
            Self::ShuffleOff | Self::ShuffleOn => shuffle_shape(point, false),
            Self::SmartShuffle => shuffle_shape(point, true),
            Self::RepeatOff | Self::RepeatAll | Self::RepeatOne => {
                repeat_shape(point)
                    || (self == Self::RepeatOne
                        && rounded_stroke(point, &[(10.7, 10.9), (12.2, 9.9), (12.2, 14.8)], 0.95))
            }
            Self::Play | Self::Pause => unreachable!(),
        };
        let active = matches!(
            self,
            Self::ShuffleOn | Self::SmartShuffle | Self::RepeatAll | Self::RepeatOne
        );
        covered.then_some(if active {
            [0xff, 0x60, 0x12]
        } else {
            [0xd3; 3]
        })
    }
}

type Point = (f32, f32);

fn rounded_stroke((x, y): Point, path: &[Point], radius: f32) -> bool {
    path.windows(2).any(|line| {
        let [(ax, ay), (bx, by)] = [line[0], line[1]];
        let (dx, dy) = (bx - ax, by - ay);
        let t = (((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)).clamp(0.0, 1.0);
        (x - ax - t * dx).powi(2) + (y - ay - t * dy).powi(2) <= radius * radius
    })
}

fn polygon((x, y): Point, path: &[Point]) -> bool {
    path.iter()
        .copied()
        .zip(path.iter().copied().cycle().skip(1))
        .fold(false, |inside, ((ax, ay), (bx, by))| {
            inside ^ ((ay > y) != (by > y) && x < (bx - ax) * (y - ay) / (by - ay) + ax)
        })
}

fn rounded_triangle(point: Point, triangle: [Point; 3]) -> bool {
    polygon(point, &triangle)
        || rounded_stroke(
            point,
            &[triangle[0], triangle[1], triangle[2], triangle[0]],
            0.8,
        )
}

// These paths are based on the 24 × 24 player icons. Short segments preserve the
// curves while supersampling keeps the rounded strokes readable at 16 pixels.
fn shuffle_shape((x, y): Point, smart: bool) -> bool {
    let stroke = |path| rounded_stroke((x, y), path, 0.9);
    if smart {
        let star = [
            (7.0, 0.7),
            (8.3, 3.2),
            (10.9, 4.3),
            (8.3, 5.4),
            (7.0, 8.0),
            (5.7, 5.4),
            (3.1, 4.3),
            (5.7, 3.2),
        ];
        return polygon((x, y), &star)
            || stroke(&[(2.0, 7.3), (4.0, 7.3), (5.7, 7.7), (7.2, 8.9), (8.4, 10.2)][..])
            || stroke(&[
                (2.0, 18.0),
                (4.0, 18.0),
                (5.8, 17.6),
                (7.5, 16.3),
                (9.1, 14.1),
                (11.0, 11.3),
            ])
            || stroke(&[
                (13.5, 7.8),
                (14.8, 6.6),
                (16.1, 6.1),
                (17.0, 6.0),
                (21.0, 6.0),
            ])
            || stroke(&[
                (13.8, 15.3),
                (15.1, 17.1),
                (16.3, 17.8),
                (17.8, 18.0),
                (21.0, 18.0),
            ])
            || stroke(&[(18.0, 3.0), (21.0, 6.0), (18.0, 9.0)])
            || stroke(&[(18.0, 15.0), (21.0, 18.0), (18.0, 21.0)]);
    }
    stroke(&[(3.0, 6.5), (5.3, 6.5), (6.7, 6.8), (8.0, 7.7), (9.5, 9.5)][..])
        || stroke(&[
            (3.0, 17.5),
            (5.3, 17.5),
            (7.1, 17.1),
            (8.5, 15.9),
            (10.0, 13.8),
            (12.0, 10.7),
        ])
        || stroke(&[(14.0, 7.5), (15.3, 6.8), (17.0, 6.5), (21.0, 6.5)])
        || stroke(&[(14.0, 15.5), (15.4, 16.9), (17.0, 17.5), (21.0, 17.5)])
        || stroke(&[(18.0, 3.5), (21.0, 6.5), (18.0, 9.5)])
        || stroke(&[(18.0, 14.5), (21.0, 17.5), (18.0, 20.5)])
}

fn repeat_shape((x, y): Point) -> bool {
    let line = [
        (3.3, 10.0),
        (3.3, 8.6),
        (3.6, 7.2),
        (4.4, 6.0),
        (5.6, 5.3),
        (7.0, 5.0),
        (19.0, 5.0),
    ];
    let arrow = [(16.0, 2.0), (19.0, 5.0), (16.0, 8.0)];
    [(x, y), (24.0 - x, 24.0 - y)]
        .into_iter()
        .any(|point| rounded_stroke(point, &line, 0.9) || rounded_stroke(point, &arrow, 0.9))
}

fn icon(glyph: Glyph, side: i32) -> HICON {
    let Some(mut bitmap) = Bitmap::new(side, side) else {
        return null_mut();
    };
    let stride = (side as usize).div_ceil(16) * 2;
    let mut mask = vec![0xffu8; stride * side as usize];
    let scale = 24.0 / side as f32;
    for (y, row) in bitmap
        .pixels(side, side)
        .chunks_exact_mut(side as usize)
        .enumerate()
    {
        for (x, pixel) in row.iter_mut().enumerate() {
            let mut premultiplied = [0u32; 4];
            for sample in 0..16 {
                let sx = (x as f32 + (sample % 4) as f32 * 0.25 + 0.125) * scale;
                let sy = (y as f32 + (sample / 4) as f32 * 0.25 + 0.125) * scale;
                if let Some([r, g, b]) = glyph.sample((sx, sy)) {
                    premultiplied[0] += 255;
                    premultiplied[1] += u32::from(r);
                    premultiplied[2] += u32::from(g);
                    premultiplied[3] += u32::from(b);
                }
            }
            *pixel = u32::from_be_bytes(premultiplied.map(|channel| ((channel + 8) / 16) as u8));
            if premultiplied[0] != 0 {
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
    title: RECT,
    artist: RECT,
    title_size: i32,
    artist_size: i32,
    progress_top: i32,
}

impl Card {
    fn new(width: i32, height: i32) -> Option<Self> {
        if !(96..=480).contains(&width) || !(30..=288).contains(&height) {
            return None;
        }
        let inset = ((width * 47 + 500) / 1000).clamp(5, 21);
        let bottom = (inset + 2).min(height / 8).max(3);
        let progress_top = height - (width / 145).clamp(1, 3);
        let title_min = (width / 12).clamp(10, 15);
        let artist_min = (width / 18).clamp(8, 10);
        let title_size = ((width * 71 + 500) / 1000)
            .clamp(title_min, 31)
            .min(height / 3);
        let artist_size = ((width * 42 + 500) / 1000)
            .clamp(artist_min, 15)
            .min(title_size * 4 / 5);
        let artist_bottom = progress_top - bottom;
        let artist_top = artist_bottom - artist_size - 2;
        let title_bottom = artist_top - (width / 155).max(1);
        let title_top = (title_bottom - title_size - title_size / 4).max(0);
        Some(Self {
            title: rect(inset, title_top, width - inset, title_bottom),
            artist: rect(inset, artist_top, width - inset, artist_bottom),
            title_size,
            artist_size,
            progress_top,
        })
    }
}

struct Panorama {
    width: i32,
    height: i32,
    card: Card,
    pixels: Vec<u32>,
}

impl Panorama {
    fn new(width: i32, height: i32, cover: Option<&[u8; COVER_BYTES]>) -> Option<Self> {
        let card = Card::new(width, height)?;
        let mut pixels = vec![0; (width * height) as usize];
        draw_cover(&mut pixels, width, height, card.title.top, cover);
        Some(Self {
            width,
            height,
            card,
            pixels,
        })
    }

    fn frame(&self, state: &TaskbarState, motion: bool, phase: u64) -> Option<Frame> {
        let card = &self.card;
        let (width, height) = (self.width, self.height);
        let mut bitmap = Bitmap::new(width, height)?;
        bitmap.pixels(width, height).copy_from_slice(&self.pixels);
        let dc = BitmapDc::new(&bitmap)?;
        let motion = motion && !state.reduce_motion;
        let title = clean_text(&state.title);
        let has_track = !title.trim().is_empty();
        let artist = if has_track {
            clean_text(&state.artist)
        } else if state.english {
            "Nothing playing".into()
        } else {
            "Ничего не играет".into()
        };
        let mut title_area = card.title;
        if artist.is_empty() {
            let extra = card.artist.bottom - title_area.bottom;
            title_area.top += extra;
            title_area.bottom += extra;
        }
        let hdc = dc.handle;
        let fades = unsafe {
            SetBkMode(hdc, TRANSPARENT as i32);
            let title_fade = in_font(hdc, card.title_size, FW_BOLD as i32, || {
                SetTextColor(hdc, rgb(251, 252, 251));
                draw_line(
                    hdc,
                    if has_track { &title } else { "SoundCloud" },
                    title_area,
                    width,
                    motion,
                    phase,
                )
            });
            let artist_fade = in_font(hdc, card.artist_size, FW_NORMAL as i32, || {
                SetTextColor(hdc, rgb(222, 231, 227));
                draw_line(hdc, &artist, card.artist, width, motion, phase)
            });
            if has_track && state.duration.is_finite() && state.duration > 0.0 {
                fill(
                    hdc,
                    rect(0, card.progress_top, width, height),
                    rgb(68, 80, 75),
                );
                let completed = (f64::from(width) * state.elapsed_fraction()).round() as i32;
                fill(
                    hdc,
                    rect(0, card.progress_top, completed, height),
                    rgb(255, 106, 42),
                );
            }
            [title_fade, artist_fade]
        };
        drop(dc);
        let pixels = bitmap.pixels(width, height);
        for pixel in &mut *pixels {
            *pixel |= 0xff00_0000;
        }
        for fade in fades.into_iter().flatten() {
            fade_line(pixels, &self.pixels, width as usize, fade);
        }
        Some(Frame {
            bitmap,
            moving: fades.iter().any(Option::is_some),
        })
    }
}

#[derive(Clone, Copy)]
struct Fade {
    area: RECT,
    edge: i32,
    left: bool,
}

#[cfg(test)]
fn preview_bitmap(
    width: i32,
    height: i32,
    state: &TaskbarState,
    motion: bool,
    phase: u64,
) -> Option<Frame> {
    Panorama::new(width, height, state.cover_pixels())?.frame(state, motion, phase)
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

fn fade_line(pixels: &mut [u32], background: &[u32], width: usize, fade: Fade) {
    for y in fade.area.top as usize..fade.area.bottom as usize {
        for step in 0..fade.edge {
            let strength = step as f32 / fade.edge as f32;
            let right = y * width + (fade.area.right - 1 - step) as usize;
            pixels[right] = blend_pixels(background[right], pixels[right], strength);
            if fade.left {
                let left = y * width + (fade.area.left + step) as usize;
                pixels[left] = blend_pixels(background[left], pixels[left], strength);
            }
        }
    }
}

fn blend_pixels(base: u32, top: u32, alpha: f32) -> u32 {
    let base = base.to_be_bytes();
    let top = top.to_be_bytes();
    u32::from_be_bytes([
        255,
        mix_channel(base[1], f32::from(top[1]), alpha),
        mix_channel(base[2], f32::from(top[2]), alpha),
        mix_channel(base[3], f32::from(top[3]), alpha),
    ])
}

fn mix_channel(base: u8, top: f32, alpha: f32) -> u8 {
    (f32::from(base) + (top - f32::from(base)) * alpha).round() as u8
}

fn draw_cover(
    canvas: &mut [u32],
    width: i32,
    height: i32,
    text_top: i32,
    cover: Option<&[u8; COVER_BYTES]>,
) {
    let side = width.max(height) as f32;
    let offset_x = (side - width as f32) * 0.5;
    let offset_y = (side - height as f32) * 0.38;
    let title_y = text_top as f32 / height as f32;
    let shade_start = title_y - 0.34;
    for (dy, row) in canvas.chunks_exact_mut(width as usize).enumerate() {
        let y = (dy as f32 + 0.5) / height as f32;
        // Adapt the shade to the text position in the shortest Windows thumbnails.
        let upper = ((y - shade_start) / 0.34).clamp(0.0, 1.0);
        let lower = ((y - title_y) / (1.0 - title_y)).clamp(0.0, 1.0);
        let shade = 0.61 * upper * upper + 0.37 * lower;
        for (dx, pixel) in row.iter_mut().enumerate() {
            let x = (dx as f32 + 0.5) / width as f32;
            let mut color = [0x24u8, 0x2d, 0x31]
                .map(|channel| f32::from(channel) + (1.0 - x) * (1.0 - y) * 13.0);
            if let Some(cover) = cover {
                let rgba = sample_cover(
                    cover,
                    (dx as f32 + 0.5 + offset_x) / side,
                    (dy as f32 + 0.5 + offset_y) / side,
                );
                for i in 0..3 {
                    color[i] += (rgba[i] - color[i]) * (rgba[3] / 255.0);
                }
            }
            let [r, g, b] =
                std::array::from_fn(|i| mix_channel([0x0d, 0x13, 0x14][i], color[i], 1.0 - shade));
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
    use windows_sys::Win32::UI::WindowsAndMessaging::{DrawIconEx, DI_NORMAL};

    #[test]
    fn disabled_actions_cannot_reach_the_site() {
        let state = TaskbarState {
            can_play: true,
            shuffle: Some(ShuffleMode::Off),
            repeat: Some(RepeatMode::Off),
            ..Default::default()
        };
        let buttons = state.buttons();
        assert_eq!(buttons.action(PREVIOUS_BUTTON), None);
        assert_eq!(buttons.action(TOGGLE_BUTTON), Some(TaskbarAction::Toggle));
        assert_eq!(buttons.action(NEXT_BUTTON), None);
        assert_eq!(buttons.action(SHUFFLE_BUTTON), None);
        assert_eq!(buttons.action(REPEAT_BUTTON), None);
        assert_eq!(buttons.action(u32::MAX), None);
        let taskbar = Taskbar::new(null_mut());
        assert_eq!(
            taskbar.native_buttons(buttons).map(|button| button.dwFlags),
            [
                THBF_DISABLED,
                THBF_DISABLED,
                THBF_ENABLED,
                THBF_DISABLED,
                THBF_DISABLED
            ]
        );
        let state = TaskbarState {
            revision: 1,
            shuffle: None,
            repeat: None,
            ..state
        };
        assert_eq!(state.buttons().action(SHUFFLE_BUTTON), None);
        assert_eq!(state.buttons().action(REPEAT_BUTTON), None);
    }

    #[test]
    fn clicks_use_the_published_revision_and_mode_and_ignore_the_old_like_button() {
        let shown = TaskbarState {
            revision: 42,
            shuffle: Some(ShuffleMode::Off),
            repeat: Some(RepeatMode::Off),
            can_play: true,
            can_prev: true,
            can_next: true,
            ..Default::default()
        };
        let mut taskbar = Taskbar::new(null_mut());
        taskbar.published = Some(shown.buttons());
        taskbar.state = shown.clone();
        let native = taskbar.native_buttons(shown.buttons());
        let click = |id| ((THBN_CLICKED << 16) | id) as WPARAM;
        assert_eq!(
            native.map(|button| taskbar.click(click(button.iId), 0)),
            [
                Some(TaskbarAction::Shuffle {
                    revision: 42,
                    expected: ShuffleMode::Off
                }),
                Some(TaskbarAction::Previous),
                Some(TaskbarAction::Toggle),
                Some(TaskbarAction::Next),
                Some(TaskbarAction::Repeat {
                    revision: 42,
                    expected: RepeatMode::Off
                }),
            ]
        );
        let next = TaskbarState {
            revision: 43,
            shuffle: Some(ShuffleMode::On),
            repeat: Some(RepeatMode::One),
            ..shown
        };
        taskbar.update(next);

        assert_eq!(
            taskbar.click(click(SHUFFLE_BUTTON), 0),
            Some(TaskbarAction::Shuffle {
                revision: 42,
                expected: ShuffleMode::Off
            })
        );
        assert_eq!(
            taskbar.click(click(REPEAT_BUTTON), 0),
            Some(TaskbarAction::Repeat {
                revision: 42,
                expected: RepeatMode::Off
            })
        );
        taskbar.published = Some(taskbar.state.buttons());
        assert_eq!(
            taskbar.click(click(SHUFFLE_BUTTON), 0),
            Some(TaskbarAction::Shuffle {
                revision: 43,
                expected: ShuffleMode::On
            })
        );
        assert_eq!(
            taskbar.click(click(REPEAT_BUTTON), 0),
            Some(TaskbarAction::Repeat {
                revision: 43,
                expected: RepeatMode::One
            })
        );
        assert_eq!(taskbar.click(click(0x5643), 0), None);
        assert_eq!(taskbar.click(click(REPEAT_BUTTON), 1), None);
        assert_eq!(taskbar.click(REPEAT_BUTTON as WPARAM, 0), None);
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
            revision: 9,
            repeat: Some(RepeatMode::One),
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
        let click = ((THBN_CLICKED << 16) | REPEAT_BUTTON) as WPARAM;
        assert_eq!(taskbar.click(click, 0), None);
        assert_eq!(taskbar.state.buttons().glyphs()[4], Glyph::RepeatOne);
        taskbar.published = Some(taskbar.state.buttons());
        assert_eq!(
            taskbar.click(click, 0),
            Some(TaskbarAction::Repeat {
                revision: 9,
                expected: RepeatMode::One
            })
        );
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
        assert!(empty.cover_changed(&covered));
        assert!(!covered.cover_changed(&copy));
        assert!(covered.cover_changed(&replacement));
        assert!(covered.cover_changed(&malformed));
        assert!(!empty.cover_changed(&malformed));

        let mut taskbar = Taskbar::new(null_mut());
        taskbar.update(covered.clone());
        taskbar.panorama = Panorama::new(200, 100, taskbar.state.cover_pixels());
        taskbar.update(TaskbarState {
            time: 23.0,
            ..covered
        });
        assert!(taskbar.panorama.is_some());
        taskbar.update(replacement);
        assert!(taskbar.panorama.is_none());
    }

    #[test]
    fn panorama_spans_the_thumbnail_crops_without_stretching_and_shades_the_bottom() {
        let cover: Vec<_> = (0..COVER_SIDE * COVER_SIDE)
            .flat_map(|i| [(i % COVER_SIDE) as u8, (i / COVER_SIDE) as u8, 255, 255])
            .collect();
        let state = TaskbarState {
            title: "Тест".into(),
            cover: Some(cover.into()),
            time: 60.0,
            duration: 120.0,
            ..Default::default()
        };
        let (width, height) = (200, 100);
        let frame = preview_bitmap(width, height, &state, false, 0).unwrap();
        let pixel = |x, y| unsafe { *frame.bitmap.pixels.add((y * width + x) as usize) };
        let [_, r, g, b] = pixel(0, 0).to_be_bytes();
        assert_eq!((r, b), (0, 255));
        assert!((48..=50).contains(&g), "canvas must crop into the square");
        assert_eq!(pixel(width - 1, 0).to_be_bytes()[1], 255);
        assert!(pixel(width - 1, height - 3).to_be_bytes()[3] < 55);
        assert_eq!(pixel(0, height - 1), 0xffff_6a2a);
        assert_eq!(pixel(width / 2 - 1, height - 1), 0xffff_6a2a);
        assert_eq!(pixel(width / 2, height - 1), 0xff44_504b);
        assert_eq!(pixel(width - 1, height - 1), 0xff44_504b);
        assert!(preview_bitmap(481, 280, &state, false, 0).is_none());
    }

    #[test]
    fn thumbnail_fits_requested_pixels_and_keeps_both_text_lines_at_small_sizes() {
        for ((requested, max_height), (width, height), font_sizes) in [
            ((96, 30), (96, 30), (10, 8)),
            ((180, 90), (180, 90), (15, 10)),
            ((200, 30), (200, 30), (10, 8)),
            ((200, 270), (200, 100), (15, 10)),
            ((300, 115), (300, 115), (21, 13)),
            ((640, 270), (480, 240), (31, 15)),
        ] {
            let lparam = ((requested << 16) | max_height) as LPARAM;
            assert_eq!(thumbnail_size(lparam), (width, height));
            let card = Card::new(width, height).unwrap();
            assert_eq!((card.title_size, card.artist_size), font_sizes);
            assert!(card.title.top >= 0);
            assert!(card.title.bottom - card.title.top >= card.title_size);
            assert!(card.title.bottom < card.artist.top);
            assert!(card.artist.bottom < card.progress_top);
            let mut empty =
                preview_bitmap(width, height, &TaskbarState::default(), true, 0).unwrap();
            assert!(!empty.moving);
            let pixels = empty.bitmap.pixels(width, height);
            assert!(pixels.iter().all(|pixel| pixel >> 24 == 255));
            for area in [card.title, card.artist] {
                assert!((area.top..area.bottom).any(|y| {
                    let start = (y * width + area.left) as usize;
                    pixels[start..start + (area.right - area.left) as usize]
                        .iter()
                        .any(|pixel| pixel.to_be_bytes()[1] > 170)
                }));
            }
        }
    }

    #[test]
    fn marquee_only_moves_after_the_initial_pause_and_respects_reduced_motion() {
        let mut state = TaskbarState {
            title: "После последнего поезда через весь спящий город".into(),
            artist: "Дальний свет".into(),
            cover: Some(Arc::from(
                [92, 170, 127, 255].repeat(COVER_SIDE * COVER_SIDE),
            )),
            time: 15.0,
            duration: 160.0,
            ..TaskbarState::default()
        };
        let (width, height) = (200, 100);
        let background = Panorama::new(width, height, state.cover_pixels()).unwrap();
        let mut pause = background.frame(&state, true, 1200).unwrap();
        let mut start = background.frame(&state, true, 0).unwrap();
        let mut moving = background.frame(&state, true, 2150).unwrap();
        assert!(moving.moving);
        assert_eq!(
            start.bitmap.pixels(width, height),
            pause.bitmap.pixels(width, height)
        );
        let moving_pixels = moving.bitmap.pixels(width, height);
        assert_ne!(moving_pixels, start.bitmap.pixels(width, height));
        let area = background.card.title;
        for y in area.top..area.bottom {
            for x in [area.left, area.right - 1] {
                let i = (y * width + x) as usize;
                assert_eq!(moving_pixels[i], background.pixels[i]);
            }
        }
        state.reduce_motion = true;
        let mut static_start = background.frame(&state, true, 0).unwrap();
        let mut static_end = background.frame(&state, true, 2200).unwrap();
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
    fn mode_changes_refresh_native_glyphs_and_localized_tooltips_with_the_same_track() {
        let initial = TaskbarState {
            shuffle: Some(ShuffleMode::Order),
            repeat: Some(RepeatMode::Off),
            revision: 42,
            playing: true,
            title: "Трек с длинным названием".into(),
            ..Default::default()
        };
        let mut taskbar = Taskbar::new(null_mut());
        taskbar.update(initial.clone());
        let started = Instant::now() - Duration::from_secs(2);
        taskbar.hover = Some(Hover::request(None, started));
        let russian = taskbar.state.buttons();
        taskbar.published = Some(russian);
        assert_eq!(
            russian.labels(),
            [
                "По порядку. Включить перемешивание",
                "Предыдущий трек",
                "На паузу",
                "Следующий трек",
                "Повтор выключен",
            ]
        );
        let next = TaskbarState {
            shuffle: Some(ShuffleMode::Smart),
            repeat: Some(RepeatMode::One),
            revision: 43,
            ..initial.clone()
        };
        assert!(!initial.preview_changed(&next));
        taskbar.update(next.clone());
        assert_eq!(
            taskbar.hover.as_ref().map(|hover| hover.opened),
            Some(started)
        );
        taskbar.update(TaskbarState {
            english: true,
            ..next
        });
        let english = taskbar.state.buttons();
        assert!(taskbar.published != Some(english));
        assert_eq!(
            english.action(SHUFFLE_BUTTON),
            Some(TaskbarAction::Shuffle {
                revision: 43,
                expected: ShuffleMode::Smart
            })
        );
        assert_eq!(
            english.action(REPEAT_BUTTON),
            Some(TaskbarAction::Repeat {
                revision: 43,
                expected: RepeatMode::One
            })
        );
        assert_eq!(
            english.labels(),
            [
                "Smart shuffle. Play in order",
                "Previous track",
                "Pause",
                "Next track",
                "Repeat track"
            ]
        );
        assert_eq!(russian.glyphs()[0], Glyph::ShuffleOff);
        assert_eq!(english.glyphs()[0], Glyph::SmartShuffle);
        assert_eq!(russian.glyphs()[4], Glyph::RepeatOff);
        assert_eq!(english.glyphs()[4], Glyph::RepeatOne);
        for size in [16, 20, 24, 32, 16] {
            assert!(taskbar.load_icons(size));
            let native = taskbar.native_buttons(english);
            for (button, glyph) in native.iter().zip(english.glyphs()) {
                assert_eq!(button.hIcon.0, taskbar.icons[glyph as usize]);
            }
            for handle in taskbar.icons {
                let mut bitmap = Bitmap::new(size, size).unwrap();
                bitmap.pixels(size, size).fill(0xff000000);
                let dc = BitmapDc::new(&bitmap).unwrap();
                assert_ne!(
                    unsafe {
                        DrawIconEx(
                            dc.handle,
                            0,
                            0,
                            handle,
                            size,
                            size,
                            0,
                            null_mut(),
                            DI_NORMAL,
                        )
                    },
                    0
                );
                drop(dc);
                let pixels = bitmap.pixels(size, size);
                assert!(pixels.iter().any(|pixel| *pixel & 0x00ff_ffff != 0));
                assert!(pixels.iter().any(|pixel| *pixel & 0x00ff_ffff == 0));
            }
        }
    }

    #[test]
    fn save_offscreen_card_examples_when_requested() {
        let Some(dir) = std::env::var_os("VOLNA_TASKBAR_RENDER_DIR").map(std::path::PathBuf::from)
        else {
            return;
        };
        std::fs::create_dir_all(&dir).unwrap();
        for size in [16, 20, 24, 32] {
            save_native_buttons(&dir, size);
        }
        let cover: Vec<_> = (0..COVER_SIDE * COVER_SIDE)
            .flat_map(|i| {
                let u = (i % COVER_SIDE) as f32 / COVER_SIDE as f32;
                let v = (i / COVER_SIDE) as f32 / COVER_SIDE as f32;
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
        // Optional raw RGBA image, 256 × 256 pixels in row order, for matching a reference.
        let reference = std::env::var_os("VOLNA_TASKBAR_RENDER_COVER_RGBA").map(|path| {
            let pixels = std::fs::read(path).unwrap();
            assert_eq!(pixels.len(), COVER_BYTES);
            TaskbarState {
                title: "Северный ветер".into(),
                artist: "Линия сна".into(),
                cover: Some(pixels.into()),
                time: 104.4,
                duration: 250.0,
                ..active.clone()
            }
        });
        let mut examples = vec![
            ("taskbar-96-playing.bmp", 96, 30, &active, 0),
            ("taskbar-200-playing.bmp", 200, 100, &active, 0),
            ("taskbar-300-paused-no-cover.bmp", 300, 150, &paused, 0),
            ("taskbar-480-playing.bmp", 480, 240, &active, 0),
            ("taskbar-300-marquee-start.bmp", 300, 150, &scrolling, 0),
            ("taskbar-300-marquee-shift.bmp", 300, 150, &scrolling, 2500),
        ];
        let empty = TaskbarState::default();
        examples.push(("taskbar-200-empty.bmp", 200, 100, &empty, 0));
        if let Some(state) = &reference {
            examples.push(("taskbar-200-reference.bmp", 200, 100, state, 0));
            examples.push(("taskbar-318-reference.bmp", 318, 156, state, 0));
        }
        for (file, width, height, state, phase) in examples {
            let mut frame = preview_bitmap(width, height, state, true, phase).unwrap();
            save_bmp(&dir.join(file), &mut frame.bitmap, width, height);
        }
    }

    fn save_native_buttons(dir: &std::path::Path, side: i32) {
        let mut taskbar = Taskbar::new(null_mut());
        assert!(taskbar.load_icons(side));
        let states = [
            (ShuffleMode::Off, RepeatMode::Off, false),
            (ShuffleMode::On, RepeatMode::All, true),
            (ShuffleMode::Smart, RepeatMode::One, true),
        ];
        let tile = side * 3 / 2;
        let gap = side / 4;
        let step = tile + gap;
        let width = step * BUTTON_IDS.len() as i32 + gap;
        let height = step * states.len() as i32 + gap;
        let mut bitmap = Bitmap::new(width, height).unwrap();
        let pixels = bitmap.pixels(width, height);
        for (i, pixel) in pixels.iter_mut().enumerate() {
            let x = i as i32 % width - gap;
            let y = i as i32 / width - gap;
            let radius = tile / 6;
            let dx = ((x % step * 2 + 1 - tile).abs() - tile + radius * 2).max(0);
            let dy = ((y % step * 2 + 1 - tile).abs() - tile + radius * 2).max(0);
            let tile_pixel = x >= 0 && y >= 0 && dx * dx + dy * dy <= (radius * 2).pow(2);
            *pixel = if tile_pixel { 0xff383838 } else { 0xff292929 };
        }
        let dc = BitmapDc::new(&bitmap).unwrap();
        let inset = gap + (tile - side) / 2;
        for (row, (shuffle, repeat, playing)) in states.into_iter().enumerate() {
            let state = TaskbarState {
                shuffle: Some(shuffle),
                repeat: Some(repeat),
                playing,
                ..Default::default()
            };
            for (column, button) in taskbar
                .native_buttons(state.buttons())
                .into_iter()
                .enumerate()
            {
                assert_ne!(
                    unsafe {
                        DrawIconEx(
                            dc.handle,
                            inset + step * column as i32,
                            inset + step * row as i32,
                            button.hIcon.0,
                            side,
                            side,
                            0,
                            null_mut(),
                            DI_NORMAL,
                        )
                    },
                    0
                );
            }
        }
        drop(dc);
        save_bmp(
            &dir.join(format!("buttons-{side}.bmp")),
            &mut bitmap,
            width,
            height,
        );
    }

    fn save_bmp(path: &std::path::Path, bitmap: &mut Bitmap, width: i32, height: i32) {
        let pixels = bitmap.pixels(width, height);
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
        std::fs::write(path, bmp).unwrap();
    }
}
