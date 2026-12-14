'use strict';

const { readFileSync, renameSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const defaults = Object.freeze({
    discordRichPresence: false, discordIncognito: false,
    displaySCSmallIcon: false, displayGithubLink: true, displayButtons: false,
    statusDisplayType: 1, trackParserEnabled: true, richPresencePreviewEnabled: false,
    discordLine1: '{track}', discordLine2: '{artist}', discordCoverText: '',
    discordHiddenArtists: '', discordHiddenGenres: '',
    webhookEnabled: false, webhookTriggerPercentage: 50,
    backupAutoEnabled: false, backupLastAt: 0,
});
const clockMs = (value) => {
    const units = value.replace(/^-/, '').split(':').map(Number);
    if (units.some((unit) => !Number.isFinite(unit) || unit < 0)) return 0;
    return units.reduce((sum, unit) => sum * 60 + unit, 0) * (value.startsWith('-') ? -1000 : 1000);
};

function publicUrl(value, type) {
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash) return '';
        if (type === 'image') {
            return /(^|\.)sndcdn\.com$/.test(url.hostname) && /^\/[a-z\d_./-]+$/i.test(url.pathname) ? url.href : '';
        }
        if (url.hostname !== 'soundcloud.com') return '';
        const path = type === 'artist' ? /^\/[a-z\d_-]+\/?$/i : /^\/[a-z\d_-]+\/[a-z\d_-]+\/?$/i;
        return path.test(url.pathname) ? url.origin + url.pathname.replace(/\/$/, '') : '';
    } catch {
        return '';
    }
}

function webhookAddress(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    if (!value) return '';
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' || url.username || url.password || url.hash
            || !/^[a-z\d-]+(?:\.[a-z\d-]+)+$/i.test(url.hostname)
            || /^\d+(?:\.\d+){3}$/.test(url.hostname)
            || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/.test(url.hostname)) return null;
        return url.href;
    } catch {
        return null;
    }
}

function createWebhook({ setting, normalizeTrackInfo, fetcher, now, diagnostics }) {
    let active = null;
    let timer;
    const pending = new Set();
    function clear() {
        clearTimeout(timer);
        timer = undefined;
        active = null;
        for (const controller of pending) controller.abort();
        pending.clear();
    }
    const available = () => setting('webhookEnabled') && !setting('discordIncognito') && setting('webhookUrl');
    const threshold = (item) => item.duration * setting('webhookTriggerPercentage') / 100;
    function settle(item) {
        if (item?.since == null) return;
        item.played += Math.max(0, now() - item.since);
        item.since = now();
    }
    async function send(item) {
        const url = available();
        if (!url || item.attempted) return;
        item.attempted = true;
        const controller = new AbortController();
        pending.add(controller);
        const timeout = setTimeout(() => controller.abort(), 10000);
        timeout.unref?.();
        try {
            const names = normalizeTrackInfo(item.track.title, item.track.author, setting('trackParserEnabled'));
            const result = await fetcher(url, {
                method: 'POST', signal: controller.signal, redirect: 'error',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ timestamp: new Date(now()).toISOString(), artist: names.artist, track: names.track,
                    duration: item.duration / 1000, originUrl: item.track.url, trackArt: item.track.artwork }),
            });
            if (!result.ok) {
                diagnostics?.record('runtime.warn', { component: 'webhookService', errorCode: result.status });
                console.warn('webhook-rejected');
            }
        } catch {
            if (!controller.signal.aborted) {
                diagnostics?.record('runtime.error', { component: 'webhookService', errorType: 'Error' });
                console.warn('webhook-failed');
            }
        } finally {
            clearTimeout(timeout);
            pending.delete(controller);
        }
    }
    function update(track) {
        if (!available() || !track) {
            clear();
            return;
        }
        clearTimeout(timer);
        settle(active);
        const observedAt = now();
        const elapsed = Math.max(0, clockMs(track.elapsed));
        const rawDuration = clockMs(track.duration);
        const duration = rawDuration < 0 ? elapsed - rawDuration : rawDuration;
        // Сайт передаёт состояние раз в секунду, без отдельной причины loop.
        // Принимаем за новый круг только быстрый переход от конца к началу.
        const edge = Math.min(3000, duration / 10);
        const gap = observedAt - (active?.observedAt ?? observedAt);
        const loop = active && active.track.isPlaying && track.isPlaying && duration >= 5000
            && Math.abs(active.duration - duration) <= 1000 && active.elapsed >= duration - edge
            && elapsed <= edge && gap >= 0 && gap <= 4000;
        if (!active || active.track.url !== track.url || loop) {
            if (active && active.duration > 0 && active.played >= threshold(active)) void send(active);
            active = { track, duration, played: 0, since: null, attempted: false };
        }
        active.duration = duration;
        active.track = track;
        active.elapsed = elapsed;
        active.observedAt = observedAt;
        active.since = track.isPlaying ? observedAt : null;
        if (duration > 0 && !active.attempted && active.since !== null) {
            const item = active;
            timer = setTimeout(() => {
                if (active !== item) return;
                settle(item);
                void send(item);
            }, Math.max(0, threshold(item) - item.played));
            timer.unref?.();
        }
    }
    return { update, clear };
}

