use std::time::{Duration, Instant};

use serde::Deserialize;
use wry::WebView;

use crate::{browser, site_state::TrackInfo};

const STALL_AFTER: Duration = Duration::from_secs(8);
const WAKE_FOR: Duration = Duration::from_secs(12);
const MAX_CONTINUOUS_WAKE: Duration = Duration::from_secs(24);
const RETRY_AFTER: Duration = Duration::from_millis(250);
const AUTOPLAY_HEAD_START: u64 = 2;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlaybackSignal {
    Auto,
    Change,
    Command,
    Loading,
    Pause,
}

struct Playback {
    url: String,
    playing: bool,
    elapsed: Option<u64>,
    moved_at: Instant,
    remaining: Option<u64>,
    end_wake_at: Option<Instant>,
    tried_end_wake: bool,
}

struct Wake {
    until: Instant,
    max_until: Instant,
    advances: u8,
    waiting_for_track: bool,
    needs_track_change: bool,
}

#[derive(Default)]
pub struct Visibility {
    foreground: bool,
    closing: bool,
    generation: u64,
    playback: Option<Playback>,
    wake: Option<Wake>,
    failed_wake: bool,
    stall_checked: bool,
    applied: AppliedVisibility,
}

impl Visibility {
    pub fn generation(&mut self, generation: u64) {
        if self.generation != generation {
            self.generation = generation;
            self.clear_playback();
        }
    }

    pub fn window(&mut self, visible: bool, minimized: bool, closing: bool) -> bool {
        let foreground = visible && !minimized;
        let changed = self.foreground != foreground;
        if foreground || closing {
            self.wake = None;
            self.failed_wake = false;
            self.stall_checked = false;
        }
        self.foreground = foreground;
        self.closing = closing;
        changed
    }

    pub fn window_hidden(&self) -> bool {
        !self.foreground
    }

    pub fn clear_playback(&mut self) {
        self.playback = None;
        self.wake = None;
        self.failed_wake = false;
        self.stall_checked = false;
    }

    pub fn signal(&mut self, signal: PlaybackSignal, now: Instant) {
        if self.closing || self.foreground && !matches!(signal, PlaybackSignal::Pause) {
            return;
        }
        match signal {
            PlaybackSignal::Pause => {
                self.wake = None;
                self.failed_wake = !self.foreground;
                if let Some(playback) = &mut self.playback {
                    playback.playing = false;
                    playback.end_wake_at = None;
                }
            }
            PlaybackSignal::Command | PlaybackSignal::Change => {
                self.tick(now);
                self.stall_checked = false;
                self.wake(now, true, true);
                if matches!(signal, PlaybackSignal::Change) {
                    if let (Some(playback), Some(wake)) = (&mut self.playback, &mut self.wake) {
                        playback.end_wake_at = None;
                        wake.needs_track_change = true;
                    }
                }
            }
            PlaybackSignal::Auto => self.wake(now, true, false),
            PlaybackSignal::Loading if !self.stall_checked => {
                self.stall_checked = true;
                self.wake(now, true, false);
            }
            PlaybackSignal::Loading => {}
        }
    }

