// Этот код живёт только в замыкании основного документа. Наружу выходят команды шапки.
const scHost = window.chrome?.webview;
const scSend = scHost?.postMessage?.bind(scHost);
const scPending = new Map();
const scStringify = JSON.stringify;
const scParse = JSON.parse;
const scEncode = new TextEncoder();
const scBytes = scEncode.encode.bind(scEncode);
let scSerial = crypto.getRandomValues(new Uint32Array(1))[0];
const scSnapshots = new Map();
const scSnapshotFences = new Map();
const scAllowed = () => {
    const [, first, , key] = location.pathname.split('/');
    return location.origin === 'https://soundcloud.com' && !first.includes('%') &&
        !/^(?:account|activate|auth|authorize|callback|connect|embed|login|logout|messages|notifications|oauth2?|password|recover|register|reset|settings|sign-?in|sign-?up|upload|verify|widgets)$/i.test(first) &&
        !/^s-/i.test(key || '') && ![...new URLSearchParams(location.search).keys()].some(k => /token|secret|signature|^sig$/i.test(k));
};

// До ухода документа ждать Promise уже поздно. Страница предварительно проверяет
// совпадение подтверждённого профиля и активной сессии, worker проверяет сами записи.
function scCheckpoint(user, channel, args) {
    if (!scSend || !scAllowed() || !Number.isSafeInteger(user) || user <= 0 ||
        !Array.isArray(args) || args.length !== 2 || args[0] !== user) return false;
    const saving = channel === 'soundcloud:library:saveSession';
    const snapshot = args[1];
    if (saving) {
        if (typeof scMatchesOwner !== 'function' || !scMatchesOwner(user) || snapshot?.version !== 1 ||
            Object.hasOwn(snapshot, 'progress') || !Array.isArray(snapshot.items) ||
            snapshot.items.length < 1 || snapshot.items.length > 5000 ||
            !Number.isInteger(snapshot.index) || snapshot.index < 0 || snapshot.index >= snapshot.items.length) return false;
    } else if (!['soundcloud:wave-journal:add', 'soundcloud:wave-signals:add'].includes(channel) ||
        !Array.isArray(snapshot)) return false;
    try {
        const id = ++scSerial;
        if (saving) args = [user, { ...snapshot, snapshotId: id }];
        const body = scStringify({ __proto__: null, id, user, channel, args, nonce: SC_NONCE });
        if (scBytes(body).length > 12 * 1024 * 1024) return false;
        scSend(body);
        if (saving) {
            scSnapshotFences.set(user, id);
            scSnapshots.delete(user);
        }
        return true;
    } catch {
        return false;
    }
}

async function scRequest(user, channel, args) {
    const saving = channel === 'soundcloud:library:saveSession' && args?.[0] === user;
    const progress = saving && args[1]?.progress === true;
    const snapshotId = saving ? (progress ? scSnapshots.get(user) : ++scSerial) : undefined;
    if (saving && !snapshotId) return false;
    if (!scSend || !scAllowed() || !Number.isSafeInteger(user) || user <= 0 ||
        typeof channel !== 'string' || !channel.startsWith('soundcloud:') ||
        !Array.isArray(args) || await scUser() !== user || !scAllowed()) throw Error('Нет доступа к библиотеке');
    if (saving && snapshotId < (scSnapshotFences.get(user) ?? 0)) return false;
    if (scPending.size >= 64) throw Error('storage-busy');
    if (saving) args = [user, { ...args[1], snapshotId }];
    const id = ++scSerial;
    const body = scStringify({ __proto__: null, id, user, channel, args, nonce: SC_NONCE });
    if (scBytes(body).length > 12 * 1024 * 1024) throw Error('Запрос слишком большой');
    const value = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            scPending.delete(id);
            reject(Error('Библиотека не ответила'));
        }, 65000);
        scPending.set(id, { resolve, reject, timer });
        try {
            scSend(body);
        } catch (error) {
            clearTimeout(timer);
            scPending.delete(id);
            reject(error);
        }
    });
    if (!scAllowed() || await scUser() !== user || !scAllowed()) throw Error('Аккаунт изменился');
    if (saving && !progress && value === true && snapshotId >= (scSnapshotFences.get(user) ?? 0)) scSnapshots.set(user, snapshotId);
    return value;
}

