'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const glue = fs.readFileSync(path.resolve(__dirname, '../src/desktop.js'), 'utf8');

function fixture() {
    let active = 11;
    const requests = [];
    const handlers = {};
    const signal = [];
    const ctx = vm.createContext({
        chrome: { webview: {
            postMessage(data) { requests.push(JSON.parse(data)); },
            addEventListener(name, fn) { handlers[name] = fn; }
        } },
        location: new URL('https://soundcloud.com/discover'), document: { querySelector: () => null },
        crypto, URL, URLSearchParams, TextEncoder, performance, queueMicrotask, setTimeout, clearTimeout, SC_NONCE: 'test',
        navigator: { userActivation: { isActive: true } }, scSettings: () => ({ siteLanguage: 'ru' }),
        addEventListener(name, fn) { handlers[name] = fn; },
        scUser: async () => active, scMatchesOwner: user => active === user, scOpenPanel: key => signal.push(key)
    });
    vm.runInContext('const window = globalThis;\n' + glue, ctx);
    return {
        ctx, signal, handlers, requests, switchUser: id => { active = id; },
        answer(index, value) { handlers.message({ data: JSON.stringify({ id: requests[index].id, ok: true, value }) }); }
    };
}
const turn = () => new Promise(resolve => setImmediate(resolve));

test('запросы разделены по номеру, ответ предыдущему пользователю не выдаётся', async () => {
    const f = fixture();
    const first = f.ctx.scRequest(11, 'soundcloud:library:loadSession', [11]);
    const second = f.ctx.scRequest(11, 'soundcloud:library:listMixes', [11]);
    await turn();
    assert.equal(f.requests.length, 2);
    f.answer(1, ['mix']);
    assert.equal((await second)[0], 'mix');
    f.switchUser(12);
    f.answer(0, { signedIn: true });
    await assert.rejects(first, /Аккаунт/);
    await assert.rejects(f.ctx.scRequest(11, 'history:init', []));
    assert.equal(f.requests.length, 2);
});

test('команды приложения не исполняются на страницах входа и приватных ссылках', async () => {
    const f = fixture();
    assert.equal(f.ctx.__scDesktop.open('settings'), false);
    assert.equal(f.ctx.__scDesktop.open('history', 'wrong'), false);
    assert.equal(f.ctx.__scDesktop.open('settings', 'test'), false);
    await assert.rejects(f.ctx.scRequest(11, 'history:init', []));
    await assert.rejects(f.ctx.scRequest(11, 'desktop:get', []));
    assert.deepEqual(f.signal, []);
    for (const suffix of ['/login', '/account', '/a/b/s-key', '/a/b?secret_token=x']) {
        f.ctx.location = new URL('https://soundcloud.com' + suffix);
        assert.equal(f.ctx.__scDesktop.open('history', 'test'), false);
        await assert.rejects(f.ctx.scRequest(11, 'history:init', []));
    }
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.signal, []);
});

test('закрытие страницы отклоняет незавершённое чтение и игнорирует поздний ответ', async () => {
    const f = fixture();
    const pending = f.ctx.scRequest(11, 'soundcloud:library:listMixes', [11]);
    await turn();
    f.handlers.pagehide();
    f.answer(0, 'old');
    await assert.rejects(pending, /закрыта/);
});

