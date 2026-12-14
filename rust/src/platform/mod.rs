mod backup_settings;
pub mod files;
#[cfg(not(feature = "qa"))]
pub mod legacy;
mod links;
mod proxy;
mod system;

pub use links::{is_short_link, music_link, resolve_short_link};
pub use proxy::{install_network, ProxySettings};
pub use system::{
    SystemEvent, TaskbarAction, TaskbarStage, TaskbarState, WindowIntegration, WindowMode,
};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
    },
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::{SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::Storage::FileSystem::{
    MoveFileExW, FILE_ADD_FILE, FILE_ADD_SUBDIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY,
    MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};

const MAIN: &str = "default";
const MAX_ACCOUNTS: usize = 32;
const MAX_CONFIG: u64 = 512 * 1024;
type Result<T> = std::result::Result<T, PlatformError>;

#[derive(Debug, Clone, Copy)]
pub struct PlatformError(&'static str);

impl PlatformError {
    pub fn code(&self) -> &'static str {
        self.0
    }
}

impl std::fmt::Display for PlatformError {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str(self.0)
    }
}

impl std::error::Error for PlatformError {}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    proxy: ProxySettings,
    minimize_to_tray: bool,
    navigation_controls_enabled: bool,
    ad_blocker: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            proxy: ProxySettings::default(),
            minimize_to_tray: false,
            navigation_controls_enabled: true,
            ad_blocker: true,
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Account {
    id: String,
    name: String,
    enabled: bool,
    settings: Settings,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    schema: u32,
    active: String,
    accounts: Vec<Account>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            schema: 1,
            active: MAIN.into(),
            accounts: vec![Account {
                id: MAIN.into(),
                name: "Основной аккаунт".into(),
                enabled: true,
                settings: Settings::default(),
            }],
        }
    }
}

impl Config {
    fn validate(&self) -> Result<()> {
        let mut ids = HashSet::new();
        if self.schema != 1
            || self.accounts.len() > MAX_ACCOUNTS
            || !self.accounts.iter().any(|a| a.id == MAIN && a.enabled)
            || !self
                .accounts
                .iter()
                .any(|a| a.id == self.active && a.enabled)
            || !self.accounts.iter().all(|a| {
                valid_id(&a.id)
                    && ids.insert(&a.id)
                    && valid_name(&a.name)
                    && a.settings.proxy.valid()
            })
        {
            return Err(PlatformError("platform-config"));
        }
        Ok(())
    }

    fn current(&self) -> &Account {
        self.accounts.iter().find(|a| a.id == self.active).unwrap()
    }

    fn current_mut(&mut self) -> &mut Account {
        self.accounts
            .iter_mut()
            .find(|a| a.id == self.active)
            .unwrap()
    }
}

pub struct ProfilePaths {
    pub webview: PathBuf,
    pub storage: PathBuf,
}

pub struct PlatformReply {
    pub value: Value,
    pub restart: bool,
}

pub struct Platform {
    migration: Option<&'static str>,
    page_import: Option<&'static str>,
    root: PathBuf,
    qa: bool,
    config: Config,
    ad_enabled: Arc<AtomicBool>,
}

