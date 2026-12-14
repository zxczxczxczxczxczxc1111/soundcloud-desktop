use std::{
    fs::{self, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    ptr::null_mut,
};
use windows::{
    core::{w, HRESULT},
    Win32::{
        Foundation::{ERROR_CANCELLED, HWND},
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
        },
        UI::Shell::{
            Common::COMDLG_FILTERSPEC, FileOpenDialog, FileSaveDialog, IFileDialog,
            FOS_DONTADDTORECENT, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_NOCHANGEDIR,
            FOS_NODEREFERENCELINKS, FOS_NOTESTFILECREATE, FOS_PATHMUSTEXIST, FOS_STRICTFILETYPES,
            SIGDN_FILESYSPATH,
        },
    },
};
use windows_sys::Win32::{
    Storage::FileSystem::{
        GetDriveTypeW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    },
    System::Threading::GetCurrentThreadId,
    UI::WindowsAndMessaging::GetWindowThreadProcessId,
};

const DIALOG_ERROR: &str = "archive-dialog";
const PATH_ERROR: &str = "invalid-archive-path";
const EXISTS_ERROR: &str = "archive-exists";
const DRIVE_REMOVABLE: u32 = 2;
const DRIVE_FIXED: u32 = 3;
const DRIVE_CDROM: u32 = 5;
const DRIVE_RAMDISK: u32 = 6;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Open,
    Save,
}

pub fn choose_archive(owner: isize, english: bool) -> Result<Option<String>, &'static str> {
    archive_dialog(owner, english, Mode::Open)
}

pub fn save_archive(owner: isize, english: bool) -> Result<Option<String>, &'static str> {
    archive_dialog(owner, english, Mode::Save)
}

fn archive_dialog(owner: isize, english: bool, mode: Mode) -> Result<Option<String>, &'static str> {
    let owner = HWND(owner as *mut std::ffi::c_void);
    if owner.0.is_null()
        || unsafe { GetWindowThreadProcessId(owner.0, null_mut()) != GetCurrentThreadId() }
    {
        return Err(DIALOG_ERROR);
    }
    let _apartment = Sta::enter()?;
    let (class, title) = match (mode, english) {
        (Mode::Open, true) => (FileOpenDialog, w!("Open SoundCloud backup")),
        (Mode::Open, false) => (FileOpenDialog, w!("Открыть резервную копию SoundCloud")),
        (Mode::Save, true) => (FileSaveDialog, w!("Save SoundCloud backup")),
        (Mode::Save, false) => (FileSaveDialog, w!("Сохранить резервную копию SoundCloud")),
    };
    let filter = COMDLG_FILTERSPEC {
        pszName: if english {
            w!("SoundCloud backups (*.scbackup)")
        } else {
            w!("Архивы SoundCloud (*.scbackup)")
        },
        pszSpec: w!("*.scbackup"),
    };
    let options = FOS_FORCEFILESYSTEM
        | FOS_PATHMUSTEXIST
        | FOS_NODEREFERENCELINKS
        | FOS_DONTADDTORECENT
        | FOS_NOCHANGEDIR
        | match mode {
            Mode::Open => FOS_FILEMUSTEXIST,
            Mode::Save => FOS_STRICTFILETYPES | FOS_NOTESTFILECREATE,
        };
    let path = unsafe {
        let dialog: IFileDialog =
            CoCreateInstance(&class, None, CLSCTX_INPROC_SERVER).map_err(|_| DIALOG_ERROR)?;
        dialog.SetOptions(options).map_err(|_| DIALOG_ERROR)?;
        dialog.SetTitle(title).map_err(|_| DIALOG_ERROR)?;
        dialog.SetFileTypes(&[filter]).map_err(|_| DIALOG_ERROR)?;
        dialog
            .SetDefaultExtension(w!("scbackup"))
            .map_err(|_| DIALOG_ERROR)?;
        if !dialog_accepted(dialog.Show(Some(owner)))? {
            return Ok(None);
        }
        let item = dialog.GetResult().map_err(|_| DIALOG_ERROR)?;
        let value = item
            .GetDisplayName(SIGDN_FILESYSPATH)
            .map_err(|_| PATH_ERROR)?;
        if value.is_null() {
            return Err(PATH_ERROR);
        }
        let path = value.to_string().map_err(|_| PATH_ERROR);
        CoTaskMemFree(Some(value.0.cast()));
        path?
    };
    let path = validate_archive(&path, mode)?;
    path.into_os_string()
        .into_string()
        .map(Some)
        .map_err(|_| PATH_ERROR)
}

