use std::{
    fs::{File, OpenOptions},
    io::{self, BufWriter, Write},
    path::Path,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use tao::event_loop::EventLoopProxy;
use wry::WebView;

use crate::{browser, HostEvent};

const SAMPLE: Duration = Duration::from_millis(750);
const MAX_WAIT: Duration = Duration::from_secs(3);

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Repeat {
    Off,
    All,
    One,
}

// Только агрегаты за отрезок между замерами. Адреса и содержимое запросов не записываются.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PlaybackSample {
    has_media_keys: bool,
    decoded_bytes: u64,
    position_ms: u64,
    same_track: bool,
    foreground: bool,
    frames: u32,
    elapsed_ms: u32,
    p95_us: u32,
    max_gap_us: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Capabilities {
    toggle: bool,
    prev: bool,
    next: bool,
    seek: bool,
    volume: bool,
    mute: bool,
    like: bool,
    shuffle: bool,
    repeat: bool,
    queue: bool,
    edit: bool,
    reset: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Diagnostics {
    visible: bool,
    id: i32,
    playing: bool,
    starting: bool,
    time: f64,
    duration: f64,
    volume: f64,
    muted: bool,
    shuffle: bool,
    repeat: Repeat,
    queue_length: u32,
    has_cover: bool,
    has_wave: bool,
    can: Capabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sample: Option<PlaybackSample>,
}

impl Diagnostics {
    fn parse(raw: &str) -> Option<Self> {
        if raw.len() > 4096 {
            return None;
        }
        let value: Self = serde_json::from_str(raw).ok()?;
        (value.id >= -1
            && value.time.is_finite()
            && value.time >= 0.0
            && value.duration.is_finite()
            && value.duration >= 0.0
            && (0.0..=1.0).contains(&value.volume))
        .then_some(value)
    }
}

pub struct Qa {
    file: BufWriter<File>,
    next_sample: Instant,
    pending: Option<(u64, Instant)>,
    sequence: u64,
    generation: Option<u64>,
    failed: bool,
}

impl Qa {
    pub fn new(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new().create_new(true).write(true).open(path)?;
        Ok(Self {
            file: BufWriter::new(file),
            next_sample: Instant::now(),
            pending: None,
            sequence: 0,
            generation: None,
            failed: false,
        })
    }

    pub fn navigate(&mut self, generation: Option<u64>) {
        self.pending = None;
        self.generation = generation;
        self.next_sample = Instant::now();
    }

    pub fn next_wake(&self) -> Option<Instant> {
        if self.failed || self.generation.is_none() {
            return None;
        }
        Some(
            self.pending
                .map_or(self.next_sample, |(_, expires)| expires),
        )
    }

    pub fn poll(&mut self, webview: &WebView, proxy: &EventLoopProxy<HostEvent>, now: Instant) {
        let Some(generation) = self.generation else {
            return;
        };
        if self.failed {
            return;
        }
        if let Some((_, expires)) = self.pending {
            if now < expires {
                return;
            }
            self.pending = None;
        }
        if self.next_sample > now {
            return;
        }
        self.next_sample = now + SAMPLE;
        if !browser::on_music_host(webview) {
            return;
        }
        self.sequence = self.sequence.wrapping_add(1);
        let sequence = self.sequence;
        let proxy = proxy.clone();
        let script = r#"(() => {
            if (location.origin !== 'https://soundcloud.com') return null;
            const state = window.__volnaPlayer?.diagnostics();
            if (!state) return null;
            const key = Symbol.for('soundcloud.qa.frames');
            let frame = window[key];
            if (!frame) {
                frame = window[key] = {last:0, gaps:[]};
                // Сайт может воспроизводить трек через элемент вне DOM.
                const play = HTMLMediaElement.prototype.play;
                HTMLMediaElement.prototype.play = function (...args) {
                    if (this instanceof HTMLMediaElement) frame.recent = new WeakRef(this);
                    return Reflect.apply(play, this, args);
                };
                const tick = t => {
                    if (frame.last && t > frame.last && frame.gaps.length < 2000) frame.gaps.push(t - frame.last);
                    frame.last = t;
                    requestAnimationFrame(tick);
                };
                requestAnimationFrame(tick);
            }
            const gaps = frame.gaps.splice(0).sort((a,b) => a-b);
            const audio = [frame.recent?.deref(), ...document.querySelectorAll('audio,video')].find(a => a && !a.ended &&
                Math.abs(a.currentTime - state.time) < 3 && Math.abs(a.duration - state.duration) < 3);
            const link = document.querySelector('.playControls .playbackSoundBadge__titleLink');
            state.sample = {
                hasMediaKeys:!!audio?.mediaKeys,
                decodedBytes:Math.round(audio?.webkitAudioDecodedByteCount || 0),
                positionMs:Math.round((audio?.currentTime || 0)*1000),
                sameTrack:!!link && link.pathname === location.pathname,
                foreground:!document.hidden && document.hasFocus(),
                frames:gaps.length,elapsedMs:Math.round(gaps.reduce((sum,n)=>sum+n,0)),
                p95Us:Math.round(1000*(gaps[Math.ceil(gaps.length*0.95)-1] || 0)),
                maxGapUs:Math.round(1000*(gaps.at(-1) || 0))
            };
            return state;
        })()"#;
        if webview
            .evaluate_script_with_callback(script, move |raw| {
                let _ = proxy.send_event(HostEvent::Diagnostics {
                    generation,
                    sequence,
                    raw,
                });
            })
            .is_ok()
        {
            self.pending = Some((sequence, now + MAX_WAIT));
        }
    }

    pub fn accept(&mut self, generation: u64, sequence: u64, raw: &str) -> io::Result<()> {
        if self.generation != Some(generation)
            || !self.pending.is_some_and(|(active, _)| sequence == active)
        {
            return Ok(());
        }
        self.pending = None;
        let Some(diagnostics) = Diagnostics::parse(raw) else {
            return Ok(());
        };
        // Записываем только типизированные поля, никогда не сырой ответ страницы.
        let result = serde_json::to_writer(&mut self.file, &diagnostics)
            .map_err(io::Error::from)
            .and_then(|()| self.file.write_all(b"\n"))
            .and_then(|()| self.file.flush());
        if result.is_err() {
            self.failed = true;
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::Diagnostics;
    use serde_json::json;

    fn diagnostics() -> serde_json::Value {
        json!({
            "visible": true, "id": 8, "playing": true, "starting": false,
            "time": 3.2, "duration": 120.0, "volume": 0.34, "muted": false,
            "shuffle": false, "repeat": "off", "queueLength": 9, "hasCover": true, "hasWave": true,
            "can": {
                "toggle": true, "prev": true, "next": true, "seek": true, "volume": true, "mute": true,
                "like": false, "shuffle": true, "repeat": true, "queue": true, "edit": true, "reset": true
            }
        })
    }

    #[test]
    fn playback_sample_rejects_personal_data() {
        let mut row = diagnostics();
        row["sample"] = json!({"hasMediaKeys":true,"decodedBytes":5000,"positionMs":1000,
            "sameTrack":true,"foreground":true,"frames":180,"elapsedMs":750,"p95Us":4200,"maxGapUs":8100});
        assert!(Diagnostics::parse(&row.to_string()).is_some());
        row["sample"]["link"] = json!("not allowed");
        assert!(Diagnostics::parse(&row.to_string()).is_none());
    }

    #[test]
    fn only_serializes_the_anonymized_contract() {
        let valid = diagnostics();
        let row = Diagnostics::parse(&valid.to_string()).unwrap();
        assert_eq!(serde_json::to_value(row).unwrap(), valid);
        let mut extra = diagnostics();
        extra["url"] = json!("https://example.test/hidden");
        assert!(Diagnostics::parse(&extra.to_string()).is_none());
        let mut nested = diagnostics();
        nested["can"]["accountId"] = json!(987);
        assert!(Diagnostics::parse(&nested.to_string()).is_none());
        let mut bad_repeat = diagnostics();
        bad_repeat["repeat"] = json!("personal-data");
        assert!(Diagnostics::parse(&bad_repeat.to_string()).is_none());
    }
}
