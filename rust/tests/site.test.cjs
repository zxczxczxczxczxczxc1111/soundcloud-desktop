'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createRequire } = require('node:module');

const root = path.join(__dirname, '..');
const desktop = path.resolve(root, '..');
const desktopScript = fs.readFileSync(path.join(root, 'src/desktop.js'), 'utf8');
const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const buildSite = require('../tools/site.cjs');
const site = buildSite({
    legacy: process.env.VOLNA_LEGACY_TSC || path.join(desktop, 'tsc'),
    source: process.env.VOLNA_LEGACY_SRC || path.join(desktop, 'src'),
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const fakeSource = `
const scRealTranslation = scLegacySite.translate;
scLegacySite.translate = dictionary => {
    window.testEvents.push(['translation', Object.keys(dictionary.phrases).length]);
    scRealTranslation(dictionary);
};
scLegacySite.requires = () => [{ c: { api: { exports: {
    callEndpoint: window.testMe, callEndpointByUrl() {},
} } } }];
scLegacySite.homePage = () => {
    window.testEvents.push(['home']);
    window.__scHomeFrameCss = css => window.testEvents.push(['frame-css', css]);
};
scLegacySite.motion = enabled => window.testEvents.push(['motion', enabled]);
scLegacySite.shuffle = enabled => window.testEvents.push(['shuffle', enabled]);
scLegacySite.search = () => window.testEvents.push(['search']);
scLegacySite.wave = options => {
    window.testEvents.push(['wave', options]);
    if (window.testWaveFail) throw Error('test failure');
    const root = document.createElement('section');
    root.id = 'sc-wave';
    document.body.append(root);
    window.__scWaveKey = command => window.testEvents.push(['key', command]);
    window.__scQuietOptions = options => window.testEvents.push(['quiet', options]);
    window.__scRadarCollect = () => window.testEvents.push(['collect']);
    window.__disposeWave = () => {
        if (window.testTailUser) {
            window.soundcloudAPI?.waveJournal.add(window.testTailUser, [101]);
            window.soundcloudAPI?.waveSignals.add(window.testTailUser, [{ id: 101, heard: 7000 }]);
        }
        root.remove();
        delete window.__scWaveKey;
        delete window.__disposeWave;
    };
};
`;

function fixture(t, { profile = '', qa = true, config = {}, waveFailure = false, windowVisibility = false } = {}) {
    const dom = new JSDOM(`<!doctype html><html><head></head><body>
        <div class="header__userNav"></div><main></main></body></html>`, {
        runScripts: 'outside-only', url: 'https://soundcloud.com/discover', pretendToBeVisual: true,
    });
    const { window } = dom;
    t.after(() => window.close());
    const options = { ...config };
    const events = [];
    const sent = [];
    const imports = [];
    const timers = new Map();
    const subscriptions = new Set();
    let at = 1000000, timerId = 0, meCalls = 0, profileScans = 0;
    let account = profile ? { id: 11, permalink: profile, username: 'Listener', avatar_url: 'https://i1.sndcdn.com/avatar.jpg', email: 'private' } : null;
    let deferred = false;
    let deferMe = false;
    const meReplies = new Map();
    let verifyError;
    const siteTransport = new window.EventTarget();
    const replies = new Map();
    siteTransport.postMessage = raw => {
        const request = JSON.parse(raw);
        if (request.desktop) {
            events.push(['desktop', request]);
            return;
        }
        if (request.channel === 'soundcloud:wave-import:load') {
            imports.push(request);
            queueMicrotask(() => siteTransport.dispatchEvent(new window.MessageEvent('message', {
                data: JSON.stringify({ id: request.id, ok: true, value: { values: {}, claimLocal: false } }),
            })));
            return;
        }
        sent.push(request);
        const resolve = value => siteTransport.dispatchEvent(new window.MessageEvent('message', {
            data: JSON.stringify({ id: request.id, ok: true, value }),
        }));
        if (deferred) replies.set(request.id, resolve);
        else queueMicrotask(() => resolve({ record: true }));
    };
    Object.defineProperty(window.document, 'readyState', { value: 'complete' });
    const queryAll = window.document.querySelectorAll.bind(window.document);
    window.document.querySelectorAll = selector => {
        if (selector.startsWith('.header__loginButton, .auth-modal, form:has(')) profileScans++;
        return queryAll(selector);
    };
    Object.defineProperty(window, 'navigation', { value: new window.EventTarget() });
    window.Date.now = () => at;
    window.setTimeout = (fn, delay) => { timers.set(++timerId, { fn, at: at + delay }); return timerId; };
    window.clearTimeout = id => timers.delete(id);
    window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}]; };
    window.chrome = { webview: siteTransport };
    window.TextEncoder = TextEncoder;
    window.testConfig = options;
    window.testEvents = events;
    window.testWaveFail = waveFailure;
    if (windowVisibility) {
        const listeners = new Set();
        let hidden = false;
        window.scIsWindowHidden = () => hidden;
        window.scSubscribeWindowHidden = listener => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        };
        window.scSetWindowHidden = value => {
            if (value === hidden) return;
            hidden = value;
            for (const listener of listeners) listener();
        };
    }
    window.testMe = async endpoint => {
        assert.equal(endpoint, 'me');
        meCalls++;
        const error = verifyError;
        const result = { body: account };
        if (deferMe) {
            return new Promise((resolve, reject) => {
                meReplies.set(meCalls, () => {
                    if (error) reject(error);
                    else resolve(result);
                });
            });
        }
        if (error) throw error;
        return result;
    };
    window.testSubscribe = listener => {
        subscriptions.add(listener);
        return () => subscriptions.delete(listener);
    };
    window.console.warn = () => {};
    function showProfile(name) {
        const nav = window.document.querySelector('.header__userNav');
        nav.replaceChildren();
        const button = window.document.createElement(name ? 'a' : 'button');
        button.className = name ? 'header__userNavUsernameButton' : 'header__loginButton';
        if (name) button.href = '/' + name;
        nav.append(button);
    }
    showProfile(profile);
    const instrumented = site.replace('var scSiteReadUser;', fakeSource + '\nvar scSiteReadUser;');
    window.eval(`(() => {
        const SC_NONCE = 'fixture-nonce', VOLNA_QA = ${qa};
        const scSettings = () => window.testConfig, scSubscribeSettings = window.testSubscribe;
        const scOpenPanel = name => window.testEvents.push(['open', name]);
        ${desktopScript}
        ${instrumented}
        window.testUser = scUser;
        window.testRecap = scRecapIdentity;
        window.testSubscribeUser = scSubscribeUser;
    })()`);
    return {
        window, events, sent, imports, timers, user: fresh => window.testUser(fresh), requests: () => meCalls,
        profileScans: () => profileScans,
        api: () => window.soundcloudAPI,
        update(value) { Object.assign(options, value); for (const listener of subscriptions) listener(); },
        go(url) {
            window.history.pushState(null, '', url);
            window.navigation.dispatchEvent(new window.Event('currententrychange'));
        },
        navigate(url) {
            const event = new window.Event('navigate', { cancelable: true });
            Object.defineProperty(event, 'destination', {
                value: { url: new URL(url, window.location.href).href, sameDocument: true },
            });
            window.navigation.dispatchEvent(event);
        },
        setHidden(hidden) {
            Object.defineProperty(window.document, 'hidden', { value: hidden, configurable: true });
            window.document.dispatchEvent(new window.Event('visibilitychange'));
        },
        setWindowHidden(hidden) {
            assert(window.__scDesktop.control('windowHidden', hidden, 'fixture-nonce'));
        },
        changeAccount(id, permalink) { account = { id, permalink }; },
        changeProfile(name, id) { showProfile(name); account = name ? { id, permalink: name } : null; },
        failVerification(status) { verifyError = status ? Object.assign(new Error('test'), { status }) : undefined; },
        deferMe() { deferMe = true; },
        finishMe(call) {
            const reply = meReplies.get(call);
            assert(reply, 'expected pending me request ' + call);
            meReplies.delete(call);
            reply();
        },
        defer() { deferred = true; },
        complete(id) { replies.get(id)({ record: true }); },
        async advance(ms) {
            at += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at > at || !timers.delete(id)) continue;
                timer.fn();
            }
            await flush();
        },
    };
}

