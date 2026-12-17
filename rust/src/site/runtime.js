// Функция видна только соседним скриптам в общем замыкании документа.
var scSiteReadUser;
var scMatchesOwner;
var scMatchesPlaybackOwner;
var scRecapIdentity;
var scSiteSubscribeUser;
var scWakeAfterSleep;
var scInstallWaveCheckpoint;
async function scUser(fresh = false) {
    return scSiteReadUser ? scSiteReadUser(fresh) : 0;
}
function scSubscribeUser(listener) {
    return scSiteSubscribeUser ? scSiteSubscribeUser(listener) : () => {};
}

(() => {
    'use strict';
    const origin = 'https://soundcloud.com';
    if (window.top !== window || location.origin !== origin) return;

    const allowed = () => scAllowed();
    const settings = () => scSettings() ?? {};
    const language = settings().siteLanguage === 'en' ? 'en' : 'ru';
    const userId = value => Number.isSafeInteger(value) && value > 0;
    const qa = VOLNA_QA === true;
    const keyboardOptions = Object.freeze({ KeyL: 'like', KeyD: 'later', KeyM: 'more', KeyS: 'shake' });
    const internalRadar = new Set(['soundcloud:radar:status', 'soundcloud:radar:task', 'soundcloud:radar:build']);
    const tailChannels = new Set(['soundcloud:wave-journal:add', 'soundcloud:wave-signals:add']);
    const userListeners = new Set();
    const restricted = /^(?:account|activate|auth|authorize|callback|connect|embed|login|logout|messages|notifications|oauth2?|password|recover|register|reset|settings|sign-?in|sign-?up|upload|verify|widgets)$/i;
    const authPath = /^(?:account|activate|auth|authorize|callback|connect|login|logout|oauth2?|password|recover|register|reset|sign-?in|sign-?up|verify)$/i;
    const authElements = '.header, .header__userNav, .header__userNavUsernameButton, .header__loginButton, .auth-modal, form:has(input[type="password"]), input[type="password"]';
    const localReports = new Set([
        'soundcloud:profile-update', 'soundcloud:track-update', 'soundcloud:track-meta', 'soundcloud:player-area',
        'soundcloud:site-state',
    ]);
    const waveReports = new Set(['soundcloud:wave-empty', 'soundcloud:wave-filtered', 'soundcloud:wave-crossfade']);

    let activeBody, waveOwner = 0, failedOwner = 0, waveRetryAt = 0, currentOptions, settingsUnsubscribe;
    let style, sheet, lastCss, lastFrameCss, radar;
    let mediaTrack, wavePreferences, waveCheckpoint;
    let readPlayback, unconfirmedPausedPlayback;
    let timer, scheduled = false, suspended = false;
    let checkpointing = false, checkpointUser = 0, hiddenProof;
    const hasWindowVisibility = typeof scIsWindowHidden === 'function' && typeof scSubscribeWindowHidden === 'function';
    let accountHidden = false;
    let siteApi, moduleRetryAt = 0;
    const newIdentity = (profile = '') => ({
        profile, session: Symbol(), id: 0, until: 0, checkedAt: 0, failures: 0, pending: null,
    });
    let identity = newIdentity();
    const now = () => Date.now();

    scInstallWaveCheckpoint = save => { waveCheckpoint = save; };

    scSiteSubscribeUser = listener => {
        if (typeof listener !== 'function') return () => {};
        userListeners.add(listener);
        return () => userListeners.delete(listener);
    };

    function userChanged(id) {
        wavePreferences = undefined;
        if (waveOwner && waveOwner !== id) stopWave();
        const previous = unconfirmedPausedPlayback;
        unconfirmedPausedPlayback = undefined;
        // На паузе наблюдатель не повторяет неизменившийся трек после подтверждения профиля.
        const samePage = id && !scOwner && previous && previous.session === identity.session &&
            previous.body === document.body && previous.page === location.href && previous.route === scHistoryRoute &&
            previous.track === scTrack?.url && !document.querySelector(scSensitivePlayback);
        const track = samePage ? readPlayback?.() : null;
        if (track && !track.isPlaying && scMusicUrl(track.url, true) === previous.track) {
            scPlaybackUpdate(id, 'soundcloud:track-update', track);
        } else {
            scPublishState(id);
        }
        for (const listener of [...userListeners]) {
            try {
                listener(id);
            } catch {
                console.warn('Не удалось обновить состояние входа');
            }
        }
    }

    function forgetUser(profile = '') {
        const previous = identity.id;
        hiddenProof = undefined;
        unconfirmedPausedPlayback = undefined;
        identity = newIdentity(profile);
        if (previous) userChanged(0);
        else if (typeof scPublishPlaybackModes === 'function') queueMicrotask(() => scPublishPlaybackModes());
    }

    function profileFrom(value) {
        if (typeof value !== 'string' || value.length > 420) return '';
        try {
            const url = new URL(value, origin);
            if (url.origin !== origin || url.username || url.password) return '';
            const match = /^\/([a-z0-9_-]+)\/?$/i.exec(url.pathname);
            const profile = match?.[1].toLowerCase() ?? '';
            return ['you', 'discover', 'feed', 'login', 'signin', 'settings'].includes(profile) ? '' : profile;
        } catch {
            return '';
        }
    }

    function visible(node) {
        return !!node?.getClientRects().length && getComputedStyle(node).visibility !== 'hidden';
    }

    function profileOnPage() {
        if (suspended || !allowed() || !document.body ||
            [...document.querySelectorAll('.header__loginButton, .auth-modal, form:has(input[type="password"])')].some(visible)) return '';
        const selectors = ['.header__userNavUsernameButton[href]', '.header__userNav a[data-menu-name="profile"][href]'];
        for (const selector of selectors) {
            const name = profileFrom(document.querySelector(selector)?.getAttribute('href'));
            if (name) return name;
        }
        return '';
    }

    function readIdentity() {
        const profile = profileOnPage();
        if (profile !== identity.profile) {
            forgetUser(profile);
            scheduleRefresh();
        }
        return identity;
    }

    scMatchesOwner = user => {
        if (!userId(user) || suspended || !activeBody || activeBody !== document.body || !allowed() || waveOwner !== user) return false;
        const account = readIdentity();
        return account.id === user;
    };
    scMatchesPlaybackOwner = user => {
        if (suspended || !activeBody || activeBody !== document.body || !allowed()) return false;
        const account = readIdentity();
        return user === 0 ? !account.profile : account.id === user;
    };

    function findSiteApi() {
        if (siteApi || now() < moduleRetryAt) return siteApi;
        moduleRetryAt = now() + 1500;
        for (const loader of scLegacySite.requires(window, 'volna-profile-')) {
            for (const module of Object.values(loader.c ?? {})) {
                const candidate = module?.exports;
                if (typeof candidate?.callEndpoint === 'function' && typeof candidate.callEndpointByUrl === 'function') {
                    siteApi = candidate;
                    return siteApi;
                }
            }
        }
        return undefined;
    }

    async function verifyAccount(entry) {
        let next = 0;
        let delay = 1500;
        try {
            const api = findSiteApi();
            if (api) {
                const result = await scLegacySite.timeout(api.callEndpoint('me', {}, {}), 12000, 'профиль сайта');
                const me = result?.body;
                const profile = profileFrom(me?.permalink_url) ||
                    (typeof me?.permalink === 'string' && /^[a-z0-9_-]+$/i.test(me.permalink) ? me.permalink.toLowerCase() : '');
                if (result?.ok !== false && (result?.status === undefined || /^2[0-9]{2}$/.test(String(result.status))) &&
                    profile === entry.profile && userId(me?.id)) {
                    next = me.id;
                    entry.recap = { username: scLabel(me.username).slice(0, 100), permalink: profile, avatar: scArt(me.avatar_url) };
                }
                if (!next) delay = retryAccount(entry, result?.status);
            }
        } catch (error) {
            delay = retryAccount(entry, error?.status ?? error?.response?.status);
        }
        if (readIdentity() !== entry) return 0;
        const changed = entry.id !== next;
        entry.id = next;
        if (next) {
            entry.failures = 0;
            entry.checkedAt = now();
        }
        entry.until = now() + (next ? 300000 : delay);
        if (changed) {
            userChanged(next);
            scheduleRefresh();
        }
        return next;
    }

    function retryAccount(entry, status) {
        const minimum = Number(status) === 401 || Number(status) === 429 ? 60000 : 15000;
        return Math.min(300000, minimum * 2 ** Math.min(entry.failures++, 5));
    }

    function verifiedUser(entry, fresh) {
        if (now() < entry.until && (!fresh || !entry.id || now() - entry.checkedAt < 5000)) return entry.id;
        entry.pending ??= verifyAccount(entry).finally(() => { entry.pending = null; });
        return entry.pending;
    }

    scRecapIdentity = owner => owner && identity.id === owner ? identity.recap : undefined;
    scSiteReadUser = async fresh => {
        const entry = readIdentity();
        if (!entry.profile) return 0;
        const owner = entry.id;
        const request = verifiedUser(entry, fresh);
        if (typeof request === 'number') return request;
        const verified = await request;
        const current = readIdentity();
        if (current === entry) return verified;
        if (!owner || current.session !== entry.session) return 0;
        // Видимость отзывает старую проверку. Продолжить можно один раз с новой проверкой того же владельца.
        const updated = await verifiedUser(current, fresh);
        return readIdentity() === current && updated === owner ? owner : 0;
    };

    function needsUserArgument(channel) {
        return !['soundcloud:wave-library:load', 'soundcloud:wave-library:save', 'soundcloud:radar:state'].includes(channel);
    }

    async function backend(channel, args) {
        if (!allowed()) throw new Error('Возможность недоступна на этой странице');
        const saving = channel === 'soundcloud:library:saveSession';
        const fence = saving ? scSnapshotFences.get(args[0]) : undefined;
        const user = await scUser();
        if (!userId(user) || (needsUserArgument(channel) && args[0] !== user) || !allowed()) {
            throw new Error('Нет доступа к библиотеке');
        }
        if (saving && fence !== scSnapshotFences.get(user)) return false;
        if (channel === 'soundcloud:radar:state') {
            if (radar?.getState().updated && waveOwner === user) return radar.getState();
            return scRequest(user, channel, [radarSchedule()]);
        }
        if (channel === 'soundcloud:radar:rebuild') return scRequest(user, channel, [...args, radarSchedule()]);
        return scRequest(user, channel, args);
    }

    const transport = Object.freeze({
        invoke: (channel, ...args) => backend(channel, args),
        send(channel, ...args) {
            if (suspended || !allowed()) return;
            if (channel === 'soundcloud:track-update' || channel === 'soundcloud:track-meta') {
                const account = identity;
                scPlaybackUpdate(account.id, channel, channel === 'soundcloud:track-update' ? args[0]?.data : args[0]);
                if (channel === 'soundcloud:track-update') {
                    unconfirmedPausedPlayback = identity === account && !account.id && account.profile && scTrack && !scTrack.isPlaying ? {
                        session: account.session, body: activeBody, page: location.href, route: scHistoryRoute, track: scTrack.url,
                    } : undefined;
                }
                return;
            }
            if (channel === 'soundcloud:open-history') {
                const owner = waveOwner;
                void scUser(true).then(user => {
                    if (user && user === owner && waveOwner === owner && allowed() && navigator.userActivation?.isActive) scOpen('history');
                }).catch(() => console.warn('История сейчас недоступна'));
                return;
            }
            if (channel === 'soundcloud:playback') {
                if (['play', 'pause', 'next', 'previous'].includes(args[0])) scCommandPlayback(args[0]);
                return;
            }
            if (localReports.has(channel)) return;
            if (waveReports.has(channel)) {
                if (!qa && !checkpointing && waveOwner && waveOwner === identity.id && args.length === 1 &&
                    args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) {
                    void backend(channel, [waveOwner, args[0]]).catch(() => {
                        if (waveOwner && !suspended && allowed()) console.warn('Диагностика Волны недоступна');
                    });
                }
                return;
            }
            if (tailChannels.has(channel)) {
                if (checkpointing) {
                    if (checkpointUser && args[0] === checkpointUser && typeof scCheckpoint === 'function') {
                        scCheckpoint(checkpointUser, channel, args);
                    }
                    return;
                }
                void backend(channel, args).catch(() => {
                    if (identity.id && !suspended && allowed()) console.warn('Волна не записала событие');
                });
            }
        },
    });

    const api = scLegacySite.makeApi(transport);
    for (const group of Object.values(api)) {
        if (typeof group === 'object' && group !== null) Object.freeze(group);
    }
    Object.freeze(api);

    function installApi() {
        if (window.soundcloudAPI === api) return;
        if (window.soundcloudAPI !== undefined) throw new Error('API страницы уже занято');
        Object.defineProperty(window, 'soundcloudAPI', { value: api, configurable: true });
    }

    function connectMedia() {
        if (qa || !activeBody || !allowed() || !navigator.mediaSession) return;
        const path = document.querySelector('.playControls .playbackSoundBadge__titleLink')?.pathname;
        if (!path || path === mediaTrack) return;
        mediaTrack = path;
        try {
            scLegacySite.media();
        } catch {
            console.warn('Системное управление музыкой недоступно');
        }
    }

    function radarSchedule() {
        const value = settings();
        return scLegacySite.radar.cleanSchedule(value.radarDay, value.radarTime, value.radarZone);
    }

    function startRadar(owner) {
        const active = () => !qa && !suspended && allowed() && waveOwner === owner && identity.id === owner;
        const request = (channel, user, ...args) => {
            if (!active() || user !== owner || !internalRadar.has(channel)) throw new Error('Сбор радара остановлен');
            return backend(channel, [user, ...args]);
        };
        const scheduler = new scLegacySite.radar.RadarScheduler({
            now, schedule: radarSchedule,
            online: () => active() && navigator.onLine !== false,
            user: async () => active() ? scUser() : 0,
            status: (user, period, at) => request('soundcloud:radar:status', user, period, at),
            task: (user, period, at, zone) => request('soundcloud:radar:task', user, period, at, zone),
            async collect(user, budget, stale, urgent) {
                if (!active() || user !== owner || await scUser() !== user || !active() ||
                    typeof window.__scRadarCollect !== 'function') return null;
                const result = scLegacySite.radar.cleanCollectResult(
                    await window.__scRadarCollect(Math.round(budget), Math.round(stale), Math.round(urgent)),
                );
                return await scUser() === user && active() ? result : null;
            },
            async build(user, period, at, force) {
                const result = await request('soundcloud:radar:build', user, period, at, force, false);
                return { published: result?.published === true, waiting: result?.waiting === true };
            },
            changed(value) {
                if (active()) window.__scRadarChanged?.(value);
            },
        });
        scheduler.start();
        return scheduler;
    }

    function stopWave() {
        waveOwner = 0;
        waveCheckpoint = undefined;
        radar?.stop();
        radar = undefined;
        try {
            window.__disposeWave?.();
        } catch {
            console.warn('Не удалось снять обработчики Волны');
        }
    }

    function stopPage() {
        if (!activeBody) return;
        activeBody = undefined;
        wavePreferences = undefined;
        window.__soundCloudMonitor?.dispose();
        readPlayback = unconfirmedPausedPlayback = undefined;
        mediaTrack = undefined;
        currentOptions = undefined;
        style?.remove();
        style = undefined;
        if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
        sheet = undefined;
        lastCss = lastFrameCss = undefined;
        stopWave();
        for (const key of ['__disposeSearchLink', '__disposeHomePage', '__disposePageMotion', '__disposeFullShuffle']) {
            try {
                window[key]?.();
            } catch {
                console.warn('Не удалось снять обработчики сайта');
            }
        }
        if (window.soundcloudAPI === api) delete window.soundcloudAPI;
    }

    function prepareWavePreferences(account) {
        const user = account.id;
        if (wavePreferences?.account === account && wavePreferences.user === user) return wavePreferences.ready;
        const job = { account, user, ready: false };
        wavePreferences = job;
        try {
            if (scWavePreferencesLoaded(user)) {
                job.ready = true;
                return true;
            }
        } catch {
            // Даже если WebView запретил хранилище, сама Волна остаётся доступной.
            job.ready = true;
            console.warn('Настройки Волны недоступны');
            return true;
        }

        const active = () => wavePreferences === job && !suspended && activeBody === document.body &&
            allowed() && readIdentity() === account && account.id === user;
        const request = scRequest(user, 'soundcloud:wave-import:load', [user]);
        void scLegacySite.timeout(request, 3000, 'настройки Волны').then(result => {
            if (active()) scImportWavePreferences(user, result);
        }).catch(() => {
            if (active()) console.warn('Импорт настроек Волны пока недоступен');
        }).finally(() => {
            if (wavePreferences !== job) return;
            job.ready = true;
            scheduleRefresh();
        });
        return false;
    }

    function checkpointPage() {
        const account = readIdentity();
        const verified = account.until > now() ? account :
            (hiddenProof?.expires >= now() && hiddenProof.profile === account.profile && hiddenProof.id === account.id
                ? hiddenProof : null);
        checkpointing = true;
        checkpointUser = activeBody && allowed() && !suspended && verified?.id === waveOwner ? waveOwner : 0;
        try {
            if (checkpointUser && waveCheckpoint) {
                try {
                    waveCheckpoint(checkpointUser);
                } catch {
                    console.warn('Не удалось сохранить очередь при переходе');
                }
            }
            stopPage();
        } finally {
            checkpointUser = 0;
            checkpointing = false;
            hiddenProof = undefined;
        }
    }

    function options() {
        const value = settings();
        const fade = Number.isFinite(value.crossfadeSeconds) ? Math.round(value.crossfadeSeconds) : 5;
        return {
            value,
            shuffle: value.fullShuffle !== false,
            reduce: value.reduceMotion === true,
            quiet: { edges: value.quietEdges !== false, crossfade: value.crossfade === false || fade < 1 ? 0 : Math.min(12, fade) },
            schedule: JSON.stringify([value.radarDay, value.radarTime, value.radarZone]),
        };
    }

    function paint(value, readyWave) {
        const visibleBlock = key => !readyWave ||
            (typeof value[key] === 'boolean' ? value[key] : scLegacySite.home.defaults[key]);
        const css = [
            scLegacySite.theme,
            scLegacySite.home.css(visibleBlock),
            // У предложения продвинуть следующий трек свой тип, отличный от m-promotion.
            value.hideArtistUpsells !== false ? '.banner.m-get_heard{display:none!important}' : '',
            value.hideHeaderExtras !== false ? '.header .uploadButton.header__link{display:none!important}' : '',
            ...scLegacySite.rules.filter(([key, enabled]) =>
                (typeof value[key] === 'boolean' ? value[key] : enabled)).map(([, , text]) => text),
        ].join('\n');
        if (css !== lastCss) {
            if ('adoptedStyleSheets' in document && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
                if (!sheet) {
                    sheet = new CSSStyleSheet();
                    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
                }
                sheet.replaceSync(css);
            } else {
                if (!style?.isConnected) {
                    style = document.createElement('style');
                    (document.head ?? document.documentElement).append(style);
                }
                style.textContent = css;
            }
            lastCss = css;
        }
        const frame = scLegacySite.home.frame(visibleBlock);
        if (frame !== lastFrameCss) {
            lastFrameCss = frame;
            window.__scHomeFrameCss?.(frame);
        }
    }

    function refresh() {
        if (suspended || !allowed() || !document.body || document.readyState === 'loading') {
            readIdentity();
            stopPage();
            return;
        }
        if (activeBody && activeBody !== document.body) stopPage();
        const next = options();
        const previous = currentOptions;
        try {
            if (!activeBody) {
                activeBody = document.body;
                installApi();
                readIdentity();
                scPublishState(identity.id, true);
                scLegacySite.audio(snapshot => { readPlayback = snapshot; });
                scLegacySite.homePage();
                scLegacySite.search();
            }
            if (!previous || previous.shuffle !== next.shuffle) scLegacySite.shuffle(next.shuffle);
            if (!previous || previous.reduce !== next.reduce) scLegacySite.motion(next.reduce);
            connectMedia();

            const account = readIdentity();
            if (waveOwner && waveOwner !== account.id) stopWave();
            if (!waveOwner && account.id && account.until > now() && !document.hidden &&
                (account.id !== failedOwner || now() >= waveRetryAt) && prepareWavePreferences(account)) {
                try {
                    waveOwner = account.id;
                    scLegacySite.wave(next.quiet, language, account.id);
                    if (!qa) radar = startRadar(account.id);
                } catch {
                    failedOwner = account.id;
                    waveRetryAt = now() + 30000;
                    stopWave();
                    console.warn('Волна не установлена, оставлены штатные полки');
                }
            } else if (waveOwner && previous &&
                (previous.quiet.edges !== next.quiet.edges || previous.quiet.crossfade !== next.quiet.crossfade)) {
                window.__scQuietOptions?.(next.quiet);
            }
            if (previous && previous.schedule !== next.schedule) radar?.wake(3000);
            currentOptions = next;
            if (!previous || previous.value !== next.value) scPublishState(account.id);
            const wave = document.getElementById('sc-wave');
            paint(next.value, !!waveOwner && !!wave?.isConnected && !wave.querySelector('[data-act="retry"]'));
            if (account.profile && (!account.id || !waveOwner) && now() >= account.until && !document.hidden) void scUser();
        } catch {
            stopPage();
            console.warn('Дополнения SoundCloud не установлены');
        }
    }

    function scheduleRefresh() {
        if (scheduled || suspended) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            refresh();
        });
    }

    function loop() {
        clearTimeout(timer);
        if (suspended) return;
        refresh();
        timer = setTimeout(loop, 1000);
    }

    function editing(event) {
        const selector = 'form,input,textarea,select,[contenteditable]:not([contenteditable="false"]),dialog,[role="dialog"],.auth-modal';
        return event.composedPath().some(node => node instanceof Element && node.closest(selector)) ||
            !!document.activeElement?.closest(selector) ||
            [...document.querySelectorAll('.auth-modal,[role="dialog"],dialog[open]')].some(visible);
    }

    function onKey(event) {
        const command = keyboardOptions[event.code];
        if (!command || qa || event.isTrusted !== true || !event.ctrlKey ||
            event.altKey || event.shiftKey || event.metaKey || event.defaultPrevented ||
            suspended || !allowed() || !waveOwner || editing(event)) return;
        const account = readIdentity();
        const owner = waveOwner;
        if (!account.id || account.id !== owner || typeof window.__scWaveKey !== 'function') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.repeat) return;
        void scUser().then(user => {
            if (user === owner && waveOwner === owner && allowed() && !suspended && !editing(event)) window.__scWaveKey?.(command);
        }).catch(() => console.warn('Действие Волны недоступно'));
    }

    function onNavigate(event) {
        if (event.defaultPrevented || !event.destination || !allowed()) return;
        const next = new URL(event.destination.url, origin);
        const [, first, , key] = next.pathname.split('/');
        if (!event.destination.sameDocument || next.origin !== origin || first.includes('%') || restricted.test(first) ||
            /^s-/i.test(key ?? '') || [...next.searchParams.keys()].some(name => /token|secret|signature|^sig$/i.test(name))) {
            checkpointPage();
            forgetUser();
        }
    }

    function onAuthChange(event) {
        if (!allowed() || !(event.target instanceof Element)) return;
        if (event.type === 'submit') {
            if (!event.target.matches('.auth-modal form, form:has(input[type="password"])')) return;
        } else {
            const target = event.target.closest('a[href], [data-menu-name]');
            if (!target) return;
            const href = target.getAttribute('href');
            const menu = target.getAttribute('data-menu-name');
            let url = null;
            try {
                if (href) url = new URL(href, origin);
            } catch {
                return;
            }
            if (!authPath.test(menu ?? '') && !(url?.origin === origin && authPath.test(url.pathname.split('/')[1]))) return;
        }
        checkpointPage();
        forgetUser();
        scheduleRefresh();
    }

    function onVisibility() {
        if (!allowed()) return;
        if (document.hidden && !suspended) {
            const bar = document.querySelector('.playControls');
            if (bar && !bar.matches(scAdPlayback) &&
                bar.querySelector('.playControls__play[aria-busy="true"], .playControls__play.loading, .playbackTimeline [aria-busy="true"], .playControls__loading')) {
                scPlaybackWake('loading');
            }
        }
        if (!hasWindowVisibility) {
            recheckOnVisibility(document.hidden);
        } else if (document.hidden) {
            if (scIsWindowHidden()) hideAccountOnce();
        } else if (!suspended && readIdentity().profile) {
            scheduleRefresh();
        }
    }

    function hideAccountOnce() {
        // При выходе окно уже скрыто, но WebView ещё сохраняет данные на видимой странице.
        if (accountHidden || !document.hidden) return;
        accountHidden = true;
        recheckOnVisibility(true);
    }

    function onWindowVisibility() {
        if (scIsWindowHidden()) {
            hideAccountOnce();
        } else {
            accountHidden = false;
            recheckOnVisibility(false);
        }
    }

    function recheckOnVisibility(hidden) {
        if (suspended || !allowed()) return;
        const account = readIdentity();
        if (!account.profile || (!account.id && account.until > now())) return;
        hiddenProof = hidden && account.id && account.until > now()
            ? { profile: account.profile, id: account.id, expires: now() + 750 } : undefined;
        identity = { ...account, until: 0, pending: null };
        if (!hidden) {
            void scUser();
            scheduleRefresh();
        }
    }

    function onMediaTransition(event) {
        if (suspended || !document.hidden || !event.isTrusted ||
            !(event.target instanceof HTMLAudioElement) || !allowed()) return;
        const bar = document.querySelector('.playControls');
        if (bar?.querySelector('.playbackSoundBadge__titleLink') && !bar.matches(scAdPlayback)) {
            scPlaybackWake('auto');
        }
    }

    function onLibraryClick(event) {
        if (event.isTrusted && allowed() && waveOwner && event.target instanceof Element &&
            event.target.closest('#sc-wave [data-act="lib-list"], #sc-wave [data-act="lib-retry"], #sc-wave [data-act="lib-rebuild"]')) {
            void scUser(true);
        }
    }

    let watchedAuth = new Set();
    const authDetails = new MutationObserver(records => {
        if (records.some(({ target }) => watchedAuth.has(target) || target.matches(authElements))) refreshAuth();
    });
    const authTree = new MutationObserver(records => {
        if ([...watchedAuth].some(node => !node.isConnected) || records.some(record =>
            [...record.addedNodes].some(node => node instanceof Element && (node.matches(authElements) ||
                (node.childElementCount && node.querySelector(authElements)))))) refreshAuth();
    });
    function bindAuthDetails() {
        authDetails.disconnect();
        watchedAuth = new Set(document.querySelectorAll(authElements));
        for (const node of watchedAuth) {
            authDetails.observe(node, {
                attributes: true, attributeFilter: ['href', 'class', 'hidden', 'style', 'type'],
                // В шапке ссылка профиля может получить или потерять класс без перестановки узла.
                subtree: node.matches('.header, .header__userNav'),
            });
        }
    }
    function refreshAuth() {
        bindAuthDetails();
        readIdentity();
    }
    function watchAuth() {
        bindAuthDetails();
        authTree.observe(document, { subtree: true, childList: true });
    }

    if (allowed() && language === 'ru') {
        try {
            scLegacySite.translate(scLegacySite.dictionary);
        } catch {
            console.warn('Перевод SoundCloud не установлен');
        }
    }
    document.addEventListener('DOMContentLoaded', loop, { once: true });
    if (!qa) document.addEventListener('playing', connectMedia, true);
    document.addEventListener('play', onMediaTransition, true);
    document.addEventListener('ended', onMediaTransition, true);
    window.navigation?.addEventListener('navigate', onNavigate);
    function onRouteChange() {
        scheduleRefresh();
        // На паузе проигрыватель не выдаст новое время после смены адреса.
        // Хост уже отозвал состояние предыдущей страницы.
        queueMicrotask(() => {
            if (activeBody && !suspended && allowed()) scPublishState(readIdentity().id, true);
        });
    }
    window.navigation?.addEventListener('currententrychange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('click', onAuthChange, true);
    document.addEventListener('submit', onAuthChange, true);
    document.addEventListener('click', onLibraryClick, true);
    document.addEventListener('visibilitychange', onVisibility);
    if (hasWindowVisibility) scSubscribeWindowHidden(onWindowVisibility);
    window.addEventListener('online', () => radar?.wake());
    scWakeAfterSleep = () => {
        if (suspended || !allowed()) return;
        radar?.wake();
        void scUser(true).then(user => scPublishState(user, true));
    };
    window.addEventListener('pagehide', () => {
        authTree.disconnect();
        authDetails.disconnect();
        watchedAuth.clear();
        checkpointPage();
        suspended = true;
        forgetUser();
        clearTimeout(timer);
        settingsUnsubscribe?.();
        settingsUnsubscribe = undefined;
    });
    window.addEventListener('pageshow', () => {
        if (!suspended) return;
        suspended = false;
        watchAuth();
        subscribeSettings();
        loop();
    });
    function subscribeSettings() {
        if (typeof scSubscribeSettings === 'function') settingsUnsubscribe = scSubscribeSettings(scheduleRefresh);
    }
    watchAuth();
    subscribeSettings();
    if (document.readyState !== 'loading') loop();
})();
