use super::ProxySettings;
use std::{
    ffi::c_void,
    ptr::{null, null_mut},
};
use url::Url;
use windows_sys::{core::w, Win32::Networking::WinHttp::*};

fn clean_url(value: &str) -> Option<Url> {
    if value.is_empty()
        || value.len() > 2048
        || value
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return None;
    }
    let url = Url::parse(value).ok()?;
    (url.username().is_empty() && url.password().is_none() && url.port().is_none()).then_some(url)
}

pub fn music_link(value: &str) -> Option<Url> {
    let url = clean_url(value)?;
    let legacy = url.scheme() == "soundcloud-desktop" && url.host_str() == Some("track");
    if !legacy
        && !(url.scheme() == "https"
            && matches!(
                url.host_str(),
                Some("soundcloud.com" | "www.soundcloud.com" | "m.soundcloud.com")
            ))
    {
        return None;
    }
    let raw = url.path().strip_prefix('/')?;
    let path = raw.strip_suffix('/').unwrap_or(raw);
    let segments: Vec<_> = path.split('/').collect();
    if legacy && (segments.len() != 2 || url.query().is_some() || url.fragment().is_some()) {
        return None;
    }
    if segments.len() > 3
        || (segments.len() == 3 && segments[1] != "sets")
        || !segments.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 255
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
        || restricted(segments[0])
        || url.query_pairs().any(|(key, _)| {
            !matches!(
                key.as_ref(),
                "si" | "ref"
                    | "utm_source"
                    | "utm_medium"
                    | "utm_campaign"
                    | "utm_content"
                    | "utm_term"
                    | "in"
            )
        })
    {
        return None;
    }
    let target = format!("https://soundcloud.com/{path}");
    if !crate::browser::is_music_page(&target) {
        return None;
    }
    Url::parse(&target).ok()
}

fn restricted(part: &str) -> bool {
    matches!(
        part.to_ascii_lowercase().as_str(),
        "accounts" | "email-preferences" | "you"
    )
}

pub fn is_short_link(value: &str) -> bool {
    clean_url(value).is_some_and(|url| short_url(&url))
}

fn short_url(url: &Url) -> bool {
    let path = url.path().trim_start_matches('/');
    let token = path.strip_suffix('/').unwrap_or(path);
    url.scheme() == "https"
        && url.host_str() == Some("on.soundcloud.com")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path().starts_with('/')
        && !url.path().starts_with("//")
        && (1..=64).contains(&token.len())
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn follow(value: &str, mut location: impl FnMut(&Url) -> Option<String>) -> Option<Url> {
    let mut url = clean_url(value)?;
    let mut visited = Vec::new();
    for _ in 0..3 {
        if !short_url(&url) || visited.contains(&url) {
            return None;
        }
        let target = location(&url)?;
        if target
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
        {
            return None;
        }
        let target = url.join(&target).ok()?;
        if let Some(music) = music_link(target.as_str()) {
            return Some(music);
        }
        visited.push(url);
        url = target;
    }
    None
}

// Run only in a worker thread in response to an explicit request. The final
// music page is loaded normally by the main WebView after verification.
pub fn resolve_short_link(value: &str, proxy: &ProxySettings) -> Option<Url> {
    if !is_short_link(value) {
        return None;
    }
    let named_proxy: Option<Vec<u16>> = proxy
        .endpoint()
        .map(|(host, port)| format!("{host}:{port}").encode_utf16().chain([0]).collect());
    let (access, address) = if let Some(address) = &named_proxy {
        (WINHTTP_ACCESS_TYPE_NAMED_PROXY, address.as_ptr())
    } else {
        (WINHTTP_ACCESS_TYPE_NO_PROXY, null())
    };
    let session =
        Http::new(unsafe { WinHttpOpen(w!("SoundCloud Desktop"), access, address, null(), 0) })?;
    if unsafe { WinHttpSetTimeouts(session.0, 1500, 1500, 1500, 2000) } == 0 {
        return None;
    }
    let connection =
        Http::new(unsafe { WinHttpConnect(session.0, w!("on.soundcloud.com"), 443, 0) })?;
    follow(value, |url| {
        redirect_location(&connection, url.path(), proxy)
    })
}

struct Http(*mut c_void);

impl Http {
    fn new(raw: *mut c_void) -> Option<Self> {
        (!raw.is_null()).then_some(Self(raw))
    }

    fn option(&self, option: u32, value: u32) -> bool {
        unsafe { WinHttpSetOption(self.0, option, (&value as *const u32).cast(), 4) != 0 }
    }
}

impl Drop for Http {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { WinHttpCloseHandle(self.0) };
        }
    }
}