test('трей передаёт одно действие и сообщает хосту о запуске, смене или паузе в фоне', () => {
    const f = fixture();
    const calls = [];
    let playing = false, accept = true, ad = false;
    const play = { classList: { contains: () => playing } };
    const bar = { matches: () => ad, querySelector: () => play };
    f.ctx.document.hidden = true;
    f.ctx.document.querySelector = s => s === '.playControls' ? bar : null;
    f.ctx.scLegacySite = { playback: key => { calls.push(key); return accept; } };
    for (const command of ['toggle', 'prev', 'next', 'like']) f.ctx.__scDesktop.open(command, 'test');
    playing = true;
    // Веб-страница уже считает себя видимой во время запуска из трея.
    f.ctx.document.hidden = false;
    f.ctx.__scDesktop.open('toggle', 'test');
    f.ctx.__scDesktop.open('next', 'test');
    accept = false;
    f.ctx.__scDesktop.open('next', 'test');
    accept = true;
    ad = true;
    f.ctx.__scDesktop.open('prev', 'test');
    ad = false;
    f.ctx.document.hidden = false;
    f.ctx.__scDesktop.open('next', 'test');
    assert.deepEqual(calls, ['toggle', 'previous', 'next', 'toggle', 'next', 'next', 'next']);
    assert.deepEqual(f.requests, ['command', 'change', 'change', 'pause', 'change', 'change'].map(signal => ({
        nonce: 'test', desktop: 'playbackWake', signal,
    })));
});

test('идентификатор позиции относится к последнему подтверждённому снимку очереди', async () => {
    const f = fixture();
    const save = data => f.ctx.scRequest(11, 'soundcloud:library:saveSession', [11, data]);
    assert.equal(await save({ progress: true }), false);
    for (const [index, data] of [{ items: [1, 2] }, { progress: true }, { items: [1, 3] }].entries()) {
        const request = save(data);
        await turn();
        f.answer(index, true);
        assert(await request);
    }
    const [a, b, c] = f.requests.map(req => req.args[1].snapshotId);
    assert.equal(a, b);
    assert.notEqual(a, c);
});

test('при уходе без ожидания отправляется только журнал того же пользователя', () => {
    const f = fixture();
    const add = 'soundcloud:wave-journal:add';
    assert(!f.ctx.scCheckpoint(11, 'history:search', [11, ['name']]));
    assert(!f.ctx.scCheckpoint(11, add, [12, [22]]));
    assert(f.ctx.scCheckpoint(11, add, [11, [22]]));
    assert.equal(f.requests.length, 1);
    f.ctx.location = new URL('https://soundcloud.com/login');
    assert(!f.ctx.scCheckpoint(11, add, [11, [22]]));
});

test('при переходе сохраняется только полная непустая очередь подтверждённого владельца', () => {
    const f = fixture();
    const channel = 'soundcloud:library:saveSession';
    const snapshot = { version: 1, index: 0, items: [{ track: { id: 7 } }] };
    assert(!f.ctx.scCheckpoint(11, channel, [11, { ...snapshot, items: [] }]));
    assert(!f.ctx.scCheckpoint(11, channel, [11, { ...snapshot, progress: true }]));
    assert(!f.ctx.scCheckpoint(12, channel, [12, snapshot]));
    f.ctx.location = new URL('https://soundcloud.com/settings');
    assert(!f.ctx.scCheckpoint(11, channel, [11, snapshot]));
    f.ctx.location = new URL('https://soundcloud.com/discover');
    assert(f.ctx.scCheckpoint(11, channel, [11, snapshot]));
    assert.deepEqual(f.requests[0].args, [11, { ...snapshot, snapshotId: f.requests[0].id }]);
});

test('запоздалое сохранение не обгоняет снимок при переходе и не возвращает устаревший id', async () => {
    const f = fixture();
    const channel = 'soundcloud:library:saveSession';
    const snap = id => ({ version: 1, index: 0, items: [{ track: { id } }] });
    const replace = snapshot => f.ctx.scRequest(11, channel, [11, snapshot]);
    const alreadySent = replace(snap(1));
    await turn();
    let release;
    f.ctx.scUser = () => new Promise(resolve => { release = resolve; });
    const pending = replace(snap(2));
    assert(f.ctx.scCheckpoint(11, channel, [11, snap(3)]));
    f.ctx.scUser = async () => 11;
    release(11);
    assert.equal(await pending, false);
    f.answer(0, true);
    assert.equal(await alreadySent, true);
    assert.equal(await replace({ progress: true }), false);
    assert.deepEqual(f.requests.map(item => item.args[1].items[0].track.id), [1, 3]);
    assert(f.requests[1].args[1].snapshotId > f.requests[0].args[1].snapshotId);
});