    pub fn observe(&mut self, track: Option<&TrackInfo>, now: Instant) {
        let Some(track) = track.filter(|track| !track.url.is_empty()) else {
            if let Some(playback) = &mut self.playback {
                playback.playing = false;
                playback.end_wake_at = playback.end_wake_at.filter(|deadline| now >= *deadline);
            }
            return;
        };
        let elapsed = elapsed_seconds(&track.elapsed);
        let remaining = remaining_seconds(elapsed, &track.duration);
        let previous = self
            .playback
            .as_mut()
            .filter(|previous| previous.url == track.url);
        let Some(previous) = previous else {
            // Один трек с ошибкой загрузки не лишает следующий возможности запуститься.
            self.failed_wake = false;
            self.stall_checked = false;
            self.playback = Some(Playback {
                url: track.url.clone(),
                playing: track.is_playing,
                elapsed,
                moved_at: now,
                remaining,
                end_wake_at: (track.is_playing && near_end(remaining)).then_some(now),
                tried_end_wake: false,
            });
            if let Some(wake) = &mut self.wake {
                wake.advances = 0;
                wake.needs_track_change = false;
            }
            if track.is_playing {
                self.signal(PlaybackSignal::Auto, now);
            }
            return;
        };
        let resumed = track.is_playing && !previous.playing;
        let paused = !track.is_playing && previous.playing;
        let advance = elapsed
            .zip(previous.elapsed)
            .and_then(|(new, old)| new.checked_sub(old));
        let rewound = matches!(elapsed.zip(previous.elapsed), Some((new, old)) if new < old);
        if rewound {
            if matches!(elapsed, Some(0..=2)) && matches!(previous.remaining, Some(0..=3)) {
                previous.tried_end_wake = false;
            }
            if let Some(wake) = &mut self.wake {
                // «Предыдущий» может вернуть текущий трек к началу.
                wake.needs_track_change = false;
                wake.advances = 0;
            }
        }
        let moved = track.is_playing
            && previous.playing
            && advance.is_some_and(|seconds| {
                seconds > 0
                    && seconds <= now.saturating_duration_since(previous.moved_at).as_secs() + 2
            });
        if moved || resumed {
            previous.moved_at = now;
        }
        let waiting_for_next = self
            .wake
            .as_ref()
            .is_some_and(|wake| wake.needs_track_change);
        let reported_near_end =
            track.is_playing && previous.playing && !self.failed_wake && near_end(remaining);
        if (moved || reported_near_end) && !waiting_for_next && !previous.tried_end_wake {
            previous.end_wake_at = remaining.and_then(|seconds| {
                now.checked_add(Duration::from_secs(
                    seconds.saturating_sub(AUTOPLAY_HEAD_START),
                ))
            });
        } else if !track.is_playing {
            let ended = matches!(remaining.or(previous.remaining), Some(0..=1))
                || rewound && matches!(previous.remaining, Some(0..=AUTOPLAY_HEAD_START));
            previous.end_wake_at = previous
                .end_wake_at
                .filter(|deadline| now >= *deadline && ended);
        } else if rewound || advance.is_some_and(|seconds| seconds > 0) && !moved {
            previous.end_wake_at = None;
        }
        previous.elapsed = elapsed;
        previous.playing = track.is_playing;
        previous.remaining = remaining;
        if moved {
            self.failed_wake = false;
            if let Some(wake) = self.wake.as_mut().filter(|wake| !wake.needs_track_change) {
                wake.advances += 1;
                wake.waiting_for_track = false;
                if wake.advances >= 2 {
                    self.wake = None;
                }
            }
        } else if paused
            && self
                .wake
                .as_ref()
                .is_some_and(|wake| !wake.waiting_for_track)
        {
            self.wake = None;
        } else if resumed {
            self.signal(PlaybackSignal::Auto, now);
        }
    }

    pub fn apply(&mut self, site: &WebView, now: Instant) {
        self.tick(now);
        let desired = self.desired();
        let hidden = self.window_hidden() && !self.closing;
        self.applied.apply(desired, now, |visible| {
            if visible && hidden {
                browser::report_window_hidden(site, true);
            }
            site.set_visible(visible)
        });
    }

    pub fn next_wake(&self) -> Option<Instant> {
        self.wake
            .as_ref()
            .map(|wake| wake.until)
            .or_else(|| self.stall_by())
            .into_iter()
            .chain(self.end_by())
            .chain(self.applied.retry_at)
            .min()
    }

    fn desired(&self) -> bool {
        self.foreground || self.closing || self.wake.is_some()
    }

    fn stall_by(&self) -> Option<Instant> {
        if self.foreground || self.closing || self.failed_wake || self.stall_checked {
            return None;
        }
        self.playback
            .as_ref()
            .filter(|playback| playback.playing)
            .map(|playback| playback.moved_at + STALL_AFTER)
    }

    fn end_by(&self) -> Option<Instant> {
        if self.foreground || self.closing {
            return None;
        }
        self.playback
            .as_ref()
            .and_then(|playback| playback.end_wake_at)
    }

    fn wake(&mut self, now: Instant, waiting_for_track: bool, command: bool) {
        if self.failed_wake && !command {
            return;
        }
        let wake = self.wake.get_or_insert(Wake {
            until: now + WAKE_FOR,
            max_until: now + MAX_CONTINUOUS_WAKE,
            advances: 0,
            waiting_for_track,
            needs_track_change: false,
        });
        if command {
            wake.until = (now + WAKE_FOR).min(wake.max_until);
            wake.advances = 0;
            wake.waiting_for_track = true;
            wake.needs_track_change = false;
        }
    }

