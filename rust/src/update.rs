use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use windows_sys::Win32::Storage::FileSystem::{
    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_SHARE_READ,
};

pub const STARTUP_WINDOW: Duration = Duration::from_secs(20);
pub const PROMPT_TIME: Duration = Duration::from_secs(5);

#[derive(Clone, Copy)]
pub struct Appearance {
    pub english: bool,
    pub reduce_motion: bool,
}

#[derive(Clone, Copy)]
pub enum Mode {
    Manual,
    Restart,
    Quit,
}

impl Mode {
    pub fn argument(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Restart => "restart",
            Self::Quit => "quit",
        }
    }
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Channel {
    schema: u32,
    version: String,
    public_key: String,
    test_only: bool,
}

pub struct Installed {
    pub package: PathBuf,
    channel: Channel,
}

impl Installed {
    #[cfg(not(feature = "qa"))]
    pub fn detect() -> Option<Self> {
        Self::at(&std::env::current_exe().ok()?)
    }

    #[cfg(any(not(feature = "qa"), test))]
    fn at(exe: &Path) -> Option<Self> {
        if !exe
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case("SoundCloud.exe")
        {
            return None;
        }
        let actual = exe.canonicalize().ok()?;
        if !fs::symlink_metadata(exe).ok().is_some_and(|meta| {
            meta.is_file() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
        }) || !same_path(exe, &actual)
        {
            return None;
        }
        let exe = actual;
        if !exe
            .file_name()?
            .to_str()?
            .eq_ignore_ascii_case("SoundCloud.exe")
        {
            return None;
        }
        let package = exe.parent()?.to_owned();
        if !installation_matches(&package) {
            return None;
        }
        let channel = Self::read_channel(&package)?;
        Some(Self { package, channel })
    }

    fn read_channel(package: &Path) -> Option<Channel> {
        let channel: Channel = read_document(&package.join("rust-channel.json"), 1024)?;
        let key = STANDARD.decode(&channel.public_key).ok()?;
        // DER SubjectPublicKeyInfo header for an Ed25519 public key.
        let valid_key = key.len() == 44
            && key.starts_with(&[
                0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
            ])
            && STANDARD.encode(&key) == channel.public_key;
        (channel.schema == 1
            && !channel.test_only
            && version(&channel.version).is_some()
            && valid_key)
            .then_some(channel)
    }

    pub fn pending(&self, storage: &Path) -> bool {
        if !installation_matches(&self.package)
            || Self::read_channel(&self.package).as_ref() != Some(&self.channel)
        {
            return false;
        }
        let Ok(storage) = checked_storage(storage) else {
            return false;
        };
        let enabled = read_document::<ReleaseCheck>(&storage.join("release-check.json"), 16_384)
            .is_some_and(|settings| settings.enabled);
        let updates = storage.join("Updates");
        enabled
            && direct(&updates, true)
            && ordinary_file(&updates.join("pending.json")).is_ok_and(|file| {
                file.metadata()
                    .is_ok_and(|meta| (1..=16_384).contains(&meta.len()))
            })
    }

    pub fn accepts(&self, ready: &Ready) -> bool {
        version(&self.channel.version).is_some_and(|current| ready.version > current)
    }
}

fn installation_matches(package: &Path) -> bool {
    let path = package.join("rust-install-location.txt");
    let mut raw = Vec::new();
    if ordinary_file(&path)
        .and_then(|file| file.take(65_541).read_to_end(&mut raw))
        .is_err()
        || raw.len() > 65_540
        || !raw.starts_with(&[0xff, 0xfe])
    {
        return false;
    }
    let (units, tail) = raw[2..].as_chunks::<2>();
    if !tail.is_empty() {
        return false;
    }
    let wide: Vec<_> = units.iter().copied().map(u16::from_le_bytes).collect();
    let Ok(value) = String::from_utf16(&wide) else {
        return false;
    };
    let path = value.strip_suffix("\r\n").unwrap_or(&value);
    !path.contains(['\r', '\n', '\0']) && same_path(Path::new(path), package)
}

