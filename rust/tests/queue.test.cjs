const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');

const requireDesktop = createRequire(path.join(__dirname, '../../package.json'));
const { JSDOM } = requireDesktop('jsdom');
const script = fs.readFileSync(path.join(__dirname, '../src/queue.js'), 'utf8');

function track(slug, attrs = {}) {
    return {
        sound: {
            attributes: {
                kind: 'track', sharing: 'public', title: slug.toUpperCase(),
                permalink_url: 'https://soundcloud.com/artist/' + slug,
                user: { username: 'Исполнитель', avatar_url: 'https://i2.sndcdn.com/avatar.jpg' },
                artwork_url: 'https://i1.sndcdn.com/artworks-large.jpg',
                waveform_url: 'https://wave.sndcdn.com/abc_m.json',
                duration: 12_500,
                ...attrs,
            },
            currentTime: () => 2700,
            isPlayable: () => true,
        },
    };
}

function fixture(t, { legacy = false, connect = true } = {}) {
    const { window } = new JSDOM('', { url: 'https://soundcloud.com/discover', runScripts: 'outside-only' });
    t.after(() => window.close());
    const site = {
        items: ['a', 'b', 'c', 'd', 'e'].map((letter) => track(letter)),
        index: 0,
        locked: false,
        ignoreSelect: false,
        resets: 0,
        selections: [],
        slices: 0,
        probes: 0,
        playing: true,
    };
    const queue = {
        get length() { return site.items.length; },
        slice() { site.slices++; return site.items.slice(); },
        reset(items) {
            site.resets++;
            site.items = items;
        },
    };
    site.queue = queue;
    const transport = () => assert.fail('Изменились воспроизведение или пауза');
    const manager = {
        getQueue: () => site.queue,
        getQueueState: () => ({ currentIndex: site.index }),
        getCurrentQueueItem: () => site.items[site.index],
        getCurrentSound: () => site.items[site.index]?.sound,
        getState: (name) => name === 'globalPlayLock' && site.locked,
        setCurrentItem(item, options) {
            assert.equal(options.userInitiated, true);
            site.selections.push(item);
            if (!site.ignoreSelect) site.index = site.items.indexOf(item);
        },
        replaceQueue: transport,
        playCurrent: transport,
        pauseCurrent: transport,
        toggleState: transport,
        isPlaying: () => site.playing,
    };
    const runtime = { c: { 20: { exports: manager } } };
    let time = 0;
    window.Date.now = () => time;
    function installRuntime() {
        const chunks = new window.Array();
        chunks.push = (chunk) => {
            site.probes++;
            if (legacy) {
                const [, modules, entries] = chunk;
                modules[entries[0][0]]({}, {}, runtime);
            } else {
                chunk[2](runtime);
            }
        };
        window[legacy ? 'webpackJsonp' : 'webpackChunkSoundCloud'] = chunks;
    }
    if (connect) installRuntime();
    const adapter = window.eval(script + '\ncreateQueue();');
    return { adapter, site, manager, window, installRuntime, advance: (ms) => { time += ms; } };
}

const titles = (tracks) => Array.from(tracks, (track) => track.title);
const positionNames = (site) => Array.from(site.items, (item) => item.sound.attributes.title);

test('загрузчик подключается после появления и повторно не обходит модули', (t) => {
    const { adapter, site, advance, installRuntime } = fixture(t, { connect: false });
    assert.equal(adapter.read(), null);
    installRuntime();
    assert.equal(adapter.read(), null);
    advance(250);
    assert.deepEqual(titles(adapter.read().tracks), ['A', 'B', 'C', 'D', 'E']);
    advance(10000);
    assert.ok(adapter.read());
    assert.equal(site.probes, 1);
    adapter.dispose();
    assert.equal(adapter.read(), null);
    assert.equal(adapter.select(1), false);
    assert.equal(adapter.position(1), null);
});

test('если загрузчик долго не появляется, частый поиск прекращается через полторы секунды', (t) => {
    const { adapter, advance, installRuntime, site } = fixture(t, { connect: false });
    assert.equal(adapter.read(), null);
    advance(1500);
    assert.equal(adapter.read(), null);
    installRuntime();
    advance(4999);
    assert.equal(adapter.read(), null);
    assert.equal(site.probes, 0);
    advance(1);
    assert.ok(adapter.read());
    assert.equal(site.probes, 1);
});

