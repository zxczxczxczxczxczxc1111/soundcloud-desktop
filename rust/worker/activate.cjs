'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');

const maxAccounts = 32;
const maxConfig = 512 * 1024;
const registryName = 'PlatformV1.json';
const legacyIntentName = 'LegacyImportPendingV1.json';
const backupIntentName = 'BackupImportPendingV1.json';
const legacyPlatformKeys = ['minimize_to_tray', 'navigation_controls_enabled', 'ad_blocker'];
const receiptName = 'FromElectronV1.json';
const hexHash = /^[a-f0-9]{64}$/;
const stampPattern = /^\d{1,20}:\d{1,20}$/;
const configTempPattern = /^PlatformV1\.[a-f0-9-]{36}\.tmp$/;
const control = /\p{Cc}/u;
const protectedHosts = [
    'soundcloud.com', 'sndcdn.com', 'soundcloud.app.goo.gl', 'accounts.google.com',
    'gstatic.com', 'apple.com', 'facebook.com', 'fbcdn.net', 'hcaptcha.com',
    'recaptcha.net', 'challenges.cloudflare.com', 'onetrust.com', 'cookielaw.org',
];
const fail = (reason) => ({ ok: false, reason });
const bool = (value) => typeof value === 'boolean';

function validName(value) {
    return typeof value === 'string' && value.isWellFormed() && value.length > 0
        && [...value].length <= 60 && !control.test(value);
}

function newAccount(id, name) {
    return { id, name, enabled: true, settings: {
        proxy: { enabled: false, host: '', port: '', username: '', encrypted: '' },
        minimize_to_tray: false, navigation_controls_enabled: true, ad_blocker: true,
    } };
}