test('build embeds real preload, home, wave, scheduler and search without evaluating the preload top level', () => {
    assert.doesNotThrow(() => new vm.Script('(() => {' + site + '})()'));
    for (const name of ['installSiteTranslation', 'installHomePage', 'installFullShuffle', 'installPageMotion',
        'installWave', 'installSearchLink', 'RadarScheduler', 'executePageCommand']) assert(site.includes(name));
    assert(!site.includes('require("electron")'));
    assert(!site.includes('sendSync('));
    assert(site.includes('soundcloud:wave-exclusions:set'));
});

test('предложение Artist Pro скрывается отдельно от сообщений и ошибок сайта', async t => {
    const f = fixture(t);
    await flush();
    const { document } = f.window;
    const display = name => {
        const banner = document.createElement('div');
        banner.className = 'banner ' + name;
        document.body.append(banner);
        return f.window.getComputedStyle(banner).display;
    };
    assert.equal(display('m-get_heard'), 'none');
    assert.notEqual(display('m-error'), 'none');
    assert.notEqual(display('m-notification'), 'none');
    f.update({ hideArtistUpsells: false });
    await flush();
    assert.notEqual(display('m-get_heard'), 'none');
});

test('команды Windows используют текущий проигрыватель, по одному нажатию на команду', async t => {
    for (const qa of [false, true]) {
        const f = fixture(t, { qa });
        const { document, navigator, Event } = f.window;
        const bar = document.createElement('div');
        bar.className = 'playControls';
        bar.innerHTML = '<a class="playbackSoundBadge__titleLink" href="/artist/test">Song</a>' +
            '<button class="playControls__play"></button><button class="skipControl__previous"></button>' +
            '<button class="skipControl__next"></button>';
        document.body.append(bar);
        const handlers = new Map(), clicks = [];
        bar.addEventListener('click', event => clicks.push(event.target.className));
        Object.defineProperty(navigator, 'mediaSession', { value: {
            setActionHandler(action, listener) { handlers.set(action, listener); }
        } });
        bar.dispatchEvent(new Event('playing'));
        await f.advance(1000);
        assert.equal(handlers.size, qa ? 0 : 4);
        if (qa) continue;
        handlers.get('play')();
        bar.querySelector('button').classList.add('playing');
        handlers.get('play')();
        handlers.get('pause')();
        handlers.get('previoustrack')();
        handlers.get('nexttrack')();
        assert.deepEqual(clicks, ['playControls__play', 'playControls__play playing', 'skipControl__previous', 'skipControl__next']);
        assert.deepEqual(
            f.events.map(([, event]) => event).filter(event => event?.desktop === 'playbackWake').map(event => event.signal),
            ['command', 'pause', 'change', 'change'],
        );
        f.go('/settings');
        await flush();
        handlers.get('nexttrack')();
        assert.equal(clicks.length, 4);
    }
});

