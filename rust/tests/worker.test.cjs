'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } = require('node:fs');
const { dirname, join, relative, resolve, win32 } = require('node:path');
const { createInterface } = require('node:readline');
const { PassThrough, Writable } = require('node:stream');
const test = require('node:test');
const { createServices } = require('../worker/services.cjs');
const { serveRequests } = require('../worker/server.cjs');
const { services } = require('../tools/package.cjs');
const { stage } = require('../tools/worker-package.cjs');

const scratch = realpathSync(tmpdir());
const legacyDirectory = resolve(__dirname, '../../tsc');
const server = resolve(__dirname, '../worker/server.cjs');
const user = 77123;
const other = 77124;

function directory(t, close) {
    const data = mkdtempSync(join(scratch, 'worker-test-'));
    t.after(async () => {
        await close?.();
        assert.match(relative(scratch, realpathSync(data)), /^worker-test-[a-z0-9]+$/i);
        rmSync(data, { recursive: true, force: true });
    });
    return data;
}

test('ошибка завершения не маскируется успешным выходом при обновлении',async t=>{
    const data=directory(t);
    let attempts=0;
    const service=createServices({directory:data,legacyDirectory,qa:true,
        maintenanceFactory:()=>({close(){attempts++;throw Error('test-shutdown');}})});
    await assert.rejects(service.close(),/test-shutdown/);
    await assert.rejects(service.close(),/test-shutdown/);
    assert.equal(attempts,1);
    assert.equal((await service.dispatch({id:1,user,channel:'history:init',args:[],trusted:true})).error,'closed');
});

function profile(t, options = {}) {
    let service;
    const data = directory(t, () => service?.close());
    service = createServices({ ...options, directory: data, legacyDirectory });
    let id = 0;
    async function request(channel, args = [], account = user) {
        const reply = await service.dispatch({ id: ++id, user: account, channel, args, trusted: channel.startsWith('history:') });
        assert.equal(reply.ok, true, JSON.stringify(reply));
        return reply.value;
    }
    return { data, service, request };
}

const track = {
    id: 501, kind: 'track', title: 'Синтетический трек', duration: 200000,
    user_id: 713, user: { id: 713, username: 'Тестовый артист' },
};

test('сессия, каталог, подборки и источники музыки переживают перезапуск, отдельно для каждого профиля', async (t) => {
    const { data, service, request } = profile(t);
    const snapshot = {
        version: 1, at: Date.now(), index: 0, position: 52000, paused: true,
        items: [{ track, explicit: true, wave: false }], mode: 'similar',
        active: false, fallback: true, genre: null, seed: null,
    };
    assert.equal(await request('soundcloud:library:saveSession', [user, snapshot]), true);
    assert.equal(await request('soundcloud:library:saveCatalog', [user, [track]]), true);
    const mix = await request('soundcloud:library:saveMix', [user, 'Моя подборка', [track]]);
    assert.equal(mix.title, 'Моя подборка');
    assert.equal(mix.tracks[0].id, track.id);
    assert.deepEqual(await request('soundcloud:library:listMixes', [other], other), []);
    assert.equal(await request('soundcloud:wave-library:save', [{
        mode: 'smart', pick: { [user]: ['likes'], [other]: ['playlist:72'] },
    }]), true);
    assert.equal(await request('soundcloud:wave-library:load', [], other), null);
    assert.equal(await request('soundcloud:wave-library:save', [{
        mode: 'shuffle', pick: { [other]: ['playlist:12'] },
    }], other), true);
    assert.equal(await request('soundcloud:wave-library:save', [{ mode: 'order', pick: { [user]: ['bad'] } }]), false);
    assert.equal(await request('soundcloud:library:loadSession', [other], other), null);
    await service.close();

    const reopened = createServices({ directory: data, legacyDirectory });
    try {
        const read = async (channel, args, account = user) => {
            const reply = await reopened.dispatch({ id: 12, user: account, channel, args });
            assert.equal(reply.ok, true);
            return reply.value;
        };
        assert.equal((await read('soundcloud:library:loadSession', [user])).position, 52000);
        assert.equal((await read('soundcloud:library:loadCatalog', [user])).tracks[0].title, track.title);
        assert.equal((await read('soundcloud:library:listMixes', [user]))[0].id, mix.id);
        assert.equal(await read('soundcloud:library:removeMix', [user, mix.id]), true);
        assert.deepEqual(await read('soundcloud:wave-library:load', []), { mode: 'smart', pick: { [user]: ['likes'] } });
        assert.deepEqual(await read('soundcloud:wave-library:load', [], other), {
            mode: 'shuffle', pick: { [other]: ['playlist:12'] },
        });
    } finally {
        await reopened.close();
    }
});

