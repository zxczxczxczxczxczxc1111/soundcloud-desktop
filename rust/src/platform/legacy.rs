use std::{
    fs::{self, File, Metadata, OpenOptions},
    io,
    mem::size_of,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Component, Path, PathBuf, Prefix},
};

use windows_sys::Win32::{
    Foundation::{
        CloseHandle, GetLastError, ERROR_LOCK_VIOLATION, ERROR_NO_MORE_FILES,
        ERROR_SHARING_VIOLATION, HANDLE, INVALID_HANDLE_VALUE,
    },
    Storage::FileSystem::{
        GetDriveTypeW, GetFileInformationByHandle, GetLongPathNameW, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE,
    },
    System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    },
};

type Result<T> = std::result::Result<T, &'static str>;

const UNSAFE: &str = "unsafe";
const BUSY: &str = "busy";
const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_CDROM: u32 = 5;
const DRIVE_RAMDISK: u32 = 6;
const MAX_WAVE_FILES: usize = 8192;
const MAX_LEVEL_ENTRIES: usize = 1024;
const MAX_LEVEL_FILES: usize = 512;
const MAX_LEVEL_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LEVEL_FILE: u64 = 32 * 1024 * 1024;

pub fn find(profile_root: &Path, package: &Path) -> Result<Option<PathBuf>> {
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    find_at(profile_root, package, appdata.as_deref())
}

fn find_at(profile_root: &Path, package: &Path, appdata: Option<&Path>) -> Result<Option<PathBuf>> {
    let target = local_directory(profile_root)?.path;
    if let Some(portable) = source_at(&target, &package.join("soundcloud-desktop-data"))? {
        return Ok(Some(portable));
    }
    match appdata {
        Some(appdata) => source_at(&target, &appdata.join("soundcloud-desktop")),
        None => Ok(None),
    }
}

fn source_at(target: &Path, source: &Path) -> Result<Option<PathBuf>> {
    let source = local_directory(source)?;
    if !source.exists {
        return Ok(None);
    }
    if contains_path(target, &source.path) || contains_path(&source.path, target) {
        return Err(UNSAFE);
    }
    let inventory = inventory(&source.path)?;
    Ok((!inventory.files.is_empty()).then_some(source.path))
}

fn contains_path(parent: &Path, child: &Path) -> bool {
    let mut child = child.components();
    parent.components().all(|part| {
        child.next().is_some_and(|candidate| {
            part.as_os_str().to_string_lossy().to_lowercase()
                == candidate.as_os_str().to_string_lossy().to_lowercase()
        })
    })
}

struct LocalDirectory {
    path: PathBuf,
    exists: bool,
}

fn local_directory(path: &Path) -> Result<LocalDirectory> {
    let mut components = path.components();
    let Some(Component::Prefix(prefix)) = components.next() else {
        return Err(UNSAFE);
    };
    let (Prefix::Disk(letter) | Prefix::VerbatimDisk(letter)) = prefix.kind() else {
        return Err(UNSAFE);
    };
    if components.next() != Some(Component::RootDir) {
        return Err(UNSAFE);
    }
    let root = PathBuf::from(format!("{}:\\", char::from(letter.to_ascii_uppercase())));
    check_volume(&root)?;
    let mut existing = root;
    let mut missing = PathBuf::new();
    for component in components {
        let Component::Normal(name) = component else {
            return Err(UNSAFE);
        };
        let name = name
            .to_str()
            .filter(|name| ordinary_component(name))
            .ok_or(UNSAFE)?;
        if !missing.as_os_str().is_empty() {
            missing.push(name);
            continue;
        }
        let next = existing.join(name);
        match metadata(&next)? {
            Some(info) if info.is_dir() && ordinary(&info) => existing = next,
            Some(_) => return Err(UNSAFE),
            None => missing.push(name),
        }
    }
    let exists = missing.as_os_str().is_empty();
    let resolved = canonical_dos(&existing)?;
    if !contains_path(&resolved, &existing) || !contains_path(&existing, &resolved) {
        return Err(UNSAFE);
    }
    let path = if exists {
        resolved
    } else {
        resolved.join(missing)
    };
    Ok(LocalDirectory { path, exists })
}

