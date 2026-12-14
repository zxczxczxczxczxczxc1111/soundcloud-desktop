'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join, relative, resolve } = require('node:path');
const { protectLogs } = require('./quiet.cjs');
const { activeAccount, importProfile, validName } = require('./activate.cjs');
const { createBackupSettings } = require('./backup-settings.cjs');

const copied = /^(?:signals-[1-9]\d*-\d{4}-\d{2}\.jsonl|(?:exclusions|taste-overrides|journal|mixes)-[1-9]\d*\.json|recommend-[1-9]\d*\.sqlite(?:-wal)?)$/;
const musicFile = /^my-music-([1-9]\d{0,11})\.json$/;
const fail = (reason) => ({ ok: false, reason });
const windowsAbsolute = (value) => typeof value === 'string'
    && /^[a-z]:[\\/]/i.test(value) && !value.slice(2).includes(':');
const samePath = (a, b) => a.toLowerCase() === b.toLowerCase();
const deviceName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/i;
const linkUnavailable = new Set(['ENOTSUP', 'EPERM', 'ENOSYS', 'EINVAL', 'EXDEV', 'UNKNOWN']);

function ordinary(path, kind, options) {
    const info = fs.lstatSync(path, options);
    if (!info[kind]() || info.isSymbolicLink() || !samePath(fs.realpathSync.native(path), path)) {
        throw Object.assign(new Error('redirected-path'), { code: 'EACCES' });
    }
    return info;
}

function stillOwnsFile(path, identity) {
    if (!identity || identity.ino === 0n) return false;
    try {
        const info = ordinary(path, 'isFile', { bigint: true });
        return info.nlink === 1n && info.ino === identity.ino && info.dev === identity.dev &&
            info.birthtimeNs === identity.birthtimeNs;
    } catch { return false; }
}

function removePartial(path, identity) {
    if (!stillOwnsFile(path, identity)) return false;
    try {
        fs.unlinkSync(path);
        return true;
    } catch { return false; }
}