fn same_path(left: &Path, right: &Path) -> bool {
    use windows_sys::Win32::Globalization::CompareStringOrdinal;
    fn dos(path: &Path) -> Option<&str> {
        let path = path.to_str()?;
        let path = path.strip_prefix(r"\\?\").unwrap_or(path);
        let bytes = path.as_bytes();
        (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes.get(1..3) == Some(b":\\"))
            .then_some(path)
    }
    dos(left).zip(dos(right)).is_some_and(|(left, right)| {
        let left: Vec<_> = left.encode_utf16().collect();
        let right: Vec<_> = right.encode_utf16().collect();
        // CSTR_EQUAL is 2. Comparing the literal DOS paths also rejects .. and path aliases.
        unsafe {
            CompareStringOrdinal(
                left.as_ptr(),
                left.len() as i32,
                right.as_ptr(),
                right.len() as i32,
                1,
            ) == 2
        }
    })
}

#[derive(Deserialize)]
struct ReleaseCheck {
    enabled: bool,
}

pub struct Ready {
    version: [u32; 3],
    pub auto_restart: bool,
}

impl Ready {
    pub fn parse(raw: &str) -> Option<Self> {
        if raw.len() > 4096 {
            return None;
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Status {
            mode: String,
            enabled: bool,
            can_install: bool,
            phase: String,
            available_version: String,
            #[serde(default)]
            auto_restart: bool,
        }
        let status: Status = serde_json::from_str(raw).ok()?;
        (status.mode == "installer"
            && status.enabled
            && status.can_install
            && status.phase == "ready")
            .then_some(Self {
                version: version(&status.available_version)?,
                auto_restart: status.auto_restart,
            })
    }
}

fn version(value: &str) -> Option<[u32; 3]> {
    let mut parts = value.split('.');
    let mut result = [0; 3];
    for part in &mut result {
        let raw = parts.next()?;
        if raw.is_empty()
            || raw.len() > 9
            || (raw.len() > 1 && raw.starts_with('0'))
            || !raw.bytes().all(|c| c.is_ascii_digit())
        {
            return None;
        }
        *part = raw.parse().ok()?;
    }
    parts.next().is_none().then_some(result)
}

pub fn checked_storage(storage: &Path) -> io::Result<PathBuf> {
    let safe =
        storage.is_absolute() && storage.file_name().and_then(|n| n.to_str()) == Some("StorageV1");
    if safe {
        let root = storage.parent().ok_or_else(unavailable)?.canonicalize()?;
        let path = root.join("StorageV1");
        if root.to_str().is_some_and(|root| {
            let local = root.strip_prefix(r"\\?\").unwrap_or(root);
            local.as_bytes().get(1..3) == Some(b":\\") && local.as_bytes()[0].is_ascii_alphabetic()
        }) && direct(&path, true)
        {
            return Ok(path);
        }
    }
    Err(unavailable())
}

pub fn ordinary_file(path: &Path) -> io::Result<File> {
    if !direct(path, false) {
        return Err(unavailable());
    }
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let single_link = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } != 0
        && info.nNumberOfLinks == 1;
    if single_link && file.metadata()?.is_file() && direct(path, false) {
        Ok(file)
    } else {
        Err(unavailable())
    }
}

fn direct(path: &Path, directory: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| {
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
            && if directory {
                meta.is_dir()
            } else {
                meta.is_file()
            }
    }) && path.canonicalize().is_ok_and(|actual| actual == path)
}

fn unavailable() -> io::Error {
    io::Error::other("update-unavailable")
}

fn read_document<T: serde::de::DeserializeOwned>(path: &Path, limit: u64) -> Option<T> {
    let mut raw = Vec::new();
    ordinary_file(path)
        .ok()?
        .take(limit + 1)
        .read_to_end(&mut raw)
        .ok()?;
    (raw.len() as u64 <= limit)
        .then(|| serde_json::from_slice(&raw).ok())
        .flatten()
}

pub fn paused(site: &wry::WebView) -> bool {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
    use windows::core::Interface;
    use wry::WebViewExtWindows;

    let mut sound = windows::core::BOOL(1);
    site.webview().cast::<ICoreWebView2_8>().is_ok_and(|core| {
        (unsafe { core.IsDocumentPlayingAudio(&mut sound) }).is_ok() && !sound.as_bool()
    })
}

pub fn probe(site: &wry::WebView, route: &str, reply: impl Fn(bool) + Send + 'static) -> bool {
    let route = serde_json::to_string(route).expect("serialising a string");
    let script = format!(
        r#"(() => {{
        if (location.href !== {route} || document.readyState !== 'complete' || document.hidden) return false;
        const shown = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
        if ([...document.querySelectorAll('.auth-modal, input[type=password], [role=dialog], dialog[open], #onetrust-banner-sdk, #onetrust-pc-sdk, iframe[src*="secure.soundcloud"], iframe[src*="sign-in"]')].some(shown)) return false;
        const play = document.querySelector('.playControls__play');
        if (!play || !play.isConnected || play.disabled ||
            play.matches('.playing, .m-playing, .buffering, .m-buffering, .loading, [aria-busy="true"]')) return false;
        if (![play.getAttribute('aria-label'), play.getAttribute('title')].some(text =>
            /^(play(?: current)?|воспроизвести(?: текущий(?: трек)?)?)$/i.test(text?.trim() || ''))) return false;
        if ([...document.querySelectorAll('audio,video')].some(media => !media.paused && !media.ended)) return false;
        const deck = window.__volnaPlayer;
        const state = deck?.diagnostics?.();
        return state?.playing === false && state.starting === false;
    }})()"#
    );
    site.evaluate_script_with_callback(&script, move |result| reply(result == "true"))
        .is_ok()
}