function createIntegrations({ directory, load, qa, fetcher = globalThis.fetch, now = Date.now, presenceFactory, diagnostics }) {
    const { validateSettingChange } = load('settings/validateSetting.js');
    const { validateTrackInfo, validateTrackMeta } = load('validation.js');
    const { AwayTracker } = load('services/awayTracker.js');
    const { normalizeTrackInfo } = load('utils/trackParser.js');
    const file = join(directory, 'desktop-settings.json');
    let values = { ...defaults };
    let webhookUrl = '';
    try {
        const stored = JSON.parse(readFileSync(file, 'utf8'));
        for (const key of Object.keys(defaults)) {
            if (key !== 'webhookEnabled' && valid(key, stored?.[key])) values[key] = stored[key];
        }
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn('desktop-settings-unavailable');
    }
    function valid(key, value) {
        if (key === 'backupAutoEnabled') return typeof value === 'boolean';
        if (key === 'backupLastAt') return Number.isSafeInteger(value) && value >= 0;
        return Object.hasOwn(defaults, key) && validateSettingChange({ key, value });
    }
    function setting(key, fallback) {
        if (key === 'webhookUrl') return qa ? '' : webhookUrl;
        if (key === 'discordRichPresence' && qa) return false;
        if (key === 'webhookEnabled') return !qa && !!webhookUrl && values.webhookEnabled;
        return values[key] ?? fallback;
    }
    function settings() {
        return { ...values, discordRichPresence: setting('discordRichPresence'),
            webhookEnabled: setting('webhookEnabled'), hasWebhookUrl: !!webhookUrl };
    }

    let idle = NaN;
    let sampledAt = 0;
    const currentIdle = () => now() - sampledAt > 120000 ? NaN : idle;
    const away = new AwayTracker(() => currentIdle() / 1000, now);
    function idleSample(idleMs, locked) {
        if (!Number.isSafeInteger(idleMs) || idleMs < 0 || idleMs > 30 * 86400000 || typeof locked !== 'boolean') return false;
        idle = idleMs;
        sampledAt = now();
        if (locked) away.lock();
        else away.unlock();
        away.poll();
        return true;
    }

    let track = null;
    let meta = null;
    let account = null;
    let presence;
    let presenceUrl = '';
    function rpc() {
        if (presence) return presence;
        const store = { get: setting };
        const translate = (key) => key === 'githubBadge' ? 'GitHub' : 'Слушать в SoundCloud';
        if (presenceFactory) presence = presenceFactory(store, { translate });
        else {
            const { PresenceService } = load('services/presenceService.js');
            presence = new PresenceService(store, { translate });
        }
        return presence;
    }
    const webhook = createWebhook({ setting, normalizeTrackInfo, fetcher, now, diagnostics });

    function discardPresence() {
        const old = presence;
        presence = null;
        presenceUrl = '';
        void old?.dispose();
    }

    function updateDiscord() {
        if (!track || !setting('discordRichPresence') || setting('discordIncognito')) {
            discardPresence();
            return;
        }
        if (setting('discordHiddenGenres') && !meta) {
            presence?.clearActivity();
            presenceUrl = '';
            return;
        }
        const client = rpc();
        if (presenceUrl !== track.url) {
            client.clearActivity();
            presenceUrl = track.url;
        }
        if (meta) client.updateMeta(meta);
        void client.updatePresence(track);
    }

    function playback(user, input, details) {
        if (user !== account) {
            account = user;
            webhook.clear();
            discardPresence();
        }
        const cleaned = validateTrackInfo(input);
        const url = cleaned ? publicUrl(cleaned.url, 'track') : '';
        track = url && cleaned.title && cleaned.author ? { ...cleaned, url,
            artwork: publicUrl(cleaned.artwork, 'image'), artistUrl: publicUrl(cleaned.artistUrl, 'artist') } : null;
        const parsed = validateTrackMeta(details);
        meta = track && parsed && publicUrl(parsed.url, 'track') === track.url ? {
            ...parsed, url: track.url, artwork: publicUrl(parsed.artwork, 'image'), avatar: publicUrl(parsed.avatar, 'image'),
        } : null;
        updateDiscord();
        webhook.update(track);
    }

    function saveValue(key, value) {
        const next = { ...values, [key]: value };
        const { webhookEnabled, ...persistent } = next;
        const temp = file + '.tmp';
        writeFileSync(temp, JSON.stringify(persistent), 'utf8');
        renameSync(temp, file);
        values = { ...persistent, webhookEnabled };
    }
    function set(key, value) {
        if (key === 'webhookUrl') {
            const url = webhookAddress(value);
            if (url === null || qa) return null;
            webhookUrl = url;
            values.webhookEnabled = false;
            webhook.clear();
            return settings();
        }
        if (key === 'backupLastAt' || !valid(key, value)) return null;
        if (qa && value === true && ['discordRichPresence', 'webhookEnabled'].includes(key)) return null;
        if (key === 'webhookEnabled' && value === true && !webhookUrl) return null;
        saveValue(key, value);
        if (key === 'displaySCSmallIcon' || key === 'displayButtons')
            presence?.updateDisplaySettings(values.displaySCSmallIcon, values.displayButtons);
        else if (key === 'statusDisplayType') presence?.setStatusDisplayType(value);
        updateDiscord();
        if (['webhookEnabled', 'webhookTriggerPercentage', 'discordIncognito'].includes(key)) webhook.update(track);
        return settings();
    }

    return {
        setting, settings, set, playback, idleSample, currentIdle,
        away: (from, to) => away.away(from, to),
        playingId: (user) => user === account ? meta?.id ?? 0 : 0,
        playbackStatus(user = account) {
            const current = user === account ? track : null;
            return { hasTrack: !!current, playing: current?.isPlaying === true };
        },
        preview(user) {
            const hidden = setting('discordRichPresence') ? (setting('discordIncognito') ? 'incognito' : 'idle') : 'off';
            if (user !== account) return { track: null, card: null, hidden };
            return { track, ...(presence?.preview() ?? { card: null, hidden }) };
        },
        recordBackupAt(at) { if (valid('backupLastAt', at)) saveValue('backupLastAt', at); },
        async close() { webhook.clear(); await presence?.dispose(); presence = null; webhookUrl = ''; track = null; },
    };
}

module.exports = { createIntegrations };
