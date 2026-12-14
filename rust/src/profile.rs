use std::{
    env,
    error::Error,
    fs, io,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};

use crate::{platform, update};
use windows_sys::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE},
        Globalization::{CompareStringOrdinal, CSTR_EQUAL},
        Storage::FileSystem::{GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT},
        System::Threading::CreateMutexW,
    },
};

pub const ORIGIN: &str = "https://soundcloud.com";

pub fn protocol_path(value: &str) -> Option<String> {
    if cfg!(feature = "qa")
        || !value
            .split_once(':')?
            .0
            .eq_ignore_ascii_case("soundcloud-desktop")
    {
        return None;
    }
    let url = platform::music_link(value)?;
    let path = url.path().to_ascii_lowercase();
    crate::site_state::valid_action_path(&path, 2).then_some(path)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Instance {
    #[cfg(not(feature = "qa"))]
    Normal,
    #[cfg(feature = "qa")]
    QaOwner,
    #[cfg(feature = "qa")]
    QaGuest,
}

impl Instance {
    pub fn window_class(self) -> &'static str {
        match self {
            #[cfg(not(feature = "qa"))]
            Self::Normal => "SoundCloudDesktop.RustPreview.Window.v1",
            #[cfg(feature = "qa")]
            Self::QaOwner => "SoundCloudDesktop.RustPreview.QaOwner.Window.v1",
            #[cfg(feature = "qa")]
            Self::QaGuest => "SoundCloudDesktop.RustPreview.QaGuest.Window.v1",
        }
    }

    pub fn taskbar_mode(self) -> platform::WindowMode {
        match self {
            #[cfg(not(feature = "qa"))]
            Self::Normal => platform::WindowMode::Normal,
            #[cfg(feature = "qa")]
            Self::QaOwner => platform::WindowMode::Disabled,
            #[cfg(feature = "qa")]
            Self::QaGuest => platform::WindowMode::Guest,
        }
    }

    pub fn guest(self) -> bool {
        #[cfg(not(feature = "qa"))]
        {
            false
        }
        #[cfg(feature = "qa")]
        {
            self == Self::QaGuest
        }
    }

    fn mutex_name(self) -> PCWSTR {
        if self.guest() {
            w!("Local\\VolnaPreview.WebView2.QaGuest.v1")
        } else {
            w!("Local\\VolnaPreview.WebView2.v1")
        }
    }
}

pub struct Config {
    pub instance: Instance,
    pub profile: PathBuf,
    pub storage: PathBuf,
    pub panel_profile: PathBuf,
    pub platform: platform::Platform,
    pub start_url: String,
    pub play_path: Option<String>,
    pub short_link: Option<String>,
    pub installed: Option<update::Installed>,
    pub skip_update_at_start: bool,
    #[cfg(feature = "qa")]
    pub diagnostic_path: PathBuf,
    _lock: ProfileLock,
}

impl Config {
    pub fn from_args() -> Result<(Instance, Option<Self>), Box<dyn Error>> {
        if env::vars_os().any(|(key, _)| {
            key.to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("WEBVIEW2_")
        }) {
            return Err("Уберите унаследованные параметры WEBVIEW2_* перед запуском.".into());
        }
        let args = env::args_os().skip(1).collect::<Vec<_>>();
        #[cfg(not(feature = "qa"))]
        {
            let (link, updated) = launch_args(&args)?;
            let instance = Instance::Normal;
            let Some(lock) = ProfileLock::acquire(instance)? else {
                return Ok((instance, None));
            };
            let platform =
                platform::Platform::open(regular_base(true)?, false)?.prepare_migration()?;
            let paths = platform.paths()?;
            let panel_profile = panel_profile(&paths.storage)?;
            Ok((
                instance,
                Some(Self {
                    instance,
                    profile: paths.webview,
                    storage: paths.storage,
                    panel_profile,
                    platform,
                    play_path: link.and_then(protocol_path),
                    start_url: link
                        .and_then(platform::music_link)
                        .map_or_else(|| format!("{ORIGIN}/discover"), |url| url.to_string()),
                    short_link: link
                        .filter(|link| platform::is_short_link(link))
                        .map(str::to_owned),
                    installed: update::Installed::detect(),
                    skip_update_at_start: updated || link.is_some(),
                    _lock: lock,
                }),
            ))
        }
        #[cfg(feature = "qa")]
        {
            let guest_path = match args.as_slice() {
                [] => None,
                [path] => Some(path.to_str().filter(|path| is_guest_path(path)).ok_or(
                    "Допустимый аргумент QA: /forss/tracks или /octobersveryown/dog-house.",
                )?),
                _ => {
                    return Err(
                        "Передайте один допустимый путь либо запустите QA без аргументов.".into(),
                    )
                }
            };
            let instance = if guest_path.is_some() {
                Instance::QaGuest
            } else {
                Instance::QaOwner
            };
            let Some(lock) = ProfileLock::acquire(instance)? else {
                return Ok((instance, None));
            };
            let existing = if guest_path.is_none() {
                let base = regular_base(false)?;
                Some(qa_owner_profile(&base)?)
            } else {
                None
            };
            let scratch = qa_workspace()?;
            let platform = platform::Platform::open(scratch.clone(), true)?;
            let paths = platform.paths()?;
            let panel_profile = panel_profile(&paths.storage)?;
            let profile = match existing {
                Some(profile) => profile,
                None => {
                    fs::create_dir(&paths.webview)?;
                    paths.webview
                }
            };
            Ok((
                instance,
                Some(Self {
                    instance,
                    profile,
                    storage: paths.storage,
                    panel_profile,
                    platform,
                    start_url: format!("{ORIGIN}{}", guest_path.unwrap_or("/you/likes")),
                    play_path: None,
                    short_link: None,
                    installed: None,
                    skip_update_at_start: true,
                    diagnostic_path: scratch.join("diagnostics.jsonl"),
                    _lock: lock,
                }),
            ))
        }
    }
}