test('выход подтверждается только после завершения сохранения и с ключом окна', async () => {
    const f = fixture();
    let finish;
    f.ctx.__scSaveSession = () => new Promise(resolve => { finish = resolve; });
    assert.equal(await f.ctx.__scDesktop.flush('wrong', 1), false);
    assert.equal(await f.ctx.__scDesktop.flush('test', 0), false);
    const pending = f.ctx.__scDesktop.flush('test', 1);
    await turn();
    assert.equal(f.requests.length, 0);
    finish();
    assert.equal(await pending, true);
    assert.deepEqual(f.requests, [{ nonce: 'test', done: true, flush: 1 }]);
});

test('предварительный выход подтверждает владельца и не мешает F5 дождаться сохранения', async () => {
    const f = fixture();
    const saves = [];
    let reloads = 0;
    f.ctx.scPublishState(11);
    f.ctx.__scSaveSession = () => new Promise(resolve => saves.push(resolve));
    f.ctx.location.reload = () => reloads++;
    const control = (command, data) => f.ctx.__scDesktop.control(command, data, 'test');
    assert(!control('preShutdown', 0));
    assert(!control('preShutdown', 12));
    assert(control('preShutdown', 11));
    assert(!control('preShutdown', 11));
    assert(control('reload', null));
    await turn();
    assert.equal(saves.length, 1);
    assert.equal(reloads, 0);
    assert(!control('preShutdown', 11));
    saves[0](true);
    await turn();
    assert.equal(saves.length, 2);
    assert.equal(reloads, 0);
    saves[1](true);
    await turn();
    assert.equal(reloads, 1);
    assert.equal(f.requests.some(message => message.done || message.desktop === 'reloadfailed'), false);
});

test('предварительный выход без подтверждения не мешает обычному flush и его ACK', async () => {
    const f = fixture();
    const saves = [];
    f.ctx.scPublishState(11);
    f.ctx.__scSaveSession = () => new Promise((resolve, reject) => saves.push({ resolve, reject }));
    assert(f.ctx.__scDesktop.control('preShutdown', 11, 'test'));
    const close = f.ctx.__scDesktop.flush('test', 20);
    await turn();
    assert.equal(saves.length, 1);
    saves[0].reject(new Error('test failure'));
    await turn();
    assert.equal(saves.length, 2);
    assert.equal(f.requests.some(message => message.done), false);
    saves[1].resolve(true);
    assert(await close);
    assert.equal(f.requests.filter(message => message.done).length, 1);
    assert.equal(f.requests.at(-1).flush, 20);
});

test('переполненная очередь повторяет тот же хвост и не подтверждает сбой', async () => {
    const f = fixture();
    let remaining = 1;
    f.ctx.__scWaveTakeSignals = () => remaining-- > 0 ? { userId: 11, signals: [{ id: 22 }] } : null;
    const pending = f.ctx.__scDesktop.flush('test', 4);
    await turn();
    f.handlers.message({ data: JSON.stringify({ id: f.requests[0].id, ok: false, error: 'storage-busy' }) });
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.requests[0].args, f.requests[1].args);
    f.answer(1, null);
    assert.equal(await pending, true);
    assert.equal(f.requests.at(-1).flush, 4);
    f.ctx.__scSaveSession = async () => { throw Error('write-failed'); };
    assert.equal(await f.ctx.__scDesktop.flush('test', 5), false);
    assert.equal(f.requests.at(-1).flush, 4);
});