pub fn prompt(owner: isize, english: bool, deadline: Instant) -> bool {
    use std::{mem::size_of, ptr::null_mut};
    use windows_sys::{
        core::w,
        Win32::{
            Foundation::HWND,
            UI::{
                Controls::{
                    TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOG_BUTTON,
                    TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER,
                    TDF_POSITION_RELATIVE_TO_WINDOW, TDM_CLICK_BUTTON, TDN_TIMER,
                },
                WindowsAndMessaging::{GetForegroundWindow, SendMessageW},
            },
        },
    };
    const APPLY: i32 = 200;
    const LATER: i32 = 201;
    // TaskDialog runs synchronously. Its timer also dismisses the prompt if Windows suspended it.
    unsafe extern "system" fn tick(
        hwnd: HWND,
        message: u32,
        elapsed: usize,
        _: isize,
        data: isize,
    ) -> i32 {
        if message == TDN_TIMER as u32 {
            let deadline = unsafe { &*(data as *const Instant) };
            let now = Instant::now();
            let in_foreground = unsafe { GetForegroundWindow() == hwnd };
            if let Some(button) = prompt_choice(in_foreground, now >= *deadline, elapsed) {
                let button = if button { APPLY } else { LATER };
                unsafe { SendMessageW(hwnd, TDM_CLICK_BUTTON as u32, button as usize, 0) };
            }
        }
        0
    }
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: APPLY,
            pszButtonText: if english {
                w!("Restart now")
            } else {
                w!("Перезапустить")
            },
        },
        TASKDIALOG_BUTTON {
            nButtonID: LATER,
            pszButtonText: if english {
                w!("Later")
            } else {
                w!("Позже")
            },
        },
    ];
    let settings = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: owner as HWND,
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION
            | TDF_CALLBACK_TIMER
            | TDF_POSITION_RELATIVE_TO_WINDOW,
        pszWindowTitle: w!("SoundCloud"),
        pszMainInstruction: if english {
            w!("The update is ready")
        } else {
            w!("Обновление готово")
        },
        pszContent: if english {
            w!("SoundCloud will restart in five seconds. Choose Later to keep the app open.")
        } else {
            w!("SoundCloud перезапустится через пять секунд. Нажми «Позже», чтобы оставить приложение открытым.")
        },
        pButtons: buttons.as_ptr(),
        cButtons: buttons.len() as u32,
        nDefaultButton: LATER,
        pfCallback: Some(tick),
        lpCallbackData: &deadline as *const Instant as isize,
        ..Default::default()
    };
    let mut selected = 0;
    (unsafe { TaskDialogIndirect(&settings, &mut selected, null_mut(), null_mut()) }) == 0
        && selected == APPLY
        && Instant::now() < deadline
}