    fn tick(&mut self, now: Instant) {
        if self.end_by().is_some_and(|deadline| now >= deadline) {
            if let Some(playback) = &mut self.playback {
                // Часы сайта могут остановиться в фоне до события окончания отдельного аудиоэлемента.
                playback.end_wake_at = None;
                playback.tried_end_wake = true;
            }
            self.wake(now, true, true);
            if let Some(wake) = &mut self.wake {
                wake.needs_track_change = true;
            }
            return;
        }
        if let Some(wake) = &self.wake {
            if now >= wake.until {
                self.wake = None;
                // Сеть может быть недоступна долго. Повтор разрешат движение или новая команда.
                self.failed_wake = true;
            }
        } else if self.stall_by().is_some_and(|deadline| now >= deadline) {
            // Скрытая страница может не обновлять часы, даже если звук идёт.
            self.stall_checked = true;
            self.wake(now, false, false);
        }
    }
}

fn remaining_seconds(elapsed: Option<u64>, duration: &str) -> Option<u64> {
    if let Some(remaining) = duration.strip_prefix('-') {
        return elapsed_seconds(remaining);
    }
    elapsed_seconds(duration)
        .filter(|duration| *duration > 0)?
        .checked_sub(elapsed?)
}

fn near_end(remaining: Option<u64>) -> bool {
    matches!(remaining, Some(0..=AUTOPLAY_HEAD_START))
}

fn elapsed_seconds(clock: &str) -> Option<u64> {
    if !clock.contains(':') {
        return None;
    }
    clock.split(':').try_fold(0u64, |total, part| {
        total.checked_mul(60)?.checked_add(part.parse().ok()?)
    })
}

struct AppliedVisibility {
    visible: Option<bool>,
    desired: bool,
    retry_at: Option<Instant>,
}

impl Default for AppliedVisibility {
    fn default() -> Self {
        Self {
            visible: Some(false),
            desired: false,
            retry_at: None,
        }
    }
}

impl AppliedVisibility {
    fn apply<E: std::fmt::Display>(
        &mut self,
        desired: bool,
        now: Instant,
        set: impl FnOnce(bool) -> Result<(), E>,
    ) {
        let changed = self.desired != desired;
        let retry = self.retry_at.is_some_and(|deadline| now >= deadline);
        if self.visible == Some(desired) || !(changed || retry) {
            return;
        }
        self.desired = desired;
        self.retry_at = None;
        match set(desired) {
            Ok(()) => self.visible = Some(desired),
            Err(error) => {
                // Wry успевает изменить видимость дочернего HWND до вызова COM.
                self.visible = None;
                self.retry_at = (!retry || changed).then_some(now + RETRY_AFTER);
                eprintln!("Не удалось изменить видимость WebView2: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(url: &str, elapsed: &str, is_playing: bool) -> TrackInfo {
        TrackInfo {
            url: url.into(),
            elapsed: elapsed.into(),
            is_playing,
            title: String::new(),
            author: String::new(),
            artwork: String::new(),
            duration: String::new(),
            is_liked: false,
            artist_url: String::new(),
        }
    }

    #[test]
    fn window_visibility_controls_child_without_focus_or_redundant_updates() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        let mut calls = Vec::new();
        for (visible, minimized, closing) in [
            (true, false, false),
            (true, false, false),
            (true, true, false),
            (false, true, false),
            (true, false, false),
            (false, false, false),
            (false, false, true),
        ] {
            visibility.window(visible, minimized, closing);
            let desired = visibility.desired();
            visibility.applied.apply(desired, now, |visible| {
                calls.push(visible);
                Ok::<_, &str>(())
            });
        }
        assert_eq!(calls, [true, false, true, false, true]);
        assert_eq!(visibility.next_wake(), None);
    }

    #[test]
    fn only_a_bounded_retry_after_a_partial_visibility_failure() {
        let now = Instant::now();
        let mut applied = AppliedVisibility::default();
        let mut calls = Vec::new();
        for at in [now, now, now + RETRY_AFTER, now + RETRY_AFTER * 2] {
            applied.apply(true, at, |visible| {
                calls.push(visible);
                Err("COM")
            });
        }
        assert_eq!(calls, [true, true]);
        assert_eq!(applied.retry_at, None);
        applied.apply(false, now + RETRY_AFTER * 3, |visible| {
            assert!(!visible);
            Ok::<_, &str>(())
        });
        assert_eq!(applied.visible, Some(false));
    }

    #[test]
    fn next_track_wakes_child_until_new_track_progresses() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        visibility.window(true, false, false);
        visibility.observe(Some(&track("old", "0:20", true)), now);
        visibility.window(false, false, false);
        assert!(!visibility.desired());
        visibility.signal(PlaybackSignal::Change, now);
        assert!(visibility.desired());
        for (second, elapsed) in [(1, "0:21"), (2, "0:22")] {
            visibility.observe(
                Some(&track("old", elapsed, true)),
                now + Duration::from_secs(second),
            );
        }
        assert!(visibility.desired());
        visibility.observe(None, now + Duration::from_secs(3));
        for (second, elapsed) in [(4, "0:00"), (5, "0:01"), (6, "0:02")] {
            visibility.observe(
                Some(&track("new", elapsed, true)),
                now + Duration::from_secs(second),
            );
        }
        assert!(!visibility.desired());
    }

    #[test]
    fn stale_hidden_clock_gets_one_stall_wake_without_a_cycle() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        visibility.window(true, false, false);
        visibility.observe(Some(&track("one", "0:00", true)), now);
        visibility.window(false, false, false);
        assert_eq!(visibility.next_wake(), Some(now + STALL_AFTER));
        let late = now + STALL_AFTER;
        visibility.tick(late);
        assert!(visibility.desired());
        for (second, elapsed) in [(1, "0:09"), (2, "0:10")] {
            visibility.observe(
                Some(&track("one", elapsed, true)),
                late + Duration::from_secs(second),
            );
        }
        assert!(!visibility.desired());
        visibility.tick(late + STALL_AFTER * 3);
        assert_eq!(visibility.next_wake(), None);
        assert!(!visibility.desired());
    }