function exact(value, keys) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function validHost(host) {
    if (typeof host !== 'string' || Buffer.byteLength(host) > 253 || /[\s\p{Cc}/\\@#?%]/u.test(host)) return false;
    if (!host) return true;
    try {
        const url = new URL('http://' + host + '/');
        return url.hostname === host && !host.startsWith('.') && !host.endsWith('.') && !host.includes('..')
            && !protectedHosts.some((suffix) => host === suffix || host.endsWith('.' + suffix));
    } catch {
        return false;
    }
}

function validProxy(value) {
    if (!exact(value, ['enabled', 'host', 'port', 'username', 'encrypted'])) return false;
    const { enabled, host, port, username, encrypted } = value;
    if (!bool(enabled) || !validHost(host) || typeof port !== 'string'
        || (port && (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535))
        || (enabled && (!host || !port))
        || typeof username !== 'string' || !username.isWellFormed() || Buffer.byteLength(username) > 240
        || control.test(username) || username.includes(':')
        || typeof encrypted !== 'string' || encrypted.length > 8192) return false;
    return !encrypted || (!!username && !!host && !!port && Buffer.from(encrypted, 'base64').toString('base64') === encrypted);
}

function validConfig(config) {
    if (!exact(config, ['schema', 'active', 'accounts']) || config.schema !== 1 || typeof config.active !== 'string'
        || !Array.isArray(config.accounts) || config.accounts.length > maxAccounts) return false;
    const ids = new Set();
    const active = new Set();
    for (const account of config.accounts) {
        if (!exact(account, ['id', 'name', 'enabled', 'settings']) || typeof account.id !== 'string'
            || (account.id !== 'default' && !/^account-(?:0[1-9]|[12]\d|3[0-2])$/.test(account.id))
            || ids.has(account.id) || !validName(account.name) || !bool(account.enabled)) return false;
        const settings = account.settings;
        if (!exact(settings, ['proxy', 'minimize_to_tray', 'navigation_controls_enabled', 'ad_blocker'])
            || !bool(settings.minimize_to_tray) || !bool(settings.navigation_controls_enabled)
            || !bool(settings.ad_blocker) || !validProxy(settings.proxy)) return false;
        ids.add(account.id);
        if (account.enabled) active.add(account.id);
    }
    return active.has('default') && active.has(config.active);
}

function hasDuplicateFields(json) {
    const scopes = [];
    for (const match of json.matchAll(/"(?:\\.|[^"\\])*"|[{}]/gs)) {
        const token = match[0];
        if (token === '{') scopes.push(new Set());
        else if (token === '}') scopes.pop();
        else if (/^\s*:/.test(json.slice(match.index + token.length))) {
            const key = JSON.parse(token);
            const keys = scopes.at(-1);
            if (keys.has(key)) return true;
            keys.add(key);
        }
    }
    return false;
}

function ordinary(path, kind) {
    const info = fs.lstatSync(path, { bigint: true });
    if (!info[kind]() || info.isSymbolicLink() || fs.realpathSync.native(path).toLowerCase() !== path.toLowerCase())
        throw new Error('redirected-path');
    return info;
}

function readConfig(path, { expected, linked } = {}) {
    let info;
    try { info = fs.lstatSync(path, { bigint: true }); }
    catch (error) {
        if (error.code !== 'ENOENT') return null;
        return { config: { schema: 1, active: 'default', accounts: [newAccount('default', 'Основной аккаунт')] }, bytes: null };
    }
    try {
        // Только восстановление незавершённого переноса может подтвердить обе ссылки по журналу.
        const sameLink = () => linked && info.nlink === 2n && stampOf(info) === linked.stamp &&
            sameFile(info, ordinary(linked.path, 'isFile'));
        if ((expected && stampOf(info) !== expected) || (info.nlink !== 1n && !sameLink()) ||
            !sameFile(info, ordinary(path, 'isFile'))) return null;
        const bytes = readMetadata(path, info, maxConfig);
        if (info.nlink !== 1n && !sameLink()) return null;
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        const config = JSON.parse(text);
        return validConfig(config) && !hasDuplicateFields(text) ? { config, bytes, info } : null;
    } catch { return null; }
}

function unchanged(path, original) {
    const current = readConfig(path);
    if (!current) return false;
    if (!original.bytes) return current.bytes === null;
    return !!current.bytes && sameFile(current.info, original.info) && original.bytes.equals(current.bytes);
}

function backupPlatformSettings(storage) {
    const profile = dirname(storage);
    const defaultProfile = basename(profile).toLowerCase() === 'volnapreview';
    const id = defaultProfile ? 'default' : basename(profile);
    const root = defaultProfile ? profile : dirname(dirname(profile));
    if (basename(storage).toLowerCase() !== 'storagev1' || basename(root).toLowerCase() !== 'volnapreview' ||
        (!defaultProfile && (basename(dirname(profile)).toLowerCase() !== 'accounts' || !/^account-\d\d$/.test(id)))) {
        return { values: {}, incomplete: false };
    }
    const skipped = { values: {}, incomplete: true };
    try {
        ordinary(storage, 'isDirectory');
        const path = join(root, registryName);
        const registry = readConfig(path);
        if (registry?.bytes === null) return { values: {}, incomplete: !defaultProfile };
        if (registry?.config.active !== id || !unchanged(path, registry)) return skipped;
        const settings = registry.config.accounts.find(account => account.id === id)?.settings;
        return { incomplete: false, values: { minimizeToTray: settings.minimize_to_tray,
            navigationControlsEnabled: settings.navigation_controls_enabled, adBlocker: settings.ad_blocker } };
    } catch { return skipped; }
}

function writeVerified(fd, path, config) {
    const bytes = Buffer.from(JSON.stringify(config));
    if (bytes.length > maxConfig) throw new Error('platform-config');
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    const expected = stampOf(fs.fstatSync(fd, { bigint: true }));
    if (!readConfig(path, { expected })?.bytes?.equals(bytes)) throw new Error('platform-config');
}

function identity(path) {
    const info = ordinary(path, 'isDirectory');
    return info.dev + ':' + info.ino;
}

function ownTree(path, rel = '') {
    const info = fs.lstatSync(join(path, rel), { bigint: true });
    if (info.isSymbolicLink()) throw new Error('unexpected-content');
    const stamp = [rel, info.dev, info.ino, info.size, info.mtimeNs].map(String).join('\0');
    if (info.isFile()) return [stamp];
    if (!info.isDirectory()) throw new Error('unexpected-content');
    return [stamp, ...fs.readdirSync(join(path, rel)).sort().flatMap((name) => ownTree(path, join(rel, name)))];
}

function rollback(target, own, storage, stored, tree) {
    try {
        if (identity(target) !== own) return false;
        if (stored) {
            ordinary(stored, 'isDirectory');
            const observed = ownTree(stored);
            if (tree.length !== observed.length || !tree.every((entry, index) => entry === observed[index])) return false;
            fs.renameSync(stored, storage);
        }
        fs.rmdirSync(target);
        return true;
    } catch {
        return false;
    }
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const configHash = snapshot => snapshot.bytes === null ? null : sha256(snapshot.bytes);
const stampOf = info => info.dev + ':' + info.ino;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.birthtimeNs === b.birthtimeNs && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.nlink === b.nlink;

function optionalOrdinary(path, kind) {
    try { return ordinary(path, kind); }
    catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function occupied(path) {
    try { fs.lstatSync(path); return true; }
    catch (error) {
        if (error.code === 'ENOENT') return false;
        throw error;
    }
}

function installLegacyTarget(prepared, target, expected) {
    if (identity(prepared) !== expected || fs.readdirSync(prepared).length) throw new Error('legacy-copy-changed');
    if (occupied(target)) return false;
    // На Windows перенос каталога не заменяет существующий каталог назначения.
    fs.renameSync(prepared, target);
    return true;
}

function legacyRead(path, info, consume) {
    const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const held = fs.fstatSync(fd, { bigint: true });
        if (!held.isFile() || !sameFile(info, held)) throw new Error('legacy-copy-changed');
        const value = consume(fd);
        if (!sameFile(held, fs.fstatSync(fd, { bigint: true })) || !sameFile(held, ordinary(path, 'isFile'))) {
            throw new Error('legacy-copy-changed');
        }
        return value;
    } finally { fs.closeSync(fd); }
}

function readMetadata(path, info, limit) {
    if (info.size > BigInt(limit)) throw new Error('legacy-metadata-size');
    return legacyRead(path, info, fd => {
        const bytes = Buffer.alloc(Number(info.size) + 1);
        let length = 0;
        for (let count; length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, length));) length += count;
        if (BigInt(length) !== info.size) throw new Error('legacy-copy-changed');
        return bytes.subarray(0, length);
    });
}