fn check_volume(root: &Path) -> Result<()> {
    let wide: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
    if !matches!(
        unsafe { GetDriveTypeW(wide.as_ptr()) },
        DRIVE_REMOVABLE | DRIVE_FIXED | DRIVE_CDROM | DRIVE_RAMDISK
    ) {
        return Err(UNSAFE);
    }
    // A drive alias can hide a redirected folder or another volume.
    let resolved = canonical_dos(root)?;
    if !contains_path(root, &resolved) || !contains_path(&resolved, root) {
        return Err(UNSAFE);
    }
    Ok(())
}

fn canonical_dos(path: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(path).map_err(classify)?;
    let text = canonical.to_str().ok_or(UNSAFE)?;
    let absolute = PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(text));
    if matches!(absolute.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_)))
        && absolute.is_absolute()
    {
        Ok(absolute)
    } else {
        Err(UNSAFE)
    }
}

fn ordinary_component(name: &str) -> bool {
    if name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !matches!(
        base.as_str(),
        "CON" | "CONIN$" | "CONOUT$" | "PRN" | "AUX" | "NUL"
    ) && !base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

fn ordinary(info: &Metadata) -> bool {
    info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(classify(error)),
    }
}

#[derive(PartialEq, Eq)]
struct Inventory {
    wave: Option<PathBuf>,
    files: Vec<PathBuf>,
}

fn inventory(source: &Path) -> Result<Inventory> {
    let mut files = Vec::new();
    let preferences = source.join("preferences.json");
    if let Some(info) = metadata(&preferences)? {
        if !info.is_file() || !ordinary(&info) {
            return Err(UNSAFE);
        }
        files.push(preferences);
    }
    let wave = source.join("wave");
    let Some(info) = metadata(&wave)? else {
        return Ok(Inventory { wave: None, files });
    };
    if !info.is_dir() || !ordinary(&info) {
        return Err(UNSAFE);
    }
    for (count, entry) in fs::read_dir(&wave).map_err(classify)?.enumerate() {
        if count >= MAX_WAVE_FILES {
            return Err(UNSAFE);
        }
        let entry = entry.map_err(classify)?;
        let path = entry.path();
        let name = entry.file_name();
        let name = name
            .to_str()
            .filter(|name| ordinary_component(name))
            .ok_or(UNSAFE)?;
        let info = entry.metadata().map_err(classify)?;
        if !ordinary(&info) {
            return Err(UNSAFE);
        }
        let lower = name.to_ascii_lowercase();
        // Electron keeps its rollback snapshot even after a successful restore.
        if info.is_dir() && lower == "restore-guard" {
            continue;
        }
        if !info.is_file() {
            return Err(UNSAFE);
        }
        if (!lower.ends_with(".tmp") || lower.ends_with(".json.tmp"))
            && !matches!(lower.as_str(), "desktop.ini" | "thumbs.db")
        {
            files.push(path);
        }
    }
    files.sort_unstable();
    Ok(Inventory {
        wave: Some(wave),
        files,
    })
}

#[derive(PartialEq, Eq)]
struct LevelSnapshot {
    directories: Vec<(PathBuf, LevelStamp)>,
    files: Vec<(PathBuf, LevelStamp)>,
}

#[derive(PartialEq, Eq)]
struct LevelStamp {
    volume: u32,
    index: u64,
    bytes: u64,
    written: u64,
}

fn level_stamp(file: &File, directory: bool) -> Result<LevelStamp> {
    let info = file.metadata().map_err(classify)?;
    let mut native = BY_HANDLE_FILE_INFORMATION::default();
    if !ordinary(&info)
        || if directory {
            !info.is_dir()
        } else {
            !info.is_file()
        }
        || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut native) } == 0
        || (!directory && native.nNumberOfLinks != 1)
    {
        return Err(UNSAFE);
    }
    let pair = |high, low| u64::from(high) << 32 | u64::from(low);
    Ok(LevelStamp {
        volume: native.dwVolumeSerialNumber,
        index: pair(native.nFileIndexHigh, native.nFileIndexLow),
        bytes: info.file_size(),
        written: info.last_write_time(),
    })
}