test('переставляет второе вхождение песни без перезапуска, защищая единственный сброс от shuffle', (t) => {
    const { adapter, site, window } = fixture(t);
    site.items[3] = track('b');
    const [current, first, middle, chosen, last] = site.items;
    const host = window.document.createElement('div');
    host.id = 'volna-player';
    window.document.body.append(host);
    const reset = site.queue.reset;
    site.queue.reset = (items) => {
        assert(host.hasAttribute('data-volna-reordering'));
        reset(items);
    };
    const view = adapter.read();
    assert.notEqual(view.order[1], view.order[3]);
    assert.equal(view.tracks[1].path, view.tracks[3].path);
    assert(adapter.matches(view.order[3]));
    assert(adapter.move(view.order[3], 1));
    assert.equal(host.hasAttribute('data-volna-reordering'), false);
    assert.deepEqual(site.items, [current, chosen, first, middle, last]);
    assert.equal(site.index, 0);
    assert.equal(site.playing, true);
    assert.equal(site.items[0].sound.currentTime(), 2700);
    assert.equal(site.resets, 1);
    assert.equal(adapter.matches(view.order[1]), false);
});

test('старый загрузчик и повторное чтение держат ссылки, правка метаданных обновляет только нужную строку', (t) => {
    const { adapter, site } = fixture(t, { legacy: true });
    const first = adapter.read();
    assert.equal(first.id, first.order[0]);
    assert.equal(first.tracks[0].duration, 12.5);
    assert.equal(first.tracks[0].path, '/artist/a');
    const stable = adapter.read();
    assert.equal(stable.order, first.order);
    assert.equal(stable.tracks, first.tracks);
    site.index = 1;
    const next = adapter.read();
    assert.equal(next.id, first.order[1]);
    assert.equal(next.order, first.order);
    assert.equal(next.tracks, first.tracks);
    site.items[1].sound.attributes.user.username = 'Новое имя';
    site.items[1].sound.attributes.artwork_url = 'https://i3.sndcdn.com/new.png';
    const edited = adapter.read();
    assert.equal(edited.order, first.order);
    assert.notEqual(edited.tracks, first.tracks);
    assert.equal(edited.tracks[0], first.tracks[0]);
    assert.equal(edited.tracks[1].artist, 'Новое имя');
    assert.equal(edited.tracks[1].cover, 'https://i3.sndcdn.com/new.png');
});

test('один трек в разных моделях получает отдельные ключи и выбирается нужное вхождение', (t) => {
    const { adapter, site } = fixture(t);
    site.items[3] = { sound: site.items[1].sound };
    const view = adapter.read();
    assert.notEqual(view.order[1], view.order[3]);
    assert.equal(view.tracks[1].path, view.tracks[3].path);
    assert.equal(adapter.select(view.order[3]), true);
    assert.deepEqual(site.selections, [site.items[3]]);
    assert.equal(adapter.read().id, view.order[3]);
    assert.equal(adapter.select(view.order[0]), true);
    assert.equal(site.index, 0);
});

test('повтор одной и той же модели виден, но её нельзя однозначно выбрать или переставить', (t) => {
    const { adapter, site } = fixture(t);
    site.items[3] = site.items[1];
    const view = adapter.read();
    const [a, b, c, duplicate, e] = view.order;
    assert.equal(new Set([a, b, c, duplicate, e]).size, 5);
    assert.equal(adapter.read().order, view.order);
    assert.equal(view.canEdit, false);
    assert.equal(adapter.select(duplicate), false);
    assert.equal(adapter.move(c, 4), false);
    assert.equal(adapter.select(e), true);
});

test('перестановка и сброс сохраняют текущую модель, позицию, паузу и новые треки', (t) => {
    const { adapter, site } = fixture(t);
    site.playing = false;
    const initial = adapter.read();
    const [a, b, c, d, e] = initial.order;
    const playing = site.items[0];
    assert.equal(adapter.position(a), 2.7);
    site.items.push(track('f'));
    assert.equal(adapter.move(b, 4), true);
    assert.deepEqual(positionNames(site), ['A', 'C', 'D', 'E', 'B', 'F']);
    assert.equal(site.items[0], playing);
    assert.equal(site.index, 0);
    assert.equal(site.playing, false);
    assert.equal(adapter.position(a), 2.7);
    assert.equal(adapter.move(e, 1), false);
    site.index = 1;
    const moved = adapter.read();
    assert.equal(moved.id, c);
    assert.deepEqual(Array.from(moved.order.slice(0, 5)), [a, c, d, e, b]);
    assert.equal(moved.canReset, true);
    site.items.push(track('g'));
    assert.equal(adapter.resetOrder(), true);
    assert.deepEqual(positionNames(site), ['A', 'C', 'B', 'D', 'E', 'F', 'G']);
    assert.equal(adapter.read().canReset, false);
    assert.equal(site.index, 1);
    assert.equal(site.playing, false);
    assert.deepEqual(site.selections, []);
    assert.equal(site.resets, 2);
});