scHost?.addEventListener('message', event => {
    if (typeof event.data !== 'string' || event.data.length > 12 * 1024 * 1024) return;
    let response;
    try { response = scParse(event.data); } catch { return; }
    const request = scPending.get(response?.id);
    if (!request) return;
    event.stopImmediatePropagation?.();
    scPending.delete(response.id);
    clearTimeout(request.timer);
    if (response.ok === true) request.resolve(response.value);
    else request.reject(Error(response.error === 'storage-busy' ? 'storage-busy' : 'Библиотека не выполнила команду'));
});

window.addEventListener('pagehide', () => {
    scHistoryRoute++;
    if (!window.navigation) scRememberPlayback();
    for (const { reject, timer } of scPending.values()) {
        clearTimeout(timer);
        reject(Error('Страница закрыта'));
    }
    scPending.clear();
});

let scLastShort = -Infinity;
function scShortLink(link) {
    if (!scSend || VOLNA_QA || !scAllowed() || !navigator.userActivation?.isActive ||
        !/^https:\/\/on\.soundcloud\.com\/[a-zA-Z0-9]{1,64}$/.test(link) || Date.now() - scLastShort < 1000) return false;
    scLastShort = Date.now();
    scSend(scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'short', link }));
    return true;
}

const scSensitivePlayback = '.auth-modal:not([hidden]),input[type=password]:focus';
const scAdPlayback = '.m-ad, .m-ads, .m-advertisement, .playingAd, [data-ad-state="playing"]';

function scPlaybackWake(signal) {
    if (scSend && SC_NONCE && scAllowed() && !document.querySelector(scSensitivePlayback)) {
        scSend(scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'playbackWake', signal }));
    }
}

function scCommandPlayback(command) {
    const bar = document.querySelector('.playControls');
    const safeBar = bar && !bar.matches(scAdPlayback);
    const play = safeBar && bar.querySelector('.playControls__play');
    const wasPlaying = play && play.classList.contains('playing');
    const accepted = scLegacySite.playback(command);
    if (accepted && safeBar) {
        if (command === 'next' || command === 'previous') scPlaybackWake('change');
        else if (command === 'pause' || (command === 'toggle' && wasPlaying)) scPlaybackWake('pause');
        else if (command === 'toggle' || (command === 'play' && !wasPlaying)) scPlaybackWake('command');
    }
    return accepted;
}

function scOpen(command) {
    if (!scAllowed() || document.querySelector(scSensitivePlayback)) return false;
    if (command === 'history' && scSend && navigator.userActivation?.isActive) {
        scSend(scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'history' }));
        return true;
    }
    if (command === 'queue' && typeof window.__scQueue === 'function') {
        window.__scQueue();
        return true;
    }
    // В трее нижняя панель скрыта, а команды должны работать с тем же треком.
    if (['toggle', 'prev', 'next'].includes(command)) {
        const bar = document.querySelector('.playControls');
        if (!bar || bar.matches(scAdPlayback)) return false;
        return scCommandPlayback(command === 'prev' ? 'previous' : command);
    }
    if (command !== 'queue') return false;
    const panel = document.getElementById('volna-player');
    const button = panel && !panel.hidden && panel.shadowRoot?.querySelector('[data-action="' + command + '"]');
    if (button && !button.disabled) {
        button.click();
        return true;
    }
    return false;
}
const scCleanPath = (path, track) => {
    if (typeof path !== 'string' || path.length > 420) return false;
    const allowed = track ? /^\/[a-z\d_-]+\/[a-z\d_-]+$/i : /^\/[a-z\d_-]+$/i;
    return allowed.test(path) && !/^\/(?:settings|login|logout|upload|auth|oauth2?|account|password|signin|signout|connect|register|signup|authorize|messages|notifications)(?:\/|$)/i.test(path);
};

function scMusicUrl(value, track) {
    if (typeof value !== 'string' || !value) return '';
    try {
        const url = new URL(value, 'https://soundcloud.com');
        return url.origin === 'https://soundcloud.com' && !url.username && !url.password &&
            scCleanPath(url.pathname, track) && ![...url.searchParams.keys()].some(k => /token|secret|signature|^sig$/i.test(k))
            ? url.origin + url.pathname : '';
    } catch { return ''; }
}

const scArt = value => typeof value === 'string' && value.length < 512 &&
    /^https:\/\/[a-z\d-]+\.sndcdn\.com\/[a-z\d_.%/-]+$/i.test(value) ? value : '';
const scLabel = value => typeof value === 'string' ? value.trim().slice(0, 300) : '';
const scCount = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const scClock = value => typeof value === 'string' && /^-?\d{1,4}(:[0-5]\d){1,2}$/.test(value) ? value : '';
let scTrack = null;
let scMeta = null;
let scLastState = '';
let scLastPlayback = 0;
let scOwner = 0;
let scThumbnail;
const scThumbnailSide = 256;

