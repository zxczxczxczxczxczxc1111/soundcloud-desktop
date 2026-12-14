use super::{flag, Platform, PlatformError, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    ptr::{null, null_mut},
    sync::{atomic::Ordering, OnceLock},
};
use url::Url;
use webview2_com::{
    take_pwstr, BasicAuthenticationRequestedEventHandler,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_10, ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    WebResourceRequestedEventHandler,
};
use windows::{
    core::{w, Interface, PCWSTR},
    Win32::System::Com::IStream,
};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    },
};
use wry::{WebView, WebViewExtWindows};

#[derive(Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProxySettings {
    pub(super) enabled: bool,
    pub(super) host: String,
    pub(super) port: String,
    pub(super) username: String,
    encrypted: String,
}

impl ProxySettings {
    pub fn enabled(&self) -> bool {
        self.endpoint().is_some()
    }

    pub fn browser_arguments(&self) -> String {
        self.endpoint().map_or_else(
            || "--no-proxy-server".into(),
            |(host, port)| format!("--proxy-server=http://{host}:{port}"),
        )
    }

    pub(super) fn endpoint(&self) -> Option<(&str, u16)> {
        self.enabled
            .then_some((self.host.as_str(), self.port.parse().ok()?))
            .filter(|(host, port)| !host.is_empty() && *port != 0)
    }

    pub(super) fn requires_restart(&self, next: &Self) -> bool {
        self.endpoint() != next.endpoint()
            || (self.enabled
                && (self.username != next.username || self.encrypted != next.encrypted))
    }

    pub(super) fn has_password(&self) -> bool {
        !self.encrypted.is_empty()
    }

    pub(super) fn valid(&self) -> bool {
        (self.host.is_empty() || checked_host(&self.host).as_deref() == Some(&self.host))
            && (self.port.is_empty() || checked_port(&self.port).as_deref() == Some(&self.port))
            && (!self.enabled || self.endpoint().is_some())
            && user(&self.username)
            && self.encrypted.len() <= 8192
            && (self.encrypted.is_empty()
                || (!self.username.is_empty()
                    && !self.host.is_empty()
                    && !self.port.is_empty()
                    && STANDARD.decode(&self.encrypted).is_ok()))
    }

    pub(super) fn changed(&self, value: &Value, qa: bool) -> Result<Self> {
        let map = value
            .as_object()
            .ok_or(PlatformError("platform-argument"))?;
        if map.keys().any(|key| {
            !matches!(
                key.as_str(),
                "proxyEnabled" | "proxyHost" | "proxyPort" | "proxyUsername" | "proxyPassword"
            )
        }) {
            return Err(PlatformError("platform-argument"));
        }
        let string = |key| {
            map.get(key)
                .and_then(Value::as_str)
                .ok_or(PlatformError("platform-argument"))
        };
        let enabled = flag(map.get("proxyEnabled"))?;
        let host = string("proxyHost")?.trim();
        let host = if host.is_empty() {
            String::new()
        } else {
            checked_host(host).ok_or(PlatformError("platform-proxy-address"))?
        };
        let port = string("proxyPort")?.trim();
        let port = if port.is_empty() {
            String::new()
        } else {
            checked_port(port).ok_or(PlatformError("platform-proxy-address"))?
        };
        let username = string("proxyUsername")?;
        if !user(username) || (enabled && (host.is_empty() || port.is_empty())) {
            return Err(PlatformError("platform-proxy-address"));
        }
        let mut next = Self {
            enabled,
            host,
            port,
            username: username.into(),
            encrypted: String::new(),
        };
        if let Some(password) = map.get("proxyPassword") {
            let password = password
                .as_str()
                .filter(|value| value.len() <= 1024 && !value.contains('\0'))
                .ok_or(PlatformError("platform-argument"))?;
            if !password.is_empty() {
                if username.is_empty() || next.host.is_empty() || next.port.is_empty() {
                    return Err(PlatformError("platform-proxy-address"));
                }
                if !qa {
                    next.encrypted =
                        STANDARD.encode(dpapi(password.as_bytes(), &next.entropy(), false)?);
                }
            }
        } else if self.host == next.host && self.port == next.port && self.username == next.username
        {
            next.encrypted.clone_from(&self.encrypted);
        }
        Ok(next)
    }

