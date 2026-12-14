'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');
const { backupPlatformSettings } = require('./activate.cjs');

const desktop = new Set([
    'trackParserEnabled', 'discordIncognito', 'displaySCSmallIcon', 'displayGithubLink', 'displayButtons',
    'statusDisplayType', 'richPresencePreviewEnabled', 'discordLine1', 'discordLine2', 'discordCoverText',
    'discordHiddenArtists', 'discordHiddenGenres', 'webhookTriggerPercentage',
]);
const platform = {
    minimizeToTray: 'minimize_to_tray', navigationControlsEnabled: 'navigation_controls_enabled', adBlocker: 'ad_blocker',
};
const snapshotDirectory = 'BackupSiteSettingsV1';
const snapshotFile = 'site.json';
const restoredSite = 'RestoredSiteSettingsV1.json';
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const unchanged = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function readSettings(path, ordinary) {
    const limit = 64 * 1024;
    const skipped = { values: {}, incomplete: true };
    let before;
    try { before = fs.lstatSync(path, { bigint: true }); }
    catch (error) { return error.code === 'ENOENT' ? { values: {}, incomplete: false } : skipped; }
    try {
        const stable = (info) => info.isFile() && info.nlink === 1n && unchanged(before, info);
        if (before.nlink !== 1n || before.size > BigInt(limit) || !stable(ordinary(path, 'isFile', { bigint: true }))) return skipped;
        const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
        try {
            if (!stable(fs.fstatSync(fd, { bigint: true }))) return skipped;
            const bytes = Buffer.alloc(limit + 1);
            let size = 0;
            while (size < bytes.length) {
                const count = fs.readSync(fd, bytes, size, bytes.length - size, size);
                if (!count) break;
                size += count;
            }
            if (BigInt(size) !== before.size || !stable(fs.fstatSync(fd, { bigint: true })) ||
                !stable(ordinary(path, 'isFile', { bigint: true }))) return skipped;
            const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
            return value && typeof value === 'object' && !Array.isArray(value) ? { values: value, stamp: before, incomplete: false } : skipped;
        } finally { fs.closeSync(fd); }
    } catch { return skipped; }
}

function readSnapshot(storage, ordinary) {
    const path = join(storage, snapshotDirectory);
    const skipped = { values: {}, incomplete: true };
    let before;
    try { before = fs.lstatSync(path, { bigint: true }); }
    catch (error) { return error.code === 'ENOENT' ? { values: {}, incomplete: false } : skipped; }
    try {
        if (!sameFile(before, ordinary(path, 'isDirectory', { bigint: true }))) return skipped;
        const result = readSettings(join(path, snapshotFile), ordinary);
        if (!result.stamp || !sameFile(before, ordinary(path, 'isDirectory', { bigint: true }))) return skipped;
        return { ...result, directory: before };
    } catch { return skipped; }
}