// Подтверждение действует только на ближайшую перезагрузку этой вкладки.
// Повторное открытие приложения и смена пользователя не запускают музыку.
const scReloadKey = 'soundcloud.desktop.resume';
function scRememberPlayback() {
    try {
        if (scOwner && scTrack?.isPlaying && scAllowed()) {
            sessionStorage.setItem(scReloadKey, scStringify({ user: scOwner, at: Date.now() }));
        } else sessionStorage.removeItem(scReloadKey);
    } catch { console.warn('Не удалось запомнить состояние воспроизведения'); }
}
window.navigation?.addEventListener('navigate', event => {
    if (event.navigationType === 'reload') scRememberPlayback();
});
function scResumePlayback() {
    try {
        const hint = sessionStorage.getItem(scReloadKey);
        sessionStorage.removeItem(scReloadKey);
        if (!hint || !scOwner || performance.getEntriesByType('navigation')[0]?.type !== 'reload') return false;
        const saved = scParse(hint);
        const age = Date.now() - saved.at;
        return saved.user === scOwner && age >= 0 && age < 60000;
    } catch { return false; }
}

// В Windows отправляем только готовые пиксели. Устаревший ответ CDN не должен менять новый трек.
function scTaskbarCover(user, track, force) {
    const url = track?.artwork;
    if (!url || !/^https:\/\/i[1-4]\.sndcdn\.com\//i.test(url) || typeof Image !== 'function') {
        scThumbnail = null;
        return;
    }
    if (scThumbnail?.url === url && scThumbnail.track === track.url && scThumbnail.user === user) {
        if (force && scThumbnail.message) scSend(scThumbnail.message);
        return;
    }
    const request = scThumbnail = { user, track: track.url, url };
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.referrerPolicy = 'no-referrer';
    image.decoding = 'async';
    image.onload = () => {
        if (request !== scThumbnail || !scAllowed()) return;
        try {
            const side = Math.min(image.naturalWidth, image.naturalHeight);
            if (!side) return;
            const canvas = document.createElement('canvas');
            canvas.width = canvas.height = scThumbnailSide;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
                side, side, 0, 0, scThumbnailSide, scThumbnailSide);
            const rgba = ctx.getImageData(0, 0, scThumbnailSide, scThumbnailSide).data;
            let binary = '';
            for (let offset = 0; offset < rgba.length; offset += 8192) {
                binary += String.fromCharCode(...rgba.subarray(offset, offset + 8192));
            }
            const pixels = btoa(binary);
            request.message = scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'cover', user, track: track.url, artwork: url, pixels });
            scSend(request.message);
        } catch { console.warn('Обложка для панели задач недоступна'); }
    };
    const sharper = url.replace(/-(?:large|small|tiny|mini|badge|crop|t(?:20x20|50x50|60x60|67x67|100x100|120x120|200x200))(?=\.(?:png|jpe?g|webp)$)/i, '-t300x300');
    image.onerror = () => {
        if (request !== scThumbnail) return;
        image.onerror = null;
        if (sharper !== url) image.src = url;
    };
    image.src = sharper;
}

function scPublishState(owner, force = false, sync) {
    if (!scSend || !scAllowed()) return;
    if (owner !== scOwner) {
        scOwner = owner;
        scTrack = scMeta = null;
    }
    const state = scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'state', user: owner, sync,
        profile: typeof scRecapIdentity === 'function' ? scRecapIdentity(owner) : undefined,
        settings: scSettings(), track: scTrack, meta: scTrack && scMeta?.url === scTrack.url ? scMeta : null });
    if (state !== scLastState || force) {
        scLastState = state;
        scSend(state);
        scTaskbarCover(owner, scTrack, force);
    }
    if (force || scModeSnapshot?.user !== owner || scModeSnapshot?.track !== scTrack?.url ||
        scModeSnapshot?.page !== location.href || scModeSnapshot?.route !== scHistoryRoute) scPublishPlaybackModes(force);
}

