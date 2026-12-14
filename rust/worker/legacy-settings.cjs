'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { basename, isAbsolute, join, parse, relative, sep } = require('node:path');

const maxBytes = 1024 * 1024;
const platformKeys = {
    minimizeToTray: 'minimize_to_tray',
    navigationControlsEnabled: 'navigation_controls_enabled',
    adBlocker: 'ad_blocker',
};
const platformDefaults = {
    minimize_to_tray: false, navigation_controls_enabled: true, ad_blocker: true,
};
const desktopKeys = [
    'trackParserEnabled', 'discordRichPresence', 'discordIncognito', 'displaySCSmallIcon', 'displayGithubLink', 'displayButtons',
    'statusDisplayType', 'richPresencePreviewEnabled', 'discordLine1', 'discordLine2', 'discordCoverText',
    'discordHiddenArtists', 'discordHiddenGenres', 'webhookTriggerPercentage',
];
const siteKeys = [
    'siteLanguage', 'reduceMotion', 'fullShuffle', 'quietEdges', 'crossfade', 'crossfadeSeconds',
    'hidePromotions', 'hideEventsNearYou', 'hideArtistUpsells', 'hideHeaderExtras',
    'homeWave', 'homeMore', 'homeRecent', 'homeMixed', 'homeStations', 'homeTrending', 'homeMade', 'homeCurated',
    'homeAlbums', 'homeLiked', 'homeBuzzing', 'homeVoiceNotes', 'homeNewMusic', 'homeOther', 'homeNewTracks',
    'homeFollow', 'homeLikes', 'homeHistory', 'homeMobile', 'radarDay', 'radarTime', 'radarZone',
];
const toggles = [
    { legacy: 'discordRichPresence', file: 'desktop-settings.json', key: 'discordRichPresence' },
    { legacy: 'autoUpdateEnabled', file: 'release-check.json', key: 'enabled' },
];
const deviceName = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i;
const isUser = user => Number.isSafeInteger(user) && user > 0;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const samePath = (first, second) => process.platform === 'win32' ?
    first.toLowerCase() === second.toLowerCase() : first === second;

function ordinary(path, kind) {
    const info = fs.lstatSync(path, { bigint: true });
    if (!info[kind]() || info.isSymbolicLink() || !samePath(fs.realpathSync.native(path), path)) {
        throw new Error('redirected-legacy-settings-path');
    }
    return info;
}

function sameFile(first, second) {
    return first.dev === second.dev && first.ino === second.ino && first.birthtimeNs === second.birthtimeNs;
}

function unchanged(first, second) {
    return sameFile(first, second) && first.nlink === second.nlink &&
        first.size === second.size && first.mtimeNs === second.mtimeNs && first.ctimeNs === second.ctimeNs;
}

function readDocument(file, label) {
    let before;
    try {
        before = ordinary(file, 'isFile');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    if (before.nlink !== 1n) throw new Error('redirected-legacy-settings-path');
    if (before.size > BigInt(maxBytes)) throw new Error(label + '-too-large');

    // Сверяем запись с открытым файлом до чтения. Ограничиваем чтение, даже если исходник вырос.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        if (!opened.isFile() || !unchanged(before, opened)) throw new Error(label + '-changed');
        const bytes = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
            if (!count) break;
            length += count;
        }
        if (length > maxBytes) throw new Error(label + '-too-large');
        if (BigInt(length) !== opened.size || !unchanged(opened, fs.fstatSync(fd, { bigint: true })) ||
            !unchanged(opened, ordinary(file, 'isFile'))) throw new Error(label + '-changed');
        const content = bytes.subarray(0, length);
        try {
            const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(content));
            if (object(value)) return { value, stamp: opened, content };
        } catch {
            throw new Error('invalid-' + label);
        }
        throw new Error('invalid-' + label);
    } finally {
        fs.closeSync(fd);
    }
}