fn level_path_stamp(path: &Path, directory: bool) -> Result<LevelStamp> {
    let mut options = OpenOptions::new();
    options
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
        .custom_flags(
            FILE_FLAG_OPEN_REPARSE_POINT
                | if directory {
                    FILE_FLAG_BACKUP_SEMANTICS
                } else {
                    0
                },
        );
    level_stamp(&options.open(path).map_err(classify)?, directory)
}

fn level_number(value: &str) -> bool {
    (6..=20).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_digit())
}

fn level_file(name: &str) -> bool {
    name == "CURRENT"
        || name.strip_prefix("MANIFEST-").is_some_and(level_number)
        || name.split_once('.').is_some_and(|(number, extension)| {
            level_number(number) && matches!(extension, "log" | "ldb" | "sst")
        })
}

fn level_snapshot(source: &Path) -> Result<LevelSnapshot> {
    let mut snapshot = LevelSnapshot {
        directories: Vec::new(),
        files: Vec::new(),
    };
    let local = source.join("Local Storage");
    let db = local.join("leveldb");
    for path in [&local, &db] {
        let Some(info) = metadata(path)? else {
            return Ok(snapshot);
        };
        if !info.is_dir() || !ordinary(&info) {
            return Err(UNSAFE);
        }
        snapshot
            .directories
            .push((path.clone(), level_path_stamp(path, true)?));
    }
    let mut bytes = 0u64;
    for (count, entry) in fs::read_dir(db).map_err(classify)?.enumerate() {
        if count >= MAX_LEVEL_ENTRIES {
            return Err(UNSAFE);
        }
        let entry = entry.map_err(classify)?;
        let name = entry.file_name();
        let name = name.to_str().ok_or(UNSAFE)?;
        if matches!(name, "LOCK" | "LOG" | "LOG.old")
            || name.strip_suffix(".dbtmp").is_some_and(level_number)
        {
            continue;
        }
        if !level_file(name) || snapshot.files.len() >= MAX_LEVEL_FILES {
            return Err(UNSAFE);
        }
        let path = entry.path();
        let stamp = level_path_stamp(&path, false)?;
        bytes = bytes.checked_add(stamp.bytes).ok_or(UNSAFE)?;
        if bytes > MAX_LEVEL_BYTES
            || stamp.bytes
                > if name == "CURRENT" {
                    128
                } else {
                    MAX_LEVEL_FILE
                }
        {
            return Err(UNSAFE);
        }
        snapshot.files.push((path, stamp));
    }
    snapshot.files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(snapshot)
}

#[must_use = "Keep the guard alive until the source has been copied"]
pub struct SourceGuard {
    _handles: Vec<File>,
    page_temp: Option<PathBuf>,
    page_missing: bool,
}

impl SourceGuard {
    pub fn page_temp(&self) -> Option<&Path> {
        self.page_temp.as_deref()
    }

    pub fn page_missing(&self) -> bool {
        self.page_missing
    }
}

pub fn hold(source: &Path) -> Result<SourceGuard> {
    let temp = node_temp_path();
    hold_checked(source, electron_running, temp.as_deref())
}

fn node_temp_path() -> Option<PathBuf> {
    let variable = |names: &[&str]| {
        names
            .iter()
            .find_map(|name| std::env::var_os(name).filter(|value| !value.is_empty()))
    };
    variable(&["TEMP", "TMP"]).map(PathBuf::from).or_else(|| {
        variable(&["SystemRoot", "windir"]).map(|path| PathBuf::from(path).join("temp"))
    })
}