test('запоздавшая позиция другой очереди не затирает корректную позицию после перезапуска', async (t) => {
    const { data, service, request } = profile(t);
    const snapshot = {
        version: 1, index: 3287, position: 43600, paused: true,
        items: Array.from({ length: 5000 }, (_, index) => ({
            track: { ...track, id: index + 1 }, explicit: true, wave: false,
        })),
    };
    const progress = { version: 1, progress: true, index: 3287, count: 5000, current: 3288, position: 48100, paused: false };
    assert.equal(await request('soundcloud:library:saveSession', [user, snapshot]), true);
    assert.equal(await request('soundcloud:library:saveSession', [user, progress]), true);
    assert.equal(await request('soundcloud:library:saveSession', [user, { ...progress, current: 1144, position: 98000 }]), false);
    await service.close();

    const reopened = createServices({ directory: data, legacyDirectory });
    const dispatch = (id, channel, args) => reopened.dispatch({ id, user, channel, args });
    try {
        assert.deepEqual(await dispatch(1, 'soundcloud:library:saveSession', [
            user, { ...progress, current: 1144, position: 99000 },
        ]), { id: 1, ok: true, value: false });
        const reply = await dispatch(2, 'soundcloud:library:loadSession', [user]);
        assert.equal(reply.value.position, 48100);
        assert.equal(reply.value.paused, false);
        assert.equal(reply.value.items[reply.value.index].track.id, 3288);
    } finally {
        await reopened.close();
    }
});

test('позиция прежней версии с тем же треком и длиной очереди отклоняется', async (t) => {
    const { request } = profile(t);
    const save = (value) => request('soundcloud:library:saveSession', [user, value]);
    const snapshot = (next, snapshotId) => ({
        version: 1, index: 0, paused: true, snapshotId, position: 0,
        items: [501, next].map((id) => ({ track: { ...track, id } })),
    });
    const progress = { version: 1, progress: true, index: 0, count: 2, current: 501, position: 48100, paused: false };
    assert.equal(await save(snapshot(502, 31)), true);
    assert.equal(await save(snapshot(503, 32)), true);
    assert.equal(await save({ ...progress, snapshotId: 32 }), true);
    assert.equal(await save({ ...progress, snapshotId: 31, position: 98000 }), false);
    assert.equal(await save({ ...progress, position: 99000 }), false);
    assert.equal(await save(snapshot(502, 33.5)), false);
    const loaded = await request('soundcloud:library:loadSession', [user]);
    assert.equal(loaded.position, 48100);
    assert.deepEqual(loaded.items.map((item) => item.track.id), [501, 503]);
    assert.equal(await save({ ...progress, snapshotId: 32, position: 49000 }), true);
});

test('сигналы записываются, история ищет их в SQLite, а отметки меняют вкус', async (t) => {
    const { data, request } = profile(t);
    const at = Date.now() - 300000;
    const signal = {
        at, id: track.id, artist: track.user_id, title: track.title, artistName: track.user.username,
        dur: 200000, pos: 195000, heard: 190000, end: 'done', source: 'wave:similar',
        why: 'similar', liked: true, likedNow: true, disliked: false, hiddenArtist: false,
        genre: 'techno', tags: 'dark', v: 4, endedBy: 'auto', origin: 'similar',
    };
    assert.equal(await request('soundcloud:wave-signals:add', [user, [signal]]), null);
    assert.equal(await request('soundcloud:wave-journal:add', [user, [track.id, track.id, 0]]), null);
    assert.deepEqual(await request('soundcloud:wave-journal:load', [user]), [track.id]);
    assert.equal((await request('history:init')).signedIn, true);
    assert.equal((await request('history:overview', [null, at + 1])).counted, 1);
    assert.equal((await request('history:overview', [null, at + 1], other)).counted, 0);
    assert.ok(await request('history:wave', [null, at + 1]));
    assert.deepEqual((await request('history:day', [at - 1, at + 1])).rows.map((row) => row.id), [track.id]);
    assert.equal(await request('history:day', [at, at - 1]), null);
    assert.deepEqual((await request('history:search', ['Синтетический'])).map((row) => row.title), [track.title]);
    assert.deepEqual(await request('soundcloud:wave-library:heard', [user]), [track.id]);
    assert.equal((await request('soundcloud:wave-library:recent', [user]))[0].id, track.id);
    assert.equal((await request('soundcloud:wave-taste', [user])).counted, 1);
    assert.equal((await request('history:taste')).artists[0].id, track.user_id);
    assert.equal((await request('history:taste-remove', ['artist', track.user_id, true])).removed.artists[0].id, track.user_id);
    assert.equal(await request('soundcloud:wave-exclusions:set', [user, 'track', { id: track.id }, true]), true);
    assert.equal((await request('soundcloud:wave-exclusions:load', [user])).tracks[0].id, track.id);

    const day = new Date(at).toISOString().slice(0, 10);
    const shelf = { day, v: 1, cards: [{ kind: 'daily', ids: [track.id] }] };
    assert.equal(await request('soundcloud:wave-shelf:save', [user, shelf]), true);
    const loaded = await request('soundcloud:wave-shelf:load', [user]);
    assert.deepEqual(loaded.snapshot.cards[0].ids, [track.id]);
    assert.deepEqual(loaded.recent, [track.id]);
    assert.ok(existsSync(join(data, 'wave', 'history-' + user + '.sqlite')));
});

