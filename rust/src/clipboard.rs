use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::value::RawValue;
use tao::{platform::windows::WindowExtWindows, window::Window};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{GlobalFree, HGLOBAL},
        System::{
            DataExchange::{
                CloseClipboard, EmptyClipboard, OpenClipboard, RegisterClipboardFormatW,
                SetClipboardData,
            },
            Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE},
        },
    },
};

pub fn copy_recap(window: &Window, args: &RawValue) -> Result<(), &'static str> {
    let [data]: [&str; 1] = serde_json::from_str(args.get()).map_err(|_| "invalid-image")?;
    let encoded = data
        .strip_prefix("data:image/png;base64,")
        .ok_or("invalid-image")?;
    if encoded.len() > crate::transport::MAX_BODY {
        return Err("invalid-image");
    }
    let image = STANDARD.decode(encoded).map_err(|_| "invalid-image")?;
    if !valid_png(&image) {
        return Err("invalid-image");
    }
    unsafe {
        let format = RegisterClipboardFormatW(w!("PNG"));
        let memory = ClipboardMemory(GlobalAlloc(GMEM_MOVEABLE, image.len()));
        if format == 0 || memory.0.is_null() {
            return Err("clipboard-unavailable");
        }
        let target = GlobalLock(memory.0);
        if target.is_null() {
            return Err("clipboard-unavailable");
        }
        std::ptr::copy_nonoverlapping(image.as_ptr(), target.cast::<u8>(), image.len());
        GlobalUnlock(memory.0);
        if OpenClipboard(window.hwnd() as _) == 0 {
            return Err("clipboard-busy");
        }
        let _clipboard = OpenedClipboard;
        if EmptyClipboard() == 0 || SetClipboardData(format, memory.0).is_null() {
            return Err("clipboard-unavailable");
        }
        std::mem::forget(memory);
    }
    Ok(())
}

fn valid_png(bytes: &[u8]) -> bool {
    if bytes.len() < 45
        || !bytes.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")
        || !bytes.ends_with(b"\0\0\0\0IEND\xae\x42\x60\x82")
    {
        return false;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(bytes[20..24].try_into().unwrap());
    (1..=8192).contains(&width) && (1..=8192).contains(&height) && width * height <= 16_777_216
}

struct ClipboardMemory(HGLOBAL);
impl Drop for ClipboardMemory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { GlobalFree(self.0) };
        }
    }
}

struct OpenedClipboard;
impl Drop for OpenedClipboard {
    fn drop(&mut self) {
        unsafe { CloseClipboard() };
    }
}