function childDirectory(parent, name, create) {
    const path = join(parent, name);
    if (create) {
        try {
            fs.mkdirSync(path);
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    ordinary(path, 'isDirectory');
    return path;
}

function removeFrom(parent, path) {
    if (!samePath(dirname(path), parent)) throw new Error('invalid-cleanup-path');
    ordinary(path, 'isDirectory');
    fs.rmSync(path, { recursive: true, force: false });
}

function createBackup({ localAppData, storageDirectory, legacyDirectory, workerPath }) {
    const load = (file) => require(join(legacyDirectory, file));
    const { LibraryService } = load('services/libraryService.js');
    const { readBackup, BACKUP_LIMITS } = load('services/backup.js');
    const { BACKUP_REASONS, ioReason, isInside } = load('services/backupPolicy.js');
    const { WaveExclusions } = load('services/waveExclusions.js');
    const { WaveJournal } = load('services/waveJournal.js');
    const { isMyMusicSetting } = load('services/libraryMix.js');
    const backupSettings = createBackupSettings(load, ordinary);
    const modulePath = workerPath ?? join(legacyDirectory, 'services/libraryWorker.js');
    const backupFailure = (result) => fail(BACKUP_REASONS.includes(result.reason) ? result.reason : 'io-error');

    function profileRoot(create) {
        if (!windowsAbsolute(localAppData)) throw Object.assign(new Error('invalid-directory'), { code: 'ENOTDIR' });
        const local = resolve(localAppData);
        ordinary(local, 'isDirectory');
        return childDirectory(local, 'VolnaPreview', create);
    }

    function storage(create) {
        if (storageDirectory) {
            const root = resolve(storageDirectory);
            ordinary(root, 'isDirectory');
            return root;
        }
        const base = profileRoot(create);
        const id = activeAccount(base);
        if (!id) throw Object.assign(new Error('platform-config'), { code: 'platform-config' });
        const profile = id === 'default' ? base : childDirectory(childDirectory(base, 'Accounts', create), id, create);
        return childDirectory(profile, 'StorageV1', create);
    }

    function archivePath(file) {
        if (!windowsAbsolute(file) || !/\.scbackup$/i.test(file)) return '';
        const path = resolve(file);
        ordinary(path, 'isFile');
        return path;
    }

    async function withLibrary(directory, work) {
        const library = new LibraryService(directory, () => undefined, modulePath);
        try {
            return await work(library);
        } finally {
            await library.close();
        }
    }

    async function withStage(root, folder, prefix, work) {
        const parent = childDirectory(root, folder, true);
        const stage = fs.mkdtempSync(join(parent, '.pending-'));
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const final = join(parent, prefix + '-' + stamp + '-' + randomUUID());
        let moved = false;
        try {
            const result = await work(stage);
            if (!result.ok) return result;
            ordinary(stage, 'isDirectory');
            fs.renameSync(stage, final);
            moved = true;
            return { ...result, path: relative(root, join(final, result.path)) };
        } finally {
            if (!moved) removeFrom(parent, stage);
        }
    }

    function copyWaveFiles(source, target, names) {
        let size = 0;
        for (const name of names) {
            if (!copied.test(name)) continue;
            const file = join(source, name);
            size += ordinary(file, 'isFile').size;
            if (size > BACKUP_LIMITS.unpacked) return false;
            fs.copyFileSync(file, join(target, name), fs.constants.COPYFILE_EXCL);
        }
        return true;
    }

    function loadMusic(source, names) {
        const modes = new Set();
        const pick = {};
        for (const name of names) {
            const id = musicFile.exec(name)?.[1];
            if (!id) continue;
            const file = join(source, name);
            if (ordinary(file, 'isFile').size > 64 * 1024) return { status: 'invalid' };
            const raw = fs.readFileSync(file, 'utf8');
            let value;
            try {
                value = JSON.parse(raw);
            } catch {
                return { status: 'invalid' };
            }
            if (!isMyMusicSetting(value)) return { status: 'invalid' };
            modes.add(value.mode);
            pick[id] = value.pick[id] ?? [];
        }
        if (modes.size > 1) return { status: 'mixed-modes' };
        if (!modes.size) return { status: 'absent' };
        const setting = { mode: modes.values().next().value, pick };
        return isMyMusicSetting(setting) ? { status: 'included', setting } : { status: 'too-many-profiles' };
    }

    async function save() {
        const root = storage(false);
        const source = childDirectory(root, 'wave', false);
        const names = fs.readdirSync(source);
        const music = loadMusic(source, names);
        if (music.status === 'invalid') return fail('invalid-music-settings');
        return withStage(root, 'Backups', 'backup', async (stage) => {
            const working = childDirectory(stage, 'wave', true);
            if (!copyWaveFiles(source, working, names)) return fail('too-big');
            const file = join(stage, 'music.scbackup');
            const { values, incomplete } = backupSettings.collect(root, music.setting);
            const result = await withLibrary(working, (library) =>
                library.request('backupSave', file, values, { version: '0.16.2', build: 'volna' }, 0));
            if (!result.ok) return backupFailure(result);
            removeFrom(stage, working);
            return { ok: true, path: basename(file), size: result.size, accounts: result.accounts,
                plays: result.plays, musicPreferences: music.status, ...(incomplete ? { settingsIncomplete: true } : {}) };
        });
    }

    function inspect(file) {
        const source = archivePath(file);
        if (!source) return fail('invalid-archive-path');
        const result = readBackup(source);
        if (!result.ok) return backupFailure(result);
        const { hash, size, manifest, accounts, settings } = result.backup;
        const sum = (count) => accounts.reduce((total, account) => total + count(account), 0);
        return { ok: true, hash, version: manifest.version, created: manifest.created, size,
            accounts: accounts.length,
            plays: sum((account) => new Set(account.signals.map((row) => row.at + ':' + row.id)).size),
            marks: sum((account) => Object.values(account.exclusions ?? {}).reduce((total, entries) => total + entries.length, 0)),
            tasteRemoved: sum((account) => (account.overrides?.artists.length ?? 0) + (account.overrides?.tags.length ?? 0)),
            journal: sum((account) => account.journal?.length ?? 0),
            mixes: sum((account) => account.mixes?.length ?? 0),
            editions: sum((account) => account.recommend?.editions.length ?? 0),
            links: sum((account) => account.recommend?.links.length ?? 0),
            musicPreferences: isMyMusicSetting(settings?.myMusic),
        };
    }

    function selectedFile(value, destination = false) {
        if (!windowsAbsolute(value) || !/\.scbackup$/i.test(value)) return fail('invalid-archive-path');
        const parts = value.slice(3).split(/[\\/]/);
        if (parts.some((part) => !part || /[<>:"|?*\p{Cc}]/u.test(part)
            || /[. ]$/.test(part) || deviceName.test(part))) return fail('invalid-archive-path');
        try {
            let parent = value.slice(0, 2) + '\\';
            ordinary(parent, 'isDirectory');
            for (const part of parts.slice(0, -1)) {
                parent = join(parent, part);
                ordinary(parent, 'isDirectory');
            }
            const file = join(parent, parts.at(-1));
            if (!destination) {
                if (ordinary(file, 'isFile').nlink !== 1) return fail('no-access');
                return { ok: true, file };
            }
            if (isInside(file, storage(false))) return fail('inside-profile');
            try {
                fs.lstatSync(file);
                return fail('file-exists');
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            return { ok: true, file };
        } catch (error) {
            return fail(ioReason(error));
        }
    }

    async function copyVerified(source, target, preview, publish = false) {
        try {
            const info = ordinary(source, 'isFile');
            if (info.nlink !== 1 || info.size !== preview.size) return fail('changed');
            const input = await fs.promises.open(source, 'r');
            try {
                const current = await input.stat();
                if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev
                    || current.size !== preview.size) return fail('changed');
                const output = await fs.promises.open(target, 'wx+');
                let identity;
                let complete = false;
                try {
                    if (publish) identity = await output.stat({ bigint: true });
                    let size = 0;
                    for await (const chunk of input.createReadStream({ autoClose: false })) {
                        size += chunk.length;
                        if (size > preview.size) return fail('changed');
                        await output.writeFile(chunk);
                    }
                    if (size !== preview.size) return fail('changed');
                    await output.sync();
                    const hash = createHash('sha256');
                    for await (const chunk of output.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
                    complete = hash.digest('hex') === preview.hash && (!publish || stillOwnsFile(target, identity));
                    return complete ? { ok: true } : fail('changed');
                } finally {
                    // Держим исходный дескриптор открытым до сверки имени и удаления.
                    if (publish && !complete) removePartial(target, identity);
                    await output.close();
                }
            } finally {
                await input.close();
            }
        } catch (error) {
            return fail(error.code === 'EEXIST' ? 'file-exists' : ioReason(error));
        }
    }

    async function exportCopy(source, path) {
        const destination = selectedFile(path, true);
        if (!destination.ok) return destination;
        const preview = inspect(source);
        if (!preview.ok) return preview;
        const parent = dirname(destination.file);
        const stage = fs.mkdtempSync(join(parent, '.volna-export-'));
        const temp = join(stage, 'music.scbackup');
        try {
            const copied = await copyVerified(source, temp, preview);
            if (!copied.ok) return copied;
            const current = selectedFile(destination.file, true);
            if (!current.ok) return current;
            ordinary(temp, 'isFile');
            // Публикуем готовые байты за одну операцию, не заменяя занятое имя.
            try {
                fs.linkSync(temp, current.file);
                return { ok: true };
            } catch (error) {
                if (!linkUnavailable.has(error.code)) throw error;
                const available = selectedFile(current.file, true);
                if (!available.ok) return available;
                return await copyVerified(temp, available.file, preview, true);
            }
        } catch (error) {
            return fail(error.code === 'EEXIST' ? 'file-exists' : ioReason(error));
        } finally {
            removeFrom(parent, stage);
        }
    }

    function restoreSource(file, hash, confirmed) {
        if (confirmed !== true || typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash)) return fail('confirmation-required');
        const source = archivePath(file);
        if (!source) return fail('invalid-archive-path');
        return { ok: true, source, hash: hash.toLowerCase() };
    }

    async function restoreWave(stage, archive, standalone = false) {
        const wave = childDirectory(stage, 'wave', true);
        const result = await withLibrary(wave, async (library) => {
            const outcome = await library.request('backupRestore', archive.source, archive.hash);
            if (!outcome.ok) return backupFailure(outcome);
            const exclusions = new WaveExclusions(wave);
            const journal = new WaveJournal(wave);
            for (const account of outcome.accounts) {
                if (account.exclusions && !exclusions.merge(account.id, account.exclusions)) return fail('io-error');
                if (account.journal?.length && !journal.merge(account.id, account.journal)) return fail('io-error');
            }
            const music = outcome.settings?.myMusic;
            let musicProfiles = 0;
            if (isMyMusicSetting(music)) {
                const profiles = new Set([...Object.keys(music.pick), ...outcome.accounts.map((account) => String(account.id))]);
                for (const user of profiles) {
                    if (!/^[1-9]\d{0,11}$/.test(user)) continue;
                    const sources = music.pick[user];
                    const value = { mode: music.mode, pick: sources ? { [user]: sources } : {} };
                    fs.writeFileSync(join(wave, 'my-music-' + user + '.json'), JSON.stringify(value), { flag: 'wx' });
                    musicProfiles++;
                }
            }
            const platform = backupSettings.restore(stage, outcome.settings, standalone);
            await library.request('backupFinish', outcome.accounts.map((account) => account.id));
            const sum = (key) => outcome.accounts.reduce((total, account) => total + account[key], 0);
            return { ok: true, path: 'wave', accounts: outcome.accounts.length,
                plays: sum('plays'), mixes: sum('mixes'), editions: sum('editions'), musicProfiles, platform };
        });
        if (result.ok) removeFrom(wave, join(wave, 'restore-guard'));
        return result;
    }

    async function restore(file, hash, confirmed) {
        const archive = restoreSource(file, hash, confirmed);
        if (!archive.ok) return archive;
        return withStage(storage(true), 'Restored', 'restored', async (stage) => {
            const { platform, ...result } = await restoreWave(stage, archive, true);
            return result;
        });
    }

    async function importArchive(file, hash, confirmed, name) {
        if (storageDirectory) return fail('offline-only');
        const title = typeof name === 'string' ? name.trim() : '';
        if (!validName(title)) return fail('invalid-profile-name');
        const archive = restoreSource(file, hash, confirmed);
        if (!archive.ok) return archive;
        const inspected = inspect(archive.source);
        if (!inspected.ok) return inspected;
        if (inspected.hash !== archive.hash) return fail('changed');
        const { platform, ...result } = await importProfile({
            root: profileRoot(true), name: title, restore: (stage) => restoreWave(stage, archive),
        });
        return result;
    }

    async function run(action, file, hash, confirmed, name) {
        try {
            switch (action) {
                case 'save': return await save();
                case 'inspect': return inspect(file);
                case 'restore': return await restore(file, hash, confirmed);
                case 'import': return await importArchive(file, hash, confirmed, name);
                default: return fail('invalid-action');
            }
        } catch (error) {
            if (error.code === 'platform-config') return fail('platform-config');
            return fail(ioReason(error));
        }
    }
    function currentSettings(liveSite) {
        const root = storage(false);
        const source = childDirectory(root, 'wave', false);
        const music = loadMusic(source, fs.readdirSync(source));
        return { music, ...backupSettings.collect(root, music.setting, liveSite) };
    }

    return { run, currentSettings, selectedFile, copyVerified, exportCopy,
        cleanSite: backupSettings.cleanSite, persistSite: values => backupSettings.persistSite(storage(false), values) };
}

if (require.main === module) {
    protectLogs();
    async function main() {
        const [action, file, hash, confirmation, encodedName, ...rest] = process.argv.slice(2);
        if (rest.length || (action === 'save' && file !== undefined) || (action === 'inspect' && hash !== undefined)
            || (action !== 'import' && encodedName !== undefined)) {
            return fail('invalid-arguments');
        }
        let name;
        if (action === 'import') {
            if (typeof encodedName !== 'string' || !/^[a-z0-9+/]{1,1024}={0,2}$/i.test(encodedName))
                return fail('invalid-profile-name');
            const bytes = Buffer.from(encodedName, 'base64');
            if (bytes.toString('base64') !== encodedName) return fail('invalid-profile-name');
            try {
                name = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
            } catch {
                return fail('invalid-profile-name');
            }
        }
        const backup = createBackup({
            localAppData: process.env.LOCALAPPDATA,
            legacyDirectory: join(__dirname, 'legacy'),
            workerPath: join(__dirname, 'library.cjs'),
        });
        return backup.run(action, file, hash, confirmation === '--confirm-restore', name);
    }
    main().catch(() => fail('io-error')).then((result) => {
        process.stdout.write(JSON.stringify(result) + '\n');
        if (!result.ok) process.exitCode = 1;
    });
}

module.exports = { createBackup };