impl Platform {
    pub fn open(root: PathBuf, qa: bool) -> Result<Self> {
        if !root.is_absolute() {
            return Err(PlatformError("platform-path"));
        }
        if qa {
            // QA must use a separate absolute directory, even when called with a
            // malformed profile from a launcher.
            let production =
                std::env::var_os("LOCALAPPDATA").map(|dir| PathBuf::from(dir).join("VolnaPreview"));
            let absolute = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
            if absolute.components().any(|part| {
                part.as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case("VolnaPreview")
            }) || production.is_some_and(|path| contained_in(&absolute, &path))
                || absolute.components().any(|part| {
                    matches!(
                        part,
                        std::path::Component::ParentDir | std::path::Component::CurDir
                    )
                })
            {
                return Err(PlatformError("platform-path"));
            }
            return Ok(Self {
                migration: None,
                page_import: None,
                root: absolute,
                qa,
                config: Config::default(),
                ad_enabled: Arc::new(AtomicBool::new(false)),
            });
        }
        fs::create_dir_all(&root).map_err(|_| PlatformError("platform-path"))?;
        directory(&root)?;
        let root = fs::canonicalize(root).map_err(|_| PlatformError("platform-path"))?;
        let path = root.join("PlatformV1.json");
        let config: Config = match fs::symlink_metadata(&path) {
            Ok(meta) if safe_file(&meta) && meta.len() <= MAX_CONFIG => {
                let mut bytes = Vec::new();
                File::open(path)
                    .and_then(|f| f.take(MAX_CONFIG + 1).read_to_end(&mut bytes))
                    .map_err(|_| PlatformError("platform-config"))?;
                if bytes.len() as u64 > MAX_CONFIG {
                    return Err(PlatformError("platform-config"));
                }
                serde_json::from_slice(&bytes).map_err(|_| PlatformError("platform-config"))?
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Config::default(),
            _ => return Err(PlatformError("platform-config")),
        };
        config.validate()?;
        let ad_enabled = Arc::new(AtomicBool::new(config.current().settings.ad_blocker));
        Ok(Self {
            migration: None,
            page_import: None,
            root,
            qa,
            config,
            ad_enabled,
        })
    }

    #[cfg(not(feature = "qa"))]
    pub fn prepare_migration(mut self) -> Result<Self> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Receipt {
            schema: u8,
            files: u32,
            plays: u64,
            settings: u32,
        }
        let imported = |state: &Self| {
            state.config.accounts.iter().find_map(|account| {
                if account.id == MAIN {
                    return None;
                }
                let receipt = state
                    .root
                    .join("Accounts")
                    .join(&account.id)
                    .join("StorageV1")
                    .join("FromElectronV1.json");
                let info = match fs::symlink_metadata(&receipt) {
                    Ok(info) => info,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => return None,
                    Err(_) => return Some("damaged"),
                };
                if !safe_file(&info)
                    || info.len() > 2048
                    || receipt.canonicalize().ok().as_ref() != Some(&receipt)
                {
                    return Some("damaged");
                }
                let data = fs::read(receipt)
                    .ok()
                    .and_then(|bytes| serde_json::from_slice::<Receipt>(&bytes).ok());
                if !data.is_some_and(|value| {
                    value.schema == 1
                        && (value.files > 0 || value.settings > 0)
                        && value.plays <= 9_007_199_254_740_991
                }) {
                    return Some("damaged");
                }
                Some(if account.id == state.config.active {
                    "active"
                } else {
                    "separate"
                })
            })
        };
        if let Some(status) = imported(&self) {
            // Сбой после публикации реестра мог оставить служебные файлы переноса.
            if status != "damaged" && self.root.join("LegacyImportPendingV1.json").is_file() {
                crate::migration::finish_pending(&self.root);
            }
            self.migration = Some(status);
            if status != "damaged" {
                let mut page = self.page_import_status();
                if page == Some("pending") {
                    let result = crate::migration::prepare(&self.root);
                    page = match result {
                        Some("busy") => Some("busy"),
                        Some("copied") => self.page_import_status(),
                        _ => Some("pending"),
                    };
                }
                self.page_import = page;
            }
            return Ok(self);
        }
        let status = crate::migration::prepare(&self.root);
        if status == Some("copied") {
            self = Self::open(self.root.clone(), false)?;
            self.migration = Some(match imported(&self) {
                Some("active") => "activated",
                Some("separate") => "added",
                _ => "failed",
            });
            self.page_import = self.page_import_status();
        } else {
            self.migration = status;
        }
        Ok(self)
    }