test('при скрытии загружающийся трек просит показать страницу, рекламный и поддельный переходы не будят её', t => {
    const f = fixture(t);
    const { document, Event } = f.window;
    const bar = document.createElement('div');
    bar.className = 'playControls';
    bar.innerHTML = '<a class="playbackSoundBadge__titleLink" href="/artist/test">Song</a>' +
        '<button class="playControls__play" aria-busy="true"></button><audio></audio>';
    document.body.append(bar);
    f.setHidden(true);
    bar.querySelector('audio').dispatchEvent(new Event('play'));
    bar.querySelector('audio').dispatchEvent(new Event('ended'));
    f.setHidden(false);
    bar.classList.add('m-ad');
    f.setHidden(true);
    assert.deepEqual(
        f.events.map(([, event]) => event).filter(event => event?.desktop === 'playbackWake').map(event => event.signal),
        ['loading'],
    );
});

test('guest retains native shelves, makes no identity/backend request and receives early translation', async t => {
    for (const windowVisibility of [false, true]) {
        const f = fixture(t, { windowVisibility });
        if (windowVisibility) {
            f.setWindowHidden(true);
            f.setHidden(true);
            f.setHidden(false);
            f.setHidden(true);
            f.setWindowHidden(false);
            f.setHidden(false);
        }
        await flush();
        assert.equal(await f.user(), 0);
        await assert.rejects(() => f.api().library.loadSession(11), /Нет доступа/);
        assert.equal(f.sent.length, 0);
        assert.equal(f.requests(), 0);
        assert(f.events.some(([type, count]) => type === 'translation' && count > 100));
        assert.equal(f.events.filter(([type]) => type === 'wave').length, 0);
        assert(f.events.filter(([type]) => type === 'frame-css').every(([, css]) => css === ''));
    }
});