test('сброс нескольких перестановок не возвращает сыгранные позиции из догруженного хвоста', (t) => {
    const { adapter, site } = fixture(t);
    const initial = adapter.read();
    assert.equal(adapter.move(initial.order[4], 1), true);
    site.items.push(track('f'), track('g'), track('h'));
    const moved = adapter.read();
    assert.equal(adapter.move(moved.order[6], 5), true);
    assert.deepEqual(positionNames(site), ['A', 'E', 'B', 'C', 'D', 'G', 'F', 'H']);
    site.items.push(track('i'));
    site.index = 5;
    assert.equal(adapter.read().canReset, false);
    site.index = 1;
    assert.equal(adapter.read().canReset, true);
    assert.equal(adapter.resetOrder(), true);
    assert.deepEqual(positionNames(site), ['A', 'E', 'B', 'C', 'D', 'F', 'G', 'H', 'I']);
});

test('после временной блокировки сброс восстанавливается только со свежим снимком', (t) => {
    const { adapter, site } = fixture(t);
    const original = adapter.read();
    assert.equal(adapter.move(original.order[1], 3), true);
    assert.deepEqual(positionNames(site), ['A', 'C', 'D', 'B', 'E']);
    const moved = adapter.read();
    assert.equal(moved.canReset, true);

    site.locked = true;
    assert.equal(adapter.read(), null);
    assert.equal(adapter.resetOrder(), false);
    site.locked = false;
    assert.equal(adapter.resetOrder(), false);
    assert.equal(adapter.select(moved.order[1]), false);
    assert.equal(adapter.move(moved.order[1], 3), false);

    const recovered = adapter.read();
    assert.equal(recovered.canReset, true);
    assert.equal(adapter.select(moved.order[1]), false);
    assert.equal(adapter.resetOrder(), true);
    assert.deepEqual(positionNames(site), ['A', 'B', 'C', 'D', 'E']);
});

test('замена очереди во время блокировки отменяет старый снимок для сброса', (t) => {
    const { adapter, site } = fixture(t);
    const original = adapter.read();
    assert.equal(adapter.move(original.order[1], 3), true);
    assert.equal(adapter.read().canReset, true);

    site.locked = true;
    const firstQueue = site.queue;
    site.queue = { ...firstQueue, length: site.items.length };
    assert.equal(adapter.read(), null);
    site.queue = firstQueue;
    site.locked = false;

    assert.equal(adapter.read().canReset, false);
    assert.equal(adapter.resetOrder(), false);
    assert.equal(site.resets, 1);
});

test('если команда первой заметила блокировку, следующая тоже ждёт свежего чтения', (t) => {
    const { adapter, site } = fixture(t);
    const original = adapter.read();
    assert.equal(adapter.move(original.order[1], 3), true);
    assert.equal(adapter.read().canReset, true);

    site.locked = true;
    assert.equal(adapter.resetOrder(), false);
    site.locked = false;
    assert.equal(adapter.resetOrder(), false);

    assert.equal(adapter.read().canReset, true);
    assert.equal(adapter.resetOrder(), true);
});

