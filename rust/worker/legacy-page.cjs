'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { tmpdir } = require('node:os');
const { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } = require('node:path');

const sourcePrefix = Buffer.from('_https://soundcloud.com\0\x01', 'ascii');
const keys = ['scDesktopWave', 'scDesktopWavePins', 'scDesktopWaveMoods', 'scDesktopWavePlaylistMoods'];
const limits = [64 * 1024, 128 * 1024, 512 * 1024, 2 * 1024 * 1024];
const moods = ['happy', 'sad', 'aggressive', 'calm', 'energetic'];
const reserved = new Set([
    'account', 'accounts', 'activate', 'albums', 'artists', 'auth', 'authorize', 'callback', 'charts',
    'comments', 'connect', 'creators', 'discover', 'email-preferences', 'embed', 'feed', 'followers',
    'following', 'imprint', 'jobs', 'likes', 'login', 'logout', 'messages', 'mobile', 'notifications',
    'oauth', 'oauth2', 'pages', 'password', 'people', 'popular-tracks', 'pro', 'recommended',
    'recover', 'register', 'reposts', 'reset', 'search', 'sets', 'settings', 'sign-in', 'sign-up',
    'signin', 'signup', 'spotlight', 'stations', 'stream', 'tags', 'terms-of-use', 'toptracks',
    'tracks', 'upload', 'verify', 'widgets', 'you',
]);
const bannedKeys = new Set(['__proto__', 'prototype', 'constructor', 'hasownproperty', 'isprototypeof',
    'propertyisenumerable', 'tostring', 'tolocalestring', 'valueof', '__definegetter__',
    '__definesetter__', '__lookupgetter__', '__lookupsetter__']);
const fileName = /^(?:CURRENT|MANIFEST-\d{6,20}|\d{6,20}\.(?:log|ldb|sst))$/;
const tempName = /^(?:LOCK|LOG|LOG\.old|\d{6,20}\.dbtmp)$/;
const maxBytes = 128 * 1024 * 1024;
const maxFile = 32 * 1024 * 1024;
const maxFiles = 512;
const maxEntries = 1024;
const windows = process.platform === 'win32';
const noFollow = fs.constants.O_NOFOLLOW ?? 0;
const samePath = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
const fail = () => { throw new Error('legacy-page'); };
const need = (condition) => { if (!condition) fail(); };
const isId = value => Number.isSafeInteger(value) && value > 0;
const plain = value => !!value && typeof value === 'object'
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const own = (value, key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
};

function safeText(value, length) {
    if (typeof value !== 'string' || value.length > length
        || /[\p{Cc}\u202a-\u202e\u2066-\u2069]|\/\/|www\.|soundcloud\.com\b|(?:https?|file|javascript|data|mailto):|[\p{L}\d._%+-]+@[\p{L}\d.-]+\.[\p{L}]{2,}|(?:secret[_-]?token|access[_-]?token|password|authorization)\s*[:=]/iu.test(value)) return '';
    return value.trim();
}

