'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve, dirname } = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { readLegacyPage, sanitizePage } = require('../worker/legacy-page.cjs');

const legacyDirectory = resolve(__dirname, '../tools/level-reader');
const { ClassicLevel } = require(join(legacyDirectory, 'node_modules', 'classic-level'));
const setting = 'scDesktopWave';
const pins = 'scDesktopWavePins';
const moods = 'scDesktopWaveMoods';
const playlist = 'scDesktopWavePlaylistMoods';

const key = (name, origin = 'https://soundcloud.com') => Buffer.from('_' + origin + '\0\x01' + name, 'ascii');
const value = (input, wide = false) => Buffer.concat([
    Buffer.from([wide ? 0 : 1]), Buffer.from(JSON.stringify(input), wide ? 'utf16le' : 'latin1'),
]);

function fixture(t) {
    const parent = fs.realpathSync.native(tmpdir());
    const root = fs.mkdtempSync(join(parent, 'volna-legacy-page-test-'));
    const source = join(root, 'soundcloud-desktop');
    const storage = join(root, 'VolnaPreview', 'staging');
    const dbPath = join(source, 'Local Storage', 'leveldb');
    const temporary = join(root, 'Temp');
    const envKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';
    const prior = process.env[envKey];
    fs.mkdirSync(source);
    fs.mkdirSync(storage, { recursive: true });
    fs.mkdirSync(temporary);
    process.env[envKey] = temporary;
    t.after(() => {
        if (prior === undefined) delete process.env[envKey];
        else process.env[envKey] = prior;
        if (dirname(root) === parent && fs.realpathSync.native(root) === root) fs.rmSync(root, { recursive: true });
    });
    return { source, storage, dbPath, temporary, envKey, legacyDirectory };
}

function assertClean(f) {
    assert.deepEqual(fs.readdirSync(f.storage), []);
    assert.deepEqual(fs.readdirSync(f.temporary), []);
}