test('прогресс и длинный список не проверяют аккаунт, потеря класса ссылки снимает Волну', async t => {
    const f = fixture(t, { profile: 'first' });
    const { document } = f.window;
    await flush();
    assert.ok(document.getElementById('sc-wave'));
    const requests = f.requests(), scans = f.profileScans();
    const player = document.createElement('div'), queue = document.createElement('div');
    player.className = 'playControls';
    document.body.append(player, queue);
    const items = document.createDocumentFragment();
    for (let iteration = 0; iteration < 400; iteration++) {
        player.style.width = (iteration / 4) + '%';
        player.classList.toggle('playing', iteration % 2 === 0);
        const row = document.createElement('div');
        row.append(document.createElement('a'));
        items.append(row);
    }
    queue.append(items);
    queue.replaceChildren();
    await flush();
    assert.equal(f.profileScans(), scans);
    assert.equal(f.requests(), requests);
    document.querySelector('.header__userNavUsernameButton').removeAttribute('class');
    await flush();
    assert.equal(document.getElementById('sc-wave'), null);
    assert.equal(f.requests(), requests);
});

test('диагностика Волны отправляется только для подтверждённого владельца вне QA', async t => {
    for (const [profile, qa] of [['first', false], ['first', true], ['', false]]) {
        const f = fixture(t, { profile, qa });
        await flush();
        await f.user();
        await flush();
        const api = f.api();
        api.reportWaveEmpty({ seen: 1 });
        api.reportWaveFiltered({ seen: 3, accepted: 2 });
        api.reportCrossfade({ stage: 'started', prepMs: 120, leftMs: 5000 });
        await flush();
        assert.deepEqual(f.sent.filter(item => /^soundcloud:wave-(?:empty|filtered|crossfade)$/.test(item.channel))
            .map(({ user, channel, args }) => ({ user, channel, args })), profile && !qa ? [
                { user: 11, channel: 'soundcloud:wave-empty', args: [11, { seen: 1 }] },
                { user: 11, channel: 'soundcloud:wave-filtered', args: [11, { seen: 3, accepted: 2 }] },
                { user: 11, channel: 'soundcloud:wave-crossfade', args: [11, { stage: 'started', prepMs: 120, leftMs: 5000 }] },
            ] : []);
    }
});

test('authenticated calls preserve preload channel and args, and radar uses the configured schedule', async t => {
    const f = fixture(t, { profile: 'first', config: { radarDay: 3, radarTime: '11:20', radarZone: 'Europe/Paris' } });
    assert.equal(await f.user(), 11);
    assert.deepEqual({ ...f.window.testRecap(11) }, { username: 'Listener', permalink: 'first', avatar: 'https://i1.sndcdn.com/avatar.jpg' });
    assert.equal(f.window.testRecap(12), undefined);
    await assert.rejects(() => f.api().library.loadCatalog(22), /Нет доступа/);
    await f.api().library.saveSession(11, { test: true });
    await f.api().waveLibrary.load();
    await f.api().radar.state();
    await f.api().radar.rebuild(11);
    const [{ user, channel, args }] = f.sent;
    assert.equal(user, 11);
    assert.equal(channel, 'soundcloud:library:saveSession');
    assert.equal(args[0], 11);
    assert.equal(args[1].test, true);
    assert.deepEqual(f.sent.slice(1).map(({ user, channel, args }) => ({ user, channel, args })), [
        { user: 11, channel: 'soundcloud:wave-library:load', args: [] },
        { user: 11, channel: 'soundcloud:radar:state', args: [{ day: 3, time: '11:20', zone: 'Europe/Paris' }] },
        { user: 11, channel: 'soundcloud:radar:rebuild', args: [11, { day: 3, time: '11:20', zone: 'Europe/Paris' }] },
    ]);
    assert.equal(f.requests(), 1);
    f.window.dispatchEvent(new f.window.KeyboardEvent('keydown', { code: 'KeyL', ctrlKey: true }));
    assert(!f.events.some(([type]) => type === 'key'));
    assert(![...f.timers.values()].some(timer => timer.at >= 1060000));
});

