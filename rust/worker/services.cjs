'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { createIntegrations } = require('./integrations.cjs');
const { createMaintenance } = require('./maintenance.cjs');
const { pageSettings, musicOwners } = require('./page-import.cjs');

const day = 86_400_000;
const historyBatch = 200;
const historyAnswerMs = 120_000;
const isUser = (value) => Number.isSafeInteger(value) && value > 0;
const isBound = (value) => Number.isFinite(value) && value >= Date.UTC(2020, 0, 1) && value <= Date.now() + 2 * day;
const waveReports = new Set(['soundcloud:wave-empty', 'soundcloud:wave-filtered', 'soundcloud:wave-crossfade']);
const history = new Map([
    ['history:init', 0], ['history:overview', 2], ['history:wave', 2], ['history:day', 2],
    ['history:search', 1], ['history:taste', 0], ['history:taste-remove', 3],
    ['history:recap-save', 3], ['history:recap-seen', 2],
    ['history:missing', 0], ['history:resolve', 2],
]);
const site = new Map([
    ['soundcloud:library:loadSession', 1], ['soundcloud:library:saveSession', 2],
    ['soundcloud:library:loadCatalog', 1], ['soundcloud:library:saveCatalog', 2],
    ['soundcloud:library:listMixes', 1], ['soundcloud:library:saveMix', 3], ['soundcloud:library:removeMix', 2],
    ['soundcloud:recommend:recordUploads', 2], ['soundcloud:recommend:uploads', 2],
    ['soundcloud:recommend:recordingLinks', 1], ['soundcloud:recommend:setRecordingLink', 4],
    ['soundcloud:recommend:syncStart', 3], ['soundcloud:recommend:syncPage', 5],
    ['soundcloud:recommend:syncFinish', 5], ['soundcloud:recommend:syncState', 1],
    ['soundcloud:recommend:libraryMembers', 2], ['soundcloud:recommend:radarPlan', 1],
    ['soundcloud:recommend:catalogChecked', 6], ['soundcloud:recommend:artistResolved', 6],
    ['soundcloud:radar:view', [1, 3]], ['soundcloud:radar:found', [2, 3]],
    ['soundcloud:radar:rebuild', [1, 2]], ['soundcloud:radar:state', [0, 1]], ['soundcloud:radar:channels', 1],
    ['soundcloud:radar:status', 3], ['soundcloud:radar:task', 4], ['soundcloud:radar:build', [4, 5]],
    ['soundcloud:wave-journal:load', 1], ['soundcloud:wave-journal:add', 2],
    ['soundcloud:wave-signals:add', 2], ['soundcloud:wave-exclusions:load', 1], ['soundcloud:wave-exclusions:set', 4],
    ['soundcloud:wave-taste', 1], ['soundcloud:wave-shelf:load', 1], ['soundcloud:wave-shelf:save', 2],
    ['soundcloud:wave-import:load', 1],
    ['soundcloud:wave-library:load', 0], ['soundcloud:wave-library:save', 1],
    ['soundcloud:wave-library:heard', 1], ['soundcloud:wave-library:recent', 1],
    ...Array.from(waveReports, (channel) => [channel, 2]),
]);
const scoped = new Set([
    'soundcloud:wave-library:load', 'soundcloud:wave-library:save', 'soundcloud:radar:state',
]);
const listening = new Set([
    'soundcloud:wave-library:heard', 'soundcloud:wave-library:recent', 'soundcloud:wave-shelf:load',
]);
const desktop = new Map([
    ['desktop:get', [0, 0]], ['desktop:set', [2, 2]], ['desktop:presence', [0, 0]],
    ['desktop:playback', [2, 2]], ['desktop:idle', [2, 2]], ['desktop:incognito', [0, 0]],
    ['desktop:updates', [1, 2]],
    ['desktop:diagnostics', [0, 0]], ['desktop:backup', [0, 0]],
    ['desktop:backup-site-settings', [1, 1]],
    ['desktop:backups', [0, 1]], ['desktop:restore', [3, 3]],
    ['desktop:export-file', [1, 1]], ['desktop:open-file', [1, 1]],
]);

