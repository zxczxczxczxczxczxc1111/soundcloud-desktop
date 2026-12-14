'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const { stageLegacyData } = require('../worker/legacy-data.cjs');

const scratch = fs.realpathSync(tmpdir());
const legacyDirectory = resolve(__dirname, '../../tsc');
const moduleAt = (name) => require(join(legacyDirectory, 'services', name + '.js'));
const { HistoryIndex } = moduleAt('historyIndex');
const { RecommendStore } = moduleAt('recommendStore');
const { WaveSignals } = moduleAt('waveSignals');
const { WaveShelf } = moduleAt('waveShelf');
const { WaveJournal } = moduleAt('waveJournal');
const { WaveExclusions } = moduleAt('waveExclusions');
const { TasteService } = moduleAt('tasteModel');
const { PlaybackStore } = moduleAt('playbackStore');
const user = 77201;
const other = 77208;
const song = { id: 501, title: 'Синтетическое название', duration: 200000, user_id: 713,
    user: { id: 713, username: 'Синтетический артист' } };
const at = Date.now() - 300000;
const signal = { at, id: song.id, artist: song.user_id, title: song.title, artistName: song.user.username,
    dur: 200000, pos: 195000, heard: 190000, end: 'done', source: 'wave:similar', why: 'similar',
    liked: true, likedNow: true, disliked: false, hiddenArtist: false, genre: 'techno', tags: 'dark',
    v: 4, endedBy: 'auto', origin: 'similar' };