#[cfg(not(feature = "qa"))]
fn launch_args(args: &[std::ffi::OsString]) -> Result<(Option<&str>, bool), &'static str> {
    let link = match args {
        [] => return Ok((None, false)),
        [arg] if arg == "--updated" => return Ok((None, true)),
        [link] => link,
        [separator, link] if separator == "--" => link,
        _ => return Err("Можно передать одну ссылку SoundCloud."),
    };
    link.to_str()
        .filter(|link| crate::tray::valid_link(link))
        .map(|link| (Some(link), false))
        .ok_or("Недопустимая ссылка SoundCloud.")
}

pub fn existing_link() -> Option<String> {
    #[cfg(not(feature = "qa"))]
    {
        let args: Vec<_> = env::args_os().skip(1).collect();
        launch_args(&args).ok()?.0.map(str::to_owned)
    }
    #[cfg(feature = "qa")]
    {
        None
    }
}

#[cfg(all(test, not(feature = "qa")))]
#[test]
fn launch_accepts_only_the_existing_protocol_forms_and_updated_flag() {
    let url = "soundcloud-desktop://track/forss/flickermood";
    let parse = |values: &[&str]| {
        let args = values
            .iter()
            .map(std::ffi::OsString::from)
            .collect::<Vec<_>>();
        launch_args(&args).map(|(link, updated)| (link.map(str::to_owned), updated))
    };
    assert_eq!(parse(&[]), Ok((None, false)));
    assert_eq!(parse(&["--updated"]), Ok((None, true)));
    assert_eq!(parse(&[url]), Ok((Some(url.into()), false)));
    assert_eq!(parse(&["--", url]), Ok((Some(url.into()), false)));
    assert!(parse(&["--", "--updated"]).is_err());
    assert!(parse(&["--updated", url]).is_err());
    assert!(parse(&["--", "https://example.test/"]).is_err());
}

fn panel_profile(storage: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let parent = storage.parent().ok_or("Недоступна папка профиля.")?;
    Ok(parent.join("PanelWebView2"))
}

pub fn site_webview_path(checked: &Path) -> io::Result<PathBuf> {
    let invalid = || io::Error::other("Недопустимый путь профиля WebView2.");
    let original = dos_spelling(checked).ok_or_else(invalid)?;
    let root = [
        u16::from(original.as_bytes()[0]),
        b':' as u16,
        b'\\' as u16,
        0,
    ];
    // Removable, fixed and RAM disks are local. Network drives are rejected before probing.
    if !matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, 2 | 3 | 6) {
        return Err(invalid());
    }
    let metadata = fs::symlink_metadata(checked)?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid());
    }
    let canonical = checked.canonicalize()?;
    let normal = dos_spelling(&canonical).ok_or_else(invalid)?;
    let left: Vec<_> = original.encode_utf16().chain([0]).collect();
    let right: Vec<_> = normal.encode_utf16().chain([0]).collect();
    // Check both the spelling and the result of opening the path without the prefix.
    if unsafe { CompareStringOrdinal(left.as_ptr(), -1, right.as_ptr(), -1, 1) } != CSTR_EQUAL
        || Path::new(normal).canonicalize()? != canonical
    {
        return Err(invalid());
    }
    Ok(PathBuf::from(normal))
}