function readLegacyJson(path, info, limit) {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readMetadata(path, info, limit));
    const value = JSON.parse(text);
    if (hasDuplicateFields(text)) throw new Error('legacy-metadata-fields');
    return value;
}

function legacyReceipt(storage) {
    const path = join(storage, receiptName);
    const info = ordinary(path, 'isFile');
    const receipt = readLegacyJson(path, info, 2048);
    if (info.nlink !== 1n || !exact(receipt, ['schema', 'files', 'plays', 'settings']) || receipt.schema !== 1 ||
        ![receipt.files, receipt.plays, receipt.settings].every(value => Number.isSafeInteger(value) && value >= 0) ||
        !(receipt.files || receipt.settings)) throw new Error('invalid-receipt');
    return receipt;
}

function legacyDigest(storage) {
    const digest = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    const rootFile = /^(?:FromElectronV1\.json|PageImportV1\.json|SiteSettingsV1\.json|desktop-settings\.json|release-check\.json|recap-seen-[1-9]\d{0,15}\.json)$/;
    const waveFile = /^(?:(?:history|recommend)-[1-9]\d{0,15}\.sqlite|(?:session-progress|session|shelf|journal|mixes|exclusions|taste-overrides|my-music)-[1-9]\d{0,15}\.json|signals-[1-9]\d{0,15}-\d{4}-(?:0[1-9]|1[0-2])\.jsonl)$/;
    let entries = 0;
    let bytes = 0n;

    function walk(directory, wave) {
        const before = ordinary(directory, 'isDirectory');
        const names = fs.readdirSync(directory).sort();
        entries += names.length;
        if (entries > 8192) throw new Error('legacy-copy-size');
        digest.update(JSON.stringify([wave, stampOf(before), names]));
        for (const name of names) {
            const path = join(directory, name);
            if (!wave && name === 'wave') {
                walk(path, true);
                continue;
            }
            if (!(wave ? waveFile : rootFile).test(name)) throw new Error('legacy-copy-file');
            const info = ordinary(path, 'isFile');
            bytes += info.size;
            if (info.nlink !== 1n || bytes > 8n * 1024n ** 3n) throw new Error('legacy-copy-size');
            digest.update(JSON.stringify([wave, name, stampOf(info), String(info.size)]));
            legacyRead(path, info, fd => {
                let left = Number(info.size);
                while (left) {
                    const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
                    if (!count) throw new Error('legacy-copy-changed');
                    digest.update(buffer.subarray(0, count));
                    left -= count;
                }
            });
        }
        if (!sameFile(before, ordinary(directory, 'isDirectory'))) throw new Error('legacy-copy-changed');
    }
    walk(storage, false);
    return digest.digest('hex');
}