test('обложка привязана к треку, повторно передаётся при навигации и очищается при смене аккаунта', () => {
    const f = fixture();
    const images = [];
    const draws = [];
    f.ctx.Image = class {
        naturalWidth = 340;
        naturalHeight = 300;
        constructor() { images.push(this); }
    };
    f.ctx.btoa = btoa;
    f.ctx.document.createElement = () => ({ getContext: () => ({ drawImage(...args) { draws.push(args); },
        getImageData: (x, y, w, h) => ({ data: new Uint8Array(w * h * 4).fill(93) }) }) });
    for (const id of ['one', 'two']) {
        f.ctx.document.querySelector = () => ({ getAttribute: () => '/artist/' + id, closest: () => ({ matches: () => false }) });
        f.ctx.scPlaybackUpdate(11, 'soundcloud:track-update', {
            url: 'https://soundcloud.com/artist/' + id, artwork: 'https://i1.sndcdn.com/' + id + '-large.jpg'
        });
    }
    images[0].onload();
    images[0].onerror();
    assert.equal(images[0].src, 'https://i1.sndcdn.com/one-t300x300.jpg');
    assert.equal(f.requests.at(-1).desktop, 'state');
    assert.equal(images[1].src, 'https://i1.sndcdn.com/two-t300x300.jpg');
    images[1].onerror();
    assert.equal(images[1].src, 'https://i1.sndcdn.com/two-large.jpg');
    assert.equal(images[1].onerror, null);
    images[1].onload();
    const expected = f.requests.at(-1);
    assert.equal(expected.desktop, 'cover');
    assert.equal(expected.track, 'https://soundcloud.com/artist/two');
    assert.equal(expected.artwork, images[1].src);
    assert.deepEqual(draws, [[images[1], 20, 0, 300, 300, 0, 0, 256, 256]]);
    assert.deepEqual(Buffer.from(expected.pixels, 'base64'), Buffer.alloc(256 * 256 * 4, 93));
    f.ctx.scPlaybackUpdate(11, 'soundcloud:track-update', {
        url: 'https://soundcloud.com/artist/two', artwork: expected.artwork, elapsed: '0:07', isPlaying: true
    });
    assert.equal(f.requests.at(-1).desktop, 'state');
    assert.equal(f.requests.at(-1).track.elapsed, '0:07');
    assert.equal(images.length, 2);
    assert.equal(f.requests.filter(message => message.desktop === 'cover').length, 1);
    f.ctx.scPublishState(11, true);
    assert.deepEqual(f.requests.at(-1), expected);
    assert.equal(images.length, 2);
    f.ctx.scPublishState(12, true);
    images[1].onload();
    assert.equal(f.requests.at(-1).desktop, 'state');
});

test('системное состояние не включает приватный адрес, чужую обложку или хвост ссылки', () => {
    const f = fixture();
    const url = 'https://soundcloud.com/artist/song';
    const state = () => f.requests.at(-1);
    const link = { getAttribute: () => '/artist/song', closest: () => ({ matches: () => false }) };
    f.ctx.document.querySelector = () => link;
    const send = value => f.ctx.scPlaybackUpdate(11, 'soundcloud:track-update', {
        title: 'Песня', author: 'Artist', url: value, isPlaying: true, elapsed: '0:43',
        artwork: 'https://unrelated.invalid/secret', artistUrl: 'https://soundcloud.com/artist?si=x'
    });
    send(url + '?si=x');
    assert.equal(state().desktop, 'state');
    assert.equal(state().track.url, url);
    assert.equal(state().track.artistUrl, 'https://soundcloud.com/artist');
    assert.equal(state().track.artwork, '');
    send(url + '?secret_token=x');
    assert.equal(state().track, null);
    send(url + '/s-key');
    assert.equal(state().track, null);
    send(url);
    f.ctx.scPublishState(12);
    assert.equal(state().user, 12);
    assert.equal(state().track, null);
});

