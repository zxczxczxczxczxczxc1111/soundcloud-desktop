'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');

const script = fs.readFileSync(path.join(__dirname, '../src/site/soft-navigation.js'), 'utf8');
const origin = 'https://soundcloud.com';

function fixture(t) {
    const dom = new JSDOM('<div class="playControls"><a class="playbackSoundBadge__titleLink" href="/artist/playing">Track</a></div>',
        { url: origin + '/discover', pretendToBeVisual: true });
    t.after(() => dom.window.close());
    const document = dom.window.document;
    const navigation = new EventTarget();
    const window = new EventTarget();
    window.top = window;
    window.navigation = navigation;
    const soft = [];
    const hard = [];
    const timers = new Map();
    let clock = 0;
    let timerId = 0;
    let click;
    let playing = true;
    const add = document.addEventListener.bind(document);
    document.addEventListener = (name, fn, options) => {
        if (name === 'click') click = fn;
        else add(name, fn, options);
    };
    let here = origin + '/discover';
    const location = {
        origin,
        get href() { return here; },
        assign(url) { hard.push(url); go(url); },
    };
    function go(raw, flags) {
        const { cancelable = true, ...attributes } = flags ?? {};
        const event = new Event('navigate', { cancelable });
        Object.assign(event, { navigationType: 'push', canIntercept: true,
            destination: { url: new URL(raw, origin).href, sameDocument: false }, ...attributes });
        navigation.dispatchEvent(event);
        return event;
    }
    function arrive(raw) {
        here = new URL(raw, origin).href;
        navigation.dispatchEvent(new Event('currententrychange'));
    }
    function router(route) {
        window.__scNavigate = url => { soft.push(url); return route(url); };
    }
    router(url => {
        assert.equal(go(url, { destination: { url: origin + url, sameDocument: true } }).defaultPrevented, false);
        arrive(url);
        return true;
    });
    window.__volnaPlayer = { diagnostics: () => ({ playing, id: -1 }) };
    vm.runInNewContext(script, { document, window, location, URL, performance: { now: () => clock },
        HTMLIFrameElement: dom.window.HTMLIFrameElement, queueMicrotask,
        setTimeout(fn, delay) { timers.set(++timerId, { fn, at: clock + delay }); return timerId; },
        clearTimeout(id) { timers.delete(id); },
    });
    function anchor(raw, props) {
        const item = document.createElement('a');
        item.href = raw;
        document.body.append(item);
        click({ isTrusted: true, button: 0, composedPath: () => [item], ...props });
        return item;
    }
    function advance(ms) {
        clock += ms;
        for (const [id, timer] of timers) {
            if (timer.at > clock) continue;
            timers.delete(id);
            timer.fn();
        }
    }
    return { anchor, go, arrive, soft, hard, router, advance, pause() { playing = false; },
        flush: () => new Promise(setImmediate), window, navigation, origin };
}

test('перенаправляет подтверждённый переход с location по треку, артисту и плейлисту без полной загрузки', async t => {
    const f = fixture(t);
    const pages = ['/artist/track?in=artist/sets/mix', '/artist', '/artist/sets/mix'];
    for (const url of pages) {
        f.anchor(url);
        assert.equal(f.go(url).defaultPrevented, true);
        await f.flush();
        f.advance(2000);
    }
    assert.deepEqual(f.soft, pages);
    assert.deepEqual(f.hard, []);
});

test('сохраняет обычную загрузку для закрытых URL, модификаторов, формы, редиректа и истории', async t => {
    const f = fixture(t);
    for (const url of ['/login', '/artist/track/s-unlisted', '/artist/track?utm_source=a&token=fake',
        '/artist/followers', '/artist/track#hash', 'https://else.invalid/artist/track', 'http://soundcloud.com/artist/track']) {
        f.anchor(url);
        assert.equal(f.go(url).defaultPrevented, false);
    }
    for (const flags of [{ ctrlKey: true }, { shiftKey: true }, { metaKey: true }, { altKey: true }, { button: 1 }, { isTrusted: false }]) {
        f.anchor('/artist/track', flags);
        assert.equal(f.go('/artist/track').defaultPrevented, false);
    }
    for (const flags of [{ navigationType: 'reload' }, { navigationType: 'traverse' }, { navigationType: 'replace' },
        { destination: { url: origin + '/artist/track', sameDocument: true } }, { canIntercept: false },
        { cancelable: false }, { formData: new FormData() }, { downloadRequest: 'fixture' }]) {
        f.anchor('/artist/track');
        assert.equal(f.go('/artist/track', flags).defaultPrevented, false);
    }
    f.anchor('/artist/track');
    assert.equal(f.go('/redirect/target').defaultPrevented, false);
    assert.equal(f.go('/artist/track').defaultPrevented, false);
    f.pause();
    f.anchor('/artist/track');
    assert.equal(f.go('/artist/track').defaultPrevented, false);
    await f.flush();
    assert.deepEqual(f.soft, []);
});

test('при отказе или отсутствии результата выполняет ровно один штатный переход', async t => {
    for (const router of [() => false, () => { throw new Error('test'); }, () => Promise.reject(new Error('test')),
        () => true, () => new Promise(() => {})]) {
        const f = fixture(t);
        f.router(router);
        f.anchor('/artist/track');
        assert.equal(f.go('/artist/track').defaultPrevented, true);
        await f.flush();
        f.advance(1500);
        f.advance(5000);
        assert.deepEqual(f.soft, ['/artist/track']);
        assert.deepEqual(f.hard, [origin + '/artist/track']);
    }
});

test('при повторном клике старый отказ не заменяет новый адрес', async t => {
    const f = fixture(t);
    let rejectOld;
    f.router(url => {
        if (url === '/artist/first') return new Promise((resolve, reject) => { rejectOld = reject; });
        f.arrive(url);
        return true;
    });
    f.anchor('/artist/first');
    assert.equal(f.go('/artist/first').defaultPrevented, true);
    await f.flush();
    f.anchor('/artist/second');
    assert.equal(f.go('/artist/second').defaultPrevented, true);
    rejectOld(new Error('test'));
    await f.flush();
    f.advance(5000);
    assert.deepEqual(f.soft, ['/artist/first', '/artist/second']);
    assert.deepEqual(f.hard, []);
});

test('не отменяет полную загрузку, которую после попытки уже запустила синтетическая ссылка', async t => {
    const f = fixture(t);
    f.router(url => {
        assert.equal(f.go(url).defaultPrevented, false);
        return true;
    });
    f.anchor('/artist/track');
    assert.equal(f.go('/artist/track').defaultPrevented, true);
    await f.flush();
    f.advance(0);
    f.advance(5000);
    assert.deepEqual(f.soft, ['/artist/track']);
    assert.deepEqual(f.hard, []);
});