function createServices({ directory, legacyDirectory, workerPath, qa = process.env.SC_DESKTOP_QA === '1',
    integrationOptions, captureDiagnostics = false, maintenanceFactory = createMaintenance }) {
    if (!isAbsolute(directory) || !isAbsolute(legacyDirectory)) throw new Error('invalid-path');
    const load = (name) => require(join(legacyDirectory, name));
    const { LibraryService } = load('services/libraryService.js');
    const { WaveJournal } = load('services/waveJournal.js');
    const { WaveSignals } = load('services/waveSignals.js');
    const { WaveShelf } = load('services/waveShelf.js');
    const { WaveExclusions } = load('services/waveExclusions.js');
    const { cleanPlaybackProgress, cleanPlaybackSnapshot } = load('services/playbackStore.js');
    const { DiagnosticJournal } = load('services/diagnosticJournal.js');
    const { cleanSchedule, radarPeriod, systemTimeZone, isTimeZone } = load('services/radarSchedule.js');
    const { validateSettingChange } = load('settings/validateSetting.js');
    const { registerLibraryIpc } = load('ipc/libraryIpc.js');
    const { registerRadarIpc } = load('ipc/radarIpc.js');
    const { registerWaveIpc } = load('ipc/waveIpc.js');

    const waveDirectory = join(directory, 'wave');
    mkdirSync(waveDirectory, { recursive: true });
    const journal = new WaveJournal(waveDirectory);
    const exclusions = new WaveExclusions(waveDirectory);
    const shelf = new WaveShelf(waveDirectory);
    const diagnostics = new DiagnosticJournal(join(directory, 'diagnostics'), {});
    if (captureDiagnostics) diagnostics.captureConsole();
    const integrations = createIntegrations({ ...integrationOptions, directory, load, qa, diagnostics });
    const signals = new WaveSignals(waveDirectory, 3000, integrations.away, integrations.currentIdle);
    const library = new LibraryService(waveDirectory, () => {
        signals.writeSettled();
        journal.flush();
    }, workerPath ?? join(legacyDirectory, 'services/libraryWorker.js'));
    const updatesPath = join(__dirname, 'updates.cjs');
    const updates = existsSync(updatesPath) ? require(updatesPath).createUpdates({ directory, legacyDirectory, qa }) : null;
    const maintenance = maintenanceFactory({ directory, legacyDirectory, workerPath, library, diagnostics, integrations, qa });

    const scope = new AsyncLocalStorage();
    const settingFile = () => join(waveDirectory, 'my-music-' + scope.getStore().user + '.json');
    const userMusic = (value) => {
        const user = scope.getStore().user;
        const sources = value.pick[user];
        return { mode: value.mode, pick: sources ? { [user]: sources } : {} };
    };
    const zone = systemTimeZone();
    const store = {
        get(key) {
            const schedule = scope.getStore().schedule;
            if (key === 'radarDay') return schedule?.day;
            if (key === 'radarTime') return schedule?.time;
            if (key === 'radarZone') return schedule?.zone ?? zone;
            if (key !== 'myMusic') return undefined;
            try {
                const value = JSON.parse(readFileSync(settingFile(), 'utf8'));
                return validateSettingChange({ key, value }) ? userMusic(value) : null;
            } catch (error) {
                if (error.code === 'ENOENT') return null;
                throw error;
            }
        },
    };
    function saveSetting({ key, value }) {
        if (key !== 'myMusic' || !validateSettingChange({ key, value })) throw new Error('invalid-setting');
        const file = settingFile();
        const tmp = file + '.tmp';
        writeFileSync(tmp, JSON.stringify(userMusic(value)), 'utf8');
        renameSync(tmp, file);
    }

    const handlers = new Map();
    const bind = (channel, handler) => {
        if (site.has(channel)) handlers.set(channel, handler);
    };
    // Определяем прежнего владельца до первой записи данных текущего входа.
    let localOwner;
    try {
        const owners = musicOwners(directory);
        if (owners.length === 1) localOwner = owners[0];
    } catch { console.warn('wave-local-owner-unavailable'); }
    bind('soundcloud:wave-import:load', (_event, user) => pageSettings(directory, user, localOwner));
    const registry = {
        handle: bind,
        on: bind,
        removeHandler: (channel) => handlers.delete(channel),
        removeAllListeners: (channel) => handlers.delete(channel),
    };
    // События создаёт только диспетчер после проверки конверта и номера пользователя.
    const trustedSite = (event) => event === scope.getStore();
    registerLibraryIpc(registry, { trustedSite, library });
    const loadSession = handlers.get('soundcloud:library:loadSession');
    const saveSession = handlers.get('soundcloud:library:saveSession');
    const sessionIds = new Map();
    const snapshotIds = new Map();
    function rememberSession(user, snapshot) {
        sessionIds.delete(user);
        if (!snapshot) return;
        // Для частых обновлений позиции нужны только id, а не весь снимок.
        sessionIds.set(user, snapshot.items.map((item) => item.track.id));
        if (sessionIds.size > 8) sessionIds.delete(sessionIds.keys().next().value);
    }

    bind('soundcloud:library:loadSession', async (event, user) => {
        const snapshot = await loadSession(event, user);
        rememberSession(user, snapshot);
        return snapshot;
    });
    bind('soundcloud:library:saveSession', async (event, user, value) => {
        const snapshotId = value?.snapshotId;
        if (snapshotId !== undefined && !isUser(snapshotId)) return false;
        const expected = snapshotIds.get(user);
        const progress = cleanPlaybackProgress(value);
        if (progress) {
            if (snapshotId !== expected) return false;
            if (!sessionIds.has(user)) rememberSession(user, await loadSession(event, user));
            const ids = sessionIds.get(user);
            if (!ids || ids.length !== progress.count || ids[progress.index] !== progress.current) return false;
            return saveSession(event, user, value);
        }
        if (expected !== undefined && snapshotId === undefined) return false;
        const snapshot = cleanPlaybackSnapshot(value);
        if (!snapshot) return false;
        const saved = await saveSession(event, user, value);
        if (saved) {
            rememberSession(user, snapshot);
            if (snapshotId !== undefined) snapshotIds.set(user, snapshotId);
        }
        return saved;
    });
    registerWaveIpc(registry, {
        trustedSite, trustedLocal: () => false, store, diagnostics,
        journal: () => journal, signals: () => signals, exclusions, library, shelf,
        settingsView: () => undefined, applySettingChange: saveSetting,
    });
    registerRadarIpc(registry, { trustedSite, store, library, diagnostics, scheduler: () => null });

    // Перенесённый на страницу планировщик просит только три операции.
    // Дату, зону и настройки фильтруем до вызова существующего worker.
    const validPeriod = (period, at) => typeof period === 'string'
        && /^\d{4}-\d{2}-\d{2}$/.test(period) && isBound(at);
    bind('soundcloud:radar:status', (_event, user, period, at) => {
        if (!validPeriod(period, at)) throw new Error('invalid-period');
        return library.request('radarStatus', user, period, at);
    });
    bind('soundcloud:radar:task', (_event, user, period, at, taskZone) => {
        if (!validPeriod(period, at) || !isTimeZone(taskZone)) throw new Error('invalid-period');
        return library.request('radarTask', user, period, at, taskZone);
    });
    bind('soundcloud:radar:build', (_event, user, period, at, force, manual = false) => {
        if (!validPeriod(period, at) || typeof force !== 'boolean' || manual !== false) throw new Error('invalid-period');
        return library.request('radarBuild', user, period, at, force, false);
    });
    bind('soundcloud:radar:state', async ({ user }) => {
        const period = radarPeriod(Date.now(), cleanSchedule(store.get('radarDay'), store.get('radarTime'), store.get('radarZone')));
        const status = await library.request('radarStatus', user, period.key, period.at);
        const phase = status.published ? 'published' : status.started ? 'collecting' : 'idle';
        return { phase, period: period.key, error: '', updated: status.started };
    });

    function checkedSchedule(value) {
        if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return null;
        const { day, time, zone } = value;
        if (!validateSettingChange({ key: 'radarDay', value: day })
            || !validateSettingChange({ key: 'radarTime', value: time })
            || !validateSettingChange({ key: 'radarZone', value: zone })) return null;
        return { day, time, zone };
    }

    const historyPending = new Map();
    async function missingHistory(user) {
        await library.request('sync', user);
        const ids = await library.request('missing', user, historyBatch);
        historyPending.delete(user);
        if (ids.length) {
            historyPending.set(user, { ids: new Set(ids), expires: Date.now() + historyAnswerMs });
            if (historyPending.size > 32) historyPending.delete(historyPending.keys().next().value);
        }
        return ids;
    }

    async function resolveHistory(user, asked, tracks) {
        if (!Array.isArray(asked) || !Array.isArray(tracks) || !asked.length
            || asked.length > historyBatch || tracks.length > historyBatch || new Set(asked).size !== asked.length) return false;
        const pending = historyPending.get(user);
        if (!pending || pending.expires <= Date.now() || !asked.every((id) => pending.ids.has(id))) return false;
        for (const id of asked) pending.ids.delete(id);
        try {
            return (await library.request('resolve', user, asked, tracks)) > 0;
        } catch (error) {
            if (historyPending.get(user) === pending) for (const id of asked) pending.ids.add(id);
            throw error;
        }
    }

    const historyHandlers = new Map([
        ['history:init', async (user) => {
            await library.request('sync', user);
            const recapPending = await maintenance.recapPending(user);
            return { language: 'ru', signedIn: true, reduceMotion: false, playing: integrations.playingId(user), recap: false, recapPending };
        }],
        ['history:overview', async (user, from, to) => {
            if ((from !== null && !isBound(from)) || !isBound(to)) return null;
            await library.request('sync', user);
            return library.request('overview', user, from, to);
        }],
        ['history:wave', async (user, from, to) => {
            if ((from !== null && !isBound(from)) || !isBound(to)) return null;
            await library.request('sync', user);
            return library.request('waveQuality', user, from, to);
        }],
        ['history:day', async (user, from, to) => {
            if (!isBound(from) || !isBound(to) || to <= from) return null;
            await library.request('sync', user);
            return { rows: await library.request('day', user, from, to), ...await library.request('neighbors', user, from, to) };
        }],
        ['history:search', async (user, query) => {
            await library.request('sync', user);
            return library.request('search', user, query);
        }],
        ['history:taste', (user) => library.request('view', user)],
        ['history:taste-remove', async (user, kind, key, removed) =>
            await library.request('setRemoved', user, kind, key, removed) ? library.request('view', user) : null],
        ['history:recap-save', (_user, image, year, week) => maintenance.saveRecap(image, year, week)],
        ['history:recap-seen', (user, year, week) => maintenance.seenRecap(user, year, week)],
        ['history:missing', missingHistory],
        ['history:resolve', resolveHistory],
    ]);
    function desktopRequest(user, channel, args) {
        switch (channel) {
            case 'desktop:get': return integrations.settings();
            case 'desktop:set': return integrations.set(...args);
            case 'desktop:presence': return integrations.preview(user);
            case 'desktop:playback': return integrations.playback(user, ...args);
            case 'desktop:idle': return integrations.idleSample(...args);
            case 'desktop:incognito': return integrations.set('discordIncognito', !integrations.setting('discordIncognito'));
            case 'desktop:diagnostics': return maintenance.report(user);
            case 'desktop:backup-site-settings': return maintenance.recordSiteSettings(args[0]);
            case 'desktop:backup': return maintenance.save();
            case 'desktop:export-file': return maintenance.exportFile(args[0]);
            case 'desktop:open-file': return maintenance.openFile(args[0]);
            case 'desktop:backups': return maintenance.backups(...args);
            case 'desktop:restore': return maintenance.restore(...args);
            case 'desktop:updates':
                if (!['get', 'check', 'enable', 'disable'].includes(args[0])
                    || (args.length === 2 && !['ru', 'en'].includes(args[1]))) throw new Error('invalid-update-request');
                return updates?.run(...args) ?? null;
        }
    }

    let closed = false;
    async function dispatch(message) {
        const id = Number.isSafeInteger(message?.id) ? message.id : 0;
        const fail = (error) => ({ id, ok: false, error });
        if (closed) return fail('closed');
        if (!message || typeof message !== 'object' || Array.isArray(message)
            || !Number.isSafeInteger(message.id) || typeof message.channel !== 'string') return fail('invalid-message');
        const { user, channel, args } = message;
        const desktopArity = desktop.get(channel);
        const local = historyHandlers.get(channel);
        const handler = handlers.get(channel);
        if ((local || desktopArity) && message.trusted !== true) return fail('forbidden-channel');
        if (!isUser(user) && !(desktopArity && user === 0)) return fail('invalid-user');
        if (desktopArity) {
            const [min, max] = desktopArity;
            if (!Array.isArray(args) || args.length < min || args.length > max) return fail('invalid-args');
            if (qa && (channel === 'desktop:export-file' || channel === 'desktop:open-file')) return fail('qa-blocked');
            if (channel === 'desktop:backup-site-settings') {
                if (qa) return fail('qa-blocked');
                if (user !== 0) return fail('invalid-user');
            }
            try {
                const value = await desktopRequest(user, channel, args);
                if (channel === 'desktop:set' && value === null) return fail('invalid-args');
                return { id, ok: true, value: value ?? null };
            } catch {
                return fail('request-failed');
            }
        }
        if (!local && !handler) return fail('forbidden-channel');
        const length = local ? history.get(channel) : site.get(channel);
        const [min, max] = Array.isArray(length) ? length : [length, length];
        if (!Array.isArray(args) || args.length < min || args.length > max) return fail('invalid-args');
        if (!local && !scoped.has(channel) && args[0] !== user) return fail('invalid-user');
        const event = { user };
        let scheduleIndex = -1;
        if (channel === 'soundcloud:radar:rebuild') scheduleIndex = 1;
        if (channel === 'soundcloud:radar:state') scheduleIndex = 0;
        if (scheduleIndex >= 0 && args.length > scheduleIndex) {
            event.schedule = checkedSchedule(args[scheduleIndex]);
            if (!event.schedule) return fail('invalid-args');
        }
        try {
            const value = await scope.run(event, async () => {
                if (local) return local(user, ...args);
                if (listening.has(channel)) await library.request('sync', user);
                return waveReports.has(channel) ? handler(event, args[1]) : handler(event, ...args);
            });
            return { id, ok: true, value: value ?? null };
        } catch {
            return fail('request-failed');
        }
    }

    let closing;
    function close() {
        if (closing) return closing;
        closed = true;
        sessionIds.clear();
        snapshotIds.clear();
        historyPending.clear();
        closing = (async () => {
            // Хост разрешает установку только после успешного выхода worker.
            // Ошибка одного сервиса не отменяет закрытие остальных и не теряется.
            const results = await Promise.allSettled([
                async () => signals.flush(), async () => journal.flush(),
                async () => maintenance.close(), async () => integrations.close(),
                async () => updates?.close(),
            ].map(stop => stop()));
            results.push(...await Promise.allSettled([
                Promise.resolve().then(() => diagnostics.close()),
                Promise.resolve().then(() => library.close()),
            ]));
            const failed = results.find(result => result.status === 'rejected');
            if (failed) throw failed.reason;
        })();
        return closing;
    }
    return { dispatch, close, recordPerformance: maintenance.recordPerformance };
}

module.exports = { createServices };