test('смена текущего трека, перестановка сайтом и замена очереди отклоняют старые команды', (t) => {
    const { adapter, site } = fixture(t);
    const first = adapter.read();
    assert.equal(adapter.move(first.order[1], 0), false);
    assert.equal(adapter.move(first.order[1], 1.1), false);
    assert.equal(adapter.move(first.order[1], 5), false);
    site.index = 1;
    assert.equal(adapter.move(first.order[2], 4), false);
    assert.equal(adapter.select(first.order[4]), false);
    assert.equal(adapter.position(first.id), null);
    const next = adapter.read();
    assert.equal(adapter.move(next.order[2], 4), true);
    const localEdit = adapter.read();
    assert.equal(localEdit.canReset, true);
    [site.items[2], site.items[3]] = [site.items[3], site.items[2]];
    assert.equal(adapter.resetOrder(), false);
    assert.equal(adapter.read().canReset, false);
    site.queue = { ...site.queue, length: site.items.length };
    assert.equal(adapter.select(next.order[4]), false);
    const replacement = adapter.read();
    assert.equal(Array.from(replacement.order).some((id) => first.order.includes(id)), false);
    assert.equal(adapter.select(first.order[4]), false);
    assert.equal(site.resets, 1);
});

test('устаревший ключ исчезнувшей модели не восстанавливается после её повторной вставки', (t) => {
    const { adapter, site } = fixture(t);
    const original = adapter.read();
    const [removed] = site.items.splice(2, 1);
    adapter.read();
    site.items.push(removed);
    const returned = adapter.read();
    assert.notEqual(returned.order[4], original.order[2]);
    assert.equal(adapter.select(original.order[2]), false);
});

test('переключённая внутри прежней модели дорожка отклоняет старый выбор и перемещение', (t) => {
    const { adapter, site } = fixture(t);
    const view = adapter.read();
    site.items[1].sound = track('new-track').sound;
    assert.equal(adapter.select(view.order[1]), false);
    assert.equal(adapter.move(view.order[1], 3), false);
    assert.equal(site.resets, 0);
    assert.equal(adapter.read().tracks[1].path, '/artist/new-track');
});

test('отказ сайта менять порядок не включает сброс', (t) => {
    const { adapter, site } = fixture(t);
    site.queue.reset = () => { site.resets++; };
    const view = adapter.read();
    assert.equal(adapter.move(view.order[1], 3), false);
    assert.equal(adapter.read().order, view.order);
    assert.equal(adapter.read().canReset, false);
    assert.equal(site.resets, 1);
});

test('закрытые треки не раскрывают метаданные, а адреса с токенами и чужие хосты отбрасываются', (t) => {
    const { adapter, site } = fixture(t);
    site.items[1] = track('private', { sharing: 'private' });
    Object.defineProperty(site.items[1].sound.attributes, 'title', {
        get() { assert.fail('Прочитано название закрытого трека'); },
    });
    site.items[2] = track('unsafe', {
        artwork_url: 'https://i1.sndcdn.com.evil.example/art.jpg',
        waveform_url: 'https://wave.sndcdn.com/a.json?secret_token=token',
        user: { username: 'Имя', avatar_url: 'https://i4.sndcdn.com:5150/avatar.jpg' },
    });
    site.items[3] = track('bad-path', {
        permalink_url: 'https://soundcloud.com/u/track/s-unlisted',
    });
    const view = adapter.read();
    assert.equal(view.tracks[1].title, 'Недоступный трек');
    assert.equal(view.tracks[1].path, '');
    assert.equal(view.tracks[1].cover, '');
    assert.equal(view.tracks[2].cover, '');
    assert.equal(view.tracks[2].waveform, '');
    assert.equal(view.tracks[3].path, '');
    assert.equal(adapter.select(view.order[1]), false);
    assert.equal(adapter.select(view.order[3]), false);
    site.index = 1;
    assert.equal(adapter.read(), null);
});

test('позиция доступна только для подтверждённого трека и не читает длинную очередь', (t) => {
    const { adapter, site, manager } = fixture(t);
    const view = adapter.read();
    const reads = site.slices;
    assert.equal(adapter.position(view.id), 2.7);
    assert.equal(site.slices, reads);
    site.items[0].sound.currentTime = () => NaN;
    assert.equal(adapter.position(view.id), null);
    site.items[0].sound.currentTime = () => 8500;
    assert.equal(adapter.position(view.id), 8.5);
    site.locked = true;
    assert.equal(adapter.position(view.id), null);
    assert.equal(adapter.move(view.order[2], 1), false);
    assert.equal(adapter.read(), null);
    site.locked = false;
    const recovered = adapter.read();
    assert.ok(recovered);
    site.ignoreSelect = true;
    assert.equal(adapter.select(recovered.order[1]), false);
    manager.getQueue = () => { throw new Error('Временная ошибка сайта'); };
    assert.equal(adapter.read(), null);
});