    fn entropy(&self) -> Vec<u8> {
        format!(
            "VolnaProxyV1\n{}\n{}\n{}",
            self.host, self.port, self.username
        )
        .into_bytes()
    }

    pub(super) fn with_auth<T>(&self, apply: impl FnOnce(&[u16], &[u16]) -> T) -> Option<T> {
        if self.endpoint().is_none() || self.username.is_empty() {
            return None;
        }
        let mut bytes = if self.encrypted.is_empty() {
            Vec::new()
        } else {
            let encrypted = STANDARD.decode(&self.encrypted).ok()?;
            dpapi(&encrypted, &self.entropy(), true).ok()?
        };
        let password = std::str::from_utf8(&bytes)
            .ok()
            .filter(|s| !s.contains('\0'))
            .map(|s| s.encode_utf16().chain([0]).collect::<Vec<_>>());
        wipe(&mut bytes);
        let mut password = password?;
        let username: Vec<_> = self.username.encode_utf16().chain([0]).collect();
        let result = apply(&username, &password);
        wipe(&mut password);
        Some(result)
    }

    fn authenticates(&self, uri: &Url) -> bool {
        self.endpoint().is_some_and(|(host, port)| {
            uri.scheme() == "http"
                && uri.host_str() == Some(host)
                && uri.port_or_known_default() == Some(port)
                && uri.username().is_empty()
                && uri.password().is_none()
                && uri.path() == "/"
                && uri.query().is_none()
                && uri.fragment().is_none()
        })
    }

    fn direct_to_proxy(&self, url: &Url) -> bool {
        self.endpoint().is_some_and(|(host, _)| {
            url.host_str()
                .is_some_and(|target| target.trim_end_matches('.') == host)
        })
    }
}

fn user(input: &str) -> bool {
    input.len() <= 240 && !input.chars().any(|c| c.is_control() || c == ':')
}

fn checked_host(input: &str) -> Option<String> {
    if input.is_empty()
        || input.len() > 253
        || input.chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '@' | '#' | '?' | '%')
        })
    {
        return None;
    }
    let raw = input.trim_end_matches('.');
    let host = if raw.contains(':') && !raw.starts_with('[') {
        format!("[{raw}]")
    } else {
        raw.to_string()
    };
    let parsed = Url::parse(&format!("http://{host}/")).ok()?;
    let host = parsed.host_str()?;
    let valid_labels = match parsed.host()? {
        url::Host::Domain(domain) => domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        }),
        _ => true,
    };
    if !valid_labels
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || protected(host)
        || host.starts_with('.')
        || host.contains("..")
    {
        return None;
    }
    Some(host.into())
}

fn checked_port(input: &str) -> Option<String> {
    if input.is_empty() || !input.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let port: u16 = input.parse().ok()?;
    (port > 0).then(|| port.to_string())
}

fn wipe<T: Default>(values: &mut [T]) {
    for value in values {
        unsafe { std::ptr::write_volatile(value, T::default()) };
    }
}