function genre(value) {
    const text = safeText(value, 180);
    if (!text || !/^[\p{L}\p{M}\p{N} &+_.’'(),:;/|–—-]+$/u.test(text)) return '';
    const genres = text.split(/[/,;|]+/).map(part => part.trim());
    if (genres.length > 4 || genres.some(part => part.length > 40 || !/[\p{L}\p{N}]/u.test(part))) return '';
    return text;
}

function cleanWave(value) {
    if (!plain(value)) return undefined;
    const out = {};
    const mode = own(value, 'mode');
    if (mode === 'fresh' || mode === 'similar') out.mode = mode;
    const selected = own(value, 'genre');
    const title = genre(selected);
    if (selected === null || title) out.genre = title || null;
    const recent = own(value, 'recentGenres');
    if (Array.isArray(recent)) {
        const list = [];
        for (let i = 0; i < Math.min(6, recent.length); i++) {
            const item = genre(own(recent, String(i)));
            if (item && !list.includes(item)) list.push(item);
        }
        out.recentGenres = list;
    }
    const preset = own(value, 'preset');
    if (preset === null || moods.includes(preset)) out.preset = preset;
    return Object.keys(out).length ? out : undefined;
}

function publicPin(value, kind) {
    if (typeof value !== 'string' || value.length > 511) return '';
    const match = /^(?:https:\/\/soundcloud\.com)?\/([a-z0-9_-]{1,255})(?:\/sets\/([a-z0-9_-]{1,236}))?\/?$/i.exec(value);
    if (!match) return '';
    const [, owner, playlist] = match;
    if (reserved.has(owner.toLowerCase()) || Boolean(playlist) !== (kind === 'playlist')) return '';
    return 'https://soundcloud.com/' + owner + (playlist ? '/sets/' + playlist : '');
}

function cleanPins(value) {
    if (!Array.isArray(value)) return undefined;
    const pins = [];
    const seen = new Set();
    for (let i = 0; i < Math.min(64, value.length) && pins.length < 12; i++) {
        const item = own(value, String(i));
        if (!plain(item)) continue;
        const kind = own(item, 'kind');
        if (kind !== 'artist' && kind !== 'playlist' && kind !== 'genre') continue;
        const name = own(item, 'title');
        const title = kind === 'genre' ? genre(name) : safeText(name, 120);
        const url = kind === 'genre' ? '' : publicPin(own(item, 'url'), kind);
        if (!title || (kind !== 'genre' && !url)) continue;
        const id = kind + ':' + (url || title).toLowerCase();
        if (seen.has(id)) continue;
        seen.add(id);
        pins.push({ kind, url, title });
    }
    return pins;
}

function cleanMarks(value, validKey) {
    const out = {};
    if (!plain(value)) return out;
    let seen = 0;
    for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        if (++seen > 400) break;
        if (!validKey(key) || bannedKeys.has(key.toLowerCase())) continue;
        const count = own(value, key);
        if (Number.isFinite(count) && count > 0) out[key] = Math.min(count, 10);
    }
    return out;
}

function cleanMoods(value) {
    if (!plain(value)) return undefined;
    const out = {};
    for (const mood of moods) {
        const marks = own(value, mood);
        if (!plain(marks)) continue;
        out[mood] = {
            a: cleanMarks(own(marks, 'a'), key => /^[1-9]\d{0,15}$/.test(key) && isId(Number(key))),
            t: cleanMarks(own(marks, 't'), key =>
                /^[\p{L}\p{M}\p{N} &+_.’'-]{1,80}$/u.test(key) && /[\p{L}\p{N}]/u.test(key)),
        };
    }
    return out;
}

function cleanPlaylistMoods(value) {
    if (!Array.isArray(value)) return undefined;
    const rows = new Map();
    for (let i = Math.max(0, value.length - 5000); i < value.length; i++) {
        const row = own(value, String(i));
        if (!Array.isArray(row) || row.length !== 6) continue;
        const id = own(row, '0');
        if (!isId(id)) continue;
        const scores = [1, 2, 3, 4, 5].map(index => own(row, String(index)));
        if (!scores.every(score => Number.isFinite(score) && score >= 0 && score <= 1)) continue;
        rows.delete(id);
        rows.set(id, [id, ...scores]);
    }
    return [...rows.values()];
}

const cleaners = [cleanWave, cleanPins, cleanMoods, cleanPlaylistMoods];

function sanitizePage(value) {
    const out = {};
    if (plain(value)) {
        for (const [index, key] of keys.entries()) {
            const clean = cleaners[index](own(value, key));
            if (clean !== undefined) out[key] = clean;
        }
    }
    return out;
}

function isInside(parent, child) {
    const lex = relative(parent, child);
    return lex === '' || (!isAbsolute(lex) && lex !== '..' && !lex.startsWith('..' + sep));
}

function stat(path, type) {
    const info = fs.lstatSync(path, { bigint: true });
    need(info[type]() && !info.isSymbolicLink() && samePath(fs.realpathSync.native(path), path));
    if (type === 'isFile') need(info.nlink === 1n);
    return info;
}

function ordinaryRoot(directory) {
    need(typeof directory === 'string' && isAbsolute(directory) && samePath(resolve(directory), directory));
    if (windows) need(/^[a-z]:\\/i.test(directory));
    let current = parse(directory).root;
    stat(current, 'isDirectory');
    for (const part of directory.slice(current.length).split(sep)) {
        need(part && !/[. ]$/.test(part) && !/[:*?"<>|\p{Cc}]/u.test(part)
            && !/^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i.test(part));
        current = join(current, part);
        stat(current, 'isDirectory');
    }
    return current;
}

function optionalDirectory(parent, dir) {
    const path = join(parent, dir);
    try { stat(path, 'isDirectory'); return path; }
    catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

const sameIdentity = (first, next) => first.dev === next.dev && first.ino === next.ino;
const sameStamp = (first, next) => sameIdentity(first, next) && first.size === next.size
    && first.mtimeNs === next.mtimeNs && first.ctimeNs === next.ctimeNs;

function snapshot(dbPath) {
    const directory = stat(dbPath, 'isDirectory');
    const files = new Map();
    let entries = 0;
    let bytes = 0n;
    const dir = fs.opendirSync(dbPath);
    try {
        for (let entry; (entry = dir.readSync()); ) {
            need(++entries <= maxEntries);
            if (tempName.test(entry.name)) continue;
            need(fileName.test(entry.name) && files.size < maxFiles);
            const info = stat(join(dbPath, entry.name), 'isFile');
            const cap = entry.name === 'CURRENT' ? 128 : maxFile;
            bytes += info.size;
            need(info.size <= BigInt(cap) && bytes <= BigInt(maxBytes));
            files.set(entry.name, info);
        }
    } finally { dir.closeSync(); }
    need(files.has('CURRENT') && sameStamp(directory, stat(dbPath, 'isDirectory')));
    return { directory, files };
}

function copyOrVerify(path, info, target) {
    need(sameStamp(info, stat(path, 'isFile')));
    const fd = fs.openSync(path, fs.constants.O_RDONLY | noFollow);
    try {
        const check = () => {
            const actual = fs.fstatSync(fd, { bigint: true });
            need(actual.isFile() && actual.nlink === 1n && sameStamp(info, actual) && sameStamp(info, stat(path, 'isFile')));
        };
        check();
        const to = target ? fs.openSync(target, 'wx', 0o600) : null;
        try {
            const buffer = Buffer.allocUnsafe(64 * 1024);
            const hash = createHash('sha256');
            let bytes = 0;
            for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)); ) {
                bytes += n;
                need(bytes <= Number(info.size));
                const chunk = buffer.subarray(0, n);
                hash.update(chunk);
                if (to !== null) fs.writeFileSync(to, chunk);
            }
            need(bytes === Number(info.size));
            check();
            return hash.digest('hex');
        } finally { if (to !== null) fs.closeSync(to); }
    } finally { fs.closeSync(fd); }
}

// Validate physical framing and checksums without decoding stored records.
// The LevelDB reader can skip corrupt log records when paranoid checks are unavailable.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    let crc = value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0x82f63b78 : 0);
    return crc;
});