async function database(path, write) {
    const db = new ClassicLevel(path, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
    try { await db.open(); await write(db); }
    finally { await db.close(); }
}

function hashes(root) {
    return fs.readdirSync(root).sort().map(name => (
        [name, createHash('sha256').update(fs.readFileSync(join(root, name))).digest('hex')]
    ));
}

test('reads exact SoundCloud keys from a journal and preserves their valid formats', async t => {
    const f = fixture(t);
    await database(f.dbPath, async db => {
        await db.batch([
            { type: 'put', key: key(setting), value: value({
                mode: 'fresh', genre: 'Café House / D’n’B', recentGenres: ['Café House'], preset: 'calm',
                auth: 'must-not-copy',
            }, true) },
            { type: 'put', key: key(pins), value: value([
                { kind: 'artist', url: 'https://soundcloud.com/artist', title: 'Café Band' },
                { kind: 'genre', url: '', title: 'Soul: Groove' },
            ]) },
            { type: 'put', key: key(moods), value: value({ calm: { a: { '23': 2 }, t: { house: 1.25 } } }) },
            { type: 'put', key: key(playlist), value: value([[456, 0, 0.4, 1, 0.1, 0]]) },
            { type: 'put', key: key('secret_token'), value: value({ forbidden: 'must-not-copy' }) },
            { type: 'put', key: key(setting, 'https://soundcloud.com.attacker.test'), value: value({ genre: 'Wrong origin' }) },
            { type: 'put', key: key(setting, 'https://soundcloud.com/'), value: value({ genre: 'Wrong suffix' }) },
        ]);
    });
    assert.ok(fs.readdirSync(f.dbPath).some(file => /^\d+\.log$/.test(file)));
    const before = hashes(f.dbPath);
    assert.deepEqual(await readLegacyPage(f), {
        [setting]: { mode: 'fresh', genre: 'Café House / D’n’B', recentGenres: ['Café House'], preset: 'calm' },
        [pins]: [
            { kind: 'artist', url: 'https://soundcloud.com/artist', title: 'Café Band' },
            { kind: 'genre', url: '', title: 'Soul: Groove' },
        ],
        [moods]: { calm: { a: { '23': 2 }, t: { house: 1.25 } } },
        [playlist]: [[456, 0, 0.4, 1, 0.1, 0]],
    });
    assert.deepEqual(hashes(f.dbPath), before);
    assertClean(f);
});

test('applies journal overwrites and tombstones over compacted table values', async t => {
    const f = fixture(t);
    await database(f.dbPath, async db => {
        await db.put(key(setting), value({ genre: 'First' }));
        await db.put(key(pins), value([{ kind: 'artist', url: '/old', title: 'Deleted pin' }]));
        await db.put(key(playlist), value([[7, 0, 0.1, 0.2, 0.3, 0.4]]));
        await db.compactRange(Buffer.from([0]), Buffer.from([255]));
    });
    assert.ok(fs.readdirSync(f.dbPath).some(file => /\.(ldb|sst)$/.test(file)));
    await database(f.dbPath, async db => {
        await db.del(key(pins));
        await db.put(key(setting), value({ genre: 'Final' }));
    });
    assert.deepEqual(await readLegacyPage(f), {
        [setting]: { genre: 'Final' },
        [playlist]: [[7, 0, 0.1, 0.2, 0.3, 0.4]],
    });
    assertClean(f);
});

test('sanitizer copies data properties and filters private links, credentials and oversized values', () => {
    const input = JSON.parse('{"__proto__":{"bad":1}}');
    Object.defineProperty(input, 'scDesktopWave', { get() { throw new Error('getter called'); }, enumerable: true });
    assert.deepEqual(sanitizePage(input), {});
    const valid = sanitizePage({
        [setting]: {
            mode: 'other', genre: 'Techno — Deep / Drum & Bass', recentGenres: ['Rock', 'https://example.test/'],
            preset: 'empty', token: 'private',
        },
        [pins]: [
            { kind: 'artist', url: 'https://soundcloud.com/artist?secret_token=wrong', title: 'Private' },
            { kind: 'playlist', url: '/artist/sets/playlist/s-secret', title: 'Private' },
            { kind: 'artist', url: '/settings', title: 'Settings' },
            { kind: 'artist', url: 'https://user:pw@soundcloud.com/artist', title: 'Credentials' },
            { kind: 'artist', url: 'https://soundcloud.com.evil.test/artist', title: 'Another host' },
            { kind: 'artist', url: 'https://soundcloud.com/artist', title: 'contact@example.test' },
            { kind: 'playlist', url: '/artist/sets/playlist', title: 'Valid playlist' },
            { kind: 'playlist', url: 'https://soundcloud.com/Artist/sets/playlist', title: 'Duplicate' },
        ],
        [moods]: JSON.parse('{"calm":{"a":{"1":20,"-3":1},"t":{"deep house":2,"__proto__":9,"constructor":5,"https://bad.test":1}},"evil":{"a":{"1":3}}}'),
        [playlist]: [[1, 0, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0], [2, -1, 0, 0, 0, 0], [3, 1, 1, 1, 1]],
        apiToken: 'must-not-copy',
    });
    assert.deepEqual(valid, {
        [setting]: { genre: 'Techno — Deep / Drum & Bass', recentGenres: ['Rock'] },
        [pins]: [{ kind: 'playlist', url: 'https://soundcloud.com/artist/sets/playlist', title: 'Valid playlist' }],
        [moods]: { calm: { a: { '1': 10 }, t: { 'deep house': 2 } } },
        [playlist]: [[1, 1, 0, 0, 0, 0]],
    });
    assert.equal({}.bad, undefined);
});

test('invalid encoding and overly large individual values do not erase other valid settings', async t => {
    const f = fixture(t);
    await database(f.dbPath, async db => {
        await db.put(key(setting), value({ tooLong: 'x'.repeat(65 * 1024) }));
        await db.put(key(pins), Buffer.from([0, 0x5b, 0, 0x5d]));
        await db.put(key(moods), Buffer.from([1, 0x7b, 0x5b]));
        await db.put(key(playlist), value([[12, 0.2, 0.4, 0.6, 0.8, 1]]));
    });
    assert.deepEqual(await readLegacyPage(f), { [playlist]: [[12, 0.2, 0.4, 0.6, 0.8, 1]] });
    assertClean(f);
});

test('missing storage is empty, while malformed manifests and device aliases fail without traces', async t => {
    const f = fixture(t);
    assert.deepEqual(await readLegacyPage(f), {});
    fs.mkdirSync(f.dbPath, { recursive: true });
    fs.writeFileSync(join(f.dbPath, 'CURRENT'), '../outside\n');
    await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
    assertClean(f);
    const link = join(f.source, 'alias');
    fs.linkSync(join(f.dbPath, 'CURRENT'), link);
    await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
    assertClean(f);
});

for (const kind of ['journal', 'table']) {
    test('a corrupt ' + kind + ' fails closed and leaves the source unchanged', async t => {
        const f = fixture(t);
        await database(f.dbPath, async db => {
            await db.put(key(setting), value({ genre: 'Techno' }));
            if (kind === 'table') await db.compactRange(Buffer.from([0]), Buffer.from([255]));
        });
        const file = fs.readdirSync(f.dbPath).find(name => kind === 'table' ? /\.(ldb|sst)$/.test(name) : /^\d+\.log$/.test(name));
        const full = join(f.dbPath, file);
        const data = fs.readFileSync(full);
        data[8] ^= 0x40;
        fs.writeFileSync(full, data);
        const before = hashes(f.dbPath);
        await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
        assert.deepEqual(hashes(f.dbPath), before);
        assertClean(f);
    });
}

test('rejects a changed directory between copy and verification', async t => {
    const f = fixture(t);
    await database(f.dbPath, db => db.put(key(setting), value({ genre: 'Techno' })));
    const read = fs.readSync;
    let changed = false;
    t.mock.method(fs, 'readSync', (...args) => {
        const size = read(...args);
        if (!changed) {
            changed = true;
            fs.writeFileSync(join(f.dbPath, '999999.log'), 'a newly appeared journal', { flag: 'wx' });
        }
        return size;
    });
    await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
    assert.ok(changed);
    assertClean(f);
});

test('a reparse directory and a temporary directory inside the profile are rejected', async t => {
    const f = fixture(t);
    await database(f.dbPath, db => db.put(key(setting), value({ genre: 'Techno' })));
    process.env[f.envKey] = f.storage;
    await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
    process.env[f.envKey] = f.temporary;
    const redirected = join(f.temporary, 'elsewhere');
    fs.renameSync(f.dbPath, redirected);
    fs.symlinkSync(redirected, f.dbPath, 'junction');
    await assert.rejects(readLegacyPage(f), { message: 'legacy-page' });
    assert.deepEqual(fs.readdirSync(f.storage), []);
    assert.deepEqual(fs.readdirSync(f.temporary), ['elsewhere']);
});

test('deletes only the temporary directory created by this invocation', async t => {
    const f = fixture(t);
    const previous = join(f.temporary, 'volna-legacy-page-old');
    fs.mkdirSync(previous);
    fs.writeFileSync(join(previous, 'note'), 'preserve');
    await database(f.dbPath, db => db.put(key(setting), value({ genre: 'Honest Disco' })));
    assert.deepEqual(await readLegacyPage(f), { [setting]: { genre: 'Honest Disco' } });
    assert.deepEqual(fs.readdirSync(f.temporary), ['volna-legacy-page-old']);
    assert.equal(fs.readFileSync(join(previous, 'note'), 'utf8'), 'preserve');
});