fn prompt_choice(in_foreground: bool, too_late: bool, elapsed: usize) -> Option<bool> {
    if !in_foreground || too_late {
        Some(false)
    } else {
        (elapsed >= PROMPT_TIME.as_millis() as usize).then_some(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Temp(PathBuf);

    impl Temp {
        fn new() -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let path =
                std::env::temp_dir().join(format!("volna-update-{}-{stamp}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn marker(path: &Path, install_path: &str) {
        let value = format!("\u{feff}{install_path}\r\n");
        let bytes: Vec<_> = value.encode_utf16().flat_map(u16::to_le_bytes).collect();
        fs::write(path.join("rust-install-location.txt"), bytes).unwrap();
    }

    #[test]
    fn requires_a_real_installation_marker_and_current_profile_opt_in() {
        let temp = Temp::new();
        let installed = temp.0.join("SoundCloud.exe");
        let portable = temp.0.join("SoundCloudDesktop.exe");
        fs::write(&installed, b"fixture").unwrap();
        fs::write(&portable, b"fixture").unwrap();
        let mut key = vec![
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        ];
        key.extend([0x42; 32]);
        let meta = temp.0.join("rust-channel.json");
        let mut channel = json!({"schema":1,"version":"0.17.0","publicKey":STANDARD.encode(key),"testOnly":false});
        fs::write(&meta, channel.to_string()).unwrap();
        assert!(Installed::at(&installed).is_none());
        marker(&temp.0, r"Q:\Elsewhere");
        assert!(Installed::at(&installed).is_none());
        let dos = temp
            .0
            .to_str()
            .unwrap()
            .trim_start_matches(r"\\?\")
            .to_lowercase();
        marker(&temp.0, &dos);
        assert!(Installed::at(&portable).is_none());
        let installation = Installed::at(&installed).unwrap();
        let storage = temp.0.join("StorageV1");
        fs::create_dir_all(storage.join("Updates")).unwrap();
        let pending = storage.join("Updates/pending.json");
        fs::write(&pending, b"fixture").unwrap();
        assert!(!installation.pending(&storage));
        fs::write(storage.join("release-check.json"), br#"{"enabled":true}"#).unwrap();
        assert!(installation.pending(&storage));
        let alias = temp.0.join("alias");
        fs::hard_link(&pending, &alias).unwrap();
        assert!(!installation.pending(&storage));
        fs::remove_file(alias).unwrap();
        channel["testOnly"] = true.into();
        fs::write(&meta, channel.to_string()).unwrap();
        assert!(Installed::at(&installed).is_none());
        assert!(!installation.pending(&storage));
    }

    #[test]
    fn automatic_prompt_requires_a_verified_ready_status_and_explicit_permission() {
        let status = |phase: &str, automatic: bool| {
            json!({
                "mode":"installer", "enabled":true, "canInstall":true,
                "phase":phase, "availableVersion":"0.17.1", "autoRestart":automatic,
            })
            .to_string()
        };
        assert!(Ready::parse(&status("checking", true)).is_none());
        assert!(!Ready::parse(&status("ready", false)).unwrap().auto_restart);
        assert!(Ready::parse(&status("ready", true)).unwrap().auto_restart);
        assert_eq!(prompt_choice(true, false, 4999), None);
        assert_eq!(prompt_choice(true, false, 5000), Some(true));
        assert_eq!(prompt_choice(false, false, 5000), Some(false));
        assert_eq!(prompt_choice(true, true, 5000), Some(false));
    }
}
