use std::{
    fs::OpenOptions,
    io::Read,
    os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    path::Path,
};
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT,
};

use crate::site_state::{valid_setting, Settings};

pub(super) fn restored(storage: &Path) -> Option<Settings> {
    const LIMIT: u64 = 8192;
    let path = storage.join("RestoredSiteSettingsV1.json");
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(&path)
        .ok()?;
    let meta = file.metadata().ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if !super::safe_file(&meta)
        || meta.len() > LIMIT
        || path.canonicalize().ok()? != path
        || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
        || info.nNumberOfLinks != 1
    {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > LIMIT {
        return None;
    }
    let mut values: Settings = serde_json::from_slice(&bytes).ok()?;
    values.retain(|key, value| valid_setting(key, value));
    Some(values)
}
