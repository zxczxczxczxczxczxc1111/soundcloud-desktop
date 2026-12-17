// Доступен только внутри скрипта клиента. У «Моей музыки» собственный порядок
// очереди, даже когда главная страница с переключателем уже размонтирована.
let scLibraryOrder;
let scLastLibraryMode = null;
let scLibraryModeChanged = () => {};
let scReadPlaybackModes = () => null;
let scApplyPlaybackMode = () => false;
let scWatchPlaybackModes = () => {};
function scBindLibraryMode(source) {
    scLibraryOrder = source;
    scReportLibraryMode();
}
function scReportLibraryMode() {
    const mode = scLibraryOrder?.read() ?? null;
    if (mode === scLastLibraryMode) return;
    scLastLibraryMode = mode;
    scLibraryModeChanged();
}

// WebView может ненадолго проснуться для плеера, пока само окно ещё скрыто.
let scWindowHidden = false;
const scWindowHiddenListeners = new Set();
const scIsWindowHidden = () => scWindowHidden;
function scSubscribeWindowHidden(listener) {
    scWindowHiddenListeners.add(listener);
    return () => scWindowHiddenListeners.delete(listener);
}
function scSetWindowHidden(hidden) {
    if (typeof hidden !== 'boolean' || scWindowHidden === hidden) return;
    scWindowHidden = hidden;
    for (const listener of scWindowHiddenListeners) listener();
}