function maskedCrc(bytes, from, to) {
    let crc = 0xffffffff;
    for (let i = from; i < to; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    crc ^= 0xffffffff;
    return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

function checkJournal(bytes) {
    let fragmented = false;
    for (let block = 0; block < bytes.length; block += 32768) {
        const end = Math.min(block + 32768, bytes.length);
        let offset = block;
        while (offset + 7 <= end) {
            const length = bytes.readUInt16LE(offset + 4);
            const type = bytes[offset + 6];
            const checksum = bytes.readUInt32LE(offset);
            if (checksum === 0 && length === 0 && type === 0) break;
            const next = offset + 7 + length;
            need(next <= end && maskedCrc(bytes, offset + 6, next) === checksum);
            need(fragmented ? (type === 3 || type === 4) : (type === 1 || type === 2));
            fragmented = type === 2 || type === 3;
            offset = next;
        }
        for (; offset < end; offset++) need(bytes[offset] === 0);
    }
    need(!fragmented);
}

function varint(reader) {
    let value = 0;
    for (let shift = 0; shift < 53; shift += 7) {
        need(reader.offset < reader.end);
        const byte = reader.bytes[reader.offset++];
        value += (byte & 127) * 2 ** shift;
        if (byte < 128) {
            need(Number.isSafeInteger(value));
            return value;
        }
    }
    fail();
}

function blockHandle(reader) {
    return [varint(reader), varint(reader)];
}

function tableBlock(bytes, [offset, size], end) {
    need(offset <= end && size <= end - offset - 5);
    const type = bytes[offset + size];
    need(type === 0 || type === 1);
    need(maskedCrc(bytes, offset, offset + size + 1) === bytes.readUInt32LE(offset + size + 1));
    return { type, bytes: bytes.subarray(offset, offset + size) };
}

// Decode only table index blocks. Compressed data blocks remain opaque.
function unpackIndex(block) {
    if (block.type === 0) return block.bytes;
    const encoded = block.bytes;
    const reader = { bytes: encoded, offset: 0, end: encoded.length };
    const size = varint(reader);
    need(size <= 4 * 1024 * 1024);
    const index = Buffer.allocUnsafe(size);
    let out = 0;
    while (reader.offset < reader.end) {
        const tag = encoded[reader.offset++];
        const type = tag & 3;
        if (type === 0) {
            let length = tag >>> 2;
            if (length >= 60) {
                const extra = length - 59;
                need(reader.offset + extra <= reader.end);
                length = encoded.readUIntLE(reader.offset, extra);
                reader.offset += extra;
            }
            length++;
            need(length <= reader.end - reader.offset && length <= size - out);
            encoded.copy(index, out, reader.offset, reader.offset + length);
            reader.offset += length;
            out += length;
        } else {
            const extra = type === 1 ? 1 : type === 2 ? 2 : 4;
            need(reader.offset + extra <= reader.end);
            const offset = encoded.readUIntLE(reader.offset, extra) + (type === 1 ? (tag & 224) << 3 : 0);
            const length = type === 1 ? ((tag >>> 2) & 7) + 4 : (tag >>> 2) + 1;
            reader.offset += extra;
            need(offset > 0 && offset <= out && length <= size - out);
            for (let i = 0; i < length; i++, out++) index[out] = index[out - offset];
        }
    }
    need(out === size);
    return index;
}

function indexBlocks(block, visit) {
    const index = unpackIndex(block);
    need(index.length >= 8 && index.length <= 4 * 1024 * 1024);
    const restarts = index.readUInt32LE(index.length - 4);
    const end = index.length - (restarts + 1) * 4;
    need(restarts > 0 && end >= 0);
    const reader = { bytes: index, offset: 0, end };
    let previousKeyLength = 0;
    while (reader.offset < end) {
        const shared = varint(reader);
        const suffix = varint(reader);
        const length = varint(reader);
        need(shared <= previousKeyLength && suffix <= end - reader.offset && length <= end - reader.offset - suffix);
        reader.offset += suffix;
        const handleReader = { bytes: index, offset: reader.offset, end: reader.offset + length };
        const handle = blockHandle(handleReader);
        need(handleReader.offset === handleReader.end);
        visit(handle);
        reader.offset = handleReader.end;
        previousKeyLength = shared + suffix;
    }
}

function checkTable(bytes) {
    const footer = bytes.length - 48;
    need(footer >= 0 && bytes.readBigUInt64LE(bytes.length - 8) === 0xdb4775248b80fb57n);
    const reader = { bytes, offset: footer, end: footer + 40 };
    const meta = blockHandle(reader);
    const index = blockHandle(reader);
    need(meta[0] + meta[1] + 5 <= index[0]);
    const metadata = [];
    indexBlocks(tableBlock(bytes, meta, index[0]), handle => {
        need(metadata.length < 16);
        metadata.push(handle);
    });
    let end = 0;
    let count = 0;
    indexBlocks(tableBlock(bytes, index, footer), handle => {
        need(++count <= 65_536 && handle[0] >= end);
        tableBlock(bytes, handle, meta[0]);
        end = handle[0] + handle[1] + 5;
    });
    for (const handle of metadata.sort((a, b) => a[0] - b[0])) {
        need(handle[0] >= end);
        tableBlock(bytes, handle, meta[0]);
        end = handle[0] + handle[1] + 5;
    }
}
function copyDatabase(dbPath, target) {
    const before = snapshot(dbPath);
    const hashes = new Map();
    for (const [name, info] of before.files) hashes.set(name, copyOrVerify(join(dbPath, name), info, join(target, name)));
    for (const [name, info] of before.files) need(copyOrVerify(join(dbPath, name), info) === hashes.get(name));
    const after = snapshot(dbPath);
    need(sameStamp(before.directory, after.directory) && after.files.size === before.files.size);
    for (const [name, info] of before.files) need(after.files.has(name) && sameStamp(info, after.files.get(name)));

    // CURRENT selects a manifest using a filename; never pass a path from the archive to LevelDB.
    const current = fs.readFileSync(join(target, 'CURRENT')).toString('latin1');
    const selected = /^(MANIFEST-\d{6,20})\n$/.exec(current);
    need(selected && current === selected[1] + '\n' && before.files.has(selected[1]));
    for (const name of before.files.keys()) {
        if (name === 'CURRENT') continue;
        const bytes = fs.readFileSync(join(target, name));
        if (/\.(?:ldb|sst)$/.test(name)) checkTable(bytes);
        else checkJournal(bytes);
    }
}

function decodeValue(bytes, limit) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > limit) return undefined;
    let text;
    if (bytes[0] === 1) text = bytes.subarray(1).toString('latin1');
    else if (bytes[0] === 0 && bytes.length % 2 === 1) {
        try { text = new TextDecoder('utf-16le', { fatal: true }).decode(bytes.subarray(1)); }
        catch { return undefined; }
    } else return undefined;
    try { return JSON.parse(text); }
    catch { return undefined; }
}