test('добор названий принимает только ожидаемые ID своего пользователя и сохраняет старую очистку', async (t) => {
    const { request, service } = profile(t);
    const at = Date.now() - 15000;
    const plays = [611, 612].map((id) => ({
        id, at, artist: 22, dur: 70000, pos: 60000, heard: 60000, end: 'done',
        source: 'wave:similar', why: 'similar', liked: false, likedNow: false, disliked: false, hiddenArtist: false,
    }));
    await request('soundcloud:wave-signals:add', [user, plays]);
    await request('soundcloud:wave-signals:add', [other, [{ ...plays[0], id: 700 }]], other);
    const names = [{ id: 611, title: 'Восстановленное название', artist: 22, path: '/artist/track',
        artwork: 'https://private.example.test/image.jpg' }];
    assert.equal(await request('history:resolve', [[611], names]), false);
    assert.equal((await service.dispatch({ id: 71, user, channel: 'history:missing', args: [] })).error, 'forbidden-channel');
    assert.equal((await service.dispatch({ id: 72, user: 0, channel: 'history:missing', args: [], trusted: true })).error, 'invalid-user');
    assert.deepEqual(await request('history:missing'), [611, 612]);
    assert.deepEqual(await request('history:missing', [], other), [700]);
    assert.equal(await request('history:resolve', [[611], names], other), false);
    assert.equal(await request('history:resolve', [[611, 700], names]), false);
    assert.equal(await request('history:resolve', [[611, 611], names]), false);
    assert.equal(await request('history:resolve', [[611], Array(201).fill(names[0])]), false);
    assert.equal(await request('history:resolve', [[611], [...names, { id: 612, title: 'Не запрошен' }]]), true);
    assert.equal(await request('history:resolve', [[611], [{ ...names[0], title: 'Старый повтор' }]]), false);
    assert.deepEqual((await request('history:search', ['Восстановленное'])).map((row) => [row.id, row.path, row.artwork]), [[611, '/artist/track', '']]);
    assert.deepEqual(await request('history:search', ['Не запрошен']), []);
    assert.deepEqual(await request('history:missing'), [612]);
    assert.equal(await request('history:resolve', [[612], []]), false);
    assert.deepEqual(await request('history:missing'), []);
    assert.deepEqual(await request('history:missing', [], other), [700]);
});

test('выбранный архив сохраняется в новый файл и открывается по безопасному ID без слияния', async (t) => {
    const { data, service, request } = profile(t, { qa: false });
    const outside = directory(t);
    const file = join(outside, 'Музыка с пробелами.scbackup');
    let id = 0;
    async function desktop(channel, args = []) {
        const reply = await service.dispatch({ id: ++id, user, channel, args, trusted: true });
        assert.equal(reply.ok, true, JSON.stringify(reply));
        return reply.value;
    }

    await request('soundcloud:wave-journal:add', [user, [801, 802]]);
    assert.deepEqual(await desktop('desktop:export-file', [file]), { ok: true });
    const source = fs.readFileSync(file);
    const digest = createHash('sha256').update(source).digest('hex');
    assert.equal((await desktop('desktop:backups')).length, 1);
    assert.deepEqual(await desktop('desktop:export-file', [file]), { ok: false, reason: 'file-exists' });
    assert.deepEqual(fs.readFileSync(file), source);
    assert.deepEqual(fs.readdirSync(outside), ['Музыка с пробелами.scbackup']);
    assert.equal((await desktop('desktop:backups')).length, 1);

    const backupAt = (await desktop('desktop:get')).backupLastAt;
    const opened = await desktop('desktop:open-file', [file]);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.match(opened.id, /^backup-/);
    assert.equal(opened.hash, digest);
    assert.equal(opened.journal, 2);
    assert.equal(opened.path, undefined);
    assert.equal(JSON.stringify(opened).includes(outside), false);
    assert.equal((await desktop('desktop:backups')).length, 2);
    assert.equal((await desktop('desktop:backups', [opened.id])).hash, digest);
    assert.equal((await desktop('desktop:get')).backupLastAt, backupAt);
    assert.equal(fs.existsSync(join(data, 'Backups', 'AutoBackupsV1.json')), false);
    assert.deepEqual(fs.readFileSync(join(data, 'Backups', opened.id, 'music.scbackup')), source);

    const journal = join(data, 'wave', 'journal-' + user + '.json');
    const before = fs.readFileSync(journal);
    assert.equal((await desktop('desktop:restore', [opened.id, opened.hash, false])).reason, 'confirmation-required');
    const restored = await desktop('desktop:restore', [opened.id, opened.hash, true]);
    assert.equal(restored.ok, true);
    assert.match(restored.path, /^Restored[\\/]/);
    assert.deepEqual(fs.readFileSync(journal), before);
    assert.deepEqual(fs.readFileSync(file), source);
});