function save(path, value) {
    fs.writeFileSync(path, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
}

function checkDirectory(path, names) {
    const windows = process.platform === 'win32';
    const root = parse(path).root;
    if (!names.some(name => samePath(basename(path), name)) ||
        (windows && !/^[a-z]:\\$/i.test(root))) throw new Error('redirected-legacy-settings-path');
    let cursor = root;
    ordinary(cursor, 'isDirectory');
    for (const part of path.slice(root.length).split(sep)) {
        if (!part || part === '.' || part === '..' || (windows &&
            (/[<>:"|?*\/\p{Cc}]|[ .]$/u.test(part) || deviceName.test(part)))) {
            throw new Error('redirected-legacy-settings-path');
        }
        cursor = join(cursor, part);
        ordinary(cursor, 'isDirectory');
    }
}

function nested(first, second) {
    const rel = relative(first, second);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function inputs({ source, storage, users, legacyDirectory }) {
    if (![source, storage, legacyDirectory].every(value => typeof value === 'string' && isAbsolute(value)) ||
        !Array.isArray(users)) throw new Error('invalid-legacy-settings-input');
    checkDirectory(source, ['soundcloud-desktop', 'soundcloud-desktop-data']);
    checkDirectory(storage, ['StorageV1']);
    if (nested(source, storage) || nested(storage, source)) throw new Error('invalid-legacy-settings-input');
    const preferences = readDocument(join(source, 'preferences.json'), 'legacy-preferences')?.value ?? {};
    const { validateSettingChange } = require(join(legacyDirectory, 'settings/validateSetting.js'));
    const valid = key => Object.hasOwn(preferences, key) && validateSettingChange({ key, value: preferences[key] });
    return { preferences, valid, pageOwner: determineOwner(preferences, valid, users) };
}

function determineOwner(preferences, valid, users) {
    if (users.length === 0 || !isUser(users[0]) || users.some(user => user !== users[0])) return null;
    if (Object.hasOwn(preferences, 'currentAccountId') && preferences.currentAccountId !== 'default') return null;
    if (Object.hasOwn(preferences, 'accounts')) {
        const accounts = preferences.accounts;
        if (!Array.isArray(accounts) || accounts.length !== 1 || !object(accounts[0]) ||
            accounts[0].id !== 'default' || typeof accounts[0].name !== 'string') return null;
    }
    if (Object.hasOwn(preferences, 'myMusic')) {
        if (!valid('myMusic')) return null;
        const picks = Object.keys(preferences.myMusic.pick);
        if (picks.some(user => Number(user) !== users[0])) return null;
    }
    return users[0];
}

function stageLegacySettings({ source, storage, users, legacyDirectory }) {
    const { preferences, valid, pageOwner } = inputs({ source, storage, users, legacyDirectory });
    const select = keys => Object.fromEntries(keys.filter(valid).map(key => [key, preferences[key]]));

    const platform = { ...platformDefaults };
    const importedPlatform = select(Object.keys(platformKeys));
    for (const [key, value] of Object.entries(importedPlatform)) platform[platformKeys[key]] = value;
    const desktop = select(desktopKeys);
    const site = select(siteKeys);
    const desktopCount = Object.keys(desktop).length;
    const siteCount = Object.keys(site).length;
    let settings = Object.keys(importedPlatform).length + desktopCount + siteCount;

    const owners = new Set(users.filter(isUser));
    const music = valid('myMusic') ? preferences.myMusic : null;
    if (music) for (const user of Object.keys(music.pick)) owners.add(Number(user));
    const importedUsers = [...owners].sort((a, b) => a - b);
    const seen = typeof preferences.recapSeen === 'string' &&
        /^([1-9]\d{0,15}):((?:20[2-9]\d|2100)-(?:0[1-9]|[1-4]\d|5[0-3]))$/.exec(preferences.recapSeen);

    if (desktopCount) save(join(storage, 'desktop-settings.json'), desktop);
    if (siteCount) save(join(storage, 'SiteSettingsV1.json'), site);
    if (valid('autoUpdateEnabled')) {
        save(join(storage, 'release-check.json'), { enabled: preferences.autoUpdateEnabled });
        settings++;
    }
    if (seen && owners.has(Number(seen[1]))) {
        save(join(storage, 'recap-seen-' + seen[1] + '.json'), seen[2]);
        settings++;
    }
    if (music && importedUsers.length) {
        const wave = join(storage, 'wave');
        try {
            fs.mkdirSync(wave);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
        ordinary(wave, 'isDirectory');
        for (const user of importedUsers) {
            const pick = Object.hasOwn(music.pick, user) ? { [user]: music.pick[user] } : {};
            save(join(wave, 'my-music-' + user + '.json'), { mode: music.mode, pick });
        }
        settings++;
    }
    return { platform, settings, users: importedUsers, pageOwner };
}

function removePending(file, owned) {
    if (owned.ino === 0n) return;
    try {
        const current = ordinary(file, 'isFile');
        if (sameFile(owned, current)) fs.unlinkSync(file);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

function addToggle(storage, directory, { file, key, initial, enabled }) {
    const text = JSON.stringify({ ...initial?.value, [key]: enabled });
    if (Buffer.byteLength(text) > maxBytes) throw new Error('legacy-settings-target-too-large');
    if (!sameFile(directory, ordinary(storage, 'isDirectory'))) throw new Error('legacy-settings-target-changed');
    const pending = join(storage, '.legacy-flag-' + randomUUID() + '.tmp');
    const fd = fs.openSync(pending, 'wx');
    let owned;
    try {
        owned = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, text, 'utf8');
        fs.fsyncSync(fd);
        const staged = ordinary(pending, 'isFile');
        if (!sameFile(directory, ordinary(storage, 'isDirectory')) || !sameFile(owned, staged) || staged.nlink !== 1n) {
            throw new Error('legacy-settings-target-changed');
        }
        const current = readDocument(file, 'legacy-settings-target');
        if (initial) {
            if (!current || !unchanged(initial.stamp, current.stamp) || !initial.content.equals(current.content)) {
                throw new Error('legacy-settings-target-changed');
            }
            // Существующий профиль закрыт и защищён мьютексом хоста.
            fs.renameSync(pending, file);
        } else {
            if (current) throw new Error('legacy-settings-target-changed');
            fs.linkSync(pending, file);
        }
    } finally {
        fs.closeSync(fd);
        if (owned) removePending(pending, owned);
    }
}

function supplementLegacySettings({ source, storage, users, legacyDirectory }) {
    const { preferences, valid, pageOwner } = inputs({ source, storage, users, legacyDirectory });
    const directory = ordinary(storage, 'isDirectory');
    const pending = [];
    for (const toggle of toggles) {
        if (!valid(toggle.legacy)) continue;
        const file = join(storage, toggle.file);
        const initial = readDocument(file, 'legacy-settings-target');
        if (initial && Object.hasOwn(initial.value, toggle.key)) {
            if (typeof initial.value[toggle.key] !== 'boolean') throw new Error('invalid-legacy-settings-target');
        } else {
            pending.push({ file, key: toggle.key, initial, enabled: preferences[toggle.legacy] });
        }
    }
    for (const toggle of pending) addToggle(storage, directory, toggle);
    return { pageOwner, settings: pending.length };
}

module.exports = { stageLegacySettings, supplementLegacySettings };