test('identity change while the bridge is awaiting an answer rejects the old account response', async t => {
    const f = fixture(t, { profile: 'first' });
    assert.equal(await f.user(), 11);
    f.defer();
    const old = f.api().library.loadCatalog(11);
    await flush();
    f.changeProfile('second', 22);
    f.complete(f.sent[0].id);
    await assert.rejects(old, /Аккаунт изменился/);
    assert.equal(await f.user(), 22);
    await assert.rejects(() => f.api().library.loadSession(11), /Нет доступа/);
    assert.equal(f.requests(), 2);
    assert.equal(f.sent.length, 1);
    f.go('/settings');
    await flush();
    assert.equal(await f.user(), 0);
    assert.equal(f.api(), undefined);
});

test('keeps verified identity between requests and backs off without constantly requesting me', async t => {
    const f = fixture(t, { profile: 'first' });
    assert.equal(await f.user(), 11);
    await flush();
    await f.advance(310000);
    assert.equal(f.requests(), 1);
    f.failVerification(429);
    assert.equal(await f.user(), 0);
    assert.equal(f.requests(), 2);
    f.setHidden(true);
    f.setHidden(false);
    for (let i = 0; i < 10; i++) await f.advance(1000);
    assert.equal(await f.user(), 0);
    assert.equal(f.requests(), 2);
    f.failVerification(0);
    await f.advance(50000);
    assert.equal(await f.user(), 11);
    assert.equal(f.requests(), 3);
});

test('unchanged settings do not reset CSS, and a failed wave leaves the site shelves', async t => {
    const f = fixture(t, { profile: 'first' });
    await f.user();
    await flush();
    const frameUpdates = f.events.filter(([type]) => type === 'frame-css').length;
    await f.advance(1000);
    await f.advance(1000);
    assert.equal(f.events.filter(([type]) => type === 'frame-css').length, frameUpdates);
    f.update({ fullShuffle: false, homeRecent: true, crossfadeSeconds: 8 });
    await flush();
    assert(f.events.some(([type, value]) => type === 'shuffle' && value === false));
    assert(f.events.some(([type, value]) => type === 'quiet' && value.crossfade === 8));
    assert.equal(f.events.filter(([type]) => type === 'frame-css').length, frameUpdates + 1);

    const broken = fixture(t, { profile: 'first', waveFailure: true });
    await broken.user();
    await flush();
    assert(!broken.window.document.getElementById('sc-wave'));
    assert(broken.events.some(([type]) => type === 'wave'));
    assert(broken.events.filter(([type]) => type === 'frame-css').every(([, css]) => css === ''));
});

test('checkpoint sends the old tail before SPA departure and pagehide, only for the confirmed account', async t => {
    const expected = [
        ['soundcloud:wave-journal:add', [11, [101]]],
        ['soundcloud:wave-signals:add', [11, [{ id: 101, heard: 7000 }]]],
    ];
    for (const how of ['navigate', 'pagehide', 'account-changed']) {
        const f = fixture(t, { profile: 'first' });
        await f.user();
        await flush();
        f.window.testTailUser = 11;
        if (how === 'navigate') {
            f.navigate('/settings');
            assert.deepEqual(f.sent.map(item => [item.channel, item.args]), expected);
            f.go('/settings');
        } else {
            if (how === 'account-changed') f.changeProfile('second', 22);
            else f.setHidden(true);
            f.window.dispatchEvent(new f.window.PageTransitionEvent('pagehide'));
        }
        assert.deepEqual(f.sent.map(item => [item.channel, item.args]), how === 'account-changed' ? [] : expected);
        assert.equal(f.api(), undefined);
    }
});