    #[cfg(not(feature = "qa"))]
    fn page_import_status(&self) -> Option<&'static str> {
        for account in &self.config.accounts {
            if account.id == MAIN {
                continue;
            }
            let storage = self
                .root
                .join("Accounts")
                .join(&account.id)
                .join("StorageV1");
            if !storage.join("FromElectronV1.json").is_file() {
                continue;
            }
            let file = storage.join("PageImportV1.json");
            let Ok(info) = fs::symlink_metadata(&file) else {
                return Some("pending");
            };
            if !safe_file(&info)
                || info.len() > 2 * 1024 * 1024
                || file.canonicalize().ok().as_ref() != Some(&file)
            {
                return Some("damaged");
            }
            #[derive(Deserialize)]
            struct PageState {
                schema: u8,
                state: String,
            }
            let record = File::open(file).ok().and_then(|f| {
                serde_json::from_reader::<_, PageState>(f.take(2 * 1024 * 1024 + 1)).ok()
            });
            return match record {
                Some(rec) if rec.schema == 1 && rec.state == "ready" => Some("ready"),
                Some(rec) if rec.schema == 1 && rec.state == "ambiguous" => Some("ambiguous"),
                _ => Some("damaged"),
            };
        }
        None
    }

    pub fn migration_status(&self) -> Option<&'static str> {
        self.migration
    }

    pub fn site_defaults(&self) -> crate::site_state::Settings {
        let load = || {
            if self.qa {
                return None;
            }
            let storage = self.paths().ok()?.storage;
            if let Some(restored) =
                backup_settings::restored(&storage).filter(|values| !values.is_empty())
            {
                return Some(restored);
            }
            if !matches!(self.migration, Some("active" | "activated")) {
                return None;
            }
            let file = storage.join("SiteSettingsV1.json");
            let meta = fs::symlink_metadata(&file).ok()?;
            if !safe_file(&meta) || meta.len() > 8192 || file.canonicalize().ok()? != file {
                return None;
            }
            let mut values: crate::site_state::Settings =
                serde_json::from_slice(&fs::read(file).ok()?).ok()?;
            values.retain(|key, value| crate::site_state::valid_setting(key, value));
            Some(values)
        };
        load().unwrap_or_default()
    }

    pub fn paths(&self) -> Result<ProfilePaths> {
        self.profile_paths(&self.config.active, false)
    }

    fn profile_paths(&self, id: &str, check_panel: bool) -> Result<ProfilePaths> {
        let mut root = self.root.clone();
        let mut directories = Vec::new();
        if id != MAIN {
            root = root.join("Accounts");
            directories.push(root.clone());
            root = root.join(id);
            directories.push(root.clone());
        }
        let paths = ProfilePaths {
            webview: root.join("WebView2"),
            storage: root.join("StorageV1"),
        };
        if !self.qa {
            directories.push(paths.webview.clone());
            directories.push(paths.storage.clone());
            if check_panel {
                directories.push(root.join("PanelWebView2"));
            }
            let mut missing = Vec::new();
            for path in &directories {
                if !checked_directory(path)? {
                    missing.push(path);
                }
            }
            for path in missing {
                directory(path)?;
            }
        }
        Ok(paths)
    }

    pub fn close_to_tray(&self) -> bool {
        self.config.current().settings.minimize_to_tray
    }

    pub fn navigation_controls(&self) -> bool {
        self.config.current().settings.navigation_controls_enabled
    }

    pub fn proxy(&self) -> ProxySettings {
        if self.qa {
            ProxySettings::default()
        } else {
            self.config.current().settings.proxy.clone()
        }
    }

    pub fn request(&mut self, channel: &str, args: &[Value]) -> Result<PlatformReply> {
        let mut next = self.config.clone();
        let restart = match (channel, args) {
            ("platform:get", []) => return Ok(self.reply(false)),
            ("platform:add", [name]) => {
                let name = name
                    .as_str()
                    .ok_or(PlatformError("platform-argument"))?
                    .trim();
                if !valid_name(name) || next.accounts.len() >= MAX_ACCOUNTS {
                    return Err(PlatformError("platform-argument"));
                }
                // Retired slots stay in the list. Never reuse their directory names.
                let id = (1..=MAX_ACCOUNTS)
                    .map(|index| format!("account-{index:02}"))
                    .find(|id| {
                        !next.accounts.iter().any(|a| &a.id == id)
                            && (self.qa || vacant_account(&self.root, id))
                    })
                    .ok_or(PlatformError("platform-argument"))?;
                next.accounts.push(Account {
                    id,
                    name: name.into(),
                    enabled: true,
                    settings: Settings::default(),
                });
                false
            }
            ("platform:switch", [id]) => {
                let id = id.as_str().ok_or(PlatformError("platform-argument"))?;
                if !next.accounts.iter().any(|a| a.id == id && a.enabled) {
                    return Err(PlatformError("platform-account"));
                }
                if next.active == id {
                    return Ok(self.reply(false));
                }
                self.profile_paths(id, true)?;
                next.active = id.into();
                true
            }
            ("platform:set", [key, value]) => {
                match key.as_str() {
                    Some("accountEnabled") => {
                        let map = value
                            .as_object()
                            .ok_or(PlatformError("platform-argument"))?;
                        let id = map
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|id| *id != MAIN && *id != next.active)
                            .ok_or(PlatformError("platform-account"))?;
                        let enabled = flag(map.get("enabled"))?;
                        if map.len() != 2 {
                            return Err(PlatformError("platform-argument"));
                        }
                        let account = next
                            .accounts
                            .iter_mut()
                            .find(|a| a.id == id)
                            .ok_or(PlatformError("platform-account"))?;
                        account.enabled = enabled;
                    }
                    Some("minimizeToTray") => {
                        next.current_mut().settings.minimize_to_tray = flag(Some(value))?;
                    }
                    Some("navigationControlsEnabled") => {
                        next.current_mut().settings.navigation_controls_enabled =
                            flag(Some(value))?;
                    }
                    Some("adBlocker") => {
                        next.current_mut().settings.ad_blocker = flag(Some(value))?;
                    }
                    _ => return Err(PlatformError("platform-argument")),
                }
                false
            }
            ("platform:proxy", [value]) => {
                let old = &next.current().settings.proxy;
                let proxy = old.changed(value, self.qa)?;
                let restart = old.requires_restart(&proxy);
                next.current_mut().settings.proxy = proxy;
                restart
            }
            _ => return Err(PlatformError("platform-argument")),
        };
        if !self.qa {
            let bytes = serde_json::to_vec(&next).map_err(|_| PlatformError("platform-config"))?;
            save(&self.root, &bytes)?;
        }
        self.config = next;
        self.ad_enabled.store(
            !self.qa && self.config.current().settings.ad_blocker,
            Ordering::Relaxed,
        );
        Ok(self.reply(restart && !self.qa))
    }

    fn reply(&self, restart: bool) -> PlatformReply {
        let settings = &self.config.current().settings;
        let accounts: Vec<_> = self
            .config
            .accounts
            .iter()
            .map(|a| json!({"id": a.id, "name": a.name, "enabled": a.enabled}))
            .collect();
        let mut value = json!({
            "accounts": accounts, "active": self.config.active,
            "migration": self.migration,
            "pageImport": self.page_import,
            "minimizeToTray": settings.minimize_to_tray,
            "navigationControlsEnabled": settings.navigation_controls_enabled,
            "adBlocker": settings.ad_blocker,
            "proxyEnabled": settings.proxy.enabled, "proxyHost": settings.proxy.host,
            "proxyPort": settings.proxy.port, "proxyUsername": settings.proxy.username,
            "hasProxyPassword": settings.proxy.has_password(),
        });
        if restart {
            value["restartRequired"] = Value::Bool(true);
        }
        PlatformReply { value, restart }
    }
}

