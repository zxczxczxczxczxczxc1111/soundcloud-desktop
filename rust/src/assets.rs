use base64::{engine::general_purpose::STANDARD, Engine};

pub fn panel_html() -> &'static str {
    include_str!(concat!(env!("OUT_DIR"), "/panel.html"))
}

pub fn initialization_script(defaults: &crate::site_state::Settings) -> String {
    let style = include_str!("ui/style.css")
        .replace(
            "fonts/onest-cyrillic.woff2",
            &embedded_font(include_bytes!("ui/fonts/onest-cyrillic.woff2")),
        )
        .replace(
            "fonts/onest-latin.woff2",
            &embedded_font(include_bytes!("ui/fonts/onest-latin.woff2")),
        );
    let defaults = serde_json::json!(defaults);
    let html = serde_json::Value::from(include_str!("ui/index.html"));
    let css = serde_json::Value::from(style);
    let qa = cfg!(feature = "qa");
    let nonce = crate::transport::nonce();
    let desktop = include_str!(concat!(env!("OUT_DIR"), "/desktop.js"));
    let queue = include_str!("queue.js");
    let ui = include_str!("ui/ui.js");
    let bridge = include_str!("bridge.js");
    let navigation = include_str!("site/soft-navigation.js");
    format!(
        "(() => {{ 'use strict'; if (window !== window.top || location.origin !== 'https://soundcloud.com') return;\n\
         const VOLNA_HTML = {html};\nconst VOLNA_CSS = {css};\nconst VOLNA_QA = {qa};\n\
         const SC_NONCE = '{nonce}';\n\
         const SC_PLAYER_LANG = (() => {{ try {{ const key='volna-player.settings.v1', defaults={defaults};\n\
         if (Object.keys(defaults).length && localStorage.getItem(key) === null) localStorage.setItem(key, JSON.stringify(defaults));\n\
         return JSON.parse(localStorage.getItem(key))?.siteLanguage === 'en' ? 'en' : 'ru'; }} catch {{ return 'ru'; }} }})();\n\
         {queue}\n;\n{ui}\n;\n{bridge}\n;\n\
         {navigation}\n;\n\
         (() => {{\n{desktop}\n}})();\n}})();"
    )
}

fn embedded_font(bytes: &[u8]) -> String {
    format!("data:font/woff2;base64,{}", STANDARD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use super::{initialization_script, panel_html};

    #[test]
    fn local_panels_do_not_ship_to_the_site() {
        let panel = panel_html();
        let page = initialization_script(&Default::default());
        assert!(panel.len() < 2 * 1024 * 1024);
        assert!(panel.contains("default-src 'none'"));
        assert!(panel.contains("scLegacyHistory"));
        assert!(!page.contains("scLegacyHistory"));
        assert!(!page.contains("scMountSettings"));
    }

    #[test]
    fn embeds_fonts_and_places_scripts_in_dependency_order() {
        let script = initialization_script(&Default::default());
        assert!(script.contains("data:font/woff2;base64,"));
        let queue = script.find(include_str!("queue.js")).unwrap();
        let ui = script.find(include_str!("ui/ui.js")).unwrap();
        let bridge = script.find(include_str!("bridge.js")).unwrap();
        let navigation = script
            .find(include_str!("site/soft-navigation.js"))
            .unwrap();
        let desktop = script
            .find(include_str!(concat!(env!("OUT_DIR"), "/desktop.js")))
            .unwrap();
        assert!(queue < ui && ui < bridge && bridge < navigation && navigation < desktop);
        assert!(script.contains(&format!("const VOLNA_QA = {};", cfg!(feature = "qa"))));
    }
}