(() => {
    'use strict';

    const origin = 'https://soundcloud.com';
    if (window.top !== window || location.origin !== origin || window.__volnaPlayer) return;

    const windowHidden = () => document.hidden || scIsWindowHidden();
    const restricted = new Set(('account activate auth authorize callback connect embed login logout messages notifications oauth oauth2 password recover register reset settings signin sign-in signup sign-up upload verify widgets').split(' '));
    const queue = createQueue();
    const qa = VOLNA_QA === true;
    const english = typeof SC_PLAYER_LANG !== 'undefined' && SC_PLAYER_LANG === 'en';
    const secret = key => /token|secret|signature|^sig$/i.test(key);
    const ordinaryPage = () => {
        const parts = location.pathname.split('/');
        const first = parts[1] ?? '';
        return location.origin === origin && !first.includes('%') && !restricted.has(first.toLowerCase()) &&
            !/^s-/i.test(parts[3] ?? '') && ![...new URLSearchParams(location.search).keys()].some(secret);
    };
    const protectedDialog = '.auth-modal, [role="dialog"]:has(input[type="password"]), form:has(input[type="password"])';
    const consent = '#onetrust-banner-sdk, #onetrust-pc-sdk';
    const ad = '.playControls__adBadge, .playControls__ad, .playControls__advertisement, .playbackTimeline__ad, .adPlayer, .advertisement';
    const adMode = '.m-ad, .m-ads, .m-advertisement, .playingAd, [data-ad-state="playing"]';
    const overlays = '.playControls__queue, .dropdownMenu:not(.scw-menu)';
    const barAttribute = 'data-sc-rust-panel-bar';
    const themeAttribute = 'data-sc-rust-panel-theme';
    const themes = new Map();
    const audioEvents = new WeakMap();
    const audioStarts = new WeakMap();
    const retiredAudio = new WeakMap();
    const empty = Object.freeze([]);
    const disabled = Object.freeze(Object.fromEntries(
        'toggle prev next seek volume mute like shuffle repeat queue edit reset'.split(' ').map(key => [key, false]),
    ));

    let style, compactBar, boundAudio, audioTrack, recentAudio;
    let identity = '', retryAfter = 0, lastVolume = 1;
    let progress, lastSeekAt = -Infinity;

    function visible(node, ignoreVisibility = false) {
        if (!node?.getClientRects().length) return false;
        const bounds = node.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0 || bounds.bottom <= 0 || bounds.top >= innerHeight ||
            bounds.right <= 0 || bounds.left >= innerWidth) return false;
        return node.checkVisibility?.({ opacityProperty: true, visibilityProperty: !ignoreVisibility }) ??
            (ignoreVisibility || getComputedStyle(node).visibility === 'visible');
    }

    function shows(selector, root = document, allowCompact = false) {
        return [...root.querySelectorAll(selector)].some(node =>
            !node.closest('[hidden], [aria-hidden="true"]') &&
            visible(node, allowCompact && !!compactBar?.contains(node)));
    }

    function usable(node, allowCompact = false) {
        return visible(node, allowCompact && !!compactBar?.contains(node)) &&
            !node.matches(':disabled, [aria-disabled="true"], .disabled, .m-disabled') &&
            !node.closest('[inert], [hidden], ' + protectedDialog);
    }

    function clearBar() {
        compactBar?.removeAttribute(barAttribute);
        compactBar = undefined;
    }

    function applyTheme(active) {
        for (const [node, original] of themes) {
            if (active && node.isConnected) continue;
            node.removeAttribute(themeAttribute);
            node.classList.toggle('theme-light', original.light);
            node.classList.toggle('theme-dark', original.dark);
            themes.delete(node);
        }
        if (!active || !document.documentElement) return;
        if (!style?.isConnected) {
            style = document.createElement('style');
            style.textContent = `
                html[${themeAttribute}] {
                    --background-base: #121212;
                    --background-surface: #212121;
                    --text-base: #ffffff;
                    scrollbar-width: thin;
                    scrollbar-color: rgba(255,255,255,.2) rgba(255,255,255,.05);
                }
                /* При смене ширины колонки сайт не вычитает полосу прокрутки Windows. */
                @media (min-width: 1080px) and (max-width: 1096px),
                       (min-width: 1240px) and (max-width: 1256px) {
                    html[${themeAttribute}] .l-container { max-width: 100%; }
                }
                [${barAttribute}], [${barAttribute}] * { visibility: hidden !important; }
                [${barAttribute}] { clip-path: inset(50%) !important; }
            `;
            (document.head ?? document.documentElement).append(style);
        }
        for (const node of [document.documentElement, document.body].filter(Boolean)) {
            if (!themes.has(node)) {
                themes.set(node, { light: node.classList.contains('theme-light'), dark: node.classList.contains('theme-dark') });
            }
            if (!node.hasAttribute(themeAttribute)) node.setAttribute(themeAttribute, '');
            if (node.classList.contains('theme-light')) node.classList.remove('theme-light');
            if (!node.classList.contains('theme-dark')) node.classList.add('theme-dark');
        }
    }

    function controls(interactive = true) {
        if (!ordinaryPage()) {
            if (interactive) {
                clearBar();
                applyTheme(false);
                changeTrack('');
            }
            return { root: null, blocked: true };
        }
        const auth = shows(protectedDialog);
        if (interactive) applyTheme(!auth);
        const root = document.querySelector('.playControls');
        const busy = auth || shows(consent);
        const adPlaying = !!root && (root.matches(adMode) || shows(ad, root, !!compactBar));
        const trackLink = root?.querySelector('.playbackSoundBadge__titleLink');
        const privateTrack = !!trackLink?.getAttribute('href') && !publicTrack(trackLink);
        const overlay = !!root && shows(overlays, root, !!compactBar);
        const focused = document.activeElement;
        if (interactive && !busy && !overlay && !adPlaying && !privateTrack && root?.contains(focused) &&
            focused?.matches('button, a[href], [role="button"], [role="slider"], input[type="range"]')) {
            focused.blur();
        }
        const blocked = busy || adPlaying || privateTrack || overlay || !!root?.contains(document.activeElement);
        return { root, blocked };
    }

    function showNativeUnless(root) {
        if (compactBar !== root) {
            clearBar();
            if (root) {
                root.setAttribute(barAttribute, '');
                compactBar = root;
            }
        }
    }

    function text(node) {
        return (node?.getAttribute('title') || node?.textContent || '').trim().slice(0, 250);
    }

    function publicTrack(link) {
        const href = link?.getAttribute('href');
        if (!href) return '';
        try {
            const url = new URL(href, origin);
            const pieces = url.pathname.replace(/\/$/, '').split('/');
            if (url.origin !== origin || url.username || url.password || pieces.length !== 3 ||
                !pieces[1] || !pieces[2] || restricted.has(pieces[1].toLowerCase()) ||
                [...url.searchParams.keys()].some(secret)) return '';
            if (!/^\/[a-z0-9_-]+\/[a-z0-9_-]+$/i.test('/' + pieces[1] + '/' + pieces[2])) return '';
            return '/' + pieces[1].toLowerCase() + '/' + pieces[2].toLowerCase();
        } catch {
            return '';
        }
    }

    function changeTrack(next) {
        if (next === identity) return;
        if (boundAudio) retiredAudio.set(boundAudio, audioStarts.get(boundAudio) ?? 0);
        identity = next;
        boundAudio = undefined;
        audioTrack = undefined;
        progress = undefined;
        lastSeekAt = -Infinity;
    }

    function parseClock(node) {
        const value = node?.textContent?.trim() ?? '';
        if (!/^-?\d+(?::[0-5]\d){1,2}$/.test(value)) return null;
        const seconds = value.replace(/^-/, '').split(':').reduce((total, part) => total * 60 + Number(part), 0);
        return value.startsWith('-') ? -seconds : seconds;
    }

    function timeline(root) {
        const position = Math.max(0, parseClock(root.querySelector('.playbackTimeline__timePassed span:last-child')) ?? 0);
        const end = parseClock(root.querySelector('.playbackTimeline__duration span:last-child')) ?? 0;
        return { position, duration: end < 0 ? position - end : end };
    }

    function allowedAudio(node) {
        return node instanceof HTMLAudioElement && node.isConnected && !node.closest(ad + ', ' + protectedDialog);
    }

    function currentAudio(clock) {
        if (audioTrack === identity && allowedAudio(boundAudio) && !boundAudio.ended) return boundAudio;
        const candidates = new Set([recentAudio, ...document.querySelectorAll('audio')]);
        const matching = [...candidates].filter(node => allowedAudio(node) && !node.paused && !node.ended &&
            retiredAudio.get(node) !== (audioStarts.get(node) ?? 0) &&
            Number.isFinite(node.duration) && node.duration > 0 && clock.duration > 0 &&
            Math.abs(node.duration - clock.duration) <= 2 && Math.abs(node.currentTime - clock.position) <= 2);
        if (matching.length !== 1) return null;
        [boundAudio] = matching;
        audioTrack = identity;
        return boundAudio;
    }

    function observeAudio(event) {
        const node = event.target;
        if (!ordinaryPage() || !allowedAudio(node)) return;
        if (event.type === 'play' || event.type === 'loadedmetadata') {
            audioStarts.set(node, (audioStarts.get(node) ?? 0) + 1);
        }
        if (event.type === 'play' || event.type === 'playing') recentAudio = node;
        if (event.type === 'emptied' && node === boundAudio) {
            boundAudio = undefined;
            audioTrack = undefined;
        }
        audioEvents.set(node, event.type);
    }

    function volumeState(root, audio) {
        const group = root.querySelector('.volume');
        const mute = group?.querySelector('.volume__button');
        const slider = group?.querySelector('input[type="range"], [role="slider"]');
        const progress = group?.querySelector('.volume__sliderProgress');
        const native = slider?.matches('input[type="range"]');
        const value = native ? slider.value : slider?.getAttribute('aria-valuenow');
        const min = Number((native ? slider.min : slider?.getAttribute('aria-valuemin')) || 0);
        const max = Number((native ? slider.max : slider?.getAttribute('aria-valuemax')) || 100);
        const percent = progress?.style.height || progress?.style.width || '';
        const measured = value != null && value !== '' && Number.isFinite(Number(value)) && max > min
            ? (Number(value) - min) / (max - min) : (/^\d+(?:\.\d+)?%$/.test(percent) ? parseFloat(percent) / 100 : null);
        if (measured !== null) lastVolume = Math.max(0, Math.min(1, measured));
        else if (Number.isFinite(audio?.volume)) lastVolume = audio.volume;
        const muted = !!audio?.muted || !!group?.matches('.muted, .m-muted') ||
            !!mute?.matches('.muted, .m-muted, [aria-pressed="true"]') ||
            /unmute|включить звук/i.test(mute?.getAttribute('title') ?? mute?.getAttribute('aria-label') ?? '');
        return { group, mute, slider, volume: lastVolume, muted };
    }

    function allowedArtwork(value) {
        if (typeof value !== 'string' || value.length > 420) return '';
        try {
            const url = new URL(value);
            if (url.protocol !== 'https:' || !/^i[1-4]\.sndcdn\.com$/.test(url.hostname) || url.port ||
                url.username || url.password || url.search || url.hash ||
                !/^\/[a-z\d][a-z\d_-]+\.(?:png|jpe?g|webp)$/i.test(url.pathname)) return '';
            return url.href.replace(/-(?:original|t(?:500|600|1080)x(?:500|600|1080))(?=\.(?:png|jpe?g|webp)$)/i, '-t300x300');
        } catch {
            return '';
        }
    }

    function currentCover(root, metadata) {
        const avatar = root.querySelector('.playbackSoundBadge__avatar');
        const original = avatar?.querySelector('img');
        const span = avatar?.querySelector('.image__lightOutline span');
        const css = span?.style.backgroundImage ?? '';
        const bg = /^url\(["']?(.*?)["']?\)$/i.exec(css)?.[1];
        return allowedArtwork(original?.currentSrc || original?.src) || allowedArtwork(bg) ||
            (metadata?.artwork ?? []).map(artwork => allowedArtwork(artwork.src)).find(Boolean) || '';
    }

    function player() {
        const state = controls();
        const { root, blocked } = state;
        const link = blocked ? null : root?.querySelector('.playbackSoundBadge__titleLink');
        const next = publicTrack(link);
        changeTrack(next);
        if (blocked || !root) return state;
        const clock = timeline(root);
        const audio = next ? currentAudio(clock) : null;
        const play = root.querySelector('.playControls__play');
        const previous = root.querySelector('.skipControl__previous');
        const nextButton = root.querySelector('.skipControl__next');
        const seek = root.querySelector('.playbackTimeline__progressWrapper, .playbackTimeline__progressBar');
        const volume = volumeState(root, audio);
        const like = root.querySelector('.playbackSoundBadge__like');
        const shuffle = root.querySelector('.shuffleControl');
        const repeat = root.querySelector('.repeatControl');
        return { ...state, link, clock, audio, play, previous, nextButton, seek, volume, like, shuffle, repeat };
    }

    function playbackState(root, play, audio, position, metadata) {
        const now = performance.now();
        const reportedBusy = !!play?.matches('.buffering, .m-buffering, .loading, [aria-busy="true"]') ||
            /buffering|буферизац/i.test(play?.getAttribute('title') ?? play?.getAttribute('aria-label') ?? '') ||
            shows('.playbackTimeline [aria-busy="true"], .playControls__loading', root, !!compactBar);
        const audioBusy = !!audio && !audio.paused && (audio.seeking ||
            (audio.readyState < 3 && ['waiting', 'stalled', 'play', 'seeking'].includes(audioEvents.get(audio))));
        const intent = !!identity && (
            reportedBusy || audioBusy || (audio ? !audio.paused && !audio.ended :
                !!play?.classList.contains('playing') || (!!metadata && navigator.mediaSession.playbackState === 'playing'))
        );
        if (!intent) {
            progress = undefined;
            return { playing: false, starting: false };
        }
        progress ??= { position, checkedAt: now, advancedAt: now, confirmed: false };
        const delta = position - progress.position;
        if (delta > 0.02 && delta <= Math.max(2, (now - progress.checkedAt) / 1000 + 1) && now - lastSeekAt >= 800) {
            progress.advancedAt = now;
            progress.confirmed = true;
        }
        if (Math.abs(delta) > 0.02) {
            progress.position = position;
            progress.checkedAt = now;
        }
        const buffering = reportedBusy || audioBusy || !progress.confirmed || now - progress.advancedAt >= 2400;
        return { playing: !buffering, starting: buffering };
    }

    const listeners = new Set();
    const likeAttempts = new Map();
    const waveCache = new Map();
    const maxWaveBytes = 128 * 1024;
    const initial = {
        id: 0, trackRevision: 0, tracks: empty, order: empty, time: 0, duration: 0, playing: false, starting: false,
        volume: lastVolume, muted: false, liked: empty, shuffle: false, libraryMode: null, repeat: 'off', error: '', visible: false, can: disabled,
    };
    let state = Object.freeze(initial);
    let mounted, mountedHost, timer, waveRequest;
    let queueAt = -Infinity, queuePath = '', queued = null, queueTracks, queueById = new Map();
    let publishedPath = '', publishedRoute = '', cardMemo, cardSource, baseCards, baseIndexes, commandError = null;
    let suspended = false;

    const string = value => typeof value === 'string' ? value.trim().slice(0, 250) : '';
    const seconds = value => Number.isFinite(value) && value > 0 ? Math.min(7 * 86400, value) : 0;
    const route = () => location.pathname;
    const pathOf = entry => typeof entry?.path === 'string' && /^\/[a-z\d_-]+\/[a-z\d_-]+$/i.test(entry.path)
        ? entry.path.toLowerCase() : '';
    const queueCover = value => typeof value === 'string' && value.length <= 420 &&
        /^https:\/\/i[1-4]\.sndcdn\.com\/[a-z\d_-]+\.(?:png|jpe?g|webp)$/i.test(value) ? value : '';

    function queueState(force = false) {
        if (!identity) return null;
        const now = performance.now();
        if (force || queuePath !== identity || now - queueAt >= 1000) {
            queueAt = now;
            queuePath = identity;
            try {
                queued = queue.read();
            } catch {
                queued = null;
            }
            if (queued?.tracks !== queueTracks) {
                queueTracks = queued?.tracks;
                queueById = new Map((queueTracks ?? []).map(item => [item.id, item]));
            }
        }
        if (!Number.isSafeInteger(queued?.id) || queued.id <= 0 || !Array.isArray(queued.order) ||
            pathOf(queueById.get(queued.id)) !== identity) return null;
        return queued;
    }

    function queuePosition(id) {
        if (typeof queue.position !== 'function') return null;
        try {
            return queue.position(id);
        } catch {
            return null;
        }
    }

    function allowedWave(value) {
        if (typeof value !== 'string' || value.length > 420) return '';
        try {
            const url = new URL(value);
            return url.origin === 'https://wave.sndcdn.com' && !url.username && !url.password && !url.hash && !url.search &&
                /^\/[a-z\d_-]+\.json$/i.test(url.pathname) ? url.href : '';
        } catch {
            return '';
        }
    }

    async function readWave(response) {
        if (!response.ok || Number(response.headers.get('content-length')) > maxWaveBytes || !response.body?.getReader) {
            await response.body?.cancel();
            return empty;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let body = '', bytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > maxWaveBytes) {
                    await reader.cancel();
                    return empty;
                }
                body += decoder.decode(value, { stream: true });
            }
        } finally {
            reader.releaseLock();
        }
        const { samples } = JSON.parse(body + decoder.decode());
        if (!Array.isArray(samples) || !samples.length || samples.length > 16384 ||
            samples.some(value => !Number.isFinite(value) || value < 0)) return empty;
        const max = Math.max(1, ...samples);
        const count = Math.min(256, samples.length);
        const peaks = Array.from({ length: count }, (_, index) => {
            const from = Math.floor(index * samples.length / count);
            const to = Math.floor((index + 1) * samples.length / count);
            let peak = 0;
            for (let i = from; i < to; i++) peak = Math.max(peak, samples[i]);
            return peak / max;
        });
        return Object.freeze(peaks);
    }

    function stopWave() {
        waveRequest?.controller.abort();
        waveRequest = undefined;
    }

    function waveform(url) {
        if (waveRequest?.url !== url) stopWave();
        if (!url) return empty;
        if (waveCache.has(url)) return waveCache.get(url);
        if (waveRequest) return empty;
        const controller = new AbortController();
        const current = { url, controller };
        waveRequest = current;
        const timeout = setTimeout(() => controller.abort(), 8000);
        fetch(url, { signal: controller.signal, credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' })
            .then(readWave).catch(() => empty).then(peaks => {
                if (waveRequest !== current) return;
                waveRequest = undefined;
                if (waveCache.size >= 24) waveCache.delete(waveCache.keys().next().value);
                waveCache.set(url, peaks);
                refresh();
            }).finally(() => clearTimeout(timeout));
        return empty;
    }

    function cards(context, current) {
        const source = context?.tracks;
        const args = [source, current?.id, current?.path, current?.title, current?.artist, current?.cover, current?.duration, current?.peaks];
        if (cardMemo && args.every((value, i) => value === cardMemo.args[i])) return cardMemo.cards;
        if (source !== cardSource) {
            cardSource = source;
            baseIndexes = new Map();
            baseCards = source?.map((entry, index) => {
                baseIndexes.set(entry.id, index);
                const path = pathOf(entry);
                const available = !!path;
                return Object.freeze({
                    id: entry.id, path, title: available ? string(entry.title) : (english ? 'Track unavailable' : 'Недоступный трек'),
                    artist: available ? string(entry.artist) : '', cover: available ? queueCover(entry.cover) : '',
                    duration: available ? seconds(entry.duration) : 0, disabled: !available,
                });
            });
        }
        const result = baseCards ? baseCards.slice() : current ? [current] : [];
        const at = baseIndexes?.get(current?.id);
        if (at !== undefined) result[at] = current;
        cardMemo = { args, cards: result.length ? Object.freeze(result) : empty };
        return cardMemo.cards;
    }

    function publish(next, path, activeRoute) {
        const different = path !== publishedPath || next.id !== state.id;
        publishedPath = path;
        publishedRoute = activeRoute;
        const can = Object.keys(disabled).every(key => state.can[key] === next.can[key]) ? state.can : Object.freeze(next.can);
        const stable = { ...next, can, trackRevision: state.trackRevision + Number(different) };
        if (Object.keys(stable).every(key => stable[key] === state[key])) return;
        state = Object.freeze(stable);
        for (const listener of [...listeners]) {
            if (!listeners.has(listener)) continue;
            try {
                listener(state);
            } catch {
                listeners.delete(listener);
                fallback();
                return;
            }
        }
    }

    function collect(site, queued, activeRoute) {
        const { root, link, clock, audio, play, previous, nextButton, seek, volume, like, shuffle, repeat } = site;
        const id = identity ? (queued?.id ?? -1) : 0;
        const cached = queued ? queueById.get(id) : null;
        const title = identity ? text(link) || string(cached?.title) : '';
        const session = navigator.mediaSession?.metadata;
        const metadata = title && session?.title?.trim() === title ? session : null;
        const duration = seconds(audio?.duration) || seconds(cached?.duration) || seconds(clock?.duration);
        const exact = queued ? queuePosition(id) : null;
        const position = Number.isFinite(exact) ? exact : audio?.currentTime ?? clock?.position ?? 0;
        const time = Math.max(0, Math.min(Number.isFinite(position) ? position : 0, duration));
        const allowDomWave = identity && location.pathname.replace(/\/$/, '').toLowerCase() === identity;
        const waveformNode = (identity ? (root?.matches('[data-waveform-url]') ? root : root?.querySelector('[data-waveform-url]')) : null) ??
            (allowDomWave ? document.querySelector('.waveform[data-waveform-url], .waveform [data-waveform-url]') : null);
        const wave = waveform(allowedWave(cached?.waveform) || allowedWave(waveformNode?.getAttribute('data-waveform-url')));
        const current = identity ? Object.freeze({
            id, path: identity, title, artist: text(root.querySelector('.playbackSoundBadge__lightLink')) || string(cached?.artist) || string(metadata?.artist),
            cover: currentCover(root, metadata) || queueCover(cached?.cover), duration, peaks: wave,
        }) : null;
        const activeLiked = !!identity && !!like?.matches('.sc-button-selected, [aria-pressed="true"]');
        const liked = activeLiked ? (state.liked[0] === id ? state.liked : Object.freeze([id])) : empty;
        const order = queued?.order ?? (id === -1 ? (state.order[0] === -1 ? state.order : Object.freeze([-1])) : empty);
        const rail = volume?.group?.querySelector('.volume__sliderBackground');
        const libraryMode = identity ? scLibraryOrder?.read() ?? null : null;
        const can = identity ? {
            toggle: usable(play, true), prev: usable(previous, true), next: usable(nextButton, true),
            seek: duration > 0 && usable(seek, true), volume: usable(volume?.slider, true) ||
                (!!rail && usable(volume.group, true)), mute: usable(volume?.mute, true),
            like: !qa && usable(like, true), shuffle: !!libraryMode || usable(shuffle, true), repeat: usable(repeat, true),
            queue: !!queued, edit: !!queued?.canEdit, reset: !!queued?.canReset,
        } : disabled;
        const playback = root ? playbackState(root, play, audio, time, metadata) : initial;
        return {
            id, tracks: cards(queued, current), order, time, duration, playing: playback.playing, starting: playback.starting,
            volume: volume?.volume ?? lastVolume, muted: volume?.muted ?? false, liked,
            libraryMode,
            shuffle: libraryMode ? libraryMode !== 'order' : shuffleMode(shuffle) === 'on',
            repeat: repeatMode(repeat),
            error: audio?.error || (root && shows('.playControls__error', root, !!compactBar)) ?
                (english ? 'Unable to play this track' : 'Не удалось воспроизвести трек') :
                (commandError?.path === identity && commandError?.route === activeRoute ? commandError.message : ''),
            visible: true, can,
        };
    }

    function click(node) {
        if (!usable(node, true)) return false;
        node.click();
        return true;
    }

    const shuffleMode = button => button?.matches('.m-shuffling, [aria-pressed="true"]') ? 'on' : 'off';
    const repeatMode = button => button?.matches('.m-one') ? 'one' : button?.matches('.m-all') ? 'all' : 'off';
    const sensitiveFocus = () => document.activeElement?.closest(protectedDialog +
        ', input[type="password"], input[type="email"], input[autocomplete~="username"], input[autocomplete~="one-time-code"]');

    function applyMode(name, site, expectedLibraryMode) {
        if (name === 'repeat') return click(site.repeat);
        const current = scLibraryOrder?.read() ?? null;
        if (current !== expectedLibraryMode) return null;
        const accepted = current ? scLibraryOrder.cycle(current) : click(site.shuffle);
        if (accepted) queueAt = -Infinity;
        return accepted;
    }

    // У панели задач свой снимок кнопок. Он доступен и в скрытом WebView без запуска опроса плеера.
    function modeSite() {
        if (suspended || !ordinaryPage() || sensitiveFocus()) return null;
        const { root, blocked } = controls(false);
        const track = publicTrack(root?.querySelector('.playbackSoundBadge__titleLink'));
        if (blocked || !track) return null;
        return { track, shuffle: root.querySelector('.shuffleControl'), repeat: root.querySelector('.repeatControl') };
    }

    function describeModes(site, libraryMode) {
        if (!site) return null;
        return {
            track: site.track,
            shuffle: libraryMode ?? (usable(site.shuffle, true) ? shuffleMode(site.shuffle) : null),
            repeat: usable(site.repeat, true) ? repeatMode(site.repeat) : null,
        };
    }

    let reportModes = () => {};
    scReadPlaybackModes = () => describeModes(modeSite(), scLibraryOrder?.read() ?? null);
    scApplyPlaybackMode = (name, track, expected) => {
        if (name !== 'shuffle' && name !== 'repeat') return false;
        const site = modeSite(), libraryMode = scLibraryOrder?.read() ?? null;
        const modes = describeModes(site, libraryMode);
        if (modes?.track !== track || !expected || modes[name] !== expected) return false;
        try {
            return applyMode(name, site, libraryMode) === true;
        } finally {
            reportModes();
            if (!windowHidden()) wake();
        }
    };

    function pointSlider(node, fraction, vertical = false, rail = node, verticalOffset = 0) {
        if (rail === node && !usable(node, true)) return false;
        if (node.matches('input[type="range"]')) {
            const min = Number(node.min || 0);
            const max = Number(node.max || 100);
            if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return false;
            node.value = String(min + fraction * (max - min));
            node.dispatchEvent(new Event('input', { bubbles: true }));
            node.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
        }
        const box = rail.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return false;
        const clientX = vertical ? box.left + box.width / 2 : box.left + box.width * fraction;
        const clientY = vertical ? box.bottom - box.height * fraction + verticalOffset : box.top + box.height / 2;
        const target = rail === node ? node : rail;
        for (const type of ['mousedown', 'mouseup', 'click']) {
            target.dispatchEvent(new MouseEvent(type, {
                bubbles: true, cancelable: true, view: window, clientX, clientY, button: 0,
                buttons: type === 'mousedown' ? 1 : 0,
            }));
        }
        return true;
    }

    function setVolume(volume, fraction) {
        const { slider, group } = volume;
        if (slider?.matches('input[type="range"]')) return pointSlider(slider, fraction, true);
        const rail = group?.querySelector('.volume__sliderBackground');
        if (!rail || !slider?.matches('.volume__sliderWrapper[role="slider"]') || !slider.contains(rail) ||
            !usable(group, true) || slider.matches('[aria-disabled="true"], [inert], [hidden], .disabled')) return false;
        // На живой шкале 120 px клик смещён примерно на 4 px при ручке высотой 16 px.
        // Используем реальную дорожку и размер ручки, чтобы отправить ровно одно изменение.
        const handle = group.querySelector('.volume__sliderHandle');
        const offset = (handle?.getBoundingClientRect().height ?? 0) / 4;
        return pointSlider(slider, fraction, true, rail, offset);
    }

    function destroyPanel() {
        const old = mounted;
        const host = mountedHost;
        mounted = undefined;
        mountedHost = undefined;
        try {
            old?.destroy();
        } catch {
            console.warn('Не удалось снять обработчики Волны');
        } finally {
            host?.remove();
        }
    }

    function hidePanel() {
        clearBar();
        stopWave();
        publish({ ...initial, volume: lastVolume }, '', '');
    }

    function fallback() {
        retryAfter = performance.now() + 1500;
        clearBar();
        applyTheme(false);
        destroyPanel();
        hidePanel();
        console.warn('Панель временно недоступна. Повторяем подключение.');
    }

    function refresh() {
        if (suspended) return;
        try {
            if (!ordinaryPage()) {
                applyTheme(false);
                changeTrack('');
                hidePanel();
                destroyPanel();
                queued = null;
                queuePath = '';
                queueAt = -Infinity;
                queueTracks = undefined;
                queueById.clear();
                cardMemo = undefined;
                cardSource = baseCards = baseIndexes = undefined;
                return;
            }
            const body = document.body;
            if (mounted && (!mountedHost?.isConnected || !body?.contains(mountedHost))) {
                clearBar();
                destroyPanel();
                queueAt = -Infinity;
            }
            if (!body || windowHidden() || performance.now() < retryAfter) {
                hidePanel();
                return;
            }
            const site = player();
            if (site.blocked) {
                hidePanel();
                return;
            }
            if (!mounted) {
                const before = document.getElementById('volna-player');
                try {
                    mounted = mountPlayer(deck, VOLNA_HTML, VOLNA_CSS);
                } finally {
                    const after = document.getElementById('volna-player');
                    if (after !== before) mountedHost = after;
                }
            }
            if (!mounted || typeof mounted.destroy !== 'function' || !mountedHost?.isConnected ||
                document.body !== body || !body.contains(mountedHost) || (site.root && (!site.root.isConnected || !style?.sheet))) {
                throw new Error('Панель не установлена');
            }
            showNativeUnless(site.root ?? undefined);
            const activeRoute = route();
            publish(collect(site, queueState(), activeRoute), identity, activeRoute);
        } catch {
            fallback();
        }
    }

    function wake() {
        clearTimeout(timer);
        refresh();
        if (suspended || windowHidden()) return;
        timer = ordinaryPage()
            ? setTimeout(wake, state.playing || state.starting ? 190 : 450)
            : setTimeout(waitForMusicPage, 750);
    }

    function waitForMusicPage() {
        if (suspended || windowHidden()) return;
        if (ordinaryPage()) wake();
        else timer = setTimeout(waitForMusicPage, 750);
    }

    function dispatch(flag, invoke, queueCommand = false) {
        if (!state.visible || !state.can[flag] || !state.id || !ordinaryPage() || windowHidden()) return false;
        if (sensitiveFocus()) return false;
        try {
            const site = player();
            if (site.blocked || !site.root || !identity || identity !== publishedPath || route() !== publishedRoute) {
                refresh();
                return false;
            }
            if (!queueCommand && state.id > 0) {
                const position = queuePosition(state.id);
                if (!Number.isFinite(position) && queueState(true)?.id !== state.id) {
                    refresh();
                    return false;
                }
            }
            const result = invoke(site);
            const accepted = result === true;
            if (result !== null) {
                commandError = accepted ? null : { path: identity, route: route(), message: english ? 'Action unavailable' : 'Действие сейчас недоступно' };
            }
            if (queueCommand && accepted) queueAt = -Infinity;
            wake();
            return accepted;
        } catch {
            commandError = { path: identity, route: route(), message: english ? 'SoundCloud declined this action' : 'Сайт не принял действие' };
            wake();
            return false;
        }
    }

    const inUnit = value => Number.isFinite(value) && value >= 0 && value <= 1;
    const deck = Object.freeze({
        getState: () => state,
        subscribe(listener) {
            if (typeof listener !== 'function') return () => {};
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        toggle: () => dispatch('toggle', site => click(site.play)),
        prev: () => dispatch('prev', site => click(site.previous)),
        next: () => dispatch('next', site => click(site.nextButton)),
        select: id => Number.isSafeInteger(id) && !!pathOf(queueById.get(id)) &&
            dispatch('queue', () => state.order.includes(id) && queue.select(id), true),
        seek(time, expectedId, revision) {
            if (!Number.isFinite(time) || time < 0 || expectedId !== state.id ||
                (revision !== undefined && revision !== state.trackRevision)) return false;
            return dispatch('seek', site => {
                const duration = seconds(site.audio?.duration) || seconds(queueById.get(state.id)?.duration) || seconds(site.clock.duration);
                if (!duration || !pointSlider(site.seek, Math.min(1, time / duration))) return false;
                lastSeekAt = performance.now();
                return true;
            });
        },
        setVolume: value => inUnit(value) && dispatch('volume', site => setVolume(site.volume, value)),
        toggleMute: () => dispatch('mute', site => click(site.volume?.mute)),
        like(id, revision) {
            if (qa || id !== state.id || (revision !== undefined && revision !== state.trackRevision)) return false;
            return dispatch('like', site => {
                const selected = !!site.like?.matches('.sc-button-selected, [aria-pressed="true"]');
                const now = performance.now();
                const path = publishedPath;
                const likeAttempt = likeAttempts.get(path);
                if (likeAttempt &&
                    (now - likeAttempt.at < 650 || (selected === likeAttempt.selected && now - likeAttempt.at < 4000))) return null;
                const clicked = click(site.like);
                if (clicked) {
                    likeAttempts.delete(path);
                    if (likeAttempts.size >= 24) likeAttempts.delete(likeAttempts.keys().next().value);
                    likeAttempts.set(path, { at: now, selected });
                }
                return clicked;
            });
        },
        toggleShuffle: () => dispatch('shuffle', site => applyMode('shuffle', site, state.libraryMode)),
        cycleRepeat: () => dispatch('repeat', site => applyMode('repeat', site, state.libraryMode)),
        matchesQueue(id) {
            if (!state.visible || !state.can.queue || !ordinaryPage() || windowHidden() || !pathOf(queueById.get(id))) return false;
            const site = player();
            return !site.blocked && !!site.root && identity === publishedPath && route() === publishedRoute && queue.matches(id);
        },
        move: (id, index) => Number.isSafeInteger(id) && Number.isSafeInteger(index) && !!pathOf(queueById.get(id)) &&
            dispatch('edit', () => {
                const current = state.order.indexOf(state.id);
                return current >= 0 && state.order.indexOf(id) > current && index > current &&
                    index < state.order.length && queue.move(id, index);
            }, true),
        resetOrder: () => dispatch('reset', () => queue.resetOrder(), true),
    });

    function diagnostics() {
        const { visible, id, playing, starting, time, duration, volume, muted, shuffle, repeat, can } = state;
        const current = state.tracks.find(item => item.id === id);
        return {
            visible, id, playing, starting, time, duration, volume, muted, shuffle, repeat,
            queueLength: state.order.length, hasCover: !!current?.cover, hasWave: !!current?.peaks?.length, can,
        };
    }

    window.__volnaPlayer = Object.freeze({ diagnostics });
    scWatchPlaybackModes = callback => {
        const modeNodes = '.shuffleControl, .repeatControl, .playbackSoundBadge__titleLink, ' + ad + ', ' + overlays;
        const modeClasses = new Set([...modeNodes.matchAll(/\.([\w-]+)/g)].map(([, name]) => name));
        const guards = protectedDialog + ', ' + consent;
        const relevant = (node, selector) => node instanceof Element &&
            (node.matches(selector) || (node.childElementCount && node.querySelector(selector)));
        let root, guardNodes = [];
        const attributeFilter = ['class', 'aria-pressed', 'aria-disabled', 'disabled', 'aria-hidden', 'hidden', 'inert', 'href', 'style', 'data-ad-state'];
        const attributes = new MutationObserver(records => {
            if (records.some(({ target, type, attributeName, oldValue, addedNodes, removedNodes }) => type === 'attributes' ?
                target === root || !root?.contains(target) || relevant(target, modeNodes) ||
                (attributeName === 'class' && oldValue?.split(/\s+/).some(name => modeClasses.has(name))) :
                [...addedNodes, ...removedNodes].some(node => relevant(node, modeNodes)))) reportModes();
        });
        reportModes = () => {
            const current = suspended ? null : document.querySelector('.playControls');
            const nextGuards = suspended ? [] : [...document.querySelectorAll(guards)];
            if (root !== current || nextGuards.length !== guardNodes.length ||
                nextGuards.some((node, index) => node !== guardNodes[index])) {
                attributes.disconnect();
                root = current;
                guardNodes = nextGuards;
                if (root) attributes.observe(root, { subtree: true, childList: true, attributeOldValue: true, attributeFilter });
                for (const node of guardNodes) attributes.observe(node, { attributeFilter });
            }
            callback();
        };
        const protectedNodes = '.playControls, ' + guards;
        const tree = new MutationObserver(records => {
            if (root && !root.isConnected || records.some(({addedNodes, removedNodes}) =>
                [...addedNodes, ...removedNodes].some(node => relevant(node, protectedNodes)))) reportModes();
        });
        const start = () => { tree.observe(document, { subtree: true, childList: true }); reportModes(); };
        window.addEventListener('pageshow', start);
        window.addEventListener('pagehide', () => { tree.disconnect(); reportModes(); });
        document.addEventListener('visibilitychange', reportModes);
        document.addEventListener('focusin', reportModes);
        document.addEventListener('focusout', () => queueMicrotask(reportModes));
        scSubscribeWindowHidden(reportModes);
        start();
    };
    scLibraryModeChanged = () => queueMicrotask(() => { wake(); reportModes(); });
    for (const type of ['play', 'playing', 'loadedmetadata', 'waiting', 'stalled', 'seeking', 'seeked', 'canplay', 'pause', 'emptied']) {
        document.addEventListener(type, observeAudio, true);
    }
    document.addEventListener('DOMContentLoaded', wake, { once: true });
    document.addEventListener('visibilitychange', wake);
    const unsubscribeWindowHidden = scSubscribeWindowHidden(wake);
    window.navigation?.addEventListener('currententrychange', wake);
    window.addEventListener('popstate', wake);
    window.addEventListener('pageshow', () => { suspended = false; wake(); });
    window.addEventListener('pagehide', event => {
        suspended = true;
        clearTimeout(timer);
        hidePanel();
        applyTheme(false);
        if (!event.persisted) {
            unsubscribeWindowHidden();
            destroyPanel();
            queue.dispose();
        }
    });
    wake();
})()