fn flag(value: Option<&Value>) -> Result<bool> {
    value
        .and_then(Value::as_bool)
        .ok_or(PlatformError("platform-argument"))
}

fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 60 && !name.chars().any(char::is_control)
}

fn valid_id(id: &str) -> bool {
    id == MAIN
        || id.strip_prefix("account-").is_some_and(|number| {
            number.len() == 2
                && number.bytes().all(|byte| byte.is_ascii_digit())
                && number
                    .parse::<usize>()
                    .is_ok_and(|index| (1..=MAX_ACCOUNTS).contains(&index))
        })
}

fn directory(path: &Path) -> Result<()> {
    match fs::create_dir(path) {
        Ok(()) => (),
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => (),
        _ => return Err(PlatformError("platform-path")),
    }
    if !checked_directory(path)? {
        return Err(PlatformError("platform-path"));
    }
    Ok(())
}

fn checked_directory(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Ok(meta) if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => {
        }
        _ => return Err(PlatformError("platform-path")),
    }
    // Request directory rights without creating a test file or following a junction.
    let metadata = OpenOptions::new()
        .access_mode(FILE_LIST_DIRECTORY | FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .and_then(|directory| directory.metadata())
        .map_err(|_| PlatformError("platform-path"))?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(PlatformError("platform-path"));
    }
    Ok(true)
}