fn dos_spelling(path: &Path) -> Option<&str> {
    let path = path.to_str()?;
    let dos = path.strip_prefix(r"\\?\").unwrap_or(path);
    let [letter, b':', b'\\', ..] = dos.as_bytes() else {
        return None;
    };
    if !letter.is_ascii_alphabetic() || !dos[3..].split('\\').all(unambiguous_component) {
        return None;
    }
    Some(dos)
}

fn unambiguous_component(name: &str) -> bool {
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.chars().any(|ch| {
            ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let base = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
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

fn regular_base(create: bool) -> Result<PathBuf, Box<dyn Error>> {
    let local = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Недоступна папка LOCALAPPDATA.")?);
    if !local.is_absolute() {
        return Err("LOCALAPPDATA должен быть абсолютным путём.".into());
    }
    let base = local.join("VolnaPreview");
    check_profile_dir(&local, &base, create)?;
    Ok(base)
}

fn check_profile_dir(parent: &Path, path: &Path, create: bool) -> Result<(), Box<dyn Error>> {
    if create {
        match fs::create_dir(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    } else if !path.is_dir() {
        return Err("Для QA без аргументов нужен существующий профиль VolnaPreview.".into());
    }
    let name = path.file_name().ok_or("Неверное имя папки профиля.")?;
    if !path.is_dir() || fs::canonicalize(path)? != fs::canonicalize(parent)?.join(name) {
        return Err("Папка профиля перенаправлена в другое место.".into());
    }
    Ok(())
}

#[cfg(feature = "qa")]
fn is_guest_path(path: &str) -> bool {
    matches!(path, "/forss/tracks" | "/octobersveryown/dog-house")
}

#[cfg(feature = "qa")]
fn qa_owner_profile(base: &Path) -> Result<PathBuf, Box<dyn Error>> {
    let profile = base.join("WebView2");
    check_profile_dir(base, &profile, false)?;
    let local = base.parent().ok_or("Недоступна папка LOCALAPPDATA.")?;
    let canonical = local.canonicalize()?.join("VolnaPreview").join("WebView2");
    if profile.canonicalize()? != canonical {
        return Err("Папка профиля перенаправлена в другое место.".into());
    }
    Ok(canonical)
}

#[cfg(feature = "qa")]
fn qa_workspace() -> Result<PathBuf, Box<dyn Error>> {
    use std::time::{SystemTime, UNIX_EPOCH};

    let temp = env::temp_dir();
    let metadata = fs::symlink_metadata(&temp)?;
    if !temp.is_absolute()
        || !metadata.is_dir()
        || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err("Тестовая папка перенаправлена в другое место.".into());
    }
    let root = temp.canonicalize()?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let workspace = root.join(format!("live-qa-{now}-{}", std::process::id()));
    fs::create_dir(&workspace)?;
    Ok(workspace)
}

struct ProfileLock(HANDLE);

impl ProfileLock {
    fn acquire(instance: Instance) -> io::Result<Option<Self>> {
        // Имя совпадает со старым предпросмотром, чтобы два процесса не открыли один профиль.
        let handle = unsafe { CreateMutexW(std::ptr::null(), 0, instance.mutex_name()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let existing = unsafe { GetLastError() == ERROR_ALREADY_EXISTS };
        let lock = Self(handle);
        Ok((!existing).then_some(lock))
    }
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

#[cfg(test)]
mod site_path_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    pub(super) fn fixture() -> PathBuf {
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("sc-WebView2-профиль {}-{time}", std::process::id()));
        fs::create_dir(&path).unwrap();
        path
    }

    #[test]
    fn site_context_uses_the_same_directory_in_ordinary_dos_form() {
        let canonical = fixture().canonicalize().unwrap();
        let path = site_webview_path(&canonical).unwrap();
        assert!(!path.to_str().unwrap().starts_with(r"\\?\"));
        assert_eq!(path.canonicalize().unwrap(), canonical);
        assert_eq!(site_webview_path(&path).unwrap(), path);
        fs::remove_dir(canonical).unwrap();
    }

    #[test]
    fn refuses_ambiguous_names_before_converting_to_dos() {
        for path in [
            r"C:WebView2",
            r"C:\",
            r"C:/profiles/WebView2",
            r"\\server.invalid\share\WebView2",
            r"\\?\UNC\server.invalid\share\WebView2",
            r"\\.\C:\profiles\WebView2",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\WebView2",
            r"\\?\C:\profiles\..\WebView2",
            r"\\?\C:\profiles\.\WebView2",
            r"\\?\C:\profiles.\WebView2",
            r"\\?\C:\profiles \WebView2",
            r"\\?\C:\profiles\\WebView2",
            r"\\?\C:\profiles\WebView2:data",
            r"\\?\C:\profiles\nul.json",
            r"\\?\C:\CONOUT$\WebView2",
            r"\\?\C:\COM¹ .txt\WebView2",
        ] {
            assert!(dos_spelling(Path::new(path)).is_none(), "{path}");
        }
    }

    #[test]
    fn refuses_a_redirected_profile_or_parent() {
        let root = site_webview_path(&fixture()).unwrap();
        let real = root.join("profile");
        let child = real.join("WebView2");
        fs::create_dir_all(&child).unwrap();
        let alias = root.join("alias");
        assert!(std::process::Command::new("node")
            .args([
                "-e",
                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
            ])
            .arg(&real)
            .arg(&alias)
            .status()
            .unwrap()
            .success());
        assert!(site_webview_path(&alias).is_err());
        assert!(site_webview_path(&alias.join("WebView2")).is_err());
        fs::remove_dir(alias).unwrap();
        fs::remove_dir(child).unwrap();
        fs::remove_dir(real).unwrap();
        fs::remove_dir(root).unwrap();
    }
}

#[cfg(test)]
#[test]
fn only_an_explicit_track_protocol_can_start_playback() {
    let path = protocol_path("soundcloud-desktop://track/Artist/My-Song");
    if cfg!(feature = "qa") {
        assert!(path.is_none());
    } else {
        assert_eq!(path.as_deref(), Some("/artist/my-song"));
    }
    for bad in [
        "https://soundcloud.com/artist/song",
        "soundcloud-desktop://track/artist/song/s-private",
        "soundcloud-desktop://track/artist/song?secret_token=1",
        "soundcloud-desktop://track/login/song",
    ] {
        assert!(protocol_path(bad).is_none());
    }
}

#[cfg(all(test, feature = "qa"))]
mod tests {
    use super::{is_guest_path, qa_owner_profile, site_path_tests, site_webview_path, Instance};
    use crate::platform::WindowMode;

    #[test]
    fn qa_owner_passes_a_canonical_profile_from_short_local_appdata() {
        use std::{
            ffi::OsString,
            fs,
            os::windows::ffi::{OsStrExt, OsStringExt},
            path::PathBuf,
        };
        use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

        let local = site_webview_path(&site_path_tests::fixture()).unwrap();
        let base = local.join("VolnaPreview");
        let profile = base.join("WebView2");
        fs::create_dir_all(&profile).unwrap();
        let canonical = profile.canonicalize().unwrap();
        assert_eq!(qa_owner_profile(&base).unwrap(), canonical);

        let wide: Vec<_> = local.as_os_str().encode_wide().chain([0]).collect();
        let mut short = vec![0; 32768];
        let length = unsafe { GetShortPathNameW(wide.as_ptr(), short.as_mut_ptr(), 32768) };
        if (1..32768).contains(&length) {
            let short = PathBuf::from(OsString::from_wide(&short[..length as usize]));
            if !short.as_os_str().eq_ignore_ascii_case(local.as_os_str()) {
                let short_base = short.join("VolnaPreview");
                assert!(site_webview_path(&short_base.join("WebView2")).is_err());
                let checked = qa_owner_profile(&short_base).unwrap();
                assert_eq!(checked, canonical);
                assert_eq!(site_webview_path(&checked).unwrap(), profile);
                eprintln!("Проверено короткое имя каталога Windows.");
            }
        }

        fs::remove_dir(profile).unwrap();
        fs::remove_dir(base).unwrap();
        fs::remove_dir(local).unwrap();
    }

    #[test]
    fn qa_guest_arguments_are_exact_public_paths() {
        assert!(is_guest_path("/forss/tracks"));
        assert!(is_guest_path("/octobersveryown/dog-house"));
        assert!(!is_guest_path("/forss/tracks?secret=1"));
        assert!(!is_guest_path("/you/likes"));
        assert!(!is_guest_path("https://soundcloud.com/forss/tracks"));
    }

    #[test]
    fn guest_never_uses_the_working_profile_lock_or_window_class() {
        assert_ne!(
            Instance::QaGuest.mutex_name(),
            Instance::QaOwner.mutex_name()
        );
        assert_ne!(
            Instance::QaGuest.window_class(),
            Instance::QaOwner.window_class()
        );
        assert_ne!(
            Instance::QaGuest.window_class(),
            "SoundCloudDesktop.RustPreview.Window.v1"
        );
        assert_ne!(
            Instance::QaOwner.window_class(),
            "SoundCloudDesktop.RustPreview.Window.v1"
        );
        assert!(matches!(
            Instance::QaGuest.taskbar_mode(),
            WindowMode::Guest
        ));
        assert!(matches!(
            Instance::QaOwner.taskbar_mode(),
            WindowMode::Disabled
        ));
    }
}
