use std::{
    error::Error,
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use tao::{
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event_loop::EventLoop,
    platform::windows::{IconExtWindows, MonitorHandleExtWindows, WindowBuilderExtWindows},
    window::{Icon, Theme, Window, WindowBuilder},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::RECT,
        Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO},
        Storage::FileSystem::{
            MoveFileExW, FILE_ATTRIBUTE_REPARSE_POINT, MOVEFILE_REPLACE_EXISTING,
            MOVEFILE_WRITE_THROUGH,
        },
        UI::Shell::SetCurrentProcessExplicitAppUserModelID,
    },
};
use wry::{WebView, WebViewExtWindows};

use crate::{profile::Instance, HostEvent};

pub const ICON_RESOURCE: u16 = 1;
const INITIAL_SIZE: LogicalSize<u32> = LogicalSize::new(1280, 820);
const MIN_SIZE: LogicalSize<u32> = LogicalSize::new(720, 520);

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Geometry {
    size: [u32; 2],
    offset: Option<[i32; 2]>,
    maximized: bool,
}

impl Default for Geometry {
    fn default() -> Self {
        Self {
            size: [INITIAL_SIZE.width, INITIAL_SIZE.height],
            offset: None,
            maximized: false,
        }
    }
}

pub struct WindowState {
    path: Option<PathBuf>,
    original: Option<Geometry>,
    current: Geometry,
}

impl WindowState {
    pub fn load(path: Option<PathBuf>) -> Self {
        let original = path.as_deref().and_then(read_geometry);
        Self {
            path,
            original,
            current: original.unwrap_or_default(),
        }
    }

    pub fn start_maximized(&self) -> bool {
        self.current.maximized
    }

    pub fn observe(&mut self, window: &Window) {
        if self.path.is_none() || window.is_minimized() || !window.is_visible() {
            return;
        }
        self.current.maximized = window.is_maximized();
        if self.current.maximized {
            return;
        }
        let logical = window.inner_size().to_logical::<u32>(window.scale_factor());
        if logical.width > 0 && logical.height > 0 {
            self.current.size = [logical.width, logical.height];
        }
        if let (Ok(position), Some(monitor)) = (window.outer_position(), window.current_monitor()) {
            if let Some(area) = work_area(monitor.hmonitor() as HMONITOR) {
                let offset = PhysicalPosition::new(
                    position.x.saturating_sub(area.left),
                    position.y.saturating_sub(area.top),
                )
                .to_logical::<i32>(monitor.scale_factor());
                self.current.offset = Some([offset.x, offset.y]);
            }
        }
    }