test('файловые команды отклоняют сайт, QA, перенаправления, потоки и битый архив без записи', async (t) => {
    const { data, service } = profile(t, { qa: false });
    const qa = profile(t, { qa: true });
    const outside = directory(t);
    const file = join(outside, 'invalid.scbackup');
    fs.writeFileSync(file, 'fixture-invalid-archive');
    const alias = join(data, 'outside-link');
    symlinkSync(outside, alias, 'junction');
    const run = (target, channel, selected, trusted) => target.dispatch({ id: 8, user, channel, args: [selected], trusted });
    for (const channel of ['desktop:open-file', 'desktop:export-file']) {
        assert.equal((await run(service, channel, file, false)).error, 'forbidden-channel');
        assert.equal((await run(qa.service, channel, file, true)).error, 'qa-blocked');
        for (const bad of [file + ':stream', 'relative.scbackup', '..\\archive.scbackup',
            '\\\\?\\UNC\\invalid.example\\share\\music.scbackup', '\\\\.\\' + file, outside + '\\..\\outside.scbackup']) {
            assert.deepEqual((await run(service, channel, bad, true)).value, { ok: false, reason: 'invalid-archive-path' });
        }
        assert.deepEqual((await run(service, channel, join(alias, 'archive.scbackup'), true)).value,
            { ok: false, reason: 'no-access' });
    }
    assert.deepEqual((await run(service, 'desktop:open-file', file, true)).value, { ok: false, reason: 'not-backup' });
    assert.deepEqual((await run(service, 'desktop:export-file', join(data, 'wave', 'file.scbackup'), true)).value,
        { ok: false, reason: 'inside-profile' });
    assert.equal(fs.existsSync(join(data, 'Backups')), false);
    assert.equal(fs.existsSync(join(qa.data, 'Backups')), false);
    assert.equal(fs.readFileSync(file, 'utf8'), 'fixture-invalid-archive');
});

test('публикация выбранного архива не заменяет появившийся файл и не принимает копию с изменённым хэшем', async (t) => {
    const { data, service } = profile(t, { qa: false });
    const outside = directory(t);
    const chosen = join(outside, 'collision.scbackup');
    const run = (channel, selected) => service.dispatch({ id: 7, user, channel, args: [selected], trusted: true });
    const link = fs.linkSync;
    fs.linkSync = (source, target) => {
        if (target === chosen) fs.writeFileSync(chosen, 'чужая копия', { flag: 'wx' });
        return link(source, target);
    };
    try {
        assert.deepEqual((await run('desktop:export-file', chosen)).value, { ok: false, reason: 'file-exists' });
    } finally {
        fs.linkSync = link;
    }
    assert.equal(fs.readFileSync(chosen, 'utf8'), 'чужая копия');
    assert.deepEqual(fs.readdirSync(outside), ['collision.scbackup']);

    const valid = join(outside, 'verified.scbackup');
    assert.deepEqual((await run('desktop:export-file', valid)).value, { ok: true });
    const home = join(data, 'Backups');
    const originalNames = fs.readdirSync(home);
    const changed = fs.readFileSync(valid);
    changed[changed.length - 1] ^= 1;
    const open = fs.promises.open;
    fs.promises.open = async (path, flags, ...args) => {
        if (path === valid && flags === 'r') fs.writeFileSync(valid, changed);
        return open(path, flags, ...args);
    };
    try {
        assert.deepEqual((await run('desktop:open-file', valid)).value, { ok: false, reason: 'changed' });
    } finally {
        fs.promises.open = open;
    }
    assert.deepEqual(fs.readdirSync(home), originalNames);
    assert.deepEqual(fs.readFileSync(valid), changed);
});

