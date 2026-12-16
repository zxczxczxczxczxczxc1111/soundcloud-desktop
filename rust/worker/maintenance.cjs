'use strict';

const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { dirname, join, relative } = require('node:path');
const { createBackup } = require('./backup.cjs');
const { registerAutoBackup } = require('./rotation.cjs');

const backupId = /^backup-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f\d-]{36}$/i;
const allowedEvents = new Set([
    'session.start', 'session.end', 'performance', 'runtime.error', 'runtime.warn',
    'backup.saved', 'backup.failed', 'backup.restored', 'backup.restore-failed', 'radar.built',
    'wave.empty', 'wave.filtered', 'wave.crossfade',
]);
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const fail = (reason) => ({ ok: false, reason });
const backupName = () => 'backup-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID();

function isOrdinary(path, kind) {
    try {
        const info = fs.lstatSync(path);
        return info[kind]() && !info.isSymbolicLink() && same(fs.realpathSync.native(path), path);
    } catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

function folder(parent, name, create) {
    const path = join(parent, name);
    if (create) {
        try {
            fs.mkdirSync(path);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    return isOrdinary(path, 'isDirectory') ? path : null;
}

function createMaintenance({ directory, legacyDirectory, workerPath, library, diagnostics, integrations, qa }) {
    const { BACKUP_REASONS, autoBackupDue } = require(join(legacyDirectory, 'services/backupPolicy.js'));
    const { safeFields } = require(join(legacyDirectory, 'services/diagnosticJournal.js'));
    const { recapImage, recapName, lastWeek } = require(join(legacyDirectory, 'history/recap.js'));
    const tools = createBackup({ storageDirectory: directory, legacyDirectory, workerPath });
    const sanitise = (reason) => BACKUP_REASONS.includes(reason) ? reason : 'io-error';
    const absolute = (id) => {
        if (typeof id !== 'string' || !backupId.test(id)) return null;
        const home = folder(directory, 'Backups', false);
        if (!home) return null;
        const item = folder(home, id, false);
        if (!item) return null;
        const path = join(item, 'music.scbackup');
        return isOrdinary(path, 'isFile') ? path : null;
    };

    let active = null;
    let closed = false;
    let siteSettings = {};
    let durableSiteSettings = siteSettings;
    let settingWrite;
    let retry;
    let retries = 0;

    function flushSiteSettings() {
        if (settingWrite || siteSettings === durableSiteSettings) return settingWrite;
        const writing = siteSettings;
        settingWrite = Promise.resolve().then(() => tools.persistSite(writing)).then(() => {
            durableSiteSettings = writing;
            retries = 0;
        }, () => {
            if (writing === siteSettings) retries++;
        }).finally(() => {
            settingWrite = undefined;
            if (!closed && siteSettings !== durableSiteSettings && retries < 3) {
                retry = setTimeout(() => { retry = undefined; void flushSiteSettings(); }, retries * 200);
                retry.unref();
            } else if (retries >= 3) console.warn('backup-settings-write-failed');
        });
        return settingWrite;
    }

    function recordSiteSettings(input) {
        if (closed || qa) return false;
        const values = tools.cleanSite(input);
        const entries = Object.entries(values);
        if (!entries.length) return false;
        if (entries.some(([key, value]) => siteSettings[key] !== value)) {
            siteSettings = { ...siteSettings, ...values };
            retries = 0;
            clearTimeout(retry);
            retry = undefined;
            void flushSiteSettings();
        }
        return true;
    }

    function serialized(action) {
        if (active || closed) return Promise.resolve(fail('busy'));
        const work = Promise.resolve().then(action);
        active = work;
        return work.catch(() => fail('io-error')).finally(() => { active = null; });
    }

    function save(auto = false, destination) {
        return serialized(async () => {
            const home = folder(directory, 'Backups', true);
            if (!home) return fail('no-access');
            const { music, values, incomplete } = tools.currentSettings(siteSettings);
            if (music.status === 'invalid') return fail('invalid-music-settings');
            const stage = fs.mkdtempSync(join(home, '.pending-'));
            const name = backupName();
            const target = join(home, name);
            const started = Date.now();
            let completed = false;
            try {
                const outcome = await library.request('backupSave', join(stage, 'music.scbackup'), values,
                    { version: '0.16.2', build: 'volna' }, 0);
                if (!outcome.ok) {
                    diagnostics.record('backup.failed', { auto, reason: sanitise(outcome.reason) });
                    return fail(sanitise(outcome.reason));
                }
                fs.renameSync(stage, target);
                completed = true;
                integrations.recordBackupAt(Date.now());
                if (auto) {
                    try {
                        await registerAutoBackup(home, name, outcome.size, backupId);
                    } catch {
                        diagnostics.record('runtime.warn', { errorType: 'Error' });
                        console.warn('backup-rotation-failed');
                    }
                }
                diagnostics.record('backup.saved', { auto, backupMs: Date.now() - started, backupKiB: outcome.size / 1024 });
                const warning = incomplete ? { settingsIncomplete: true } : {};
                if (destination) {
                    const exported = await tools.exportCopy(join(target, 'music.scbackup'), destination);
                    return exported.ok ? { ...exported, ...warning } : exported;
                }
                return { ok: true, path: relative(directory, join(target, 'music.scbackup')), size: outcome.size,
                    accounts: outcome.accounts, plays: outcome.plays, musicPreferences: music.status, ...warning };
            } finally {
                if (!completed && same(dirname(stage), home) && isOrdinary(stage, 'isDirectory'))
                    fs.rmSync(stage, { recursive: true, force: false });
            }
        });
    }

    function exportFile(path) {
        if (qa) return fail('qa-blocked');
        const selected = tools.selectedFile(path, true);
        return selected.ok ? save(false, selected.file) : selected;
    }

    function openFile(path) {
        if (qa) return fail('qa-blocked');
        return serialized(async () => {
            const selected = tools.selectedFile(path);
            if (!selected.ok) return selected;
            const preview = await tools.run('inspect', selected.file);
            if (!preview.ok) return preview;
            const home = folder(directory, 'Backups', true);
            if (!home) return fail('no-access');
            const stage = fs.mkdtempSync(join(home, '.pending-'));
            let completed = false;
            try {
                const copied = await tools.copyVerified(selected.file, join(stage, 'music.scbackup'), preview);
                if (!copied.ok) return copied;
                const id = backupName();
                const target = join(home, id);
                if (fs.existsSync(target)) return fail('file-exists');
                fs.renameSync(stage, target);
                completed = true;
                return { ...preview, id };
            } finally {
                if (!completed && same(dirname(stage), home) && isOrdinary(stage, 'isDirectory'))
                    fs.rmSync(stage, { recursive: true, force: false });
            }
        });
    }

    async function backups(id) {
        if (id !== undefined) {
            const file = absolute(id);
            return file ? tools.run('inspect', file) : fail('not-backup');
        }
        const home = folder(directory, 'Backups', false);
        if (!home) return [];
        return fs.readdirSync(home).filter((name) => backupId.test(name)).sort().reverse().slice(0, 100).flatMap((name) => {
            const file = absolute(name);
            if (!file) return [];
            const stats = fs.statSync(file);
            return [{ id: name, created: stats.mtimeMs, size: stats.size }];
        });
    }

    function restore(id, hash, confirmed) {
        const file = absolute(id);
        if (!file) return fail('not-backup');
        return serialized(async () => {
            const started = Date.now();
            const result = await tools.run('restore', file, hash, confirmed);
            if (result.ok) diagnostics.record('backup.restored', { backupMs: Date.now() - started });
            else diagnostics.record('backup.restore-failed', { reason: sanitise(result.reason) });
            return result;
        });
    }

    function report(user) {
        const home = folder(directory, 'diagnostics', false);
        diagnostics.flush();
        const events = ['previous-1.log', 'current.log'].flatMap((name) => {
            if (!home) return [];
            const file = join(home, name);
            if (!isOrdinary(file, 'isFile') || fs.statSync(file).size > 3 * 1024 * 1024) return [];
            return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-80).flatMap((line) => {
                try {
                    const row = JSON.parse(line);
                    if (!allowedEvents.has(row?.event)) return [];
                    const time = typeof row.time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.time)
                        ? row.time : '';
                    return [{ event: row.event, time, ...safeFields(row) }];
                } catch {
                    return [];
                }
            });
        }).slice(-100);
        return { events, summary: { uptimeSeconds: Math.floor(process.uptime()), node: process.versions.node,
            droppedEvents: diagnostics.droppedEvents, ...integrations.playbackStatus(user),
            lastBackupAt: integrations.setting('backupLastAt'), qa } };
    }

    function saveRecap(image, year, week) {
        const bytes = recapImage(image);
        // Проверяем заголовок IHDR и ограничиваем число пикселей даже у маленького файла.
        if (!bytes || bytes.length < 33 || bytes.toString('ascii', 12, 16) !== 'IHDR') return { ok: false };
        const width = bytes.readUInt32BE(16);
        const height = bytes.readUInt32BE(20);
        if (!width || !height || width * height > 32_000_000) return { ok: false };
        const home = folder(directory, 'Recaps', true);
        if (!home) return { ok: false };
        const name = recapName(year, week, new Date()).replace(/\.png$/, '-' + randomUUID() + '.png');
        const file = join(home, name);
        fs.writeFileSync(file, bytes, { flag: 'wx' });
        return { ok: true, path: relative(directory, file) };
    }

    const seenPath = (user) => join(directory, 'recap-seen-' + user + '.json');
    function seenRecap(user, year, week) {
        if (!Number.isInteger(year) || year < 2020 || year > 2100 || !Number.isInteger(week) || week < 1 || week > 53) return false;
        const file = seenPath(user);
        const temp = file + '.tmp';
        fs.writeFileSync(temp, JSON.stringify(year + '-' + String(week).padStart(2, '0')), 'utf8');
        fs.renameSync(temp, file);
        return true;
    }
    async function recapPending(user) {
        const { from, to, id } = lastWeek(new Date());
        const file = seenPath(user);
        try {
            if (isOrdinary(file, 'isFile') && fs.statSync(file).size < 100
                && JSON.parse(fs.readFileSync(file, 'utf8')) === id) return false;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
        }
        const overview = await library.request('overview', user, from, to);
        return (overview?.counted ?? 0) > 0;
    }

    const tick = () => {
        if (!qa && autoBackupDue(integrations.setting('backupAutoEnabled'), directory,
            integrations.setting('backupLastAt'), Date.now())) return save(true);
        return undefined;
    };
    function recordPerformance(args) {
        if (closed || !Array.isArray(args) || args.length !== 1) return;
        const [sample] = args;
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) return;
        const { cpuPercent, privateMiB, processes, windowVisible, windowMinimized, partial } = sample;
        const valid = [
            [cpuPercent, (value) => Number.isFinite(value) && value >= 0 && value <= 100],
            [privateMiB, (value) => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER],
            [processes, (value) => Number.isSafeInteger(value) && value >= 1],
            [windowVisible, (value) => typeof value === 'boolean'],
            [windowMinimized, (value) => typeof value === 'boolean'],
        ];
        if (typeof partial !== 'boolean'
            || !valid.every(([value, check]) => (partial && value === undefined) || check(value))) return;
        diagnostics.record('performance', { ...integrations.playbackStatus(),
            uptimeSeconds: Math.floor(process.uptime()), workerWorkingSetMiB: process.memoryUsage.rss() / 1024 ** 2,
            cpuPercent, privateMiB, processes, windowVisible, windowMinimized, partial });
    }

    const timer = setInterval(() => { void tick(); }, 60000);
    timer.unref();
    return {
        save, exportFile, openFile, backups, restore, report, saveRecap, seenRecap, recapPending, tick, recordSiteSettings,
        recordPerformance,
        async close() {
            closed = true;
            clearInterval(timer);
            clearTimeout(retry);
            await active?.catch(() => undefined);
            await settingWrite;
            await flushSiteSettings();
        },
    };
}

module.exports = { createMaintenance };