    #[test]
    fn timeout_blocks_repeat_but_new_track_and_commands_can_wake() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        visibility.observe(Some(&track("old", "0:00", true)), now);
        visibility.signal(PlaybackSignal::Auto, now + Duration::from_secs(1));
        assert_eq!(visibility.next_wake(), Some(now + WAKE_FOR));
        visibility.tick(now + WAKE_FOR);
        visibility.signal(PlaybackSignal::Auto, now + WAKE_FOR);
        visibility.observe(Some(&track("old", "0:00", true)), now + WAKE_FOR);
        assert!(!visibility.desired());
        assert_eq!(visibility.next_wake(), None);
        visibility.observe(Some(&track("next", "0:00", true)), now + WAKE_FOR);
        assert!(visibility.desired());
        visibility.signal(PlaybackSignal::Pause, now + WAKE_FOR);
        assert!(!visibility.desired());
        visibility.signal(PlaybackSignal::Command, now + WAKE_FOR);
        assert!(visibility.desired());
        visibility.generation(1);
        assert!(!visibility.desired());
        assert_eq!(visibility.next_wake(), None);
    }

    #[test]
    fn hiding_a_loading_track_and_autoplay_with_no_track_report_are_bounded() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        visibility.signal(PlaybackSignal::Loading, now);
        visibility.observe(None, now);
        assert!(visibility.desired());
        visibility.tick(now + WAKE_FOR);
        visibility.signal(PlaybackSignal::Loading, now + WAKE_FOR);
        assert!(!visibility.desired());
        visibility.generation(1);
        visibility.signal(PlaybackSignal::Auto, now + WAKE_FOR);
        assert!(visibility.desired());
    }

    #[test]
    fn new_explicit_commands_have_time_and_pause_cancels_even_without_progress() {
        let now = Instant::now();
        let mut visibility = Visibility::default();
        visibility.signal(PlaybackSignal::Change, now);
        let next = now + Duration::from_secs(11);
        visibility.signal(PlaybackSignal::Change, next);
        visibility.tick(now + WAKE_FOR);
        assert!(visibility.desired());
        assert_eq!(visibility.next_wake(), Some(next + WAKE_FOR));
        visibility.signal(PlaybackSignal::Change, now + Duration::from_secs(22));
        assert_eq!(visibility.next_wake(), Some(now + MAX_CONTINUOUS_WAKE));
        visibility.signal(PlaybackSignal::Pause, now + Duration::from_secs(22));
        assert!(!visibility.desired());
        assert_eq!(visibility.next_wake(), None);
        visibility.window(true, false, false);
        visibility.signal(PlaybackSignal::Change, now);
        visibility.window(true, true, false);
        assert!(!visibility.desired());
    }

    fn timed_track(url: &str, elapsed: &str, duration: &str, playing: bool) -> TrackInfo {
        let mut sample = track(url, elapsed, playing);
        sample.duration = duration.into();
        sample
    }

    #[test]
    fn detached_audio_gets_an_autoplay_wake_even_without_an_end_event() {
        for duration in ["0:30", "-0:03"] {
            let now = Instant::now();
            let at = |second| now + Duration::from_secs(second);
            let mut view = Visibility::default();
            view.window(true, false, false);
            view.observe(Some(&timed_track("old", "0:26", "0:30", true)), at(0));
            view.observe(Some(&timed_track("old", "0:27", duration, true)), at(1));
            view.window(false, false, false);
            assert!(!view.desired());
            assert_eq!(view.next_wake(), Some(at(2)));
            view.tick(at(2));
            assert!(view.desired());
            view.observe(Some(&timed_track("old", "0:28", "0:30", true)), at(2));
            view.observe(Some(&timed_track("old", "0:29", "0:30", true)), at(3));
            view.observe(Some(&timed_track("old", "0:30", "0:30", false)), at(4));
            assert!(
                view.desired(),
                "движение старого трека не завершает пробуждение"
            );
            view.observe(Some(&timed_track("new", "0:00", "2:50", true)), at(5));
            view.observe(Some(&timed_track("new", "0:01", "2:50", true)), at(6));
            view.observe(Some(&timed_track("new", "0:02", "2:50", true)), at(7));
            assert!(!view.desired());
        }
    }

    #[test]
    fn late_ended_report_keeps_the_wake_but_pause_and_seek_cancel_it() {
        let now = Instant::now();
        let at = |second| now + Duration::from_secs(second);
        for action in ["end", "end-and-reset", "pause", "pause-then-hide", "seek"] {
            let mut view = Visibility::default();
            view.window(true, false, false);
            view.observe(Some(&timed_track("one", "0:26", "0:30", true)), at(0));
            view.observe(Some(&timed_track("one", "0:27", "0:30", true)), at(1));
            if action == "pause-then-hide" {
                view.signal(PlaybackSignal::Pause, at(2));
            }
            view.window(false, false, false);
            match action {
                "end" => view.observe(Some(&timed_track("one", "0:30", "0:30", false)), at(4)),
                "end-and-reset" => {
                    view.observe(Some(&timed_track("one", "0:29", "0:30", true)), at(3));
                    view.observe(Some(&timed_track("one", "0:00", "0:30", false)), at(4));
                }
                "pause" => view.signal(PlaybackSignal::Pause, at(2)),
                "pause-then-hide" => {}
                "seek" => view.observe(Some(&timed_track("one", "0:10", "0:30", true)), at(2)),
                _ => unreachable!(),
            }
            view.tick(at(4));
            assert_eq!(view.desired(), action.starts_with("end"));
        }
    }

    #[test]
    fn repeat_rearms_the_end_once_only_after_progress_of_the_next_pass() {
        let now = Instant::now();
        let at = |second| now + Duration::from_secs(second);
        let mut view = Visibility::default();
        view.window(true, false, false);
        view.observe(Some(&timed_track("one", "0:26", "0:30", true)), at(0));
        view.observe(Some(&timed_track("one", "0:27", "0:30", true)), at(1));
        view.window(false, false, false);
        view.tick(at(2));
        view.observe(Some(&timed_track("one", "0:29", "0:30", true)), at(3));
        view.observe(Some(&timed_track("one", "0:00", "0:30", true)), at(4));
        view.observe(Some(&timed_track("one", "0:01", "0:30", true)), at(5));
        view.observe(Some(&timed_track("one", "0:02", "0:30", true)), at(6));
        assert!(!view.desired());
        view.observe(Some(&timed_track("one", "0:28", "0:30", true)), at(32));
        view.tick(at(32));
        assert!(view.desired());
        view.tick(at(32) + WAKE_FOR);
        view.tick(at(32) + WAKE_FOR * 2);
        assert!(!view.desired());
        assert_eq!(view.next_wake(), None);
    }

    #[test]
    fn near_end_on_first_report_or_seek_wakes_once_without_a_second_tick() {
        for seeked in [false, true] {
            for paused in [false, true] {
                let now = Instant::now();
                let at = |second| now + Duration::from_secs(second);
                let mut view = Visibility::default();
                view.window(true, false, false);
                if seeked {
                    view.observe(Some(&timed_track("one", "0:10", "0:30", true)), at(0));
                    view.observe(Some(&timed_track("one", "0:11", "0:30", true)), at(1));
                }
                view.observe(Some(&timed_track("one", "0:29", "0:30", true)), at(2));
                view.window(false, false, false);
                if paused {
                    view.signal(PlaybackSignal::Pause, at(2));
                }
                view.observe(Some(&timed_track("one", "0:30", "0:30", false)), at(3));
                view.tick(at(3));
                assert_eq!(view.desired(), !paused);
                view.tick(at(3) + WAKE_FOR);
                assert!(!view.desired());
                assert_eq!(view.next_wake(), None);
            }
        }
    }
}