function intentShape(value, name) {
    return exact(value, ['schema', 'id', 'name', 'stage', 'target', 'staging', 'storage', 'original',
        'published', 'settings', 'activate', 'digest', 'configTemp', 'configTempId']) && value.schema === 1 &&
        value.name === name && typeof value.id === 'string' && /^account-(?:0[1-9]|[12]\d|3[0-2])$/.test(value.id) &&
        typeof value.stage === 'string' && /^\.pending-import-[a-zA-Z0-9]{6}$/.test(value.stage) &&
        [value.target, value.staging, value.storage, value.configTempId].every(stamp => typeof stamp === 'string' && stampPattern.test(stamp)) &&
        (value.original === null || (typeof value.original === 'string' && hexHash.test(value.original))) &&
        [value.published, value.digest].every(hash => typeof hash === 'string' && hexHash.test(hash)) &&
        exact(value.settings, legacyPlatformKeys) && Object.values(value.settings).every(bool) && bool(value.activate) &&
        typeof value.configTemp === 'string' && configTempPattern.test(value.configTemp);
}

function unlinkOwned(path, stamp) {
    const info = optionalOrdinary(path, 'isFile');
    if (!info) return;
    if (stampOf(info) !== stamp) throw new Error('legacy-file-changed');
    fs.unlinkSync(path);
}