function scPlaybackUpdate(owner, channel, data) {
    const ownerChanged = owner !== scOwner;
    if (ownerChanged) {
        scOwner = owner;
        scTrack = scMeta = null;
    }
    if (channel === 'soundcloud:track-meta') {
        const url = scMusicUrl(data?.url, true);
        scMeta = url ? { url, id: scCount(data.id), artist: scLabel(data.artist), genre: scLabel(data.genre),
            tags: scLabel(data.tags), wave: scLabel(data.wave), artwork: scArt(data.artwork), avatar: scArt(data.avatar),
            likes: scCount(data.likes), plays: scCount(data.plays) } : null;
    } else {
        const url = scMusicUrl(data?.url, true);
        const link = document.querySelector('.playControls .playbackSoundBadge__titleLink');
        const live = scMusicUrl(link?.getAttribute('href'), true);
        const bar = link?.closest('.playControls');
        const safe = url && url === live && bar && !bar.matches('.m-ad, .m-ads, .m-advertisement, .playingAd, [data-ad-state="playing"]');
        const next = safe ? { url, title: scLabel(data.title), author: scLabel(data.author), artwork: scArt(data.artwork),
            isPlaying: data.isPlaying === true, isLiked: data.isLiked === true, elapsed: scClock(data.elapsed),
            duration: scClock(data.duration), artistUrl: scMusicUrl(data.artistUrl, false) } : null;
        const instant = ownerChanged || next?.url !== scTrack?.url || next?.isPlaying !== scTrack?.isPlaying || next?.isLiked !== scTrack?.isLiked;
        scTrack = next;
        if (!instant && Date.now() - scLastPlayback < 1000) return;
        scLastPlayback = Date.now();
    }
    scPublishState(owner);
}

let scHistoryEnqueue;
let scHistoryRoute = 0;
const scHistoryRouteChanged = () => {
    scHistoryRoute++;
    queueMicrotask(() => scPublishPlaybackModes());
};
window.navigation?.addEventListener('currententrychange', scHistoryRouteChanged);

let scModeSnapshot;
const scPendingModes = new Map();
function scPublishPlaybackModes(force = false) {
    if (!scSend || typeof scReadPlaybackModes !== 'function' || !scAllowed()) return;
    const track = scTrack?.url;
    if (!track) {
        scModeSnapshot = undefined;
        scPendingModes.clear();
        return;
    }
    const user = scOwner, page = location.href, route = scHistoryRoute;
    const ownerMatches = typeof scMatchesPlaybackOwner === 'function' && scMatchesPlaybackOwner(user);
    if (user !== scOwner || track !== scTrack?.url || page !== location.href || route !== scHistoryRoute) return;
    const live = ownerMatches ? scReadPlaybackModes() : null;
    const matches = live?.track && new URL(track).pathname.toLowerCase() === live.track;
    const shuffle = matches ? live.shuffle : null;
    const repeat = matches ? live.repeat : null;
    const before = scModeSnapshot;
    const newContext = before?.page !== page || before.route !== route || before.track !== track || before.user !== user ||
        (before.shuffle === null) !== (shuffle === null) || (before.repeat === null) !== (repeat === null);
    if (!newContext && before.shuffle === shuffle && before.repeat === repeat && !force) return;
    const token = newContext ? crypto.randomUUID() : before.token;
    if (newContext || before.shuffle !== shuffle) scPendingModes.delete('shuffle');
    if (newContext || before.repeat !== repeat) scPendingModes.delete('repeat');
    scModeSnapshot = { user, track, page, route, token, shuffle, repeat };
    scSend(scStringify({ __proto__: null, nonce: SC_NONCE, desktop: 'playbackModes', user, track, token, shuffle, repeat }));
}

function scCommandMode(name, data) {
    const snapshot = scModeSnapshot;
    const current = () => snapshot && snapshot === scModeSnapshot && snapshot.token === data?.token &&
        snapshot.user === data.user && snapshot.track === data.track && snapshot[name] && snapshot[name] === data[name] && snapshot.user === scOwner &&
        snapshot.track === scTrack?.url && snapshot.page === location.href && snapshot.route === scHistoryRoute;
    if (!current() || typeof scMatchesPlaybackOwner !== 'function' || !scMatchesPlaybackOwner(snapshot.user) || !current() ||
        typeof scApplyPlaybackMode !== 'function') return false;
    const now = performance.now();
    if (now - (scPendingModes.get(name) ?? -Infinity) < 500) return false;
    try {
        const accepted = scApplyPlaybackMode(name, new URL(snapshot.track).pathname.toLowerCase(), snapshot[name]);
        // Пока сайт применяет клик, второй сигнал той же кнопки ещё несёт старое значение.
        if (accepted && scModeSnapshot?.token === snapshot.token && scModeSnapshot[name] === snapshot[name]) {
            scPendingModes.set(name, now);
        }
        return accepted;
    } catch {
        console.warn('Не удалось переключить режим воспроизведения');
        return false;
    }
}