test('перезапуск трека только при перезагрузке играющей страницы того же профиля', () => {
    const f = fixture();
    const storage = new Map();
    f.ctx.sessionStorage = { getItem: key => storage.get(key), setItem: (key,value) => storage.set(key,value), removeItem: key => storage.delete(key) };
    let type = 'reload';
    f.ctx.performance = { getEntriesByType: () => [{ type }] };
    f.ctx.document.querySelector = () => ({ getAttribute: () => '/artist/song', closest: () => ({ matches: () => false }) });
    const play = isPlaying => {
        f.ctx.scPlaybackUpdate(11, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/song', isPlaying });
        f.ctx.scRememberPlayback();
    };
    play(false);
    assert(!f.ctx.scResumePlayback());
    play(true);
    assert(f.ctx.scResumePlayback());
    assert(!f.ctx.scResumePlayback());
    play(true);
    type = 'navigate';
    assert(!f.ctx.scResumePlayback());
    play(true);
    type = 'reload';
    f.ctx.scPublishState(12);
    assert(!f.ctx.scResumePlayback());
});

test('F5 дожидается сохранения позиции и не заменяет страницу при ошибке', async () => {
    const f = fixture();
    f.ctx.sessionStorage = { removeItem() {} };
    let saves = 0, reloads = 0, done;
    f.ctx.location.reload = () => { reloads++; };
    f.ctx.__scSaveSession = () => new Promise(resolve => { saves++; done = resolve; });
    f.ctx.scPublishState(11);
    for (let i=0; i<2; i++) assert(f.ctx.__scDesktop.control('reload', null, 'test'));
    assert.equal(saves, 1);
    assert.equal(reloads, 0);
    done();
    await turn();
    assert.equal(reloads, 1);
    f.ctx.__scSaveSession = async () => { throw Error('failed'); };
    f.ctx.__scDesktop.control('reload', null, 'test');
    await turn();
    assert.equal(reloads, 1);
    assert.equal(f.requests.at(-1).desktop, 'reloadfailed');
});

test('ответ с названиями от прежнего пользователя отбрасывается после ожидания', async () => {
    const f = fixture();
    let done;
    f.ctx.scPublishState(11);
    f.ctx.__scResolveTracks = () => new Promise(resolve => {done = resolve;});
    f.ctx.__scDesktop.control('historyQuery', {user:11,id:8,session:7,play:false,argument:[501]},'test');
    await turn();
    f.switchUser(12);
    done({asked:[501],tracks:[{id:501}]});
    await turn();
    assert.equal(f.requests.at(-1).value,null);
});

test('история ждёт результата и не запрашивает треки другого профиля', async () => {
    const f = fixture();
    const control = payload => f.ctx.__scDesktop.control('historyQuery', { session: 11, user: 11, ...payload }, 'test');
    let done;
    f.ctx.scPublishState(11);
    f.ctx.__scOpenTrack = () => new Promise(resolve => { done = resolve; });
    assert(control({ id: 5, play: true, argument: '/artist/song' }));
    await turn();
    assert.equal(f.requests.length, 1);
    done('unavailable');
    await turn();
    assert.deepEqual(f.requests.at(-1), { desktop:'historyResult', nonce:'test', user:11, session:11, id:5, value:'unavailable' });
    let lookups=0;
    f.ctx.__scResolveTracks = async ids => { lookups++; return { asked: ids, tracks: [] }; };
    assert(control({ id: 6, play: false, argument: [101] }));
    await turn();
    assert.deepEqual(f.requests.at(-1).value, { asked: [101], tracks: [] });
    f.switchUser(12);
    assert(control({ id: 7, play: false, argument: [201] }));
    await turn();
    assert.equal(lookups, 1);
    assert.equal(f.requests.at(-1).value, null);
});

test('добавление из истории использует только обработчик очереди и отзывает старый путь', async () => {
    const f = fixture();
    f.ctx.scPublishState(11);
    const control = payload => f.ctx.__scDesktop.control('historyQuery',
        { session: 11, user: 11, play: true, argument: '/artist/song', ...payload }, 'test');
    let queued = 0, played = 0, finish;
    f.ctx.__scOpenTrack = async () => { played++; return 'played'; };
    const unbind = f.ctx.scBindHistoryQueue(async (path, next, current) => {
        assert.equal(path, '/artist/song');
        assert.equal(next, true);
        await new Promise(resolve => { finish = resolve; });
        if (!current()) return 'superseded';
        queued++;
        return 'queued';
    });
    assert(!control({ id: 1, queueAction: 'first' }));
    assert(!control({ id: 2, play: false, queueAction: 'next' }));
    assert(control({ id: 3, queueAction: 'last', argument: '/artist/song?secret_token=hidden' }));
    await turn();
    assert.equal(f.requests.at(-1).value, 'unavailable');
    assert(control({ id: 4, queueAction: 'next' }));
    await turn();
    f.handlers.popstate();
    finish();
    await turn();
    assert.equal(f.requests.at(-1).value, 'superseded');
    assert.equal(queued, 0);
    assert.equal(played, 0);
    unbind();
    assert(control({ id: 5, queueAction: 'next' }));
    await turn();
    assert.equal(f.requests.at(-1).value, 'not-ready');
    assert(control({ id: 6 }));
    await turn();
    assert.equal(f.requests.at(-1).value, 'played');
    assert.equal(played, 1);
});

test('команда локального окна не открывает системный адрес вместо артиста', () => {
    const f = fixture();
    const paths = [];
    f.ctx.__scNavigate = path => { paths.push(path); return true; };
    for (const path of ['https://unrelated.invalid/', '/logout', '/login', '/a/b', '/a?x=3']) {
        assert.equal(f.ctx.__scDesktop.control('navigate', path, 'test'), false);
    }
    assert.equal(f.ctx.__scDesktop.control('navigate', '/artist', 'wrong'), false);
    assert.equal(f.ctx.__scDesktop.control('navigate', '/artist', 'test'), true);
    assert.deepEqual(paths, ['/artist']);
});

test('кнопки режимов принимают только текущий снимок, проверенного владельца и ключ окна', () => {
    const f = fixture();
    const calls = [];
    const track = { url: 'https://soundcloud.com/artist/song', title: 'Песня' };
    const link = { getAttribute: () => '/artist/song', closest: () => ({ matches: () => false }) };
    f.ctx.document.querySelector = s => s.startsWith('.playControls') ? link : null;
    f.ctx.scReadPlaybackModes = () => ({ track: '/artist/song', shuffle: 'on', repeat: null });
    f.ctx.scApplyPlaybackMode = (...args) => { calls.push(args); return true; };
    f.ctx.scMatchesPlaybackOwner = f.ctx.scMatchesOwner;
    f.ctx.scPlaybackUpdate(11, 'soundcloud:track-update', track);
    const snapshot = f.requests.find(({ desktop }) => desktop === 'playbackModes');
    const data = { user: snapshot.user, track: snapshot.track, token: snapshot.token, shuffle: snapshot.shuffle };
    const send = (payload, command = 'shuffle', nonce = 'test') => f.ctx.__scDesktop.control(command, payload, nonce);
    assert(!send(null));
    assert(!send({ ...data, track: 'https://soundcloud.com/artist/other' }));
    assert(!send({ ...data, token: 'old' }));
    assert(!send({ ...data, shuffle: 'off' }));
    assert(!send(data, 'repeat'));
    assert(!send(data, 'like'));
    assert(!send(data, 'shuffle', 'wrong'));
    f.switchUser(9);
    assert(!send(data));
    assert.deepEqual(calls, []);
    f.switchUser(11);
    assert(send(data));
    assert.deepEqual(calls, [['shuffle', '/artist/song', 'on']]);
});

test('только явная проверка текущего профиля несёт номер запроса панели', async () => {
    const f = fixture();
    assert(!f.ctx.__scDesktop.control('sync', 0, 'test'));
    assert(f.ctx.__scDesktop.control('sync', 7, 'test'));
    await turn();
    assert.equal(f.requests[0].sync, 7);
    assert.equal(f.requests[0].user, 11);
    assert(f.ctx.__scDesktop.control('sync', null, 'test'));
    await turn();
    assert.equal('sync' in f.requests[1], false);
});

test('запуск по внешней ссылке проверяет профиль, путь и тестовый режим', async () => {
    const f = fixture();
    const calls = [];
    f.ctx.scPublishState(11);
    f.ctx.scMatchesOwner = id => id === 11;
    f.ctx.__scOpenTrack = async (path,go,guard) => { if (go && guard()) calls.push(path); return 'played'; };
    const play = path => f.ctx.__scDesktop.control('externalTrack', path, 'test');
    f.ctx.VOLNA_QA = true;
    assert(!play('/artist/song'));
    f.ctx.VOLNA_QA = false;
    assert(!play('/artist/song/s-private'));
    assert(!play('/login/test'));
    assert(play('/artist/song'));
    assert(play('/artist/next'));
    await turn();
    assert.deepEqual(calls, ['/artist/next']);
});

test('запоздавшая ссылка не меняет очередь после перехода назад и возврата', async () => {
    const f = fixture();
    f.ctx.scPublishState(11);
    f.ctx.scMatchesOwner = id => id === 11;
    f.ctx.VOLNA_QA = false;
    let canPlay;
    f.ctx.__scOpenTrack = async (path, go, guard) => {
        canPlay = guard;
        assert(go && guard());
        f.ctx.location.pathname = path;
        return 'played';
    };
    assert(f.ctx.__scDesktop.control('externalTrack', '/artist/song', 'test'));
    await turn();
    assert(canPlay());
    f.ctx.location.pathname = '/discover';
    assert(!canPlay());
    f.handlers.popstate();
    f.ctx.location.pathname = '/artist/song';
    assert(!canPlay());
});

test('внешняя ссылка будит скрытый сайт до готовности Волны и сохраняет проверку владельца', async () => {
    const f = fixture();
    const timers = [];
    f.ctx.setTimeout = fn => timers.push(fn);
    f.ctx.VOLNA_QA = false;
    f.ctx.scPublishState(11);
    f.ctx.scMatchesOwner = () => false;
    assert(f.ctx.__scDesktop.control('externalTrack', '/artist/song', 'test'));
    await turn();
    const signals = () => f.requests.filter(({ desktop }) => desktop === 'playbackWake');
    assert.equal(signals().length, 0);

    f.ctx.document.hidden = true;
    timers.shift()();
    await turn();
    assert.deepEqual(signals().map(({ signal }) => signal), ['change']);
    const calls = [];
    f.ctx.__scOpenTrack = async path => { calls.push(path); return 'played'; };
    timers.shift()();
    await turn();
    assert.deepEqual(calls, []);
    f.ctx.scMatchesOwner = id => id === 11;
    timers.shift()();
    await turn();
    assert.deepEqual(calls, ['/artist/song']);
    assert.equal(signals().length, 1);
});

test('реальная видимость передаётся только булевым значением с ключом, даже при открытом входе', () => {
    const f = fixture();
    const states = [];
    f.ctx.scSetWindowHidden = hidden => states.push(hidden);
    f.ctx.document.querySelector = selector => selector.includes('.auth-modal') ? {} : null;
    const control = (value, nonce = 'test') => f.ctx.__scDesktop.control('windowHidden', value, nonce);
    assert(!control('false'));
    assert(!control(true, 'wrong'));
    assert(control(true));
    f.ctx.location = new URL('https://soundcloud.com/login');
    assert(!control(false));
    f.ctx.location = new URL('https://soundcloud.com/discover');
    assert(control(false));
    assert.deepEqual(states, [true, false]);
});

test('короткая ссылка из поиска требует действия пользователя и передаётся один раз', () => {
    const f = fixture();
    const link = 'https://on.soundcloud.com/AA01';
    f.ctx.VOLNA_QA = true;
    assert(!f.ctx.scShortLink(link));
    f.ctx.VOLNA_QA = false;
    f.ctx.navigator.userActivation.isActive = false;
    assert(!f.ctx.scShortLink(link));
    f.ctx.navigator.userActivation.isActive = true;
    assert(!f.ctx.scShortLink(link + '?secret=1'));
    assert(f.ctx.scShortLink(link));
    assert(!f.ctx.scShortLink(link));
    assert.deepEqual(f.requests, [{ desktop: 'short', nonce: 'test', link }]);
});
