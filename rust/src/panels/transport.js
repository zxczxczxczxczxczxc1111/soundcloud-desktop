function scCreatePanelTransport(webview) {
    if (typeof webview?.postMessage !== 'function' || typeof webview?.addEventListener !== 'function') return null;
    const pending = new Map();
    const trackListeners = new Set();
    const userListeners = new Set();
    const incognitoListeners = new Set();
    let active = null;
    let sequence = 0;

    function send(message, session = active?.session) {
        if (message.type !== 'ready' && !session) return false;
        try {
            webview.postMessage(JSON.stringify(message.type === 'ready' ? message : { ...message, session }));
            return true;
        } catch {
            return false;
        }
    }

    function close(sendToHost) {
        const previous = active;
        active = null;
        for (const request of pending.values()) {
            window.clearTimeout(request.timeout);
            request.reject(new Error('Панель закрыта'));
        }
        pending.clear();
        if (sendToHost && previous) send({ type: 'close' }, previous.session);
    }

    function user(value) {
        return Number.isSafeInteger(value) && value > 0 ? value : 0;
    }

    function playing(track) {
        const path = /^https:\/\/soundcloud\.com(\/[a-z\d_-]+\/[a-z\d_-]+)\/?$/i.exec(track?.url || '');
        return path ? path[1] : 0;
    }

    function profile(value) {
        const username = typeof value?.username === 'string' ? value.username.trim() : '';
        if (!username || username.length > 256) return null;
        const permalink = typeof value.permalink === 'string' && /^[a-z\d_-]{1,128}$/i.test(value.permalink) ? value.permalink : '';
        return { username, avatar: scPanelCover(value.avatar), permalink };
    }

    function publish(newSettings, nextTrack) {
        const previous = active.settings;
        const next = scCleanSettings(newSettings);
        const previousTrack = active.track;
        const previousId = playing(previousTrack);
        active.settings = next;
        active.track = nextTrack ?? null;
        for (const key of Object.keys(next)) {
            if (next[key] !== previous[key]) scPublishSettings(next, key);
        }
        if (playing(active.track) !== previousId || active.track?.isPlaying !== previousTrack?.isPlaying) {
            for (const fn of trackListeners) fn(playing(active.track));
        }
    }

    function receive(message) {
        if (typeof message === 'string') {
            if (message.length > 12 * 1024 * 1024) return;
            try { message = JSON.parse(message); } catch { return; }
        }
        if (!message || typeof message !== 'object' || Array.isArray(message)) return;
        switch (message.type) {
            case 'open': {
                if (!['settings', 'history'].includes(message.kind) || !user(message.session)) return;
                const proxyRecovery = message.proxyRecovery === true;
                if (proxyRecovery && (message.kind !== 'settings' || message.user !== 0)) return;
                scPanelSession?.close(true);
                close(false);
                const settings = scCleanSettings(message.settings);
                const account = user(message.user);
                active = { session: message.session, user: account, settings,
                    profile: message.kind === 'history' && account ? profile(message.profile) : null,
                    launchLanguage: settings.siteLanguage, track: message.track ?? null, qa: message.qa === true,
                    proxyRecovery, settingsRevision: 0 };
                if (!scOpenPanel(message.kind)) close(true);
                break;
            }
            case 'close':
                if (message.session && message.session !== active?.session) return;
                scPanelSession?.close(true);
                close(false);
                break;
            case 'state':
                if (!active || (message.session && message.session !== active.session)) return;
                if (user(message.user) !== active.user) {
                    for (const fn of userListeners) fn(user(message.user));
                    scPanelSession?.close(true);
                    close(false);
                } else {
                    publish(message.settings, message.track);
                }
                break;
            case 'reply': {
                const request = pending.get(message.id);
                if (!request || request.session !== active?.session || (message.session && message.session !== request.session)) return;
                pending.delete(message.id);
                window.clearTimeout(request.timeout);
                if (message.ok === true) request.resolve(message.value);
                else request.reject(new Error('Действие не выполнено'));
                break;
            }
            case 'incognito':
                if (!active || (message.session && message.session !== active.session) || typeof message.enabled !== 'boolean') return;
                for (const fn of incognitoListeners) fn(message.enabled);
                break;
        }
    }

    function request(channel, args) {
        if (!active) return Promise.reject(new Error('Панель закрыта'));
        if (active.proxyRecovery && !['platform:get', 'platform:proxy'].includes(channel)) {
            return Promise.reject(new Error('Доступны только настройки прокси'));
        }
        if (channel === 'desktop:backup' || channel === 'panel:export-file') {
            return backup(active, channel, args);
        }
        return sendRequest(active.session, channel, args);
    }

    async function backup(scope, channel, args) {
        const revision = scope.settingsRevision;
        const check = scope.backupCheck ??= sendRequest(scope.session, 'panel:backup-settings-ready', []).catch(() => false);
        const confirmed = await check;
        if (scope.backupCheck === check) scope.backupCheck = undefined;
        if (active !== scope) throw new Error('Панель закрыта');
        const ready = confirmed === true && revision === scope.settingsRevision;
        const result = await sendRequest(scope.session, channel, args);
        return !ready && result?.ok === true && !result.cancelled
            ? { ...result, settingsIncomplete: true } : result;
    }

    function sendRequest(session, channel, args) {
        const timeoutMs = channel === 'panel:backup-settings-ready' ? 2000 :
            channel === 'panel:open-file' || channel === 'panel:export-file' ? 600000 : 45000;
        return new Promise((resolve, reject) => {
            const id = ++sequence;
            const timeout = window.setTimeout(() => {
                pending.delete(id);
                reject(new Error('Панель не получила ответ'));
            }, timeoutMs);
            pending.set(id, { session, resolve, reject, timeout });
            if (!send({ type: 'request', id, channel, args }, session)) {
                pending.delete(id);
                window.clearTimeout(timeout);
                reject(new Error('Панель не отправила запрос'));
            }
        });
    }

    return {
        ready() {
            webview.addEventListener('message', event => receive(event.data));
            window.scPanelReceive = receive;
            window.addEventListener('pagehide', () => close(false), { once: true });
            send({ type: 'ready' });
        },
        request, close,
        user: () => active?.user || 0,
        profile: () => active?.profile || null,
        playing: () => playing(active?.track),
        launchLanguage: () => active?.launchLanguage,
        allowed: () => !!active,
        proxyRecovery: () => active?.proxyRecovery === true,
        qa: () => active?.qa === true,
        settings: () => active?.settings || scSettingsDefaults,
        subscribeUser(fn) { userListeners.add(fn); return () => userListeners.delete(fn); },
        subscribeTrack(fn) { trackListeners.add(fn); return () => trackListeners.delete(fn); },
        subscribeIncognito(fn) { incognitoListeners.add(fn); return () => incognitoListeners.delete(fn); },
        apply(key, value) {
            if (!active || active.proxyRecovery || !send({ type: 'apply', key, value })) return false;
            active.settingsRevision++;
            active.settings = scCleanSettings({ ...active.settings, [key]: value });
            scPublishSettings(active.settings, key);
            return true;
        },
        action(command, data) {
            return !active?.proxyRecovery && ['navigate', 'reload', 'refreshMarks'].includes(command) &&
                send({ type: 'action', command, data });
        },
    };
}

const scPanelTransport = scCreatePanelTransport(window.chrome?.webview);
const scSettingsProvider = scPanelTransport ? { get: scPanelTransport.settings, set: scPanelTransport.apply } : null;

function scPanelRequest(user, channel, args) {
    return scPanelTransport ? scPanelTransport.request(channel, args) : scRequest(user, channel, args);
}