function createBackupSettings(load, ordinary) {
    const { cleanBackupSettings } = load('services/backupPolicy.js');
    const { HOME_BLOCK_KEYS } = load('services/homeBlocks.js');
    const { validateSettingChange } = load('settings/validateSetting.js');
    // Archive appearance and content choices. Endpoints and delivery switches are never imported.
    const site = [
        'siteLanguage', 'reduceMotion', 'fullShuffle', 'quietEdges', 'crossfade', 'crossfadeSeconds',
        'hidePromotions', 'hideEventsNearYou', 'hideArtistUpsells', 'hideHeaderExtras',
        ...HOME_BLOCK_KEYS, 'radarDay', 'radarTime', 'radarZone',
    ];
    const pick = (source, keys) => Object.fromEntries([...keys].flatMap(key =>
        Object.hasOwn(source, key) && validateSettingChange({ key, value: source[key] }) ? [[key, source[key]]] : []));

    const cleanSite = value => value && typeof value === 'object' && !Array.isArray(value) ? pick(value, site) : {};

    function collect(storage, music, liveSite) {
        let incomplete = false;
        const select = (result, keys) => {
            const values = pick(result.values, keys);
            incomplete ||= result.incomplete || [...keys].some(key =>
                Object.hasOwn(result.values, key) && !Object.hasOwn(values, key));
            return values;
        };
        const source = (name, keys) => select(readSettings(join(storage, name), ordinary), keys);
        const siteSettings = { ...source('SiteSettingsV1.json', site), ...source(restoredSite, site),
            ...select(readSnapshot(storage, ordinary), site), ...cleanSite(liveSite) };
        const flags = backupPlatformSettings(storage);
        incomplete ||= flags.incomplete;
        const values = { ...source('desktop-settings.json', desktop), ...siteSettings, ...flags.values };
        // A Friday chosen in a Rust profile is already past the Electron migration.
        if (Object.hasOwn(siteSettings, 'radarDay')) values.radarSaturdayApplied = true;
        if (music) values.myMusic = music;
        return { values: cleanBackupSettings(values), incomplete };
    }

    async function persistSite(storage, values) {
        const parent = ordinary(storage, 'isDirectory', { bigint: true });
        const folder = join(storage, snapshotDirectory);
        const before = readSnapshot(storage, ordinary);
        if (before.incomplete) throw Error('backup-settings-unavailable');
        const stage = before.directory ? null : fs.mkdtempSync(join(storage, '.backup-settings-'));
        const temp = stage ? join(stage, snapshotFile) : join(folder, '.pending-' + randomUUID() + '.tmp');
        let location;
        let own;
        const checked = (path, kind) => ordinary(path, kind, { bigint: true });
        try {
            location = checked(stage ?? folder, 'isDirectory');
            if (before.directory && !sameFile(before.directory, location)) throw Error('backup-settings-changed');
            const file = await fs.promises.open(temp, 'wx');
            let written;
            try {
                own = await file.stat({ bigint: true });
                if (!sameFile(parent, checked(storage, 'isDirectory')) ||
                    !sameFile(location, checked(stage ?? folder, 'isDirectory')) ||
                    own.nlink !== 1n || !sameFile(own, checked(temp, 'isFile'))) throw Error('backup-settings-changed');
                await file.writeFile(JSON.stringify({ ...cleanSite(before.values), ...values }));
                await file.sync();
                written = await file.stat({ bigint: true });
            } finally { await file.close(); }
            const current = readSnapshot(storage, ordinary);
            const staged = checked(temp, 'isFile');
            if (current.incomplete || !sameFile(parent, checked(storage, 'isDirectory')) ||
                !sameFile(location, checked(stage ?? folder, 'isDirectory')) ||
                staged.nlink !== 1n || !unchanged(written, staged) ||
                (stage && fs.readdirSync(stage).length !== 1) ||
                (before.stamp ? !current.stamp || !sameFile(before.directory, current.directory) ||
                    !unchanged(before.stamp, current.stamp) : !!current.stamp)) {
                throw Error('backup-settings-changed');
            }
            // Windows cannot replace an existing directory with a directory rename. Publish the first complete
            // snapshot as a directory; later commits replace only the checked file inside that directory.
            if (stage) fs.renameSync(stage, folder);
            else fs.renameSync(temp, join(folder, snapshotFile));
        } finally {
            try {
                if (own && sameFile(own, checked(temp, 'isFile'))) fs.unlinkSync(temp);
            } catch (error) {
                if (error.code !== 'ENOENT') console.warn('backup-settings-cleanup-failed');
            }
            if (stage && location) {
                try {
                    if (sameFile(location, checked(stage, 'isDirectory'))) fs.rmdirSync(stage);
                } catch (error) {
                    if (error.code !== 'ENOENT') console.warn('backup-settings-cleanup-failed');
                }
            }
        }
    }

    function restore(storage, settings, standalone) {
        ordinary(storage, 'isDirectory');
        const cleaned = cleanBackupSettings(settings);
        const write = (name, data) => {
            if (Object.keys(data).length) fs.writeFileSync(join(storage, name), JSON.stringify(data), { flag: 'wx' });
        };
        write('desktop-settings.json', pick(cleaned, desktop));
        write(restoredSite, pick(cleaned, site));
        const flags = Object.fromEntries(Object.entries(platform).filter(([key]) => Object.hasOwn(cleaned, key))
            .map(([key, target]) => [target, cleaned[key]]));
        // An offline Restore is a folder on disk; Import additionally applies these flags to the new registry entry.
        if (standalone) write('RestoredPlatformSettingsV1.json', flags);
        return flags;
    }

    return { collect, restore, cleanSite, persistSite };
}

module.exports = { createBackupSettings };