fn temporary_directory(path: &Path) -> Result<PathBuf> {
    let text = path.to_str().ok_or(UNSAFE)?;
    let [letter, b':', b'\\' | b'/', ..] = text.as_bytes() else {
        return Err(UNSAFE);
    };
    if !letter.is_ascii_alphabetic() {
        return Err(UNSAFE);
    }
    let parts = text[3..].strip_suffix(['\\', '/']).unwrap_or(&text[3..]);
    if parts
        .split(['\\', '/'])
        .any(|name| name.is_empty() || !ordinary_component(name))
    {
        return Err(UNSAFE);
    }
    if let Ok(directory) = local_directory(path) {
        return directory.exists.then_some(directory.path).ok_or(UNSAFE);
    }

    let mut original = PathBuf::from(format!("{}:\\", char::from(letter.to_ascii_uppercase())));
    check_volume(&original)?;
    for name in parts.split(['\\', '/']) {
        original.push(name);
        if !metadata(&original)?.is_some_and(|info| info.is_dir() && ordinary(&info)) {
            return Err(UNSAFE);
        }
    }
    // Expand aliases only after checking the original path for reparse points.
    let wide: Vec<_> = original.as_os_str().encode_wide().chain([0]).collect();
    let capacity = unsafe { GetLongPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if !(1..=32768).contains(&capacity) {
        return Err(UNSAFE);
    }
    let mut buffer = vec![0; capacity as usize];
    let length = unsafe { GetLongPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), capacity) };
    if length == 0 || length >= capacity {
        return Err(UNSAFE);
    }
    let expanded = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length as usize]));
    let directory = local_directory(&expanded)?;
    if !directory.exists || canonical_dos(&original)? != directory.path {
        return Err(UNSAFE);
    }
    Ok(directory.path)
}

fn lock_page(source: &Path, temporary: Option<&Path>) -> Result<Option<(PathBuf, Vec<File>)>> {
    let page = level_snapshot(source)?;
    if page.directories.len() < 2 {
        return Ok(None);
    }
    if !page
        .files
        .iter()
        .any(|(path, _)| path.file_name().is_some_and(|name| name == "CURRENT"))
    {
        return Err(UNSAFE);
    }
    let temp = temporary_directory(temporary.ok_or(UNSAFE)?)?;
    if contains_path(source, &temp) {
        return Err(UNSAFE);
    }
    let mut handles = vec![lock_directory(&temp)?];
    for (path, expected) in &page.directories {
        let handle = lock_directory(path)?;
        if level_stamp(&handle, true)? != *expected {
            return Err(BUSY);
        }
        handles.push(handle);
    }
    for (path, expected) in &page.files {
        let handle = lock_file(path)?;
        if level_stamp(&handle, false)? != *expected {
            return Err(BUSY);
        }
        handles.push(handle);
    }
    if level_snapshot(source)? != page {
        return Err(BUSY);
    }
    Ok(Some((temp, handles)))
}

fn hold_checked(
    source: &Path,
    mut running: impl FnMut() -> Result<bool>,
    temporary: Option<&Path>,
) -> Result<SourceGuard> {
    if running()? {
        return Err(BUSY);
    }
    let source = local_directory(source)?;
    if !source.exists {
        return Err(UNSAFE);
    }
    let source = source.path;
    let mut handles = vec![lock_directory(&source)?];
    let before = inventory(&source)?;
    if before.files.is_empty() {
        return Err(UNSAFE);
    }
    if let Some(wave) = &before.wave {
        handles.push(lock_directory(wave)?);
    }
    for path in &before.files {
        handles.push(lock_file(path)?);
    }
    let (page_temp, page_missing) = match lock_page(&source, temporary) {
        Ok(Some((temp, page))) => {
            handles.extend(page);
            (Some(temp), false)
        }
        Ok(None) => (None, true),
        Err(_) => (None, false),
    };
    // Detect a process starting or a new candidate appearing while the handles were acquired.
    if running()? || inventory(&source)? != before {
        return Err(BUSY);
    }
    Ok(SourceGuard {
        _handles: handles,
        page_temp,
        page_missing,
    })
}

fn lock_directory(path: &Path) -> Result<File> {
    // Keep the path stable without restricting writes to unrelated siblings.
    let directory = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(classify)?;
    let info = directory.metadata().map_err(classify)?;
    if !info.is_dir() || !ordinary(&info) {
        return Err(UNSAFE);
    }
    Ok(directory)
}