test('запасная запись без жёстких ссылок проверяет архив, не затирает чужой файл и удаляет собственный обрывок', async (t) => {
    const { service } = profile(t, { qa: false });
    const outside = directory(t);
    const fallback = join(outside, 'valid.scbackup');
    const collision = join(outside, 'collision.scbackup');
    const partial = join(outside, 'partial.scbackup');
    const replaced = join(outside, 'replaced.scbackup');
    const moved = join(outside, 'old-partial.tmp');
    const run = (channel, selected) => service.dispatch({ id: 7, user, channel, args: [selected], trusted: true });
    const link = fs.linkSync;
    const open = fs.promises.open;
    fs.linkSync = () => { throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' }); };
    fs.promises.open = async (path, flags, ...args) => {
        if (path === collision && flags === 'wx+') fs.writeFileSync(collision, 'чужая копия', { flag: 'wx' });
        const handle = await open(path, flags, ...args);
        if ((path === partial || path === replaced) && flags === 'wx+') {
            const write = handle.writeFile.bind(handle);
            handle.writeFile = async (chunk) => {
                await write(chunk.subarray(0, 5));
                if (path === replaced) {
                    fs.renameSync(path, moved);
                    fs.writeFileSync(path, 'копия другого процесса', { flag: 'wx' });
                }
                throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
            };
        }
        return handle;
    };
    try {
        assert.deepEqual((await run('desktop:export-file', fallback)).value, { ok: true });
        assert.equal((await run('desktop:open-file', fallback)).value.ok, true);
        assert.deepEqual((await run('desktop:export-file', collision)).value, { ok: false, reason: 'file-exists' });
        assert.deepEqual((await run('desktop:export-file', partial)).value, { ok: false, reason: 'no-space' });
        assert.deepEqual((await run('desktop:export-file', replaced)).value, { ok: false, reason: 'no-space' });
    } finally {
        fs.linkSync = link;
        fs.promises.open = open;
    }
    assert.equal(fs.readFileSync(collision, 'utf8'), 'чужая копия');
    assert.equal(fs.readFileSync(replaced, 'utf8'), 'копия другого процесса');
    assert.equal(fs.existsSync(partial), false);
    assert.deepEqual(fs.readdirSync(outside).sort(), ['collision.scbackup', 'old-partial.tmp', 'replaced.scbackup', 'valid.scbackup']);
});

test('радар собирает реальный выпуск из синтетических подписок и обновляет состояние', async (t) => {
    const { request } = profile(t);
    const slot = new Date(Date.now() - 3600000);
    const schedule = { day: slot.getUTCDay(), time: slot.toISOString().slice(11, 16), zone: 'UTC' };
    const { radarPeriod } = require(join(legacyDirectory, 'services/radarSchedule.js'));
    const { key: period, at: cutoff } = radarPeriod(Date.now(), schedule);
    const source = 'followings';
    const run = (await request('soundcloud:recommend:syncStart', [user, source, false])).run;
    assert.equal(await request('soundcloud:recommend:syncPage', [user, source, run, [{ key: 'sc:user:5' }], null]), true);
    assert.equal((await request('soundcloud:recommend:syncFinish', [user, source, run, 'complete', ''])).status, 'complete');
    assert.equal((await request('soundcloud:recommend:libraryMembers', [user, source]))[0].key, 'sc:user:5');
    const upload = { ...track, id: 51, title: 'Fresh', user_id: 5, user: { id: 5, username: 'Five' },
        created_at: new Date(cutoff - 2 * 86400000).toISOString() };
    assert.equal(await request('soundcloud:recommend:recordUploads', [user, [upload]]), 1);
    assert.deepEqual((await request('soundcloud:recommend:radarPlan', [user])).map((entry) => entry.key),
        ['artist:five', 'user:5', 'search:five']);
    const status = () => request('soundcloud:radar:status', [user, period, cutoff]);
    assert.equal((await status()).started, 0);
    const task = await request('soundcloud:radar:task', [user, period, cutoff, 'UTC']);
    assert.equal((await status()).started, task.started);
    assert.equal((await request('soundcloud:radar:task', [user, period, cutoff, 'UTC'])).started, task.started);
    assert.equal((await request('soundcloud:radar:build', [user, period, cutoff, false, false])).waiting, true);
    assert.equal(await request('soundcloud:recommend:catalogChecked', [user, 'user:5', 'Five', 'ok', '', 1]), true);
    assert.equal(await request('soundcloud:recommend:catalogChecked', [user, 'search:five', 'Five', 'ok', '', 0]), true);
    const built = await request('soundcloud:radar:build', [user, period, cutoff, false, false]);
    assert.equal(built.published, true);
    assert.deepEqual(built.edition.items.map((item) => item.id), [51]);
    assert.equal((await status()).published, true);
    assert.equal((await request('soundcloud:radar:view', [user, period, 1])).edition.revision, 1);
    const state = await request('soundcloud:radar:state', [schedule]);
    assert.equal(state.period, period);
    assert.equal(state.phase, 'published');
    assert.equal((await request('soundcloud:radar:state', [schedule], other)).phase, 'idle');
    assert.equal((await request('soundcloud:radar:status', [other, period, cutoff], other)).published, false);
    assert.equal((await request('soundcloud:radar:build', [user, period, cutoff, true, false])).published, false);
    const manual = await request('soundcloud:radar:rebuild', [user, schedule]);
    assert.equal(manual.published, true);
    assert.equal(manual.edition.period, period);
    assert.equal(manual.edition.revision, 2);
});

test('диспетчер отклоняет несовпадающий профиль, закрытые каналы и лишние аргументы', async (t) => {
    const { service } = profile(t);
    const run = (channel, args, id = 5, account = user) => service.dispatch({
        id, user: account, channel, args, trusted: channel.startsWith('history:'),
    });
    assert.deepEqual(await run('soundcloud:library:loadSession', [other]), { id: 5, ok: false, error: 'invalid-user' });
    assert.deepEqual(await run('history:init', [], 5, 0), { id: 5, ok: false, error: 'invalid-user' });
    for (const channel of ['constructor', 'soundcloud:recommend:backupSave', 'soundcloud:site-state',
        'get-wave-exclusions', 'history:recap-copy', 'soundcloud:report', 'soundcloud:library:readFile']) {
        assert.deepEqual(await run(channel, [user, 'path']), { id: 5, ok: false, error: 'forbidden-channel' });
    }
    assert.deepEqual(await run('history:search', [user, 'x']), { id: 5, ok: false, error: 'invalid-args' });
    assert.deepEqual(await run('soundcloud:radar:rebuild', [user, { day: 6, time: '02:00', zone: 'Fake/Zone' }]),
        { id: 5, ok: false, error: 'invalid-args' });
    assert.deepEqual(await run('soundcloud:radar:state', [{ day: 6, time: '02:00', zone: 'Fake/Zone' }]),
        { id: 5, ok: false, error: 'invalid-args' });
    assert.deepEqual(await run('soundcloud:library:loadCatalog', [user], 'bad'), { id: 0, ok: false, error: 'invalid-message' });
    assert.deepEqual(await run('soundcloud:library:saveMix', [user, '', []]), { id: 5, ok: false, error: 'request-failed' });
});

function client(data) {
    const script = 'require(process.argv[1]).serve({directory:process.argv[2],legacyDirectory:process.argv[3]})'
        + '.catch(()=>{process.exitCode=1;});';
    const child = spawn(process.execPath, ['--no-warnings', '-e', script, server, data, legacyDirectory], {
        stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    const stopped = once(child, 'close');
    const rows = [];
    const output = createInterface({ input: child.stdout });
    output.on('line', (line) => rows.push(line));
    let errors = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { errors += text; });
    return {
        async send(parts) {
            for (const part of parts) {
                if (!child.stdin.write(part)) await once(child.stdin, 'drain');
            }
            child.stdin.end();
            const [code] = await stopped;
            assert.equal(code, 0);
            assert.equal(errors, '');
            return rows.map((row) => JSON.parse(row));
        },
    };
}

test('NDJSON сохраняет порядок одновременных запросов, переживает длинную и битую строку, закрывает журналы по EOF', { timeout: 15000 }, async (t) => {
    const data = directory(t);
    const msg = (id, channel, args, account = user) => JSON.stringify({ id, user: account, channel, args });
    const added = msg(1, 'soundcloud:wave-journal:add', [user, [101]]);
    const invalid = Buffer.from([0xff, 10]);
    const large = Buffer.alloc(12 * 1024 * 1024 + 1, 'x');
    const first = await client(data).send([
        added.slice(0, 17), added.slice(17) + '\n',
        msg(2, 'soundcloud:wave-journal:load', [user]) + '\r\n', invalid, large, '\n',
        msg(3, 'soundcloud:wave-journal:load', [other], other),
    ]);
    assert.deepEqual(first, [
        { id: 1, ok: true, value: null }, { id: 2, ok: true, value: [101] },
        { id: 0, ok: false, error: 'invalid-message' }, { id: 0, ok: false, error: 'message-too-large' },
        { id: 3, ok: true, value: [] },
    ]);
    assert.deepEqual(await client(data).send([msg(4, 'soundcloud:wave-journal:load', [user]) + '\n']),
        [{ id: 4, ok: true, value: [101] }]);
});

test('запуск комплектного воркера с путём Rust сохраняет архив, диагностику и сводку без перенаправлений', { timeout: 20000 }, (t) => {
    const root = directory(t);
    const pack = join(root, 'worker');
    const data = join(root, 'profile', 'StorageV1');
    mkdirSync(pack);
    mkdirSync(data, { recursive: true });
    const source = dirname(server);
    for (const name of readdirSync(source).filter((file) => file.endsWith('.cjs'))) {
        copyFileSync(join(source, name), join(pack, name));
    }
    const legacy = join(pack, 'legacy');
    services(legacyDirectory, legacy);
    stage({ legacy: legacyDirectory, dest: legacy, worker: source, desktop: dirname(legacyDirectory) });

    const run = (path, frames = []) => spawnSync(process.execPath, ['--no-warnings', join(pack, 'server.cjs'), path], {
        input: frames.map((frame) => JSON.stringify(frame) + '\n').join(''),
        encoding: 'utf8',
        env: { ...process.env, SC_DESKTOP_QA: '1' },
        windowsHide: true,
        timeout: 10000,
    });
    const rustPath = win32.toNamespacedPath(data);
    assert.ok(rustPath.startsWith('\\\\?\\'));
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9lTsQAAAAASUVORK5CYII=';
    const performance = { cpuPercent: 3.75, privateMiB: 102.5, processes: 8,
        windowVisible: false, windowMinimized: true, partial: false };
    const telemetry = { id: 0, user: 0, channel: 'desktop:performance', trusted: true,
        args: [{ ...performance, workerWorkingSetMiB: 90000, url: 'https://private.test/token' }] };
    const result = run(rustPath, [
        { id: 1, user, channel: 'soundcloud:wave-journal:add', args: [user, [101]] },
        { id: 2, user, channel: 'desktop:backup', args: [], trusted: true },
        { id: 3, user, channel: 'desktop:backups', args: [], trusted: true },
        telemetry,
        { ...telemetry, args: [{ partial: true, windowVisible: true, windowMinimized: false }] },
        { ...telemetry, args: [{ ...performance, cpuPercent: '20' }] },
        { ...telemetry, args: [{ ...performance, processes: null }] },
        { id: 4, user, channel: 'desktop:diagnostics', args: [], trusted: true },
        { id: 5, user, channel: 'history:recap-save', args: [png, 2026, 49], trusted: true },
        { ...telemetry, trusted: false },
        { ...telemetry, id: 6, user },
    ]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const responses = result.stdout.trim().split('\n').map((line) => JSON.parse(line));
    assert.deepEqual(responses.map(({ id }) => id), [1, 2, 3, 4, 5, 0, 6]);
    assert.ok(responses.slice(0, 5).every(({ ok }) => ok));
    assert.deepEqual(responses.slice(5), [
        { id: 0, ok: false, error: 'invalid-user' },
        { id: 6, ok: false, error: 'forbidden-channel' },
    ]);
    const replies = new Map(responses.map(({ id, value }) => [id, value]));
    assert.equal(replies.get(2).ok, true);
    assert.ok(existsSync(join(data, replies.get(2).path)));
    assert.equal(replies.get(3).length, 1);
    assert.ok(replies.get(4).events.some((event) => event.event === 'backup.saved'));
    const journal = fs.readFileSync(join(data, 'diagnostics', 'current.log'), 'utf8');
    assert.doesNotMatch(journal, /private\.test/);
    for (const events of [replies.get(4).events, journal.trim().split('\n').map((line) => JSON.parse(line))]) {
        const samples = events.filter(({ event }) => event === 'performance');
        assert.equal(samples.length, 2);
        for (const [key, value] of Object.entries(performance)) assert.equal(samples[0][key], value);
        assert.equal(typeof samples[0].uptimeSeconds, 'number');
        assert.equal(typeof samples[0].playing, 'boolean');
        assert.ok(samples[0].workerWorkingSetMiB > 0);
        assert.notEqual(samples[0].workerWorkingSetMiB, 90000);
        assert.equal(samples[0].url, undefined);
        assert.equal(samples[1].partial, true);
        assert.equal(samples[1].windowVisible, true);
        assert.equal(samples[1].windowMinimized, false);
        assert.equal(samples[1].cpuPercent, undefined);
        assert.equal(samples[1].privateMiB, undefined);
    }
    assert.equal(replies.get(5).ok, true);
    assert.ok(existsSync(join(data, replies.get(5).path)));

    const redirected = join(root, 'redirected');
    symlinkSync(dirname(data), redirected, 'junction');
    for (const rejected of [
        win32.toNamespacedPath(join(redirected, 'StorageV1')),
        rustPath + '\\..\\StorageV1',
        rustPath + ':alt',
        '\\\\?\\UNC\\invalid.example\\share\\StorageV1',
        '\\\\.\\' + data,
    ]) {
        const failed = run(rejected);
        assert.equal(failed.status, 1);
        assert.equal(failed.stderr, 'invalid-data-directory\n');
        assert.equal(failed.stdout, '');
    }
});

const requestLine = (id, channel, trusted = false, args = []) => JSON.stringify({ id, user, channel, args, trusted }) + '\n';

test('срочное управление обходит долгий запрос, обе очереди заканчивают работу по EOF', { timeout: 5000 }, async (t) => {
    const regular = Promise.withResolvers();
    const playback = Promise.withResolvers();
    const enteredPlayback = Promise.withResolvers();
    const afterRegular = Promise.withResolvers();
    const starts = [];
    const replies = [];
    const input = new PassThrough();
    const output = new Writable({
        write(chunk, _encoding, done) {
            const reply = JSON.parse(chunk.toString());
            replies.push(reply);
            if (reply.id === 5) afterRegular.resolve();
            done();
        },
    });
    let completed = false;
    const running = serveRequests(input, output, async ({ id }) => {
        starts.push(id);
        if (id === 1) await regular.promise;
        if (id === 2) throw new Error('Внутренняя ошибка с деталями');
        if (id === 4) {
            enteredPlayback.resolve();
            await playback.promise;
        }
        return { id, ok: true, value: null };
    }).then(() => { completed = true; });
    t.after(async () => {
        regular.resolve();
        playback.resolve();
        input.end();
        await running;
    });
    input.end(
        requestLine(1, 'desktop:updates', true)
        + requestLine(2, 'desktop:playback')
        + requestLine(3, 'desktop:incognito', true)
        + requestLine(4, 'desktop:playback', true)
        + requestLine(5, 'desktop:idle', true),
    );

    await enteredPlayback.promise;
    assert.deepEqual(starts, [1, 3, 4]);
    assert.deepEqual(replies.map((reply) => reply.id), [3]);
    assert.equal(completed, false);
    regular.resolve();
    await afterRegular.promise;
    assert.deepEqual(starts, [1, 3, 4, 2, 5]);
    assert.deepEqual(replies.map((reply) => reply.id), [3, 1, 2, 5]);
    assert.deepEqual(replies[2], { id: 2, ok: false, error: 'request-failed' });
    assert.equal(completed, false);
    playback.resolve();
    await running;
    assert.deepEqual(replies.map((reply) => reply.id), [3, 1, 2, 5, 4]);
    assert.equal(completed, true);
});

test('переполненная очередь ждёт освобождения места перед чтением следующих запросов', { timeout: 5000 }, async (t) => {
    const blocked = Promise.withResolvers();
    const prefetched = Promise.withResolvers();
    const starts = [];
    let produced = 0;
    async function* input() {
        for (let id = 1; id <= 20; id++) {
            produced++;
            if (id === 5) prefetched.resolve();
            yield requestLine(id, 'desktop:get', true);
        }
    }
    const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
    const running = serveRequests(input(), output, async ({ id }) => {
        starts.push(id);
        if (id === 1) await blocked.promise;
        return { id, ok: true, value: null };
    });
    t.after(async () => {
        blocked.resolve();
        await running;
    });
    await prefetched.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(produced, 5);
    assert.deepEqual(starts, [1]);
    blocked.resolve();
    await running;
    assert.deepEqual(starts, Array.from({ length: 20 }, (_, index) => index + 1));
});

test('настройка инкогнито и горячая клавиша сохраняют порядок, остальные настройки ждут', { timeout: 5000 }, async (t) => {
    const blocked = Promise.withResolvers();
    const toggled = Promise.withResolvers();
    const started = [];
    let incognito = false;
    const input = new PassThrough();
    const output = new Writable({
        write(chunk, _encoding, done) {
            if (JSON.parse(chunk.toString()).id === 4) toggled.resolve();
            done();
        },
    });
    const work = serveRequests(input, output, async ({ id, channel, args, trusted }) => {
        started.push(id);
        if (id === 1) await blocked.promise;
        if (channel === 'desktop:set' && trusted && args[0] === 'discordIncognito') incognito = args[1];
        if (channel === 'desktop:incognito') incognito = !incognito;
        return { id, ok: true, value: incognito };
    });
    t.after(async () => {
        blocked.resolve();
        input.end();
        await work;
    });
    input.end(requestLine(1, 'desktop:backup', true) + requestLine(2, 'desktop:set', true, ['webhookEnabled', false])
        + requestLine(3, 'desktop:set', true, ['discordIncognito', true]) + requestLine(4, 'desktop:incognito', true)
        + requestLine(5, 'desktop:set', false, ['discordIncognito', true]));
    await toggled.promise;
    assert.deepEqual(started, [1, 3, 4]);
    assert.equal(incognito, false);
    blocked.resolve();
    await work;
    assert.deepEqual(started, [1, 3, 4, 2, 5]);
    assert.equal(incognito, false);
});

test('закрытый stdout прекращает новые операции и ждёт уже начатую', { timeout: 5000 }, async (t) => {
    const blocked = Promise.withResolvers();
    const writeFailed = Promise.withResolvers();
    const starts = [];
    const input = new PassThrough();
    const output = new Writable({
        write(_chunk, _encoding, done) {
            done(Object.assign(new Error('pipe closed'), { code: 'EPIPE' }));
        },
    });
    output.once('error', () => writeFailed.resolve());
    const running = serveRequests(input, output, async ({ id }) => {
        starts.push(id);
        if (id === 1) await blocked.promise;
        return { id, ok: true, value: null };
    });
    const stopped = assert.rejects(running, { code: 'EPIPE' });
    t.after(async () => {
        blocked.resolve();
        input.end();
        await stopped;
    });
    input.write(requestLine(1, 'desktop:backup', true) + requestLine(2, 'desktop:incognito', true)
        + requestLine(3, 'desktop:get', true));
    await writeFailed.promise;
    assert.deepEqual(starts, [1, 2]);
    blocked.resolve();
    await stopped;
    assert.deepEqual(starts, [1, 2]);
    assert.equal(input.destroyed, true);
});
