'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { basename, isAbsolute, join, relative, sep } = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const jsonName = /^(session-progress|session|shelf|journal|mixes|exclusions|taste-overrides)-([1-9]\d{0,15})\.json$/;
const signalName = /^(signals)-([1-9]\d{0,15})-\d{4}-(?:0[1-9]|1[0-2])\.jsonl$/;
const sqliteName = /^(history|recommend)-([1-9]\d{0,15})\.sqlite(?:-(wal|shm|journal))?$/;
const deviceName = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i;
const limits = { entries: 8192, files: 4096, users: 256, data: 4 * 1024 ** 3,
    sqlite: 1024 ** 3, signals: 128 * 1024 ** 2, mixes: 128 * 1024 ** 2, session: 64 * 1024 ** 2,
    small: 8 * 1024 ** 2, line: 64 * 1024 };
const fail = (code) => { throw new Error(code); };
const need = (condition, code) => { if (!condition) fail(code); };
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameStamp = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const isId = (value) => Number.isSafeInteger(value) && value > 0;
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const decodeUtf8 = () => new TextDecoder('utf-8', { fatal: true });

function ordinary(path, kind) {
    const info = fs.lstatSync(path, { bigint: true });
    need(info[kind]() && !info.isSymbolicLink() && samePath(fs.realpathSync.native(path), path), 'legacy-path');
    return info;
}