test('explicit verification and visibility invalidate a stale profile without noisy polling', async t => {
    const f = fixture(t, { profile: 'first' });
    const changes = [];
    f.window.testSubscribeUser(id => changes.push(id));
    assert.equal(await f.user(), 11);
    assert.equal(await f.user(true), 11);
    assert.equal(f.requests(), 1);
    await f.advance(6000);
    f.changeAccount(22, 'second');
    assert.equal(await f.user(true), 0);
    assert.equal(f.sent.length, 0);
    assert.deepEqual(changes, [11, 0]);

    f.changeProfile('second', 22);
    assert.equal(await f.user(), 22);
    f.setHidden(true);
    assert.equal(await f.user(), 22);
    assert.equal(f.requests(), 4);
    assert.deepEqual(changes, [11, 0, 22]);
});

test('returning to a visible Wave checks the current account without waiting for a click', async t => {
    const f = fixture(t, { profile: 'first' });
    assert.equal(await f.user(), 11);
    await flush();
    assert(f.window.document.getElementById('sc-wave'));
    f.setHidden(true);
    f.changeAccount(22, 'second');
    f.setHidden(false);
    await flush();
    assert.equal(f.requests(), 2);
    assert.equal(f.window.document.getElementById('sc-wave'), null);
    await f.advance(1000);
    assert.equal(f.requests(), 2, 'a stale identity must not produce an immediate retry loop');
});

test('запись после сворачивания ждёт нового подтверждения того же аккаунта', async t => {
    for (const outcome of ['same', 'other-at-same-url', 'other-profile', 'network-failure', 'pagehide']) {
        const f = fixture(t, { profile: 'first' });
        assert.equal(await f.user(), 11);
        await flush();
        await f.advance(310000);
        assert.equal(f.requests(), 1);
        f.deferMe();
        const saving = f.api().library.saveCatalog(11, [{ id: 7 }])
            .then(value => ({ value }), error => ({ error: error.message }));
        assert.equal(f.requests(), 2);

        f.setHidden(true);
        if (outcome === 'other-at-same-url') f.changeAccount(22, 'first');
        if (outcome === 'other-profile') f.changeProfile('second', 22);
        if (outcome === 'network-failure') f.failVerification(429);
        f.setHidden(false);
        assert.equal(f.requests(), 3);

        f.finishMe(2);
        await flush();
        assert.equal(f.sent.length, 0, 'старый ответ me не разрешает запись');
        if (outcome === 'pagehide') {
            f.window.dispatchEvent(new f.window.PageTransitionEvent('pagehide'));
        }
        f.finishMe(3);

        if (outcome === 'same') {
            assert.equal((await saving).value?.record, true);
            assert.deepEqual(f.sent.map(({ channel, args }) => [channel, args]), [
                ['soundcloud:library:saveCatalog', [11, [{ id: 7 }]]],
            ]);
        } else {
            assert.deepEqual(await saving, { error: 'Нет доступа к библиотеке' });
            assert.equal(f.sent.length, 0);
            assert.equal(await f.user(), ['network-failure', 'pagehide'].includes(outcome) ? 0 : 22);
        }
        assert.equal(f.requests(), 3, 'ожидающие используют уже идущую свежую проверку');
    }
});

test('служебный показ страницы и повторное скрытие не отзывают ожидающую запись', async t => {
    for (const outcome of ['same', 'other-at-same-url', 'other-profile', 'network-failure']) {
        const f = fixture(t, { profile: 'first', windowVisibility: true });
        assert.equal(await f.user(), 11);
        await flush();
        await f.advance(310000);
        f.setWindowHidden(true);
        f.setHidden(true);
        f.deferMe();
        if (outcome === 'other-at-same-url') f.changeAccount(22, 'first');
        if (outcome === 'network-failure') f.failVerification(429);
        const saving = f.api().library.saveCatalog(11, [{ id: 7 }])
            .then(value => ({ value }), error => ({ error: error.message }));
        assert.equal(f.requests(), 2);
        f.setHidden(false);
        const wakeRequest = f.requests() === 3;
        if (outcome === 'other-profile') f.changeProfile('second', 22);
        f.finishMe(2);
        if (wakeRequest) await flush();
        f.setHidden(true);
        if (wakeRequest) f.finishMe(3);

        if (outcome === 'same') {
            assert.equal((await saving).value?.record, true);
            assert.deepEqual(f.sent.map(({ channel, args }) => [channel, args]), [
                ['soundcloud:library:saveCatalog', [11, [{ id: 7 }]]],
            ]);
        } else {
            assert.deepEqual(await saving, { error: 'Нет доступа к библиотеке' });
            assert.equal(f.sent.length, 0);
        }
        assert.equal(f.requests(), 2, 'служебное пробуждение не начинает лишнюю проверку');
    }
});