fn redirect_location(connection: &Http, path: &str, proxy: &ProxySettings) -> Option<String> {
    let path: Vec<u16> = path.encode_utf16().chain([0]).collect();
    let request = Http::new(unsafe {
        WinHttpOpenRequest(
            connection.0,
            w!("GET"),
            path.as_ptr(),
            null(),
            null(),
            null(),
            WINHTTP_FLAG_SECURE,
        )
    })?;
    if !request.option(
        WINHTTP_OPTION_REDIRECT_POLICY,
        WINHTTP_OPTION_REDIRECT_POLICY_NEVER,
    ) || !request.option(
        WINHTTP_OPTION_AUTOLOGON_POLICY,
        WINHTTP_AUTOLOGON_SECURITY_LEVEL_HIGH,
    ) || !request.option(WINHTTP_OPTION_DISABLE_FEATURE, WINHTTP_DISABLE_COOKIES)
    {
        return None;
    }
    let mut code = response_status(&request)?;
    if code == 407 && proxy.endpoint().is_some() {
        let mut supported = 0;
        let mut preferred = 0;
        let mut target = 0;
        if unsafe {
            WinHttpQueryAuthSchemes(request.0, &mut supported, &mut preferred, &mut target)
        } == 0
            || target != WINHTTP_AUTH_TARGET_PROXY
            || supported & WINHTTP_AUTH_SCHEME_BASIC == 0
        {
            return None;
        }
        let credentials_set = proxy.with_auth(|username, password| unsafe {
            WinHttpSetCredentials(
                request.0,
                WINHTTP_AUTH_TARGET_PROXY,
                WINHTTP_AUTH_SCHEME_BASIC,
                username.as_ptr(),
                password.as_ptr(),
                null_mut(),
            ) != 0
        });
        if credentials_set != Some(true) {
            return None;
        }
        code = response_status(&request)?;
    }
    if !matches!(code, 301 | 302 | 303 | 307 | 308) {
        return None;
    }
    let mut location = [0u16; 2048];
    let mut len = std::mem::size_of_val(&location) as u32;
    let ok = unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_LOCATION,
            null(),
            location.as_mut_ptr().cast(),
            &mut len,
            null_mut(),
        )
    };
    if ok == 0
        || len == 0
        || len as usize > std::mem::size_of_val(&location)
        || !len.is_multiple_of(2)
    {
        return None;
    }
    let location = &location[..(len / 2) as usize];
    String::from_utf16(location.strip_suffix(&[0]).unwrap_or(location)).ok()
}

fn response_status(request: &Http) -> Option<u32> {
    if unsafe { WinHttpSendRequest(request.0, null(), 0, null(), 0, 0, 0) } == 0
        || unsafe { WinHttpReceiveResponse(request.0, null_mut()) } == 0
    {
        return None;
    }
    let mut code = 0u32;
    let mut len = 4;
    let ok = unsafe {
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            null(),
            (&mut code as *mut u32).cast(),
            &mut len,
            null_mut(),
        )
    };
    (ok != 0 && len == 4).then_some(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_public_music_paths_and_drops_share_parameters() {
        assert_eq!(
            music_link("https://m.soundcloud.com/artist/track?si=fixture")
                .unwrap()
                .as_str(),
            "https://soundcloud.com/artist/track"
        );
        assert_eq!(
            music_link("soundcloud-desktop://track/artist/song/")
                .unwrap()
                .as_str(),
            "https://soundcloud.com/artist/song"
        );
        for bad in [
            "https://soundcloud.com/settings/account",
            "https://soundcloud.com/x/y/s-token",
            "https://soundcloud.com/x/y?secret_token=fixture",
            "https://soundcloud.com.evil/x",
            "https://a@soundcloud.com/x",
            "https://soundcloud.com/x/%2Fy",
            "http://soundcloud.com/x",
        ] {
            assert!(music_link(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn short_redirects_never_request_external_or_final_hosts() {
        let start = "https://on.soundcloud.com/first/";
        let mut paths = Vec::new();
        let music = follow(start, |url| {
            assert_eq!(url.host_str(), Some("on.soundcloud.com"));
            paths.push(url.path().to_string());
            Some(
                if paths.len() == 1 {
                    "/second"
                } else {
                    "https://soundcloud.com/user/song"
                }
                .into(),
            )
        });
        assert_eq!(paths, ["/first/", "/second"]);
        assert_eq!(music.unwrap().as_str(), "https://soundcloud.com/user/song");
        for target in [
            "https://example.test/other",
            "http://on.soundcloud.com/other",
            "https://on.soundcloud.com/first/",
            "https://soundcloud.com/artist/song/s-private",
        ] {
            let mut attempts = 0;
            assert!(follow(start, |_| {
                attempts += 1;
                Some(target.into())
            })
            .is_none());
            assert_eq!(attempts, 1, "{target}");
        }
    }
}