function fixture(t, name = 'soundcloud-desktop') {
    const root = fs.mkdtempSync(join(scratch, 'legacy-data-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = join(root, name);
    const wave = join(source, 'wave');
    const storage = join(root, 'staging', 'StorageV1');
    fs.mkdirSync(wave, { recursive: true });
    fs.mkdirSync(storage, { recursive: true });
    return { root, source, wave, storage, target: join(storage, 'wave'),
        stage: () => stageLegacyData({ source, storage, legacyDirectory }) };
}

function contents(folder) {
    return Object.fromEntries(fs.readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isFile()).sort((a, b) => a.name.localeCompare(b.name))
        .map(({ name }) => [name, createHash('sha256').update(fs.readFileSync(join(folder, name))).digest('hex')]));
}

function seed(wave) {
    const signals = new WaveSignals(wave);
    assert.equal(signals.add(user, [signal]), 1);
    assert.equal(signals.add(other, [{ ...signal, id: 502 }]), 1);
    signals.flush();
    const index = new HistoryIndex(wave, signals);
    assert.equal(index.sync(user), 1);
    assert.equal(new TasteService(wave, index, () => []).setRemoved(user, 'artist', song.user_id, true), true);
    index.close();
    const recommend = new RecommendStore(wave);
    assert.equal(recommend.recordUploads(user, [song]), 1);
    recommend.close();
    const journal = new WaveJournal(wave);
    journal.add(user, [song.id, 502]);
    journal.flush();
    assert.equal(new WaveExclusions(wave).set(user, 'track', { id: 502, title: 'Скрытый трек' }, true), true);
    const shelf = new WaveShelf(wave);
    assert.equal(shelf.save(user, { day: '2026-12-14', v: 1, cards: [{ kind: 'daily', ids: [song.id] }] }), true);
    const playback = new PlaybackStore(wave);
    assert.equal(playback.saveSession(user, { version: 1, index: 0, position: 1800, paused: true,
        items: [{ track: song, explicit: true, wave: false }], mode: 'similar' }), true);
    assert.equal(playback.saveSession(user, { version: 1, progress: true, index: 0, position: 48000,
        paused: true, count: 1, current: song.id }), true);
    playback.saveMix(user, 'Синтетическая подборка', [song]);
    playback.saveCatalog(user, [song]);
}

test('переносит проверенные музыкальные данные двух аккаунтов из 0.16.2 без изменения источника', async (t) => {
    const { source, wave, target, stage } = fixture(t);
    seed(wave);
    const main = join(wave, 'history-' + user + '.sqlite');
    const migrated = new DatabaseSync(main);
    // Такой файл мог начать жизнь на схеме 5 до работы в 0.16.2.
    migrated.exec('alter table plays drop column preset; alter table plays drop column tv; alter table plays drop column looped; pragma user_version=5');
    migrated.close();
    const upgraded = new HistoryIndex(wave, new WaveSignals(wave));
    upgraded.sync(user);
    upgraded.close();
    const progress = join(wave, 'session-progress-' + user + '.json');
    fs.writeFileSync(progress, JSON.stringify({ ...JSON.parse(fs.readFileSync(progress)), cookies: 'синтетическая приманка' }));
    fs.writeFileSync(join(source, 'preferences.json'), 'посторонний файл');
    fs.writeFileSync(join(wave, 'Cookies'), 'синтетическая приманка');
    fs.writeFileSync(join(wave, 'history-' + user + '.broken-1.sqlite'), 'повреждённая копия');
    fs.writeFileSync(join(wave, 'recommend-' + user + '.v2.sqlite'), 'копия прежней схемы');
    fs.writeFileSync(join(wave, 'exclusions-' + user + '.v1.json'), 'копия прежней схемы');
    const before = contents(wave);

    assert.deepEqual(await stage(), { users: [user, other], files: 11, plays: 2 });
    assert.deepEqual(contents(wave), before);
    assert.equal(fs.readFileSync(join(source, 'preferences.json'), 'utf8'), 'посторонний файл');
    assert.equal(Object.keys(contents(target)).some(name => /Cookies|\.broken|\.v[12]\.|catalog/.test(name)), false);
    assert.equal(JSON.parse(fs.readFileSync(join(target, 'session-progress-' + user + '.json'))).cookies, undefined);
    const playback = new PlaybackStore(target);
    assert.equal(playback.loadSession(user).position, 48000);
    assert.equal(playback.loadSession(other), null);
    assert.equal(playback.listMixes(user)[0].tracks[0].id, song.id);
    assert.deepEqual(new WaveJournal(target).load(user), [501, 502]);
    assert.equal(new WaveSignals(target).load(other)[0].id, 502);
    const stored = new DatabaseSync(join(target, 'history-' + user + '.sqlite'), { readOnly: true });
    try { assert.equal(stored.prepare('select title from tracks where id=?').get(song.id).title, song.title); }
    finally { stored.close(); }
});

test('использует завершённые кадры WAL на копии и не меняет ни один исходный файл', async (t) => {
    const { root, wave, target, stage } = fixture(t, 'soundcloud-desktop-data');
    const writer = join(root, 'synthetic-writer');
    const source = new RecommendStore(writer);
    source.recordUploads(user, [song]);
    source.close();
    const filename = 'recommend-' + user + '.sqlite';
    const db = new DatabaseSync(join(writer, filename));
    try {
        db.exec("pragma journal_mode=wal; pragma wal_autocheckpoint=0; update uploads set title='Название из WAL'");
        for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(join(writer, filename + suffix), join(wave, filename + suffix));
    } finally { db.close(); }
    const before = contents(wave);
    assert.deepEqual(await stage(), { users: [user], files: 1, plays: 0 });
    assert.deepEqual(contents(wave), before);
    assert.deepEqual(fs.readdirSync(target), [filename]);
    const copy = new DatabaseSync(join(target, filename), { readOnly: true });
    try { assert.equal(copy.prepare('select title from uploads').get().title, 'Название из WAL'); }
    finally { copy.close(); }
});

test('переносит актуальное поколение WAL после RESTART с сохранённым старым хвостом', async (t) => {
    const { root, wave, target, stage } = fixture(t);
    const writer = join(root, 'synthetic-writer');
    const source = new RecommendStore(writer);
    source.recordUploads(user, Array.from({ length: 800 }, (_, offset) => ({ ...song, id: song.id + offset })));
    source.close();
    const filename = 'recommend-' + user + '.sqlite';
    const wal = join(writer, filename + '-wal');
    const db = new DatabaseSync(join(writer, filename));
    try {
        db.exec("pragma journal_mode=wal; pragma wal_autocheckpoint=0; update uploads set title='Прежнее поколение'");
        const checkpoint = db.prepare('pragma wal_checkpoint(RESTART)').get();
        assert.ok(checkpoint.log > 1);
        const previous = fs.statSync(wal).size;
        db.prepare('update uploads set title=? where id=?').run('Новое поколение', song.id);
        assert.equal(fs.statSync(wal).size, previous);
        for (const suffix of ['', '-wal', '-shm']) fs.copyFileSync(join(writer, filename + suffix), join(wave, filename + suffix));
    } finally { db.close(); }
    const before = contents(wave);
    assert.deepEqual(await stage(), { users: [user], files: 1, plays: 0 });
    assert.deepEqual(contents(wave), before);
    const copy = new DatabaseSync(join(target, filename), { readOnly: true });
    try { assert.equal(copy.prepare('select title from uploads where id=?').get(song.id).title, 'Новое поколение'); }
    finally { copy.close(); }
});

test('запрещает тихую потерю повреждённого WAL при исправной основной базе', async (t) => {
    const { root, wave, storage, stage } = fixture(t);
    const writer = join(root, 'synthetic-writer');
    const source = new RecommendStore(writer);
    source.recordUploads(user, [song]);
    source.close();
    const filename = 'recommend-' + user + '.sqlite';
    const db = new DatabaseSync(join(writer, filename));
    try {
        db.exec("pragma journal_mode=wal; update uploads set title='Данные из WAL'");
        fs.copyFileSync(join(writer, filename), join(wave, filename));
        const wal = fs.readFileSync(join(writer, filename + '-wal'));
        wal[wal.length - 1] ^= 0xff;
        fs.writeFileSync(join(wave, filename + '-wal'), wal);
    } finally { db.close(); }
    const before = contents(wave);
    await assert.rejects(stage(), /legacy-wal/);
    assert.deepEqual(fs.readdirSync(storage), []);
    assert.deepEqual(contents(wave), before);
});

test('отказывает при неизвестной схеме и постороннем SQLite-объекте', async (t) => {
    for (const [sql, error] of [
        ['pragma user_version=99', /legacy-schema/],
        ['create table cookies(secret text)', /legacy-schema/],
    ]) {
        const { wave, storage, stage } = fixture(t);
        seed(wave);
        const db = new DatabaseSync(join(wave, 'recommend-' + user + '.sqlite'));
        try { db.exec(sql); }
        finally { db.close(); }
        const before = contents(wave);
        await assert.rejects(stage(), error);
        assert.deepEqual(fs.readdirSync(storage), []);
        assert.deepEqual(contents(wave), before);
    }
});

test('сохраняет целую очередь и пропускает отдельную позицию после прерванной записи', async (t) => {
    const { wave, target, stage } = fixture(t);
    const playback = new PlaybackStore(wave);
    playback.saveSession(user, { version: 1, index: 0, position: 1800, paused: true,
        items: [{ track: song, explicit: true, wave: false }], mode: 'similar' });
    const progress = { version: 1, progress: true, index: 0, position: 99000, paused: true, count: 1, current: 999 };
    assert.equal(playback.saveSession(user, progress), true);
    assert.equal(playback.saveSession(other, progress), true);
    const before = contents(wave);
    assert.deepEqual(await stage(), { users: [user], files: 1, plays: 0 });
    assert.deepEqual(contents(wave), before);
    assert.deepEqual(fs.readdirSync(target), ['session-' + user + '.json']);
    const copied = new PlaybackStore(target);
    assert.equal(copied.loadSession(user).position, 1800);
    assert.equal(copied.loadSession(other), null);
});

test('отклоняет изменения снимка, незавершённую запись и перенаправленный файл', async (t) => {
    const { wave, root, storage, stage } = fixture(t);
    const journal = join(wave, 'journal-' + user + '.json');
    fs.writeFileSync(journal, '[501]');
    const open = fs.promises.open;
    let updated = false;
    fs.promises.open = (...args) => {
        if (args[0] === journal && !updated) {
            updated = true;
            fs.writeFileSync(journal, '[502]');
        }
        return open(...args);
    };
    try { await assert.rejects(stage(), /legacy-changed/); }
    finally { fs.promises.open = open; }
    assert.deepEqual(fs.readdirSync(storage), []);
    assert.equal(fs.readFileSync(journal, 'utf8'), '[502]');
    const pending = join(wave, 'journal-' + user + '.json.tmp');
    fs.writeFileSync(pending, '[503]');
    await assert.rejects(stage(), /legacy-busy/);
    fs.unlinkSync(pending);
    const sentinel = join(root, 'unrelated-file');
    fs.writeFileSync(sentinel, '[605]');
    fs.linkSync(sentinel, join(wave, 'journal-' + other + '.json'));
    await assert.rejects(stage(), /legacy-path/);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), '[605]');
});

test('после сбоя со старым временным файлом читает только опубликованный журнал', async t => {
    const {wave, storage, stage} = fixture(t);
    const name = 'journal-' + user + '.json';
    const pending = join(wave, name + '.tmp');
    fs.writeFileSync(join(wave, name), '[501]');
    fs.writeFileSync(pending, '[503,');
    const old = new Date(Date.now() - 3600000);
    fs.utimesSync(pending, old, old);
    const result = await stage();
    assert.equal(result.files, 1);
    assert.deepEqual(fs.readdirSync(join(storage, 'wave')), [name]);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(storage, 'wave', name))), [501]);
    assert.equal(fs.readFileSync(pending, 'utf8'), '[503,');
});

test('пропускает старый профиль без wave и отклоняет переадресованную wave', async (t) => {
    const { wave, root, storage, stage } = fixture(t);
    fs.rmdirSync(wave);
    assert.deepEqual(await stage(), { users: [], files: 0, plays: 0 });
    const elsewhere = join(root, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, wave, 'junction');
    await assert.rejects(stage(), /legacy-path/);
    assert.deepEqual(fs.readdirSync(storage), []);
});