function scBindHistoryQueue(enqueue) {
    scHistoryEnqueue = enqueue;
    return () => {
        if (scHistoryEnqueue === enqueue) scHistoryEnqueue = undefined;
    };
}

async function scHistoryQuery({ user, session, id, play, argument, queueAction }) {
    let value = play ? 'not-ready' : null;
    const queueing = queueAction === 'next' || queueAction === 'last';
    const route = scHistoryRoute, page = location.href;
    const samePage = () => scAllowed() && scOwner === user &&
        (!queueing || (scHistoryRoute === route && location.href === page));
    const owner = () => samePage() &&
        (typeof scMatchesOwner !== 'function' || scMatchesOwner(user));
    try {
        if (user && await scUser(true) === user && owner()) {
            if (queueing) {
                if (!scCleanPath(argument, true)) value = 'unavailable';
                else if (scHistoryEnqueue) value = await scHistoryEnqueue(argument, queueAction === 'next', owner);
            } else if (play && scCleanPath(argument, true) && window.__scOpenTrack) {
                value = await window.__scOpenTrack(argument, false, owner);
            } else if (!play && Array.isArray(argument) && argument.length <= 200 && window.__scResolveTracks) {
                value = await window.__scResolveTracks(argument, owner);
            }
            if (await scUser(true) !== user || !owner()) value = play ? 'superseded' : null;
        }
    } catch { value = play ? 'failed' : null; }
    if (queueing && !samePage()) value = 'superseded';
    if (!scAllowed() || scOwner !== user) value = play ? 'superseded' : null;
    const encode = result => scStringify({ __proto__: null, desktop: 'historyResult', nonce: SC_NONCE,
        user, session, id, value: result ?? null });
    const message = encode(value);
    scSend(scBytes(message).length <= 1024 * 1024 ? message : encode(null));
}