fn dialog_accepted(result: windows::core::Result<()>) -> Result<bool, &'static str> {
    match result {
        Ok(()) => Ok(true),
        Err(error) if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => Ok(false),
        Err(_) => Err(DIALOG_ERROR),
    }
}

struct Sta;

impl Sta {
    fn enter() -> Result<Self, &'static str> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) }
            .ok()
            .map_err(|_| DIALOG_ERROR)?;
        Ok(Self)
    }
}

impl Drop for Sta {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn archive_parts(path: &str) -> Option<(PathBuf, Vec<&str>)> {
    let [drive, b':', slash, ..] = path.as_bytes() else {
        return None;
    };
    if !drive.is_ascii_alphabetic() || !matches!(slash, b'\\' | b'/') {
        return None;
    }
    let parts: Vec<_> = path[3..].split(['\\', '/']).collect();
    if !parts.iter().all(|part| ordinary_part(part))
        || !Path::new(parts.last()?)
            .extension()?
            .to_str()?
            .eq_ignore_ascii_case("scbackup")
    {
        return None;
    }
    Some((
        PathBuf::from(format!("{}:\\", char::from(drive.to_ascii_uppercase()))),
        parts,
    ))
}

fn ordinary_part(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with(['.', ' '])
        || part
            .chars()
            .any(|ch| ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    let base = part
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "CONIN$" | "CONOUT$" | "PRN" | "AUX" | "NUL"
    ) {
        return false;
    }
    !base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

fn validate_archive(path: &str, mode: Mode) -> Result<PathBuf, &'static str> {
    let (mut current, parts) = archive_parts(path).ok_or(PATH_ERROR)?;
    if !local_drive(&current, mode) {
        return Err(PATH_ERROR);
    }
    let (name, directories) = parts.split_last().ok_or(PATH_ERROR)?;
    // Inspect from the drive downward, so a junction is rejected before looking through it.
    for part in directories {
        current.push(part);
        let info = fs::symlink_metadata(&current).map_err(|_| PATH_ERROR)?;
        if !info.is_dir() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(PATH_ERROR);
        }
    }
    current.push(name);
    match mode {
        Mode::Open => check_source(&current)?,
        Mode::Save => match fs::symlink_metadata(&current) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Ok(_) => return Err(EXISTS_ERROR),
            Err(_) => return Err(PATH_ERROR),
        },
    }
    Ok(current)
}

