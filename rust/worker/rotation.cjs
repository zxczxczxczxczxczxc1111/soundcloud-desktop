'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');

const ledgerName = 'AutoBackupsV1.json';
const markerName = '.volna-auto-v1.json';
const archiveName = 'music.scbackup';
const maxEntries = 128;
const limit = 5;
const stampPattern = /^\d+:\d+$/;
const tokenPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const hashPattern = /^[a-f\d]{64}$/;

function ordinary(path, kind) {
    try {
        const info = fs.lstatSync(path, { bigint: true });
        if (!info[kind]() || info.isSymbolicLink() || info.ino === 0n) return null;
        return fs.realpathSync.native(path).toLowerCase() === path.toLowerCase() ? info : null;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

const identity = (info) => info ? info.dev + ':' + info.ino : '';
const fileStamp = (info) => info ? identity(info) + ':' + info.size + ':' + info.mtimeNs : '';
const filePattern = /^\d+:\d+:\d+:-?\d+$/;

function readLedger(path, backupId) {
    let info;
    try {
        info = fs.lstatSync(path, { bigint: true });
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    if (!ordinary(path, 'isFile') || info.nlink !== 1n || info.size > 64n * 1024n) throw new Error('auto-backup-ledger');
    const data = JSON.parse(fs.readFileSync(path, 'utf8'));
    if (data?.version !== 1 || !Array.isArray(data.entries) || data.entries.length > maxEntries)
        throw new Error('auto-backup-ledger');
    const ids = new Set();
    for (const entry of data.entries) {
        if (!entry || typeof entry.id !== 'string' || !backupId.test(entry.id) || ids.has(entry.id)
            || typeof entry.token !== 'string' || !tokenPattern.test(entry.token)
            || typeof entry.folder !== 'string' || !stampPattern.test(entry.folder)
            || typeof entry.archive !== 'string' || !filePattern.test(entry.archive)
            || typeof entry.hash !== 'string' || !hashPattern.test(entry.hash)) throw new Error('auto-backup-ledger');
        ids.add(entry.id);
    }
    return data.entries;
}

function writeLedger(home, path, entries) {
    const temp = join(home, '.auto-' + randomUUID() + '.tmp');
    const fd = fs.openSync(temp, 'wx');
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify({ version: 1, entries }));
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
        fs.renameSync(temp, path);
    } finally {
        fs.rmSync(temp, { force: true });
    }
}

async function digest(file, stamp) {
    const handle = await fs.promises.open(file, 'r');
    try {
        const before = await handle.stat({ bigint: true });
        if (!before.isFile() || before.nlink !== 1n || fileStamp(before) !== stamp) return null;
        const hash = createHash('sha256');
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        const after = await handle.stat({ bigint: true });
        return after.nlink === 1n && fileStamp(after) === stamp && fileStamp(ordinary(file, 'isFile')) === stamp
            ? hash.digest('hex') : null;
    } finally {
        await handle.close();
    }
}

function owned(home, entry) {
    const folder = join(home, entry.id);
    if (identity(ordinary(folder, 'isDirectory')) !== entry.folder) return null;
    const names = fs.readdirSync(folder);
    if (names.length !== 2 || !names.includes(archiveName) || !names.includes(markerName)) return null;
    const archive = join(folder, archiveName);
    const marker = join(folder, markerName);
    const archiveInfo = ordinary(archive, 'isFile');
    const markerInfo = ordinary(marker, 'isFile');
    if (archiveInfo?.nlink !== 1n || fileStamp(archiveInfo) !== entry.archive
        || markerInfo?.nlink !== 1n || markerInfo.size > 1024n
        || fs.readFileSync(marker, 'utf8') !== JSON.stringify(entry)) return null;
    return { folder, archive, marker };
}

async function registerAutoBackup(home, id, size, backupId) {
    if (!backupId.test(id)) throw new Error('auto-backup-id');
    const ledger = join(home, ledgerName);
    const retained = readLedger(ledger, backupId).filter((entry) => owned(home, entry));
    if (retained.length >= maxEntries) throw new Error('auto-backup-ledger');
    const folder = join(home, id);
    const archive = join(folder, archiveName);
    const archiveInfo = ordinary(archive, 'isFile');
    const dir = identity(ordinary(folder, 'isDirectory'));
    if (!dir || archiveInfo?.nlink !== 1n || archiveInfo.size !== BigInt(size)) throw new Error('auto-backup-changed');
    const stamp = fileStamp(archiveInfo);
    const hash = await digest(archive, stamp);
    if (!hash || identity(ordinary(folder, 'isDirectory')) !== dir) throw new Error('auto-backup-changed');
    const current = { id, token: randomUUID(), folder: dir, archive: stamp, hash };
    fs.writeFileSync(join(folder, markerName), JSON.stringify(current), { flag: 'wx' });
    retained.push(current);
    // Собственное происхождение фиксируем до удаления любых старых файлов.
    writeLedger(home, ledger, retained);
    const unverified = new Set();
    for (const entry of retained.slice(0, -limit)) {
        const target = owned(home, entry);
        const unchanged = target && await digest(target.archive, entry.archive) === entry.hash && owned(home, entry);
        if (!unchanged) {
            unverified.add(entry.id);
            continue;
        }
        fs.unlinkSync(unchanged.archive);
        fs.unlinkSync(unchanged.marker);
        if (identity(ordinary(unchanged.folder, 'isDirectory')) === entry.folder) fs.rmdirSync(unchanged.folder);
    }
    writeLedger(home, ledger, retained.filter((entry) => !unverified.has(entry.id) && owned(home, entry)));
}

module.exports = { registerAutoBackup };