    pub fn save(&self) -> io::Result<()> {
        let Some(path) = self.path.as_deref() else {
            return Ok(());
        };
        if self.original == Some(self.current) {
            return Ok(());
        }
        match fs::symlink_metadata(path) {
            Ok(meta) if !plain_file(&meta) => {
                return Err(io::Error::other("Неверный файл положения окна"))
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(io::Error::other)?
            .as_nanos();
        let temporary = path.with_extension(format!("{}.{}.tmp", std::process::id(), unique));
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        let result = (|| {
            file.write_all(&serde_json::to_vec(&self.current)?)?;
            file.sync_all()?;
            drop(file);
            let wide = |path: &Path| {
                path.as_os_str()
                    .encode_wide()
                    .chain([0])
                    .collect::<Vec<_>>()
            };
            if unsafe {
                MoveFileExW(
                    wide(&temporary).as_ptr(),
                    wide(path).as_ptr(),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            } == 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }

    fn size(&self) -> LogicalSize<u32> {
        let [width, height] = self.current.size;
        LogicalSize::new(width.max(MIN_SIZE.width), height.max(MIN_SIZE.height))
    }
}

fn plain_file(meta: &fs::Metadata) -> bool {
    meta.is_file() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn read_geometry(path: &Path) -> Option<Geometry> {
    const LIMIT: u64 = 4096;
    let meta = fs::symlink_metadata(path).ok()?;
    if !plain_file(&meta) || meta.len() > LIMIT {
        return None;
    }
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    let geometry: Geometry = serde_json::from_slice(&bytes).ok()?;
    geometry
        .size
        .into_iter()
        .all(|side| (1..=16_384).contains(&side))
        .then_some(geometry)
}

pub fn isolate_taskbar(instance: Instance, installed: bool) -> Result<(), Box<dyn Error>> {
    let id = if instance.guest() {
        Some(w!("SoundCloudDesktop.RustPreview.QaGuest.R3"))
    } else if installed {
        Some(w!("io.github.zxczxczxczxczxczxc1111.soundcloud-desktop"))
    } else {
        None
    };
    if let Some(id) = id {
        let result = unsafe { SetCurrentProcessExplicitAppUserModelID(id) };
        if result < 0 {
            return Err("Не удалось настроить кнопку на панели задач".into());
        }
    }
    Ok(())
}

pub fn create(
    event_loop: &EventLoop<HostEvent>,
    title: &str,
    instance: Instance,
    state: &WindowState,
) -> Result<Window, Box<dyn Error>> {
    let primary = event_loop.primary_monitor();
    let display = event_loop
        .available_monitors()
        .find(|candidate| {
            primary
                .as_ref()
                .is_some_and(|main| candidate.hmonitor() != main.hmonitor())
        })
        .or(primary);
    let placement = display.and_then(|monitor| {
        work_area(monitor.hmonitor() as HMONITOR).map(|area| (area, monitor.scale_factor()))
    });
    let icon = Icon::from_resource(ICON_RESOURCE, None)?;
    let mut builder = WindowBuilder::new()
        .with_title(title)
        .with_window_classname(instance.window_class())
        .with_window_icon(Some(icon.clone()))
        .with_taskbar_icon(Some(icon))
        .with_theme(Some(Theme::Dark))
        .with_inner_size(state.size())
        .with_min_inner_size(MIN_SIZE)
        .with_background_color((18, 18, 18, 255))
        .with_decorations(false)
        // Tao оставляет тень и невидимые системные края для изменения размера.
        .with_undecorated_shadow(true)
        .with_visible(false)
        .with_resizable(true);
    if let Some((area, scale)) = placement {
        let work = area_size(area);
        let wanted = state.size().to_physical::<u32>(scale);
        let client = fit_client(wanted, wanted, work);
        let minimum = MIN_SIZE.to_physical::<u32>(scale);
        if client.width < minimum.width || client.height < minimum.height {
            builder = builder.with_min_inner_size(PhysicalSize::new(
                minimum.width.min(client.width),
                minimum.height.min(client.height),
            ));
        }
        builder = builder
            .with_inner_size(client)
            .with_position(start_position(area, client, scale, state.current.offset));
    }
    let window = builder.build(event_loop)?;
    if let Some((area, _)) = placement {
        fit_to_work_area(&window, area, state.current.offset);
    }
    Ok(window)
}

pub struct ResponsiveZoom {
    applied: f64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Zoom {
    In,
    Out,
    Reset,
}

pub fn change_zoom(webview: &WebView, window: &Window, zoom: Zoom) -> Result<(), Box<dyn Error>> {
    let base = responsive_zoom(
        window
            .inner_size()
            .to_logical::<f64>(window.scale_factor())
            .width,
    );
    let mut current = 1.0;
    unsafe { webview.controller().ZoomFactor(&mut current) }?;
    webview.zoom(zoom_target(current, base, zoom))?;
    Ok(())
}

fn zoom_target(current: f64, base: f64, zoom: Zoom) -> f64 {
    match zoom {
        Zoom::In => (current * 1.2).clamp(0.5, 3.0),
        Zoom::Out => (current / 1.2).clamp(0.5, 3.0),
        Zoom::Reset => base,
    }
}

impl Default for ResponsiveZoom {
    fn default() -> Self {
        Self { applied: 1.0 }
    }
}

impl ResponsiveZoom {
    pub fn adjust(
        &mut self,
        webview: &WebView,
        size: PhysicalSize<u32>,
        scale: f64,
    ) -> Result<(), Box<dyn Error>> {
        if size.width == 0 || size.height == 0 {
            return Ok(());
        }
        let target = responsive_zoom(size.to_logical::<f64>(scale).width);
        if target != self.applied {
            let mut current = 1.0;
            // Сохраняем ручной масштаб относительно прежнего автоматического множителя.
            unsafe { webview.controller().ZoomFactor(&mut current) }?;
            webview.zoom((current * target / self.applied).clamp(0.5, 3.0))?;
            self.applied = target;
        }
        Ok(())
    }
}

fn responsive_zoom(logical_width: f64) -> f64 {
    (logical_width / 10.0).floor().clamp(72.0, 100.0) / 100.0
}

fn work_area(monitor: HMONITOR) -> Option<RECT> {
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    (unsafe { GetMonitorInfoW(monitor, &mut info) } != 0).then_some(info.rcWork)
}

fn area_size(area: RECT) -> PhysicalSize<u32> {
    PhysicalSize::new(
        (area.right - area.left).max(1) as u32,
        (area.bottom - area.top).max(1) as u32,
    )
}

fn center(area: RECT, frame: PhysicalSize<u32>) -> PhysicalPosition<i32> {
    let work = area_size(area);
    PhysicalPosition::new(
        area.left + (work.width.saturating_sub(frame.width) / 2) as i32,
        area.top + (work.height.saturating_sub(frame.height) / 2) as i32,
    )
}

fn start_position(
    area: RECT,
    frame: PhysicalSize<u32>,
    scale: f64,
    offset: Option<[i32; 2]>,
) -> PhysicalPosition<i32> {
    let Some([x, y]) = offset else {
        return center(area, frame);
    };
    let offset = tao::dpi::LogicalPosition::new(x, y).to_physical::<i32>(scale);
    let work = area_size(area);
    PhysicalPosition::new(
        area.left
            + offset
                .x
                .clamp(0, work.width.saturating_sub(frame.width) as i32),
        area.top
            + offset
                .y
                .clamp(0, work.height.saturating_sub(frame.height) as i32),
    )
}

fn fit_client(
    inner: PhysicalSize<u32>,
    outer: PhysicalSize<u32>,
    work: PhysicalSize<u32>,
) -> PhysicalSize<u32> {
    let frame_width = outer.width.saturating_sub(inner.width);
    let frame_height = outer.height.saturating_sub(inner.height);
    PhysicalSize::new(
        inner
            .width
            .min(work.width.saturating_sub(frame_width))
            .max(1),
        inner
            .height
            .min(work.height.saturating_sub(frame_height))
            .max(1),
    )
}

fn fit_to_work_area(window: &Window, area: RECT, offset: Option<[i32; 2]>) {
    let work = area_size(area);
    let outer = window.outer_size();
    let inner = window.inner_size();
    let fitted = fit_client(inner, outer, work);
    if fitted != inner {
        let min = MIN_SIZE.to_physical::<u32>(window.scale_factor());
        window.set_min_inner_size(Some(PhysicalSize::new(
            min.width.min(fitted.width),
            min.height.min(fitted.height),
        )));
        window.set_inner_size(fitted);
    }
    let frame = PhysicalSize::new(
        fitted.width + outer.width.saturating_sub(inner.width),
        fitted.height + outer.height.saturating_sub(inner.height),
    );
    window.set_outer_position(start_position(area, frame, window.scale_factor(), offset));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_crosses_the_desktop_width_without_a_large_jump() {
        for (width, zoom) in [
            (720.0, 0.72),
            (950.0, 0.95),
            (999.0, 0.99),
            (1000.0, 1.0),
            (1050.0, 1.0),
        ] {
            assert_eq!(responsive_zoom(width), zoom);
        }
    }

    #[test]
    fn work_area_fit_preserves_room_for_the_window_frame() {
        assert_eq!(
            fit_client(
                PhysicalSize::new(1920, 1230),
                PhysicalSize::new(1944, 1290),
                PhysicalSize::new(1366, 728)
            ),
            PhysicalSize::new(1342, 668),
        );
    }

    #[test]
    fn centers_on_a_secondary_monitor_left_of_the_primary_at_mixed_dpi() {
        let area = RECT {
            left: -1920,
            top: -50,
            right: 0,
            bottom: 990,
        };
        let requested = INITIAL_SIZE.to_physical::<u32>(1.25);
        let size = fit_client(requested, requested, area_size(area));
        assert_eq!(size, PhysicalSize::new(1600, 1025));
        assert_eq!(center(area, size), PhysicalPosition::new(-1760, -43));
    }
}
#[test]
fn restores_offsets_inside_the_chosen_monitor_and_resets_to_responsive_zoom() {
    let area = RECT {
        left: -1920,
        top: 40,
        right: 0,
        bottom: 1080,
    };
    let frame = PhysicalSize::new(1000, 800);
    assert_eq!(
        start_position(area, frame, 1.5, Some([5000, -25])),
        PhysicalPosition::new(-1000, 40)
    );
    assert_eq!(
        start_position(area, frame, 1.5, Some([100, 80])),
        PhysicalPosition::new(-1770, 160)
    );
    assert_eq!(zoom_target(1.7, 0.8, Zoom::Reset), 0.8);
    assert_eq!(zoom_target(2.9, 0.8, Zoom::In), 3.0);
}