function saveIntent(path, record, previous) {
    const temp = path + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(temp, 'wx');
    let stamp;
    try {
        try {
            stamp = stampOf(fs.fstatSync(fd, { bigint: true }));
            fs.writeFileSync(fd, JSON.stringify(record), 'utf8');
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        if (previous) {
            if (!sameFile(previous, ordinary(path, 'isFile'))) throw new Error('legacy-intent-changed');
            fs.renameSync(temp, path);
        } else fs.linkSync(temp, path);
    } finally {
        try { if (stamp) unlinkOwned(temp, stamp); }
        catch { console.warn('legacy-intent-temp-cleanup-failed'); }
    }
    return { path, stamp };
}

function legacyNext(root, original, account) {
    const next = { ...original.config, accounts: [...original.config.accounts, account] };
    if (!original.bytes && !fs.existsSync(join(root, 'StorageV1')) && !fs.existsSync(join(root, 'WebView2'))) {
        next.active = account.id;
    }
    return next;
}

function renewLegacyConfig(root, markerInfo, record, next) {
    const temp = join(root, 'PlatformV1.' + randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx');
    let stamp;
    let updated = false;
    try {
        try {
            stamp = stampOf(fs.fstatSync(fd, { bigint: true }));
            writeVerified(fd, temp, next);
        } finally { fs.closeSync(fd); }
        const intent = saveIntent(join(root, legacyIntentName), { ...record, configTemp: basename(temp), configTempId: stamp }, markerInfo);
        updated = true;
        return { configTemp: temp, configStamp: stamp, markerStamp: intent.stamp };
    } finally {
        try { if (!updated && stamp) unlinkOwned(temp, stamp); }
        catch { console.warn('legacy-registry-temp-cleanup-failed'); }
    }
}

function recoverLegacyImport({ root, name }) {
    const marker = join(root, legacyIntentName);
    try {
        const markerInfo = optionalOrdinary(marker, 'isFile');
        if (!markerInfo) return null;
        const record = readLegacyJson(marker, markerInfo, 4096);
        if (!validName(name) || !intentShape(record, name)) return fail('invalid-legacy-intent');
        const path = join(root, registryName);
        let configTemp = join(root, record.configTemp);
        let configStamp = record.configTempId;
        let markerStamp = stampOf(markerInfo);
        const original = readConfig(path, record.original === null ? { linked: { path: configTemp, stamp: configStamp } } : {});
        if (!original) return fail('platform-config');
        const home = join(root, 'Accounts');
        const stage = join(home, record.stage);
        const prepared = join(stage, 'Account');
        const target = join(home, record.id);
        const storage = join(stage, 'StorageV1');
        const installed = join(target, 'StorageV1');
        const targetInfo = optionalOrdinary(target, 'isDirectory');
        if (targetInfo && stampOf(targetInfo) !== record.target) return fail('legacy-copy-changed');
        const installedInfo = targetInfo ? optionalOrdinary(installed, 'isDirectory') : null;
        const published = configHash(original) === record.published;
        if (published) {
            if (!installedInfo || stampOf(installedInfo) !== record.storage ||
                !original.config.accounts.some(account => account.id === record.id)) return fail('legacy-copy-changed');
            legacyReceipt(installed);
        } else {
            if (configHash(original) !== record.original || original.config.accounts.length >= maxAccounts ||
                original.config.accounts.some(account => account.id === record.id)) return fail('platform-config-changed');
            if (identity(stage) !== record.staging) return fail('legacy-copy-changed');
            const preparedInfo = optionalOrdinary(prepared, 'isDirectory');
            const stagedInfo = optionalOrdinary(storage, 'isDirectory');
            const data = installedInfo ? installed : storage;
            const dataInfo = installedInfo ?? stagedInfo;
            if (targetInfo) {
                if (preparedInfo || fs.readdirSync(target).length !== (installedInfo ? 1 : 0)) return fail('legacy-copy-changed');
            } else if (!preparedInfo || stampOf(preparedInfo) !== record.target || fs.readdirSync(prepared).length) {
                return fail('legacy-copy-changed');
            }
            if (!dataInfo || (installedInfo && stagedInfo) || stampOf(dataInfo) !== record.storage) {
                return fail('legacy-copy-changed');
            }
            legacyReceipt(data);
            if (legacyDigest(data) !== record.digest) return fail('legacy-copy-changed');
            const account = newAccount(record.id, name);
            Object.assign(account.settings, record.settings);
            const next = legacyNext(root, original, account);
            if ((next.active === record.id) !== record.activate ||
                sha256(Buffer.from(JSON.stringify(next))) !== record.published) return fail('platform-config-changed');
            const stagedConfig = readConfig(configTemp, { expected: configStamp });
            if (!stagedConfig || (stagedConfig.bytes && configHash(stagedConfig) !== record.published)) {
                return fail('platform-config-changed');
            }
            if (!stagedConfig.bytes) {
                // Записываем новый файл в журнал до публикации реестра: повтор проверяет именно эту пару.
                ({ configTemp, configStamp, markerStamp } = renewLegacyConfig(root, markerInfo, record, next));
            }
            if (!targetInfo && !installLegacyTarget(prepared, target, record.target)) return fail('profile-occupied');
            if (!installedInfo) {
                if (identity(target) !== record.target || fs.readdirSync(target).length) return fail('legacy-copy-changed');
                fs.renameSync(storage, installed);
            }
            if (identity(installed) !== record.storage || identity(target) !== record.target ||
                fs.readdirSync(target).length !== 1 || legacyDigest(installed) !== record.digest) return fail('legacy-copy-changed');
            const ready = readConfig(configTemp, { expected: configStamp });
            if (!ready?.bytes || configHash(ready) !== record.published || !unchanged(path, original)) {
                return fail('platform-config-changed');
            }
            if (original.bytes) fs.renameSync(configTemp, path);
            else fs.linkSync(configTemp, path);
        }
        unlinkOwned(configTemp, configStamp);
        const committed = readConfig(path);
        if (!committed?.bytes || stampOf(committed.info) !== (published ? stampOf(original.info) : configStamp) ||
            configHash(committed) !== record.published) return fail('platform-config-changed');
        unlinkOwned(marker, markerStamp);
        try {
            const info = optionalOrdinary(stage, 'isDirectory');
            if (info && stampOf(info) === record.staging && fs.readdirSync(stage).length === 0) fs.rmdirSync(stage);
        } catch { console.warn('legacy-import-cleanup-failed'); }
        return { ok: true, id: record.id, existing: published, active: record.activate };
    } catch {
        return fail('legacy-recovery-needed');
    }
}

function recoverBackupRegistry(root) {
    const marker = join(root, backupIntentName);
    try {
        const markerInfo = optionalOrdinary(marker, 'isFile');
        if (!markerInfo) return true;
        const record = readLegacyJson(marker, markerInfo, 4096);
        if (!exact(record, ['schema', 'id', 'target', 'storage', 'stage', 'staging', 'published', 'configTemp', 'configTempId']) ||
            record.schema !== 1 || typeof record.id !== 'string' || !/^account-(?:0[1-9]|[12]\d|3[0-2])$/.test(record.id) ||
            typeof record.stage !== 'string' || !/^\.pending-import-[a-zA-Z0-9]{6}$/.test(record.stage) ||
            ![record.target, record.storage, record.staging, record.configTempId].every(stamp => typeof stamp === 'string' && stampPattern.test(stamp)) ||
            typeof record.published !== 'string' || !hexHash.test(record.published) ||
            typeof record.configTemp !== 'string' || !configTempPattern.test(record.configTemp)) return false;
        const home = join(root, 'Accounts');
        const target = join(home, record.id);
        const storage = join(target, 'StorageV1');
        if (identity(target) !== record.target || identity(storage) !== record.storage) return false;
        const path = join(root, registryName);
        const linked = { path: join(root, record.configTemp), stamp: record.configTempId };
        const matches = snapshot => snapshot?.bytes && stampOf(snapshot.info) === linked.stamp &&
            configHash(snapshot) === record.published && snapshot.config.active === 'default' &&
            snapshot.config.accounts.length === 2 && snapshot.config.accounts.some(account => account.id === record.id);
        const current = readConfig(path, { linked });
        if (!current) return false;
        if (current.bytes) {
            if (!matches(current)) return false;
        } else {
            if (!matches(readConfig(linked.path, { expected: linked.stamp }))) return false;
            fs.linkSync(linked.path, path);
        }
        unlinkOwned(linked.path, linked.stamp);
        if (!matches(readConfig(path))) return false;
        unlinkOwned(marker, stampOf(markerInfo));
        try {
            const stage = join(home, record.stage);
            const info = optionalOrdinary(stage, 'isDirectory');
            if (info && stampOf(info) === record.staging && fs.readdirSync(stage).length === 0) fs.rmdirSync(stage);
        } catch { console.warn('backup-import-cleanup-failed'); }
        return true;
    } catch { return false; }
}

function readBackupConfig(root) {
    const recovered = recoverBackupRegistry(root);
    const registry = readConfig(join(root, registryName));
    // Устаревший журнал не мешает использовать уже действующий реестр с одной ссылкой.
    return recovered || registry?.bytes ? registry : null;
}

async function importProfile({ root, name, restore, legacy = false }) {
    if (!validName(name)) return fail('invalid-profile-name');
    if (legacy) {
        const recovered = recoverLegacyImport({ root, name });
        if (recovered) return recovered;
    }
    const path = join(root, registryName);
    const original = legacy ? readConfig(path) : readBackupConfig(root);
    if (!original) return fail('platform-config');
    const { accounts } = original.config;
    if (legacy) {
        for (const account of accounts) {
            if (account.id === 'default') continue;
            const receipt = join(root, 'Accounts', account.id, 'StorageV1', 'FromElectronV1.json');
            try {
                if (!occupied(receipt)) continue;
                legacyReceipt(dirname(receipt));
            } catch {
                return fail('invalid-receipt');
            }
            return { ok: true, id: account.id, existing: true, active: original.config.active === account.id };
        }
    }
    if (accounts.length >= maxAccounts) return fail('profile-limit');
    const home = join(root, 'Accounts');
    try {
        fs.mkdirSync(home);
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    ordinary(home, 'isDirectory');
    const inUse = new Set([...accounts.map((entry) => entry.id), ...fs.readdirSync(home).map((entry) => entry.toLowerCase())]);
    const slots = Array.from({ length: maxAccounts }, (_, index) => 'account-' + String(index + 1).padStart(2, '0'));
    const id = slots.find((slot) => !inUse.has(slot));
    if (!id) return fail('profile-limit');

    const stage = fs.mkdtempSync(join(home, '.pending-import-'));
    const staged = identity(stage);
    const target = join(home, id);
    const storage = join(stage, 'StorageV1');
    const installed = join(target, 'StorageV1');
    const temp = join(root, 'PlatformV1.' + randomUUID() + '.tmp');
    let own;
    let moved = false;
    let tree;
    let tempFile;
    let intent;
    const recoveryReason = legacy ? 'legacy-recovery-needed' : 'platform-save';
    try {
        fs.mkdirSync(storage);
        const result = await restore(storage);
        if (!result.ok) return result;
        tree = ownTree(storage);
        const account = newAccount(id, name);
        let next = { ...original.config, accounts: [...accounts, account] };
        let platform;
        if (legacy) {
            platform = Object.fromEntries(legacyPlatformKeys.map(key => [key, result.platform?.[key]]));
            if (!Object.values(platform).every(bool)) return fail('platform-save');
            legacyReceipt(storage);
            Object.assign(account.settings, platform);
            next = legacyNext(root, original, account);
        } else if (result.platform) {
            for (const key of legacyPlatformKeys) {
                if (!Object.hasOwn(result.platform, key)) continue;
                if (!bool(result.platform[key])) return fail('platform-save');
                account.settings[key] = result.platform[key];
            }
        }
        const fd = fs.openSync(temp, 'wx');
        try {
            tempFile = fs.fstatSync(fd, { bigint: true });
            writeVerified(fd, temp, next);
        } finally {
            fs.closeSync(fd);
        }
        if (!unchanged(path, original)) return fail('platform-config-changed');
        if (legacy) {
            const prepared = join(stage, 'Account');
            fs.mkdirSync(prepared);
            const targetStamp = identity(prepared);
            const digest = legacyDigest(storage);
            if (!unchanged(path, original)) return fail('platform-config-changed');
            intent = saveIntent(join(root, legacyIntentName), {
                schema: 1, id, name, stage: basename(stage), target: targetStamp, staging: staged, storage: identity(storage),
                original: configHash(original), published: sha256(Buffer.from(JSON.stringify(next))),
                settings: platform, activate: next.active === id, digest,
                configTemp: basename(temp), configTempId: stampOf(tempFile),
            });
            if (!installLegacyTarget(prepared, target, targetStamp)) {
                unlinkOwned(intent.path, intent.stamp);
                intent = undefined;
                return fail('profile-occupied');
            }
            own = targetStamp;
            if (identity(target) !== own || fs.readdirSync(target).length) throw new Error('legacy-copy-changed');
        } else {
            try {
                // Эксклюзивно резервируем имя, чтобы никогда не заменить чужую папку.
                fs.mkdirSync(target);
            } catch (error) {
                if (error.code === 'EEXIST') return fail('profile-occupied');
                throw error;
            }
            own = identity(target);
        }
        fs.renameSync(storage, installed);
        moved = true;
        if (!unchanged(path, original) || (legacy && next.active === id && legacyNext(root, original, account).active !== id)) {
            if (!rollback(target, own, storage, installed, tree)) return fail('rollback-needed');
            if (intent) unlinkOwned(intent.path, intent.stamp);
            intent = undefined;
            return fail('platform-config-changed');
        }
        if (!legacy && !original.bytes) {
            intent = saveIntent(join(root, backupIntentName), {
                schema: 1, id, target: own, storage: identity(installed), stage: basename(stage), staging: staged,
                published: sha256(Buffer.from(JSON.stringify(next))), configTemp: basename(temp), configTempId: stampOf(tempFile),
            });
        }
        if (original.bytes) fs.renameSync(temp, path);
        else fs.linkSync(temp, path);
        if (intent) {
            try {
                // Пока журнал на месте, повтор может подтвердить обе ссылки после сбоя.
                unlinkOwned(temp, stampOf(tempFile));
                unlinkOwned(intent.path, intent.stamp);
            }
            catch { return fail(recoveryReason); }
            intent = undefined;
        }
        return { ...result, id, active: next.active === id, path: join('Accounts', id, 'StorageV1', 'wave') };
    } catch {
        if (own && !rollback(target, own, storage, moved ? installed : null, tree)) return fail('rollback-needed');
        if (intent) {
            try { unlinkOwned(intent.path, intent.stamp); }
            catch { return fail(recoveryReason); }
            intent = undefined;
        }
        return fail('platform-save');
    } finally {
        if (tempFile && !intent) {
            try {
                const info = ordinary(temp, 'isFile');
                if (info.ino === tempFile.ino && info.dev === tempFile.dev) fs.unlinkSync(temp);
            } catch (error) {
                if (error.code !== 'ENOENT') console.warn('import-config-temp-cleanup-failed');
            }
        }
        try {
            if (!intent && identity(stage) === staged) fs.rmSync(stage, { recursive: true, force: false });
        } catch {
            console.warn('import-stage-cleanup-failed');
        }
    }
}

const activeAccount = (root) => readBackupConfig(root)?.config.active ?? null;

module.exports = { activeAccount, backupPlatformSettings, importProfile, recoverLegacyImport, validName };