test('физическое восстановление проверяет владельца даже когда страница уже видима', async t => {
    for (const outcome of ['same', 'other-at-same-url', 'network-failure']) {
        for (const freshFirst of [false, true]) {
            const f = fixture(t, { profile: 'first', windowVisibility: true });
            assert.equal(await f.user(), 11);
            await flush();
            await f.advance(310000);
            f.setWindowHidden(true);
            f.setHidden(true);
            f.deferMe();
            const saving = f.api().library.saveCatalog(11, [{ id: 7 }])
                .then(value => ({ value }), error => ({ error: error.message }));
            f.setHidden(false);
            assert.equal(f.requests(), 2);
            if (outcome === 'other-at-same-url') f.changeAccount(22, 'first');
            if (outcome === 'network-failure') f.failVerification(429);
            f.setWindowHidden(false);
            assert.equal(f.requests(), 3);
            f.finishMe(freshFirst ? 3 : 2);
            await flush();
            assert.equal(f.sent.length, 0);
            f.finishMe(freshFirst ? 2 : 3);
            if (outcome === 'same') {
                assert.equal((await saving).value?.record, true);
                assert.equal(f.sent.length, 1);
            } else {
                assert.deepEqual(await saving, { error: 'Нет доступа к библиотеке' });
                assert.equal(f.sent.length, 0);
            }
            assert.equal(f.requests(), 3);
        }
    }
});

test('выход со скрытым окном и видимой страницей сохраняет очередь без лишней проверки аккаунта', async t => {
    const f = fixture(t, { profile: 'first', windowVisibility: true });
    assert.equal(await f.user(), 11);
    await flush();
    f.window.__scSaveSession = () => f.api().library.saveCatalog(11, [{ id: 7 }]);
    f.setWindowHidden(true);
    assert.equal(await f.window.__scDesktop.flush('fixture-nonce', 5), true);
    assert.equal(f.sent.filter(item => item.channel === 'soundcloud:library:saveCatalog').length, 1);
    assert.equal(f.requests(), 1);
});

test('внешняя ссылка проверяет аккаунт в скрытом окне и даёт Волне установиться при пробуждении', async t => {
    for (const sameOwner of [true, false]) {
        const f = fixture(t, { profile: 'first', qa: false, waveFailure: true, windowVisibility: true });
        assert.equal(await f.user(), 11);
        await flush();
        assert.equal(f.window.document.getElementById('sc-wave'), null);
        f.setWindowHidden(true);
        f.setHidden(true);
        f.window.testWaveFail = false;
        await f.advance(31000);
        f.deferMe();
        if (!sameOwner) f.changeAccount(22, 'first');
        const signals = () => f.events.map(([, event]) => event).filter(event => event?.desktop === 'playbackWake');
        assert(f.window.__scDesktop.control('externalTrack', '/artist/song', 'fixture-nonce'));
        assert.equal(f.requests(), 2);
        assert.equal(signals().length, 0);
        f.finishMe(2);
        await flush();
        assert.deepEqual(signals().map(({ signal }) => signal), sameOwner ? ['change'] : []);
        if (!sameOwner) continue;

        f.setHidden(false);
        await flush();
        assert(f.window.document.getElementById('sc-wave'));
        const tracks = [];
        f.window.__scOpenTrack = async (path, play, sameAccount) => {
            if (play && sameAccount()) tracks.push(path);
            return 'played';
        };
        await f.advance(1000);
        assert.deepEqual(tracks, ['/artist/song']);
        assert.equal(signals().length, 1);
        assert.equal(f.requests(), 2);
    }
});