function ordinaryRoot(path, names) {
    need(typeof path === 'string' && isAbsolute(path) && names.includes(basename(path)), 'legacy-path');
    const windows = process.platform === 'win32';
    if (windows) need(/^[a-z]:\\/i.test(path), 'legacy-path');
    let parent = windows ? path.slice(0, 3) : sep;
    ordinary(parent, 'isDirectory');
    for (const part of path.slice(parent.length).split(sep)) {
        need(part && part !== '.' && part !== '..' && (!windows ||
            !(/[<>:"|?*\/\p{Cc}]/u.test(part) || /[. ]$/.test(part) || deviceName.test(part))), 'legacy-path');
        parent = join(parent, part);
        ordinary(parent, 'isDirectory');
    }
    return parent;
}

function inside(parent, child) {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function scan(directory) {
    let before;
    try { before = ordinary(directory, 'isDirectory'); }
    catch (error) {
        if (error.code === 'ENOENT') return { directory: null, files: new Map() };
        throw error;
    }
    const files = new Map();
    const users = new Set();
    let count = 0;
    let bytes = 0n;
    const contents = fs.opendirSync(directory);
    try {
        for (let entry; (entry = contents.readSync());) {
            need(++count <= limits.entries, 'legacy-limit');
            const name = entry.name;
            if (name.endsWith('.tmp') && jsonName.test(name.slice(0, -4))) {
                // После аварии незавершённый временный файл может остаться навсегда.
                // Берём только ранее опубликованный JSON под блокировкой исходных файлов.
                const pending = ordinary(join(directory, name), 'isFile');
                need(pending.nlink === 1n && BigInt(Date.now()) - pending.mtimeMs > 600000n &&
                    fs.existsSync(join(directory, name.slice(0, -4))), 'legacy-busy');
                continue;
            }
            const match = jsonName.exec(name) || signalName.exec(name) || sqliteName.exec(name);
            if (!match) continue;
            const [, kind, id, suffix] = match;
            const user = Number(id);
            need(isId(user), 'legacy-user');
            need(suffix !== 'journal', 'legacy-busy');
            const info = ordinary(join(directory, name), 'isFile');
            const cap = kind === 'history' || kind === 'recommend' ? limits.sqlite : limits[kind] ?? limits.small;
            bytes += info.size;
            users.add(user);
            need(info.nlink === 1n, 'legacy-path');
            need(info.size <= BigInt(cap) && bytes <= BigInt(limits.data) &&
                files.size < limits.files && users.size <= limits.users, 'legacy-limit');
            files.set(name, { kind, user, suffix, info });
        }
    } finally { contents.closeSync(); }
    need(sameStamp(before, ordinary(directory, 'isDirectory')), 'legacy-changed');
    for (const [name, entry] of files) {
        if (entry.suffix) {
            const base = name.slice(0, -(entry.suffix.length + 1));
            need(files.has(base) && (entry.suffix !== 'shm' || files.has(base + '-wal')), 'legacy-busy');
        }
    }
    return { directory: before, files };
}

function sameSnapshot(a, b) {
    if (!a.directory || !b.directory) return a.directory === b.directory;
    if (!sameStamp(a.directory, b.directory) || a.files.size !== b.files.size) return false;
    return [...a.files].every(([name, entry]) => {
        const other = b.files.get(name);
        return other && sameStamp(entry.info, other.info);
    });
}

async function digestSource(file, entry, target) {
    need(sameStamp(entry.info, ordinary(file, 'isFile')), 'legacy-changed');
    const input = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        const unchanged = async () => {
            const info = await input.stat({ bigint: true });
            return info.isFile() && info.nlink === 1n && sameStamp(info, entry.info) &&
                sameStamp(info, ordinary(file, 'isFile'));
        };
        need(await unchanged(), 'legacy-changed');
        const output = target ? await fs.promises.open(target, 'wx') : null;
        try {
            const hash = createHash('sha256');
            let size = 0;
            for await (const chunk of input.createReadStream({ autoClose: false })) {
                size += chunk.length;
                need(size <= Number(entry.info.size), 'legacy-changed');
                hash.update(chunk);
                if (output) await output.writeFile(chunk);
            }
            need(size === Number(entry.info.size) && await unchanged(), 'legacy-changed');
            if (output) await output.sync();
            return hash.digest('hex');
        } finally { if (output) await output.close(); }
    } finally { await input.close(); }
}

function parseJson(text) {
    try { return JSON.parse(text); }
    catch { fail('legacy-json'); }
}

function validPosition(track, position) {
    const duration = Math.max(track.duration, track.full_duration);
    return duration === 0 || position <= duration;
}

function cleanJson(kind, raw, legacy) {
    let value;
    switch (kind) {
        case 'session':
            value = legacy.playback.cleanPlaybackSnapshot(raw);
            need(value && isId(raw.at) && value.position === raw.position &&
                validPosition(value.items[value.index].track, value.position), 'legacy-session');
            return { ...value, at: raw.at };
        case 'session-progress':
            value = legacy.playback.cleanPlaybackProgress(raw);
            need(value && value.position === raw.position, 'legacy-session');
            return value;
        case 'shelf':
            value = legacy.shelf.cleanShelf(raw);
            need(value && Array.isArray(raw.cards) && raw.cards.length === value.cards.length, 'legacy-json');
            return value;
        case 'journal':
            value = legacy.journal.cleanJournal(raw);
            need(Array.isArray(raw) && raw.length === value.length, 'legacy-json');
            return value;
        case 'mixes':
            value = legacy.playback.cleanMixes(raw);
            need(Array.isArray(raw) && raw.length === value.length && value.every((mix, i) =>
                isId(mix.at) && Array.isArray(raw[i].tracks) && raw[i].tracks.length === mix.tracks.length), 'legacy-json');
            return value;
        case 'exclusions':
            value = legacy.exclusions.cleanExclusionList(raw);
            need(object(raw) && Object.keys(value).every(key => !Object.hasOwn(raw, key) ||
                Array.isArray(raw[key]) && raw[key].length === value[key].length), 'legacy-json');
            return value;
        case 'taste-overrides':
            value = legacy.taste.cleanTasteOverrides(raw);
            need(object(raw) && Object.keys(value).every(key => Array.isArray(raw[key]) && raw[key].length === value[key].length), 'legacy-json');
            return value;
        default: fail('legacy-json');
    }
}

async function cleanSignals(file, validate) {
    const temp = file + '.checked';
    const output = await fs.promises.open(temp, 'wx');
    const decode = decodeUtf8();
    let count = 0;
    let rest = '';
    const clean = (line) => {
        if (!line.trim()) return '';
        need(line.length <= limits.line, 'legacy-limit');
        const raw = parseJson(line);
        const signal = validate(raw, Infinity);
        need(signal && (raw.v === undefined || [1, 2, 3, 4].includes(raw.v)), 'legacy-signals');
        count++;
        return JSON.stringify(signal) + '\n';
    };
    try {
        for await (const chunk of fs.createReadStream(file)) {
            const lines = (rest + decode.decode(chunk, { stream: true })).split('\n');
            rest = lines.pop();
            need(rest.length <= limits.line, 'legacy-limit');
            await output.writeFile(lines.map(clean).join(''));
        }
        await output.writeFile(clean(rest + decode.decode()));
        await output.sync();
    } finally { await output.close(); }
    fs.renameSync(temp, file);
    return count;
}

function signature(db) {
    return db.prepare('select type, name, tbl_name, sql from sqlite_schema order by name limit 128').all().map(row => {
        // ALTER TABLE сохраняет формат старого DDL. В plays нет строковых литералов.
        if (row.name === 'plays') row.sql = row.sql?.replace(/\s+/g, '').toLowerCase();
        return JSON.stringify(row);
    });
}

function expectedSchemas(target, legacy, requireHistory, requireRecommend) {
    const expected = {};
    if (requireHistory) {
        const sample = fs.mkdtempSync(join(target, '.schema-'));
        const index = new legacy.history.HistoryIndex(sample, { load: () => [] });
        try {
            index.sync(1);
            index.close();
            const db = new DatabaseSync(join(sample, 'history-1.sqlite'), { readOnly: true });
            try {
                const schemas = signature(db);
                expected.history = { version: legacy.history.HISTORY_SCHEMA, signatures: [schemas,
                    schemas.filter(row => !/"name":"(?:tracks_fts\w*|tracks_a[iud])"/.test(row))] };
            } finally { db.close(); }
        } finally {
            index.close();
            fs.rmSync(sample, { recursive: true });
        }
    }
    if (requireRecommend) {
        const migrate = legacy.recommend.RECOMMEND_MIGRATIONS;
        const db = new DatabaseSync(':memory:');
        try {
            for (const sql of migrate.flat()) db.exec(sql);
            expected.recommend = { version: migrate.length, signatures: [signature(db)] };
        } finally { db.close(); }
    }
    return expected;
}

function exactRead(fd, buffer, length, offset) {
    let read = 0;
    while (read < length) {
        const bytes = fs.readSync(fd, buffer, read, length - read, offset + read);
        need(bytes > 0, 'legacy-wal');
        read += bytes;
    }
}

function matchesChecksum(frame, page, littleEndian, previous) {
    const word = littleEndian ? (offset) => frame.readUInt32LE(offset) : (offset) => frame.readUInt32BE(offset);
    let [first, second] = previous;
    const pair = (offset) => {
        first = (first + word(offset) + second) >>> 0;
        second = (second + word(offset + 4) + first) >>> 0;
    };
    pair(0);
    for (let offset = 24; offset < page + 24; offset += 8) pair(offset);
    return first === frame.readUInt32BE(16) && second === frame.readUInt32BE(20);
}

function walFrames(wal, size) {
    if (size === 0) return 0;
    const header = Buffer.alloc(32);
    const fd = fs.openSync(wal, 'r');
    try {
        exactRead(fd, header, header.length, 0);
        const magic = header.readUInt32BE(0);
        const page = header.readUInt32BE(8);
        need((magic === 0x377f0682 || magic === 0x377f0683) && page >= 512 && page <= 65536 &&
            (page & (page - 1)) === 0, 'legacy-wal');
        const frameSize = page + 24;
        const physical = (size - header.length) / frameSize;
        need(Number.isInteger(physical) && physical >= 0, 'legacy-wal');
        const salt = header.readUInt32BE(16);
        let lastSalt = header.readUInt32BE(20);
        let lastChecksum = [header.readUInt32BE(24), header.readUInt32BE(28)];
        let old = 0;
        let current = 0;
        const perBlock = Math.floor(256 * 1024 / frameSize);
        const block = Buffer.allocUnsafe(perBlock * frameSize);
        for (let start = 0; start < physical; start += perBlock) {
            const count = Math.min(physical - start, perBlock);
            exactRead(fd, block, count * frameSize, header.length + start * frameSize);
            for (let i = 0; i < count; i++) {
                const frame = block.subarray(i * frameSize, (i + 1) * frameSize);
                const generation = (salt - frame.readUInt32BE(8)) >>> 0;
                const secondSalt = frame.readUInt32BE(12);
                // После RESTART SQLite может оставить хвост прежних поколений.
                need(generation >= old && generation < 0x80000000 &&
                    (generation !== old || secondSalt === lastSalt), 'legacy-wal');
                if (generation === 0) {
                    current++;
                    lastChecksum = [frame.readUInt32BE(16), frame.readUInt32BE(20)];
                } else if (old === 0) {
                    need(current > 0 && !matchesChecksum(frame, page, magic === 0x377f0682, lastChecksum), 'legacy-wal');
                }
                old = generation;
                lastSalt = secondSalt;
            }
        }
        return current;
    } finally { fs.closeSync(fd); }
}

function verifyDb(file, kind, expected, wal) {
    const frames = wal ? walFrames(file + '-wal', Number(wal.info.size)) : 0;
    const db = new DatabaseSync(file, { allowExtension: false, timeout: 1000 });
    try {
        db.exec('pragma trusted_schema=off');
        need(db.prepare('pragma user_version').get().user_version === expected.version, 'legacy-schema');
        const actual = signature(db);
        need(expected.signatures.some(rows => rows.length === actual.length && rows.every((row, i) => row === actual[i])), 'legacy-schema');
        if (wal) {
            // SQLite игнорирует хвост с ошибкой. Сверяем принятые кадры с полным WAL.
            const status = db.prepare('pragma wal_checkpoint(FULL)').get();
            need(status.busy === 0 && status.log === frames && status.checkpointed === frames, 'legacy-wal');
        }
        const checked = db.prepare('pragma integrity_check(1)').all();
        need(checked.length === 1 && checked[0].integrity_check === 'ok', 'legacy-sqlite');
        // Снимок публикуется без вспомогательных файлов SQLite.
        need(db.prepare('pragma journal_mode=delete').get().journal_mode === 'delete', 'legacy-sqlite');
        return kind === 'history' ? db.prepare('select count(*) as count from plays').get().count : 0;
    } finally { db.close(); }
}

function loadLegacy(directory) {
    const load = (name) => require(join(directory, 'services', name + '.js'));
    return { history: load('historyIndex'), recommend: load('recommendStore'), signals: load('waveSignals'),
        playback: load('playbackStore'), shelf: load('waveShelf'), journal: load('waveJournal'),
        exclusions: load('waveExclusions'), taste: load('tasteModel') };
}

async function stageLegacyData({ source, storage, legacyDirectory = join(__dirname, 'legacy') }) {
    source = ordinaryRoot(source, ['soundcloud-desktop', 'soundcloud-desktop-data']);
    storage = ordinaryRoot(storage, ['StorageV1']);
    need(!inside(source, storage) && !inside(storage, source) && isAbsolute(legacyDirectory), 'legacy-path');
    need(fs.readdirSync(storage).length === 0, 'legacy-storage');
    const wave = join(source, 'wave');
    const initial = scan(wave);
    if (!initial.files.size) {
        need(sameSnapshot(initial, scan(wave)), 'legacy-changed');
        return { users: [], files: 0, plays: 0 };
    }
    const legacy = loadLegacy(legacyDirectory);
    const target = join(storage, 'wave');
    fs.mkdirSync(target);
    const owned = ordinary(target, 'isDirectory');
    try {
        const copied = new Map();
        for (const [name, entry] of initial.files) {
            const file = join(wave, name);
            copied.set(name, await digestSource(file, entry, entry.suffix === 'shm' ? null : join(target, name)));
        }
        // Хост держит файлы открытыми для чтения. Повторный обход ловит новые файлы и смену снимка.
        need(sameSnapshot(initial, scan(wave)), 'legacy-changed');
        for (const [name, entry] of initial.files) {
            need(await digestSource(join(wave, name), entry, null) === copied.get(name), 'legacy-changed');
        }
        need(sameSnapshot(initial, scan(wave)), 'legacy-changed');

        const snapshots = new Map();
        const progress = new Map();
        const indexed = new Map();
        const signaled = new Map();
        const main = [...initial.files].filter(([, entry]) => !entry.suffix);
        const expected = expectedSchemas(target, legacy, main.some(([, entry]) => entry.kind === 'history'),
            main.some(([, entry]) => entry.kind === 'recommend'));
        for (const [name, { kind, user }] of main) {
            const file = join(target, name);
            if (expected[kind]) {
                const count = verifyDb(file, kind, expected[kind], initial.files.get(name + '-wal'));
                if (kind === 'history') indexed.set(user, count);
            } else if (kind === 'signals') {
                const count = await cleanSignals(file, legacy.signals.validateSignal);
                signaled.set(user, (signaled.get(user) ?? 0) + count);
            } else {
                const value = cleanJson(kind, parseJson(decodeUtf8().decode(fs.readFileSync(file))), legacy);
                if (kind === 'session') snapshots.set(user, value);
                if (kind === 'session-progress') progress.set(user, value);
                fs.writeFileSync(file, JSON.stringify(value));
            }
        }
        const discarded = new Set();
        for (const [user, value] of progress) {
            const snapshot = snapshots.get(user);
            const track = snapshot?.items[value.index]?.track;
            if (!track || value.count !== snapshot.items.length || track.id !== value.current || !validPosition(track, value.position)) {
                const name = 'session-progress-' + user + '.json';
                fs.unlinkSync(join(target, name));
                discarded.add(name);
            }
        }
        const remaining = main.filter(([name]) => !discarded.has(name));
        const users = new Set(remaining.map(([, entry]) => entry.user));
        const names = new Set(remaining.map(([name]) => name));
        const actual = fs.readdirSync(target);
        need(actual.length === names.size && actual.every(name => names.has(name)), 'legacy-storage');
        // Журнал и индекс могут содержать одни и те же события.
        const plays = [...users].reduce((sum, user) => sum + Math.max(indexed.get(user) ?? 0, signaled.get(user) ?? 0), 0);
        return { users: [...users].sort((a, b) => a - b), files: actual.length, plays };
    } catch (error) {
        if (sameFile(owned, ordinary(target, 'isDirectory'))) fs.rmSync(target, { recursive: true });
        throw error;
    }
}

module.exports = { stageLegacyData };
