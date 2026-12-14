use url::Url;
use webview2_com::{
    take_pwstr,
    Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_22, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
        COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
    },
    WebResourceRequestedEventHandler,
};
use windows::{
    core::{w, Interface},
    Win32::System::Com::IStream,
};
use wry::{WebView, WebViewExtWindows};

pub fn install(webview: &WebView, guest: bool) -> windows::core::Result<()> {
    let core = webview.webview().cast::<ICoreWebView2_22>()?;
    let environment = webview.environment();
    let mut token = 0;
    // Устанавливаем фильтр до первого перехода, включая фреймы и фоновые запросы сайта.
    unsafe {
        let response = environment.CreateWebResourceResponse(
            None::<&IStream>,
            204,
            w!("No Content"),
            w!("Cache-Control: no-store\r\n"),
        )?;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let request = args.Request()?;
                let mut uri = Default::default();
                request.Uri(&mut uri)?;
                let url = take_pwstr(uri);
                let mut method = Default::default();
                let method = if request.Method(&mut method).is_ok() {
                    take_pwstr(method)
                } else {
                    String::new()
                };
                if blocks_history(&url, &method) || (guest && blocks_guest_auth(&url, &method)) {
                    args.SetResponse(&response)?;
                }
                Ok(())
            })),
            &mut token,
        )?;
        core.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*://*soundcloud.com*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )?;
    }
    Ok(())
}

fn blocks_guest_auth(value: &str, method: &str) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    let Some(host) = url.host_str().map(|host| host.trim_end_matches('.')) else {
        return false;
    };
    if host != "soundcloud.com" && !host.ends_with(".soundcloud.com") {
        return false;
    }
    let first = url
        .path()
        .split('/')
        .nth(1)
        .unwrap_or_default()
        .to_ascii_lowercase();
    host == "secure.soundcloud.com"
        || matches!(
            first.as_str(),
            "auth"
                | "oauth"
                | "oauth2"
                | "authorize"
                | "connect"
                | "login"
                | "logout"
                | "signin"
                | "sign-in"
                | "signup"
                | "sign-up"
                | "register"
                | "password"
                | "recover"
                | "reset"
                | "verify"
        )
        || (first == "me" && !matches!(method, "GET" | "HEAD" | "OPTIONS"))
}

fn blocks_history(value: &str, method: &str) -> bool {
    let Ok(url) = Url::parse(value) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    let subdomain = host.strip_suffix(".soundcloud.com");
    if host != "soundcloud.com" && subdomain.is_none() {
        return false;
    }
    let path = url.path();
    // Подбору нужен список прослушанного. Запись и отправку событий по-прежнему отсекаем.
    if host == "api-v2.soundcloud.com"
        && matches!(method, "GET" | "OPTIONS")
        && matches!(path, "/me/play-history" | "/me/play-history/tracks")
    {
        return false;
    }
    subdomain.is_some_and(|name| name.contains("event"))
        || ["/me/play-history", "/tpub"].into_iter().any(|base| {
            path == base
                || path
                    .strip_prefix(base)
                    .is_some_and(|tail| tail.starts_with('/'))
        })
}

#[cfg(test)]
mod tests {
    use super::{blocks_guest_auth, blocks_history};

    #[test]
    fn guest_blocks_account_access_without_disabling_public_music() {
        assert!(blocks_guest_auth(
            "https://secure.soundcloud.com/sign-in",
            "GET"
        ));
        assert!(blocks_guest_auth(
            "https://api.soundcloud.com/oauth/token",
            "POST"
        ));
        assert!(blocks_guest_auth(
            "https://api-v2.soundcloud.com/me/settings",
            "PUT"
        ));
        assert!(!blocks_guest_auth(
            "https://api-v2.soundcloud.com/tracks/12",
            "GET"
        ));
        assert!(!blocks_guest_auth(
            "https://api-v2.soundcloud.com/me/play-history",
            "GET"
        ));
    }

    #[test]
    fn catches_each_known_history_channel() {
        for request in [
            "https://api-v2.soundcloud.com/me/play-history?test=1",
            "https://api-v2.soundcloud.com/me/play-history/tracks",
            "https://api-v2.soundcloud.com/tpub/",
            "https://api-v2.soundcloud.com/tpub/publish",
            "https://event.soundcloud.com/listen",
            "https://prod.events.edge.soundcloud.com./foo",
        ] {
            for method in ["POST", "PUT", "DELETE", "PATCH", ""] {
                assert!(blocks_history(request, method), "{request}");
            }
        }
    }

    #[test]
    fn allows_history_read_without_opening_event_channels() {
        let history = "https://api-v2.soundcloud.com/me/play-history/tracks?limit=200";
        assert!(!blocks_history(history, "GET"));
        assert!(!blocks_history(history, "OPTIONS"));
        assert!(blocks_history(
            "https://event.soundcloud.com/me/play-history",
            "GET"
        ));
        assert!(blocks_history("https://api-v2.soundcloud.com/tpub/", "GET"));
    }

    #[test]
    fn leaves_other_paths_and_domains_alone() {
        for request in [
            "https://soundcloud.com/you/likes",
            "https://secure.soundcloud.com/signin",
            "https://api-v2.soundcloud.com/me/play-history-summary",
            "https://api-v2.soundcloud.com/tpublic/alternate",
            "https://api-v2.soundcloud.com/media/track/license",
            "https://api-v2.soundcloud.com/me/likes",
            "https://api-v2.soundcloud.com/?route=/tpub/publish",
            "https://events.soundcloud.com.example.org/tpub/publish",
            "https://example.org/me/play-history",
            "https://cf-media.sndcdn.com/tpub/segment",
        ] {
            assert!(!blocks_history(request, "POST"), "{request}");
        }
    }
}