let scLinkSequence = 0;
if (typeof scWatchPlaybackModes === 'function') scWatchPlaybackModes(scPublishPlaybackModes);
async function scOpenLink(path, owner, sequence) {
    const page = location.href;
    const current = () => sequence === scLinkSequence && scOwner === owner && scAllowed();
    let reported = false;
    for (let attempt = 0; attempt < 30 && current() && location.href === page; attempt++) {
        if (!reported && document.hidden && await scUser(true) === owner &&
            current() && location.href === page) {
            scPlaybackWake('change');
            reported = true;
        }
        if (typeof window.__scOpenTrack === 'function' && await scUser(true) === owner &&
            current() && location.href === page && scMatchesOwner(owner)) {
            // Первая проверка идёт до перехода. После загрузки трека прежняя страница уже не подходит.
            let beforeNavigation = true;
            const result = await window.__scOpenTrack(path, true, () => {
                const expected = beforeNavigation ? location.href === page : location.pathname === path;
                beforeNavigation = false;
                return expected && current() && scMatchesOwner(owner);
            });
            if (result !== 'not-ready') return;
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
    }
}
window.addEventListener('pointerdown', event => { if (event.isTrusted) scLinkSequence++; }, true);
window.addEventListener('popstate', () => { scHistoryRouteChanged(); scLinkSequence++; }, true);
function scControl(command, data) {
    if (!scAllowed()) return false;
    if (command === 'windowHidden') {
        if (typeof data !== 'boolean' || typeof scSetWindowHidden !== 'function') return false;
        scSetWindowHidden(data);
        return true;
    }
    if (document.querySelector(scSensitivePlayback)) return false;
    switch (command) {
        case 'apply':
            return !!data && scChangeSetting(data.key, data.value);
        case 'sync':
            if (data === null) {
                void scUser().then(user => scPublishState(user, true)).catch(() => scPublishState(0, true));
                return true;
            }
            if (!Number.isSafeInteger(data) || data < 1) return false;
            void scUser(true).then(user => scPublishState(user, true, data)).catch(() => scPublishState(0, true, data));
            return true;
        case 'reload':
            if (!scReloading) void scReloadPage();
            return true;
        case 'preShutdown': {
            const verified = () => scAllowed() && scCount(data) && data > 0 && scOwner === data &&
                typeof scMatchesOwner === 'function' && scMatchesOwner(data);
            if (scSaving || scReloading || !verified()) return false;
            void scStartSave(async () => await scUser() === data && verified() && scFlush());
            return true;
        }
        case 'historyQuery':
            if (!scSend || !data || typeof data.play !== 'boolean' || !scCount(data.user) || !scCount(data.session) || !scCount(data.id)) return false;
            if (data.queueAction !== undefined && (!data.play || !['next', 'last'].includes(data.queueAction))) return false;
            void scHistoryQuery(data).catch(() => console.warn('Не удалось передать ответ истории'));
            return true;
        case 'externalTrack':
            if (VOLNA_QA || !scOwner || !scCleanPath(data, true)) return false;
            void scOpenLink(data, scOwner, ++scLinkSequence).catch(() => console.warn('Не удалось открыть трек по ссылке'));
            return true;
        case 'navigate':
            return scCleanPath(data, false) && window.__scNavigate?.(data) === true;
        case 'shuffle':
        case 'repeat':
            return scCommandMode(command, data);
        case 'resume':
            window.__scResume?.();
            scWakeAfterSleep?.();
            return true;
        case 'refreshMarks':
            window.__scWaveExclusionsChanged?.();
            return true;
        default: return false;
    }
}

// Повторяем только явный отказ принять запрос. Повтор после потери ответа задвоил бы журнал.
async function scWriteOnExit(write) {
    for (let attempt = 0; ; attempt++) {
        try { return await write(); }
        catch (error) {
            if (error?.message !== 'storage-busy' || attempt >= 5) throw error;
            await new Promise(resolve => setTimeout(resolve, 70 * 2 ** attempt));
        }
    }
}
let scDeferredSignals;
let scSaving;
let scReloading = false;
let scExitSeq = 0;
function scStartSave(save) {
    scSaving = save().catch(() => false).finally(() => { scSaving = undefined; });
    return scSaving;
}

async function scReloadPage() {
    const page = location.href;
    const account = scOwner;
    const exitSeq = scExitSeq;
    let timer, timedOut = false;
    const samePage = () => location.href === page && scOwner === account && scAllowed() && scExitSeq === exitSeq;
    scReloading = true;
    try {
        if (scSaving || (account && window.__scSaveSession)) {
            const timeout = new Promise(resolve => { timer = setTimeout(() => {
                timedOut = true;
                resolve(false);
            }, 5000); });
            const save = async () => {
                while (scSaving && !timedOut) await scSaving;
                return !timedOut && samePage() && (!account || !window.__scSaveSession || scStartSave(scFlush));
            };
            if (!await Promise.race([save(), timeout])) {
                if (!samePage()) return;
                throw Error('save-failed');
            }
        }
        if (!samePage()) return;
        scRememberPlayback();
        location.reload();
    } catch {
        scSend?.(scStringify({ __proto__: null, desktop: 'reloadfailed', nonce: SC_NONCE }));
    } finally {
        clearTimeout(timer);
        scReloading = false;
    }
}
async function scFlush() {
    if (!scAllowed()) return false;
    if (scDeferredSignals && scDeferredSignals.userId !== await scUser()) scDeferredSignals = undefined;
    const pending = [scWriteOnExit(() => window.__scSaveSession?.())];
    async function saveTail() {
        const write = async last => {
            if (!last?.userId || !last.signals?.length) return;
            try {
                await scWriteOnExit(() => scRequest(last.userId, 'soundcloud:wave-signals:add', [last.userId, last.signals]));
                scDeferredSignals = undefined;
            } catch (error) {
                scDeferredSignals = error?.message === 'storage-busy' ? last : undefined;
                throw error;
            }
        };
        if (scDeferredSignals) await write(scDeferredSignals);
        await write(window.__scWaveTakeSignals?.());
    }
    pending.push(saveTail());
    return (await Promise.allSettled(pending)).every(result => result.status === 'fulfilled' && result.value !== false);
}
Object.defineProperty(window, '__scDesktop', {
    value: Object.freeze({
        open: (command, key) => Boolean(SC_NONCE) && key === SC_NONCE && scOpen(command),
        control: (command, data, key) => Boolean(SC_NONCE) && key === SC_NONCE && scControl(command, data),
        async flush(key, ticket) {
            if (!SC_NONCE || key !== SC_NONCE || !Number.isSafeInteger(ticket) || ticket < 1) return false;
            scExitSeq++;
            while (scSaving) await scSaving;
            return scStartSave(() => scFlush().then(saved => {
                if (saved) scSend?.(scStringify({ __proto__: null, nonce: SC_NONCE, done: true, flush: ticket }));
                return saved;
            }));
        }
    })
});