fn safe_file(meta: &fs::Metadata) -> bool {
    meta.is_file() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

fn vacant_account(root: &Path, id: &str) -> bool {
    let accounts = root.join("Accounts");
    match fs::symlink_metadata(&accounts) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return true,
        Ok(meta) if meta.is_dir() && meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 => {
        }
        _ => return false,
    }
    matches!(fs::symlink_metadata(accounts.join(id)),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound
    )
}

fn contained_in(path: &Path, root: &Path) -> bool {
    let path: Vec<_> = path.components().collect();
    let root: Vec<_> = root.components().collect();
    path.len() >= root.len()
        && path.iter().zip(&root).all(|(path, root)| {
            path.as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&root.as_os_str().to_string_lossy())
        })
}

fn save(root: &Path, bytes: &[u8]) -> Result<()> {
    let path = root.join("PlatformV1.json");
    match fs::symlink_metadata(&path) {
        Ok(meta) if safe_file(&meta) => (),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => (),
        _ => return Err(PlatformError("platform-save")),
    }
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| PlatformError("platform-save"))?
        .as_nanos();
    let temp = root.join(format!("PlatformV1.{}.{timestamp}.tmp", std::process::id()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .map_err(|_| PlatformError("platform-save"))?;
    let written = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    let source: Vec<_> = temp.as_os_str().encode_wide().chain([0]).collect();
    let target: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    if written.is_err()
        || unsafe {
            MoveFileExW(
                source.as_ptr(),
                target.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        } == 0
    {
        let _ = fs::remove_file(temp);
        return Err(PlatformError("platform-save"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("volna-platform-{}-{timestamp}", std::process::id()))
    }

    #[test]
    #[cfg(not(feature = "qa"))]
    fn invalid_import_receipt_preserves_the_registered_copy_without_reimport() {
        let root = root();
        let mut platform = Platform::open(root.clone(), false).unwrap();
        platform
            .request("platform:add", &[json!("Previous")])
            .unwrap();
        let profile = root.join("Accounts/account-01/StorageV1");
        fs::create_dir_all(&profile).unwrap();
        fs::write(profile.join("FromElectronV1.json"), br#"{"schema":1}"#).unwrap();
        let before = fs::read(root.join("PlatformV1.json")).unwrap();
        let result = platform.prepare_migration().unwrap();
        assert_eq!(result.migration_status(), Some("damaged"));
        assert_eq!(fs::read(root.join("PlatformV1.json")).unwrap(), before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn production_paths_are_separate_and_keep_default_directory_names() {
        let root = root().join("profiles");
        let mut platform = Platform::open(root.clone(), false).unwrap();
        let before = platform.paths().unwrap();
        assert!(before.webview.ends_with("profiles/WebView2"));
        assert!(before.storage.ends_with("profiles/StorageV1"));
        assert!(
            !platform
                .request("platform:add", &[json!("Тест")])
                .unwrap()
                .restart
        );
        assert!(
            platform
                .request("platform:switch", &[json!("account-01")])
                .unwrap()
                .restart
        );
        assert!(platform
            .paths()
            .unwrap()
            .storage
            .ends_with("Accounts/account-01/StorageV1"));
        assert!(platform
            .request(
                "platform:set",
                &[
                    json!("accountEnabled"),
                    json!({"id":"account-01","enabled":false})
                ]
            )
            .is_err());
        let mut reopened = Platform::open(root.clone(), false).unwrap();
        assert_eq!(
            reopened.paths().unwrap().webview,
            platform.paths().unwrap().webview
        );
        reopened.request("platform:switch", &[json!(MAIN)]).unwrap();
        assert_eq!(reopened.paths().unwrap().webview, before.webview);
        reopened
            .request(
                "platform:set",
                &[
                    json!("accountEnabled"),
                    json!({"id":"account-01","enabled":false}),
                ],
            )
            .unwrap();
        assert!(reopened
            .request("platform:switch", &[json!("account-01")])
            .is_err());
        assert!(root.join("Accounts/account-01").exists());
    }

    #[test]
    fn synthetic_profiles_never_write_config_or_crypt_passwords() {
        let dir = root().join("qa");
        let mut platform = Platform::open(dir.clone(), true).unwrap();
        platform.request("platform:add", &[json!("Гость")]).unwrap();
        assert!(
            !platform
                .request("platform:switch", &[json!("account-01")])
                .unwrap()
                .restart
        );
        assert!(
            !platform
                .request(
                    "platform:proxy",
                    &[json!({
                        "proxyEnabled":true, "proxyHost":"proxy.example", "proxyPort":"8080",
                        "proxyUsername":"nobody","proxyPassword":"synthetic"
                    })]
                )
                .unwrap()
                .restart
        );
        let reply = platform.request("platform:get", &[]).unwrap();
        assert_eq!(reply.value["hasProxyPassword"], false);
        assert!(!dir.exists());
    }

    #[test]
    fn account_creation_will_not_reuse_an_unregistered_profile() {
        let root = root().join("orphaned-profile");
        let mut platform = Platform::open(root.clone(), false).unwrap();
        let orphan = root.join("Accounts/account-01/StorageV1");
        fs::create_dir_all(&orphan).unwrap();
        let result = platform
            .request("platform:add", &[json!("Новый аккаунт")])
            .unwrap();
        assert_eq!(result.value["accounts"][1]["id"], "account-02");
        assert!(orphan.is_dir());
    }

    #[test]
    fn account_switch_preserves_active_and_files_when_a_required_directory_is_blocked() {
        let root = root().join("blocked-profiles");
        let mut platform = Platform::open(root.clone(), false).unwrap();
        platform
            .request("platform:add", &[json!("Текущий")])
            .unwrap();
        platform
            .request("platform:switch", &[json!("account-01")])
            .unwrap();
        assert!(root.join("Accounts/account-01/PanelWebView2").is_dir());

        for (index, name) in ["WebView2", "StorageV1", "PanelWebView2"]
            .into_iter()
            .enumerate()
        {
            platform
                .request("platform:add", &[json!("Занятый")])
                .unwrap();
            let id = format!("account-{:02}", index + 2);
            let profile = root.join("Accounts").join(&id);
            fs::create_dir(&profile).unwrap();
            let occupied = profile.join(name);
            fs::write(&occupied, b"fixture file").unwrap();
            let config = root.join("PlatformV1.json");
            let bytes = fs::read(&config).unwrap();

            let error = platform
                .request("platform:switch", &[json!(id)])
                .err()
                .unwrap();
            assert_eq!(error.code(), "platform-path");
            assert_eq!(
                platform.request("platform:get", &[]).unwrap().value["active"],
                "account-01"
            );
            let mut reopened = Platform::open(root.clone(), false).unwrap();
            assert_eq!(
                reopened.request("platform:get", &[]).unwrap().value["active"],
                "account-01"
            );
            assert_eq!(fs::read(config).unwrap(), bytes);
            assert_eq!(fs::read(occupied).unwrap(), b"fixture file");
            assert_eq!(fs::read_dir(profile).unwrap().count(), 1);
        }
    }
}