fn local_drive(root: &Path, mode: Mode) -> bool {
    let root_wide: Vec<_> = root.as_os_str().encode_wide().chain([0]).collect();
    let kind = unsafe { GetDriveTypeW(root_wide.as_ptr()) };
    let local = matches!(kind, DRIVE_FIXED | DRIVE_REMOVABLE | DRIVE_RAMDISK)
        || (kind == DRIVE_CDROM && mode == Mode::Open);
    // A drive alias can hide a redirected directory. A real volume's canonical root is X:\.
    local
        && fs::canonicalize(root).is_ok_and(|resolved| {
            let resolved = resolved.as_os_str().to_string_lossy();
            let resolved = resolved.strip_prefix(r"\\?\").unwrap_or(&resolved);
            resolved.eq_ignore_ascii_case(&root.as_os_str().to_string_lossy())
        })
}

fn check_source(path: &Path) -> Result<(), &'static str> {
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| PATH_ERROR)?;
    let metadata = file.metadata().map_err(|_| PATH_ERROR)?;
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    if !metadata.is_file()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut information) } == 0
        || information.nNumberOfLinks != 1
    {
        return Err(PATH_ERROR);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "volna-archive-dialog-{}-{time}",
                std::process::id()
            ));
            fs::create_dir(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            for file in ["fixture.scbackup", "hard.scbackup", "link.scbackup"] {
                let _ = fs::remove_file(self.0.join(file));
            }
            let _ = fs::remove_dir(self.0.join("folder.scbackup"));
            let _ = fs::remove_dir(&self.0);
        }
    }

    #[test]
    fn rejects_nonlocal_device_stream_and_traversal_paths() {
        for path in [
            r"\\server\backup\x.scbackup",
            r"\\?\C:\x.scbackup",
            r"\\.\C:\x.scbackup",
            r"C:track.scbackup",
            r"C:\folder\..\x.scbackup",
            r"C:\folder\.\x.scbackup",
            r"C:\folder.\x.scbackup",
            r"C:\folder \x.scbackup",
            r"C:\aux.scbackup",
            r"C:\LPT¹.txt\x.scbackup",
            r"C:\x.scbackup:payload",
            r"C:\x.scbackup.lnk",
            r"C:\x.scbackup ",
            r"C:\x.zip",
            r"C:\.scbackup",
            r"C:\\x.scbackup",
        ] {
            assert!(archive_parts(path).is_none(), "{path}");
        }
        assert!(archive_parts(r"d:\Моя музыка\архив.SCBACKUP").is_some());
        assert!(archive_parts(r"d:/Music/archive.scbackup").is_some());
    }

    #[test]
    fn opens_only_existing_regular_archives_and_never_reserves_the_save_destination() {
        let root = Fixture::new();
        let file = root.0.join("fixture.scbackup");
        let text = file.to_str().unwrap();
        assert_eq!(validate_archive(text, Mode::Open), Err(PATH_ERROR));
        assert_eq!(validate_archive(text, Mode::Save).unwrap(), file);
        assert!(!file.exists());
        fs::write(&file, b"synthetic backup").unwrap();
        assert_eq!(validate_archive(text, Mode::Open).unwrap(), file);
        assert_eq!(validate_archive(text, Mode::Save), Err(EXISTS_ERROR));
        let folder = root.0.join("folder.scbackup");
        fs::create_dir(&folder).unwrap();
        assert_eq!(
            validate_archive(folder.to_str().unwrap(), Mode::Open),
            Err(PATH_ERROR)
        );
        assert_eq!(
            validate_archive(folder.to_str().unwrap(), Mode::Save),
            Err(EXISTS_ERROR)
        );
        let missing = root.0.join("missing").join("export.scbackup");
        assert_eq!(
            validate_archive(missing.to_str().unwrap(), Mode::Save),
            Err(PATH_ERROR)
        );
        assert_eq!(fs::read(&file).unwrap(), b"synthetic backup");
    }

    #[test]
    fn rejects_links_including_an_alias_to_an_existing_archive() {
        let root = Fixture::new();
        let file = root.0.join("fixture.scbackup");
        fs::write(&file, b"synthetic backup").unwrap();
        let hard = root.0.join("hard.scbackup");
        fs::hard_link(&file, &hard).unwrap();
        assert_eq!(
            validate_archive(hard.to_str().unwrap(), Mode::Open),
            Err(PATH_ERROR)
        );
        assert_eq!(
            validate_archive(hard.to_str().unwrap(), Mode::Save),
            Err(EXISTS_ERROR)
        );
        let link = root.0.join("link.scbackup");
        if std::os::windows::fs::symlink_file(&file, &link).is_ok() {
            assert_eq!(
                validate_archive(link.to_str().unwrap(), Mode::Open),
                Err(PATH_ERROR)
            );
            assert_eq!(
                validate_archive(link.to_str().unwrap(), Mode::Save),
                Err(EXISTS_ERROR)
            );
        }
    }

    #[test]
    fn cancellation_and_missing_owner_do_not_open_a_window() {
        let cancelled = windows::core::Error::from_hresult(HRESULT::from_win32(ERROR_CANCELLED.0));
        assert_eq!(dialog_accepted(Err(cancelled)), Ok(false));
        assert_eq!(choose_archive(0, true), Err(DIALOG_ERROR));
        assert_eq!(save_archive(0, false), Err(DIALOG_ERROR));
    }
}