function cleanup(target, original) {
    need(sameIdentity(original, stat(target, 'isDirectory')));
    // LevelDB only creates regular files in this private directory.
    for (const name of fs.readdirSync(target)) {
        need(fileName.test(name) || tempName.test(name));
        const path = join(target, name);
        stat(path, 'isFile');
        fs.unlinkSync(path);
    }
    fs.rmdirSync(target);
}

function profileDirectory(storage) {
    let path = storage;
    while (dirname(path) !== path) {
        if (basename(path).toLowerCase() === 'volnapreview') return path;
        path = dirname(path);
    }
    return storage;
}

async function readLegacyPage({ source, storage, legacyDirectory }) {
    try {
        source = ordinaryRoot(source);
        const local = optionalDirectory(source, 'Local Storage');
        const dbPath = local && optionalDirectory(local, 'leveldb');
        if (!dbPath) return {};
        storage = ordinaryRoot(storage);
        need(!isInside(source, storage) && !isInside(storage, source));
        const tempRoot = ordinaryRoot(tmpdir());
        const profile = profileDirectory(storage);
        need(!isInside(source, tempRoot) && !isInside(profile, tempRoot));
        const temp = fs.mkdtempSync(join(tempRoot, 'volna-legacy-page-'));
        const original = stat(temp, 'isDirectory');
        try {
            need(!isInside(temp, source) && !isInside(temp, profile));
            copyDatabase(dbPath, temp);
            const { ClassicLevel } = require(join(legacyDirectory, 'node_modules', 'classic-level'));
            const db = new ClassicLevel(temp, {
                createIfMissing: false, keyEncoding: 'buffer', valueEncoding: 'buffer',
            });
            try {
                await db.open();
                const values = await db.getMany(keys.map(key => Buffer.concat([sourcePrefix, Buffer.from(key, 'ascii')])),
                    { fillCache: false });
                return sanitizePage(Object.fromEntries(keys.map((key, index) => [key, decodeValue(values[index], limits[index])])));
            } finally { await db.close(); }
        } finally { cleanup(temp, original); }
    } catch { fail(); }
}

module.exports = { readLegacyPage, sanitizePage };