fn dpapi(input: &[u8], entropy: &[u8], decrypt: bool) -> Result<Vec<u8>> {
    let source = CRYPT_INTEGER_BLOB {
        cbData: input.len() as u32,
        pbData: input.as_ptr().cast_mut(),
    };
    let extra = CRYPT_INTEGER_BLOB {
        cbData: entropy.len() as u32,
        pbData: entropy.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: null_mut(),
    };
    let ok = unsafe {
        if decrypt {
            CryptUnprotectData(
                &source,
                null_mut(),
                &extra,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptProtectData(
                &source,
                null(),
                &extra,
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if output.pbData.is_null() {
        return Err(PlatformError("platform-proxy-secret"));
    }
    let bytes = unsafe { std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
    let result = if ok == 0 {
        Err(PlatformError("platform-proxy-secret"))
    } else {
        Ok(bytes.to_vec())
    };
    wipe(bytes);
    unsafe { LocalFree(output.pbData.cast()) };
    result
}

fn within(host: &str, suffix: &str) -> bool {
    host == suffix
        || host
            .strip_suffix(suffix)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

fn protected(host: &str) -> bool {
    [
        "soundcloud.com",
        "sndcdn.com",
        "soundcloud.app.goo.gl",
        "accounts.google.com",
        "gstatic.com",
        "apple.com",
        "facebook.com",
        "fbcdn.net",
        "hcaptcha.com",
        "recaptcha.net",
        "challenges.cloudflare.com",
        "onetrust.com",
        "cookielaw.org",
    ]
    .iter()
    .any(|suffix| within(host, suffix))
}

fn blocked(host: &str, entries: &HashSet<&str>) -> bool {
    let mut host = host.trim_end_matches('.');
    if protected(host) {
        return false;
    }
    loop {
        if entries.contains(host) {
            return true;
        }
        let Some((_, rest)) = host.split_once('.') else {
            return false;
        };
        host = rest;
    }
}

fn ad_hosts() -> &'static HashSet<&'static str> {
    static HOSTS: OnceLock<HashSet<&'static str>> = OnceLock::new();
    HOSTS.get_or_init(|| {
        include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/assets/easylist-domains.txt"
        ))
        .lines()
        .filter(|host| host.contains('.'))
        .collect()
    })
}

pub fn install_network(webview: &WebView, platform: &Platform) -> Result<()> {
    install(webview, platform).map_err(|_| PlatformError("platform-network"))
}

fn install(webview: &WebView, platform: &Platform) -> windows::core::Result<()> {
    if platform.qa {
        return Ok(());
    }
    let core = webview.webview().cast::<ICoreWebView2_22>()?;
    let proxy = platform.proxy();
    let direct = proxy.clone();
    let ads = platform.ad_enabled.clone();
    let environment = webview.environment();
    let mut token = 0;
    unsafe {
        let response = environment.CreateWebResourceResponse(
            None::<&IStream>,
            204,
            w!("No Content"),
            w!("Cache-Control: no-store\r\n"),
        )?;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |sender, args| {
                let Some(args) = args else { return Ok(()) };
                let filter_ads = ads.load(Ordering::Relaxed);
                if !filter_ads && direct.endpoint().is_none() {
                    return Ok(());
                }
                let request = args.Request()?;
                let mut uri = Default::default();
                request.Uri(&mut uri)?;
                let Ok(url) = Url::parse(&take_pwstr(uri)) else {
                    return Ok(());
                };
                if !matches!(url.scheme(), "http" | "https" | "ws" | "wss") {
                    return Ok(());
                }
                let Some(host) = url.host_str() else {
                    return Ok(());
                };
                if direct.direct_to_proxy(&url) {
                    // A server login must never be treated as proxy authentication.
                    args.SetResponse(&response)?;
                } else if filter_ads && blocked(host, ad_hosts()) {
                    let mut context = Default::default();
                    args.ResourceContext(&mut context)?;
                    if context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT {
                        return Ok(());
                    }
                    let Some(sender) = sender else { return Ok(()) };
                    let mut source = Default::default();
                    sender.Source(&mut source)?;
                    let source = take_pwstr(source);
                    if crate::browser::is_music_page(&source) {
                        args.SetResponse(&response)?;
                    }
                }
                Ok(())
            })),
            &mut token,
        )?;
        core.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )?;
        if proxy.endpoint().is_some() && !proxy.username.is_empty() {
            let core = core.cast::<ICoreWebView2_10>()?;
            core.add_BasicAuthenticationRequested(
                &BasicAuthenticationRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut uri = Default::default();
                    args.Uri(&mut uri)?;
                    let Ok(uri) = Url::parse(&take_pwstr(uri)) else {
                        return Ok(());
                    };
                    if !proxy.authenticates(&uri) {
                        return Ok(());
                    }
                    args.SetCancel(true)?;
                    let applied = proxy.with_auth(|username, password| {
                        let settings = args.Response()?;
                        settings.SetUserName(PCWSTR(username.as_ptr()))?;
                        settings.SetPassword(PCWSTR(password.as_ptr()))
                    });
                    if let Some(result) = applied {
                        result?;
                        args.SetCancel(false)?;
                    }
                    Ok(())
                })),
                &mut token,
            )?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn proxy_credentials_cannot_follow_a_changed_endpoint() {
        let proxy = ProxySettings {
            enabled: true,
            host: "proxy.example".into(),
            port: "3128".into(),
            username: "test".into(),
            encrypted: "Zml4dHVyZQ==".into(),
        };
        let mut edited = json!({
            "proxyEnabled":true, "proxyHost":"proxy.example", "proxyPort":"3128", "proxyUsername":"test"
        });
        assert!(proxy.changed(&edited, true).unwrap().has_password());
        edited["proxyPort"] = json!("3129");
        assert!(!proxy.changed(&edited, true).unwrap().has_password());
        assert_eq!(
            proxy.browser_arguments(),
            "--proxy-server=http://proxy.example:3128"
        );
        for bad in [
            "http://proxy.example:3128/401",
            "https://proxy.example:3128",
            "http://proxy.example.evil:3128",
            "http://proxy.example:3128/?r=1",
            "http://test@proxy.example:3128",
        ] {
            assert!(!proxy.authenticates(&Url::parse(bad).unwrap()), "{bad}");
        }
        assert!(proxy.authenticates(&Url::parse("http://proxy.example:3128/").unwrap()));
        assert!(proxy.direct_to_proxy(&Url::parse("https://proxy.example./anything").unwrap()));
    }

    #[test]
    fn validates_cli_arguments_without_reusing_site_or_authentication_hosts() {
        for bad in [
            "x --a",
            "foo:80",
            "x%2ecom",
            "foo@evil.com",
            "api.soundcloud.com",
            "sndcdn.com.",
            "https://proxy.example",
            "accounts.google.com",
            "proxy.example,direct.example",
            "proxy.example;direct.example",
        ] {
            assert!(checked_host(bad).is_none(), "{bad}");
        }
        assert_eq!(
            checked_host("2001:db8::1").as_deref(),
            Some("[2001:db8::1]")
        );
        let hosts = HashSet::from(["example.com", "apple.com", "api.soundcloud.com"]);
        assert!(blocked("ads.example.com", &hosts));
        assert!(!blocked("notexample.com", &hosts));
        assert!(!blocked("api.soundcloud.com", &hosts));
        assert!(!blocked("apple.com", &hosts));
    }

    #[test]
    fn dpapi_ciphertext_is_bound_to_the_configured_proxy() {
        let payload = json!({
            "proxyEnabled":true, "proxyHost":"proxy.example", "proxyPort":"3128",
            "proxyUsername":"test", "proxyPassword":"fixture-secret"
        });
        let proxy = ProxySettings::default().changed(&payload, false).unwrap();
        assert!(proxy.enabled());
        assert!(!serde_json::to_string(&proxy)
            .unwrap()
            .contains("fixture-secret"));
        assert_eq!(
            proxy.with_auth(|username, password| {
                let expected: Vec<_> = "fixture-secret".encode_utf16().chain([0]).collect();
                username == [116, 101, 115, 116, 0] && password == expected
            }),
            Some(true)
        );
        let mut detached = proxy;
        detached.host = "other.example".into();
        assert_eq!(detached.with_auth(|_, _| true), None);
    }
}