fn lock_file(path: &Path) -> Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(classify)?;
    let info = file.metadata().map_err(classify)?;
    let mut native = BY_HANDLE_FILE_INFORMATION::default();
    if !info.is_file()
        || !ordinary(&info)
        || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut native) } == 0
        || native.nNumberOfLinks != 1
    {
        return Err(UNSAFE);
    }
    Ok(file)
}

fn classify(error: io::Error) -> &'static str {
    match error.raw_os_error().map(|value| value as u32) {
        Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION) => BUSY,
        _ => UNSAFE,
    }
}

struct Snapshot(HANDLE);

impl Drop for Snapshot {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn electron_running() -> Result<bool> {
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Err(BUSY);
    }
    let snapshot = Snapshot(snapshot);
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut available = unsafe { Process32FirstW(snapshot.0, &mut entry) };
    while available != 0 {
        if entry.th32ProcessID != std::process::id() && legacy_process(&entry.szExeFile) {
            return Ok(true);
        }
        available = unsafe { Process32NextW(snapshot.0, &mut entry) };
    }
    if unsafe { GetLastError() } == ERROR_NO_MORE_FILES {
        Ok(false)
    } else {
        Err(BUSY)
    }
}

fn legacy_process(wide: &[u16]) -> bool {
    let end = wide
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(wide.len());
    let name = String::from_utf16_lossy(&wide[..end]).to_ascii_lowercase();
    name == "soundcloud.exe"
        || (name.starts_with("soundcloud-desktop-")
            && name.contains("-portable")
            && name.ends_with(".exe"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        cell::Cell,
        time::{SystemTime, UNIX_EPOCH},
    };

    struct Fixture {
        root: PathBuf,
        profile: PathBuf,
        package: PathBuf,
        portable: PathBuf,
        appdata: PathBuf,
        installed: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = canonical_dos(&std::env::temp_dir())
                .unwrap()
                .join(format!("volna-legacy-{}-{time}", std::process::id()));
            let profile = root.join("RustProfile");
            let package = root.join("package");
            let portable = package.join("soundcloud-desktop-data");
            let appdata = root.join("appdata");
            let installed = appdata.join("soundcloud-desktop");
            for directory in [&profile, &portable, &installed] {
                fs::create_dir_all(directory).unwrap();
            }
            Self {
                root,
                profile,
                package,
                portable,
                appdata,
                installed,
            }
        }

        fn find(&self) -> Result<Option<PathBuf>> {
            find_at(&self.profile, &self.package, Some(&self.appdata))
        }

        fn data(&self) -> (PathBuf, PathBuf) {
            let preferences = self.installed.join("preferences.json");
            let wave = self.installed.join("wave");
            fs::create_dir(&wave).unwrap();
            let journal = wave.join("journal-1.json");
            fs::write(&preferences, b"{}").unwrap();
            fs::write(&journal, b"[]").unwrap();
            (preferences, journal)
        }

        fn temporary(&self) -> PathBuf {
            let temp = self.root.join("Temp");
            fs::create_dir_all(&temp).unwrap();
            temp
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for source in [&self.portable, &self.installed] {
                let _ = fs::remove_file(source.join("preferences.json"));
                let wave = source.join("wave");
                for name in [
                    "journal-1.json",
                    "journal-2.json",
                    "save.tmp",
                    "recommend-1.sqlite-wal",
                    "hard.json",
                    "journal-1.json.tmp",
                ] {
                    let _ = fs::remove_file(wave.join(name));
                }
                let _ = fs::remove_dir(wave.join("restore-guard"));
                let _ = fs::remove_dir(wave.join("unknown"));
                let _ = fs::remove_dir(wave);
                let local = source.join("Local Storage");
                if fs::symlink_metadata(&local).is_ok_and(|info| ordinary(&info)) {
                    let db = local.join("leveldb");
                    if fs::symlink_metadata(&db).is_ok_and(|info| ordinary(&info)) {
                        for file in ["CURRENT", "MANIFEST-000002", "LOCK", "000003.log"] {
                            let _ = fs::remove_file(db.join(file));
                        }
                    }
                    let _ = fs::remove_dir(db);
                }
                let _ = fs::remove_dir(local);
                let _ = fs::remove_dir(source);
            }
            let _ = fs::remove_dir(self.root.join("Temp"));
            let _ = fs::remove_dir(self.root.join("outside"));
            for directory in [&self.profile, &self.package, &self.appdata, &self.root] {
                let _ = fs::remove_dir(directory);
            }
        }
    }

    #[test]
    fn searches_only_the_legacy_locations_and_prefers_portable_with_data() {
        let fixture = Fixture::new();
        assert_eq!(fixture.find(), Ok(None));
        let portable_wave = fixture.portable.join("wave");
        fs::create_dir(&portable_wave).unwrap();
        fs::write(portable_wave.join("save.tmp"), b"unfinished").unwrap();
        assert_eq!(fixture.find(), Ok(None));
        fixture.data();
        assert_eq!(
            fixture.find(),
            Ok(Some(canonical_dos(&fixture.installed).unwrap()))
        );
        fs::write(portable_wave.join("journal-1.json"), b"[]").unwrap();
        assert_eq!(
            fixture.find(),
            Ok(Some(canonical_dos(&fixture.portable).unwrap()))
        );
    }

    #[test]
    fn refuses_overlap_in_either_direction_and_unc_before_access() {
        let fixture = Fixture::new();
        assert_eq!(
            find_at(&fixture.portable, &fixture.package, None),
            Err(UNSAFE)
        );
        assert_eq!(
            find_at(&fixture.portable.join("Rust"), &fixture.package, None),
            Err(UNSAFE)
        );
        assert_eq!(find_at(&fixture.root, &fixture.package, None), Err(UNSAFE));
        assert!(local_directory(Path::new(r"\\test.invalid\volume\profile")).is_err());
    }

    #[test]
    fn leaves_data_alone_when_electron_is_running_or_starts_during_acquisition() {
        assert!(matches!(
            hold_checked(Path::new("not an absolute path"), || Ok(true), None),
            Err(BUSY)
        ));
        let fixture = Fixture::new();
        let (preferences, _) = fixture.data();
        let calls = Cell::new(0);
        let result = hold_checked(
            &fixture.installed,
            || {
                calls.set(calls.get() + 1);
                Ok(calls.get() == 2)
            },
            None,
        );
        assert!(matches!(result, Err(BUSY)));
        assert_eq!(calls.get(), 2);
        assert!(OpenOptions::new().write(true).open(preferences).is_ok());
    }

    #[test]
    fn keeps_existing_files_readable_but_prevents_write_and_delete_until_released() {
        let fixture = Fixture::new();
        let (preferences, journal) = fixture.data();
        let wal = fixture
            .installed
            .join("wave")
            .join("recommend-1.sqlite-wal");
        let temporary = fixture.installed.join("wave").join("save.tmp");
        let unfinished = fixture.installed.join("wave").join("journal-1.json.tmp");
        fs::write(&unfinished, b"[").unwrap();
        fs::write(&wal, b"synthetic wal").unwrap();
        fs::write(&temporary, b"temporary").unwrap();

        let writer = OpenOptions::new().write(true).open(&journal).unwrap();
        assert!(matches!(
            hold_checked(&fixture.installed, || Ok(false), None),
            Err(BUSY)
        ));
        // A failure later in the set must release files already acquired.
        assert!(OpenOptions::new().write(true).open(&preferences).is_ok());
        drop(writer);

        let guard = hold_checked(&fixture.installed, || Ok(false), None).unwrap();
        assert_eq!(fs::read(&preferences).unwrap(), b"{}");
        assert_eq!(fs::read(&journal).unwrap(), b"[]");
        for file in [&preferences, &journal, &wal, &unfinished] {
            assert!(OpenOptions::new().write(true).open(file).is_err());
            assert!(fs::remove_file(file).is_err());
        }
        assert!(OpenOptions::new().write(true).open(temporary).is_ok());
        drop(guard);
        assert!(OpenOptions::new().write(true).open(journal).is_ok());
        fs::remove_file(unfinished).unwrap();
    }

    #[test]
    fn skips_old_rollback_snapshot_but_rejects_unexpected_directories_and_hard_links() {
        let fixture = Fixture::new();
        let (_, journal) = fixture.data();
        let wave = journal.parent().unwrap();
        let guard = wave.join("restore-guard");
        fs::create_dir(&guard).unwrap();
        assert!(fixture.find().unwrap().is_some());
        drop(hold_checked(&fixture.installed, || Ok(false), None).unwrap());
        let unknown = wave.join("unknown");
        fs::create_dir(&unknown).unwrap();
        assert_eq!(fixture.find(), Err(UNSAFE));
        fs::remove_dir(&unknown).unwrap();
        let hard = wave.join("hard.json");
        fs::hard_link(&journal, &hard).unwrap();
        assert!(matches!(
            hold_checked(&fixture.installed, || Ok(false), None),
            Err(UNSAFE)
        ));
        assert_eq!(fs::read(&journal).unwrap(), b"[]");
    }

    #[test]
    fn expands_a_real_short_name_without_accepting_it_for_source_paths() {
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

        let Some(program_files) = std::env::var_os("ProgramFiles").map(PathBuf::from) else {
            return;
        };
        let long = canonical_dos(&program_files).unwrap();
        let wide: Vec<_> = long.as_os_str().encode_wide().chain([0]).collect();
        let mut buffer = vec![0; 32768];
        let length = unsafe { GetShortPathNameW(wide.as_ptr(), buffer.as_mut_ptr(), 32768) };
        if length == 0 || length >= 32768 {
            return;
        }
        let short = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length as usize]));
        if !contains_path(&short, &long) {
            assert!(local_directory(&short).is_err());
            assert_eq!(temporary_directory(&short), Ok(long));
        }
    }

    #[test]
    fn rejects_nonordinary_temp_paths_and_redirected_components() {
        let fixture = Fixture::new();
        let temp = fixture.temporary();
        assert_eq!(temporary_directory(&temp), Ok(temp.clone()));
        for path in [
            PathBuf::from(r"C:Temp"),
            PathBuf::from(r"C:\"),
            PathBuf::from(r"\\test.invalid\volume\temp"),
            PathBuf::from(format!("\\\\?\\{}", temp.display())),
            fixture.root.join(".\\Temp"),
            temp.join("..\\Temp"),
            temp.join("missing"),
        ] {
            assert_eq!(temporary_directory(&path), Err(UNSAFE), "{path:?}");
        }

        let alias = fixture.root.join("outside");
        let child = temp.join("Child");
        fs::create_dir(&child).unwrap();
        assert!(std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
            ])
            .arg(&temp)
            .arg(&alias)
            .status()
            .unwrap()
            .success());
        assert_eq!(temporary_directory(&alias), Err(UNSAFE));
        assert_eq!(temporary_directory(&alias.join("Child")), Err(UNSAFE));
        fs::remove_dir(alias).unwrap();
        fs::remove_dir(child).unwrap();
    }

    fn check_page_launch(guard: Option<&SourceGuard>, flag: &str, temp: Option<&Path>) {
        let mut command = std::process::Command::new("fixture-not-executed");
        crate::transport::configure_legacy_page(&mut command, guard);
        assert_eq!(command.get_args().collect::<Vec<_>>(), [flag]);
        let env: Vec<_> = command.get_envs().collect();
        if let Some(temp) = temp {
            assert_eq!(env.len(), 2);
            for name in ["TEMP", "TMP"] {
                assert!(env
                    .iter()
                    .any(|(key, value)| { *key == name && *value == Some(temp.as_os_str()) }));
            }
        } else {
            assert!(env.is_empty());
        }
    }

    #[test]
    fn passes_the_verified_environment_temp_to_the_page_import() {
        let input = node_temp_path().expect("Windows temp directory");
        let expected = canonical_dos(&input).unwrap();
        let fixture = Fixture::new();
        fixture.data();
        let db = fixture.installed.join("Local Storage").join("leveldb");
        fs::create_dir_all(&db).unwrap();
        fs::write(db.join("CURRENT"), b"MANIFEST-000002\n").unwrap();
        fs::write(db.join("MANIFEST-000002"), b"fixture").unwrap();

        let guard = hold_checked(&fixture.installed, || Ok(false), Some(&input)).unwrap();
        assert_eq!(guard.page_temp(), Some(expected.as_path()));
        check_page_launch(Some(&guard), "--with-page", Some(&expected));
    }

    #[test]
    fn leveldb_absence_busy_and_success_do_not_affect_wave_guard() {
        let fixture = Fixture::new();
        let (preferences, _) = fixture.data();
        let temp = fixture.temporary();
        let hold = || hold_checked(&fixture.installed, || Ok(false), Some(&temp)).unwrap();
        let missing = hold();
        assert!(missing.page_missing());
        assert_eq!(missing.page_temp(), None);
        check_page_launch(Some(&missing), "--no-page", None);
        check_page_launch(None, "--skip-page", None);
        drop(missing);

        let db = fixture.installed.join("Local Storage").join("leveldb");
        fs::create_dir_all(&db).unwrap();
        let current = db.join("CURRENT");
        let manifest = db.join("MANIFEST-000002");
        fs::write(&current, b"MANIFEST-000002\n").unwrap();
        fs::write(&manifest, b"fixture").unwrap();
        fs::write(db.join("LOCK"), b"fixture").unwrap();
        let engine_lock = OpenOptions::new()
            .write(true)
            .share_mode(0)
            .open(db.join("LOCK"))
            .unwrap();
        let writer = OpenOptions::new().write(true).open(&manifest).unwrap();
        let busy = hold();
        assert_eq!(busy.page_temp(), None);
        assert!(!busy.page_missing());
        check_page_launch(Some(&busy), "--skip-page", None);
        assert!(OpenOptions::new().write(true).open(&preferences).is_err());
        assert!(OpenOptions::new().write(true).open(&current).is_ok());
        drop(busy);
        drop(writer);

        let ready = hold();
        assert_eq!(ready.page_temp(), Some(temp.as_path()));
        assert!(!ready.page_missing());
        check_page_launch(Some(&ready), "--with-page", Some(&temp));
        assert_eq!(fs::read(&current).unwrap(), b"MANIFEST-000002\n");
        assert!(OpenOptions::new().write(true).open(&manifest).is_err());
        assert!(fs::remove_file(&current).is_err());
        drop(ready);
        drop(engine_lock);
        assert!(OpenOptions::new().write(true).open(&manifest).is_ok());
    }

    #[test]
    fn rejects_a_leveldb_junction_without_discarding_the_main_guard() {
        let fixture = Fixture::new();
        let (preferences, _) = fixture.data();
        let temp = fixture.temporary();
        let outside = fixture.root.join("outside");
        let local = fixture.installed.join("Local Storage");
        fs::create_dir(&outside).unwrap();
        fs::create_dir(&local).unwrap();
        let junction = local.join("leveldb");
        assert!(std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
            ])
            .arg(&outside)
            .arg(&junction)
            .status()
            .unwrap()
            .success());
        let guard = hold_checked(&fixture.installed, || Ok(false), Some(&temp)).unwrap();
        assert_eq!(guard.page_temp(), None);
        assert!(!guard.page_missing());
        assert!(OpenOptions::new().write(true).open(preferences).is_err());
        drop(guard);
        fs::remove_dir(junction).unwrap();
        assert!(outside.is_dir());
    }

    #[test]
    fn recognizes_electron_and_portable_names_without_mistaking_the_rust_client() {
        for name in [
            "SoundCloud.exe",
            "SOUNDCLOUD.EXE",
            "soundcloud-desktop-0.16.2-portable-x64.exe",
        ] {
            assert!(legacy_process(
                &name.encode_utf16().chain([0]).collect::<Vec<_>>()
            ));
        }
        for name in [
            "SoundCloudDesktop.exe",
            "VolnaPlayer.exe",
            "electron.exe",
            "SoundCloud.exe.tmp",
        ] {
            assert!(!legacy_process(
                &name.encode_utf16().chain([0]).collect::<Vec<_>>()
            ));
        }
    }
}
