use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use url::Url;

pub const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;
pub type Settings = BTreeMap<String, Value>;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ShuffleMode {
    Off,
    On,
    Order,
    Shuffle,
    Smart,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RepeatMode {
    Off,
    All,
    One,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PlaybackModes {
    pub user: u64,
    pub track: String,
    pub token: String,
    pub shuffle: Option<ShuffleMode>,
    pub repeat: Option<RepeatMode>,
}

impl PlaybackModes {
    pub fn clean(mut self) -> Option<Self> {
        if self.user > MAX_SAFE_INT
            || self.token.len() != 36
            || !self.token.bytes().enumerate().all(|(index, ch)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    ch == b'-'
                } else {
                    ch.is_ascii_hexdigit()
                }
            })
        {
            return None;
        }
        self.track = soundcloud_url(&self.track, 2)?;
        Some(self)
    }
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SiteState {
    pub user: u64,
    pub profile: Option<RecapProfile>,
    pub settings: Settings,
    pub track: Option<TrackInfo>,
    pub meta: Option<TrackMeta>,
}

impl SiteState {
    pub fn clean(mut self) -> Option<Self> {
        if self.user > MAX_SAFE_INT {
            return None;
        }
        self.settings.retain(|key, value| valid_setting(key, value));
        self.profile = self
            .profile
            .filter(|p| self.user != 0 && valid_action_path(&format!("/{}", p.permalink), 1));
        if let Some(profile) = &mut self.profile {
            clean_text(&mut profile.username, 100);
            profile.avatar = image_url(&profile.avatar).unwrap_or_default();
        }
        self.track = self.track.and_then(TrackInfo::clean);
        self.meta = self.meta.and_then(|mut meta| {
            let track = self.track.as_ref()?;
            if track.url.is_empty() || meta.clean()?.url != track.url {
                return None;
            }
            Some(meta)
        });
        Some(self)
    }

    pub fn english(&self) -> bool {
        self.settings.get("siteLanguage").and_then(Value::as_str) == Some("en")
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecapProfile {
    pub username: String,
    pub permalink: String,
    pub avatar: String,
}

pub fn valid_setting(key: &str, value: &Value) -> bool {
    match key {
        "reduceMotion" | "hidePromotions" | "hideEventsNearYou" | "hideArtistUpsells"
        | "hideHeaderExtras" | "fullShuffle" | "quietEdges" | "crossfade" | "homeWave"
        | "homeMore" | "homeRecent" | "homeMixed" | "homeStations" | "homeTrending"
        | "homeMade" | "homeCurated" | "homeAlbums" | "homeLiked" | "homeBuzzing"
        | "homeVoiceNotes" | "homeNewMusic" | "homeOther" | "homeNewTracks" | "homeFollow"
        | "homeLikes" | "homeHistory" | "homeMobile" => value.is_boolean(),
        "siteLanguage" => matches!(value.as_str(), Some("ru" | "en")),
        "crossfadeSeconds" => value.as_u64().is_some_and(|n| (1..=12).contains(&n)),
        "radarDay" => value.as_u64().is_some_and(|n| n <= 6),
        "radarTime" => value.as_str().is_some_and(valid_radar_time),
        "radarZone" => value.as_str().is_some_and(|zone| {
            (1..=80).contains(&zone.len())
                && zone
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._+/-".contains(&c))
        }),
        _ => false,
    }
}

fn valid_radar_time(value: &str) -> bool {
    let Some((hours, minutes)) = value.split_once(':') else {
        return false;
    };
    [(hours, 23), (minutes, 59)].into_iter().all(|(text, max)| {
        text.len() == 2
            && text.bytes().all(|c| c.is_ascii_digit())
            && text.parse::<u8>().is_ok_and(|n| n <= max)
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrackInfo {
    pub title: String,
    pub author: String,
    pub artwork: String,
    pub elapsed: String,
    pub duration: String,
    pub is_playing: bool,
    pub is_liked: bool,
    pub url: String,
    pub artist_url: String,
}

impl TrackInfo {
    fn clean(mut self) -> Option<Self> {
        if !self.url.is_empty() {
            self.url = soundcloud_url(&self.url, 2)?;
        }
        self.artist_url = soundcloud_url(&self.artist_url, 1).unwrap_or_default();
        self.artwork = image_url(&self.artwork).unwrap_or_default();
        clean_text(&mut self.title, 300);
        clean_text(&mut self.author, 200);
        clean_text(&mut self.elapsed, 32);
        clean_text(&mut self.duration, 32);
        Some(self)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackMeta {
    pub id: u64,
    pub url: String,
    pub genre: String,
    pub tags: String,
    pub plays: u64,
    pub likes: u64,
    pub artist: String,
    pub avatar: String,
    pub artwork: String,
    pub wave: String,
}

impl TrackMeta {
    fn clean(&mut self) -> Option<&Self> {
        if !(1..=MAX_SAFE_INT).contains(&self.id) {
            return None;
        }
        self.url = soundcloud_url(&self.url, 2)?;
        self.avatar = image_url(&self.avatar).unwrap_or_default();
        self.artwork = image_url(&self.artwork).unwrap_or_default();
        self.plays = self.plays.min(1_000_000_000_000);
        self.likes = self.likes.min(1_000_000_000_000);
        clean_text(&mut self.genre, 80);
        clean_text(&mut self.tags, 500);
        clean_text(&mut self.artist, 200);
        clean_text(&mut self.wave, 200);
        Some(self)
    }
}

fn clean_text(value: &mut String, length: usize) {
    value.retain(|c| !c.is_control());
    *value = value.trim().chars().take(length).collect();
}

fn safe_https(raw: &str) -> Option<Url> {
    if raw.len() > 2_048 {
        return None;
    }
    let address = Url::parse(raw).ok()?;
    (address.scheme() == "https"
        && address.port().is_none()
        && address.username().is_empty()
        && address.password().is_none()
        && address.query().is_none()
        && address.fragment().is_none())
    .then_some(address)
}

fn soundcloud_url(raw: &str, segments: usize) -> Option<String> {
    let address = safe_https(raw)?;
    (address.host_str() == Some("soundcloud.com") && valid_action_path(address.path(), segments))
        .then(|| address.to_string())
}

fn image_url(raw: &str) -> Option<String> {
    let address = safe_https(raw)?;
    address
        .host_str()
        .is_some_and(|host| host.ends_with(".sndcdn.com"))
        .then(|| address.to_string())
}

pub fn valid_action_path(path: &str, count: usize) -> bool {
    let Some(path) = path.strip_prefix('/') else {
        return false;
    };
    let mut parts = path.split('/');
    (&mut parts)
        .take(count)
        .filter(|segment| {
            !segment.is_empty()
                && segment.len() <= 180
                && *segment != "."
                && *segment != ".."
                && segment
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
        })
        .count()
        == count
        && parts.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recap_is_only_for_signed_in_profiles_and_public_images() {
        let state =
            |user| {
                serde_json::from_value::<SiteState>(json!({
            "user":user, "settings":{}, "profile":{"permalink":"listener","username":"Alias",
            "avatar":"https://other.invalid/private"}
        })).unwrap().clean().unwrap()
            };
        assert!(state(0).profile.is_none());
        assert_eq!(state(11).profile.unwrap().avatar, "");
    }

    #[test]
    fn only_forwards_public_paths_and_safe_settings() {
        assert!(valid_action_path("/artist/track", 2));
        assert!(valid_action_path("/one.artist", 1));
        for path in [
            "//outside",
            "/a/..",
            "/a/%2F",
            "/a/t/s-share",
            "/a/t?x=y",
            "/a/t#x",
            r"/a/b\c",
        ] {
            assert!(!valid_action_path(path, 2), "{path}");
        }
        assert!(!valid_setting("proxyPassword", &json!("p")));
        assert!(!valid_setting("discordRichPresence", &json!(true)));
        assert!(!valid_setting("radarTime", &json!("01:60")));
        assert!(valid_setting("siteLanguage", &json!("en")));
        assert!(valid_setting("radarTime", &json!("09:30")));
        assert!(image_url("https://i1.sndcdn.com/artworks-123.jpg").is_some());
        assert!(image_url("https://sndcdn.com.example/i").is_none());
        assert!(soundcloud_url("https://soundcloud.com/a/b?secret_token=123", 2).is_none());
    }
}
