const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');

const requireDesktop = createRequire(path.join(__dirname, '../../package.json'));
const { JSDOM } = requireDesktop('jsdom');
const script = fs.readFileSync(path.join(__dirname, '../src/bridge.js'), 'utf8');
const desktop = fs.readFileSync(path.join(__dirname, '../src/desktop.js'), 'utf8');

const player = `
<div class="playControls">
  <button class="playControls__play">Play</button>
  <button class="skipControl__previous">Previous</button><button class="skipControl__next">Next</button>
  <button class="repeatControl">Repeat</button><button class="shuffleControl">Shuffle</button>
  <button class="playbackSoundBadge__like">Like</button>
  <div class="playbackTimeline__timePassed"><span>0:00</span></div>
  <div class="playbackTimeline__duration"><span>4:00</span></div>
  <div class="playbackTimeline__progressWrapper" data-box="320,790,400,16"></div>
  <div class="volume">
    <button class="volume__button">Mute</button>
    <div class="volume__sliderWrapper" role="slider" aria-valuenow="0.5" aria-valuemin="0" aria-valuemax="1" data-box="715,798,40,0">
      <div class="volume__sliderBackground" data-box="735,665,4,120"></div>
      <div class="volume__sliderHandle" data-box="725,745,16,16"></div>
    </div>
  </div>
  <div class="playbackSoundBadge__avatar">
    <div class="image__lightOutline"><span style="background-image:url('https://i1.sndcdn.com/artworks-first-t50x50.jpg')"></span></div>
  </div>
  <a class="playbackSoundBadge__titleLink" href="/artist/first?in=some-playlist">First</a>
  <a class="playbackSoundBadge__lightLink" href="/artist">Artist</a>
  <div class="playControls__queue" style="opacity:0"></div>
</div>`;

function fixture(t, { markup = player, qa = false, snapshot = null, mountFailure = false, renderFailure = false, host = false } = {}) {
    const dom = new JSDOM(`<!doctype html><html class="theme-light"><body class="theme-light">${markup}</body></html>`, {
        url: 'https://soundcloud.com/artist/first', runScripts: 'outside-only', pretendToBeVisual: true,
    });
    const { window } = dom;
    t.after(() => window.close());
    const q = selector => window.document.querySelector(selector);
    let at = 0, timerId = 0, deck, mounted = 0, destroyed = 0, nextSnapshot = snapshot;
    const timers = new Map(), queueLog = [], requests = [];
    Object.defineProperty(window, 'navigation', { value: new window.EventTarget() });
    Object.defineProperty(window.performance, 'now', { value: () => at });
    Object.defineProperty(window, 'innerHeight', { value: 840 });
    window.setTimeout = (fn, delay) => { timers.set(++timerId, { fn, at: at + delay }); return timerId; };
    window.clearTimeout = id => timers.delete(id);
    window.TextDecoder = TextDecoder;
    window.TextEncoder = TextEncoder;
    window.fetch = (url, options) => new Promise(resolve => requests.push({ url, options, resolve }));
    window.console.warn = () => {};
    window.HTMLElement.prototype.getBoundingClientRect = function () {
        const [left, top, width, height] = (this.dataset.box ?? '0,740,100,32').split(',').map(Number);
        return { left, top, width, height, bottom: top + height, right: left + width };
    };
    window.HTMLElement.prototype.getClientRects = function () {
        return this.closest('[hidden]') ? [] : [this.getBoundingClientRect()];
    };
    window.HTMLElement.prototype.checkVisibility = function (options) {
        for (let node = this; node; node = node.parentElement) {
            const style = window.getComputedStyle(node);
            if (style.display === 'none' || style.opacity === '0' ||
                (options.visibilityProperty && style.visibility === 'hidden')) return false;
        }
        return true;
    };
    window.fakeQueue = {
        read() { queueLog.push(['read']); return nextSnapshot; },
        position(id) { return nextSnapshot?.id === id ? 0 : null; },
        select(id) { queueLog.push(['select', id]); return true; },
        move(id, index) { queueLog.push(['move', id, index]); return true; },
        resetOrder() { queueLog.push(['reset']); return true; },
        dispose() { queueLog.push(['dispose']); },
    };
    window.fakeMount = value => {
        deck = value;
        mounted++;
        const panel = window.document.createElement('div');
        panel.id = 'volna-player';
        window.document.body.append(panel);
        if (mountFailure === true || mountFailure === mounted) throw new Error('test mount failed after attaching a panel');
        const unsubscribe = deck.subscribe(next => {
            if (renderFailure && next.visible) throw new Error('test render failed');
            panel.hidden = !next.visible;
        });
        return { destroy() { destroyed++; unsubscribe(); panel.remove(); } };
    };
    const messages = [];
    if (host) window.chrome = { webview: { postMessage: value => messages.push(JSON.parse(value)), addEventListener() {} } };
    window.eval(`const VOLNA_QA = ${qa}; const VOLNA_HTML = '', VOLNA_CSS = '';
        const createQueue = () => window.fakeQueue, mountPlayer = window.fakeMount;
        ${script}; window.bindMode = scBindLibraryMode; window.setWindowHidden = scSetWindowHidden;
        ${!host ? '' : `const SC_NONCE = 'test', scSettings = () => ({});
            const scMatchesPlaybackOwner = owner => window.fixtureOwner === owner;
            ${desktop}; window.sendTrack = scPlaybackUpdate;`}`);
    const wake = () => window.navigation.dispatchEvent(new window.Event('currententrychange'));
    return {
        window, q, deck, requests, queueLog, wake, messages, api: window.__volnaPlayer,
        state: () => deck?.getState(), destroyed: () => destroyed,
        setQueue(value) { nextSnapshot = value; },
        advance(ms) { at += ms; wake(); },
        runTimers(ms) {
            at += ms;
            for (const [id, timer] of [...timers]) {
                if (timer.at > at || !timers.delete(id)) continue;
                timer.fn();
            }
        },
        go(url) { window.history.pushState(null, '', url); wake(); },
    };
}

const snapshot = Object.freeze({
    id: 21, order: Object.freeze([21, 22, 23]), canEdit: true, canReset: true,
    tracks: Object.freeze([
        { id: 21, title: 'First', artist: 'Artist', path: '/artist/first', duration: 240, cover: '', waveform: '' },
        { id: 22, title: 'Second', artist: 'Artist', path: '/artist/second', duration: 200, cover: '', waveform: '' },
        { id: 23, title: 'Never expose this', artist: 'Do not show', path: '', duration: 300, cover: '', waveform: '' },
    ]),
});

test('Windows uses the main player modes while paused, playing or hidden, including QA guests', async t => {
    const { window, q, deck, state, messages, queueLog, runTimers } = fixture(t, { host: true, qa: true, snapshot });
    const latest = () => messages.findLast(({ desktop }) => desktop === 'playbackModes');
    const click = (name, data = latest()) => window.__scDesktop.control(name, data, 'test');
    const send = (isPlaying, elapsed) => window.sendTrack(0, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/first', isPlaying, elapsed });
    const modes = () => [latest().shuffle, latest().repeat];
    window.fixtureOwner = 0;
    const shuffle = q('.shuffleControl'), repeat = q('.repeatControl');
    let shuffleClicks = 0;
    shuffle.onclick = () => { shuffleClicks++; shuffle.classList.toggle('m-shuffling'); };
    repeat.onclick = () => {
        repeat.className = 'repeatControl ' + (repeat.matches('.m-one') ? 'm-all' : repeat.matches('.m-all') ? 'm-none' : 'm-one');
    };
    send(false);
    assert.deepEqual(modes(), ['off', 'off']);
    const old = latest();
    assert(deck.toggleShuffle());
    await Promise.resolve();
    assert.deepEqual(modes(), ['on', 'off']);
    assert(!click('shuffle', old));

    let hidden = true;
    Object.defineProperty(window.document, 'hidden', { get: () => hidden });
    window.setWindowHidden(true);
    const stateMessages = messages.filter(message => message.desktop === 'state').length;
    const queueReads = queueLog.length;
    const panel = q('#volna-player');
    assert(panel.hidden);
    const shown = latest();
    assert(click('repeat', shown));
    assert(click('shuffle', shown));
    assert(!click('repeat', shown));
    assert(!click('shuffle', shown));
    assert.equal(latest().token, shown.token);
    assert.deepEqual(modes(), ['off', 'one']);
    for (const mode of ['all', 'off', 'one', 'all', 'off']) {
        assert(click('repeat'));
        assert.deepEqual(modes(), ['off', mode]);
    }
    assert.equal(shuffleClicks, 2);
    assert.deepEqual(modes(), ['off', 'off']);

    let order = 'order';
    window.bindMode({ read: () => order, cycle: current => {
        assert.equal(current, order);
        order = { order: 'shuffle', shuffle: 'smart', smart: 'order' }[order];
        return true;
    } });
    await Promise.resolve();
    assert.deepEqual(modes(), ['order', 'off']);
    for (const mode of ['shuffle', 'smart', 'order']) {
        assert(click('shuffle'));
        assert.deepEqual(modes(), [mode, 'off']);
    }
    assert.equal(shuffleClicks, 2);
    assert.equal(messages.filter(message => message.desktop === 'state').length, stateMessages);
    assert(!messages.some(message => message.desktop === 'playbackWake' || message.desktop === 'cover'));

    let layouts = 0;
    const rects = window.HTMLElement.prototype.getClientRects;
    window.HTMLElement.prototype.getClientRects = function () { layouts++; return rects.call(this); };
    runTimers(1000);
    await Promise.resolve();
    layouts = 0;
    const progress = q('.playbackTimeline__progressWrapper');
    const clock = q('.playbackTimeline__timePassed span');
    const initialModes = latest();
    const initialStateCount = messages.filter(message => message.desktop === 'state').length;
    const started = Date.now();
    let seconds = 0;
    window.Date.now = () => started + 1000 * seconds;
    for (let second = 1; second <= 30; second++) {
        seconds = second;
        progress.style.width = `${second}%`;
        clock.textContent = `0:${String(second).padStart(2, '0')}`;
        send(true, clock.textContent);
        await Promise.resolve();
    }
    assert.equal(layouts, 0);
    assert.equal(latest(), initialModes);
    assert.equal(messages.filter(message => message.desktop === 'state').length, initialStateCount + 30);
    assert.equal(queueLog.length, queueReads);
    assert(panel.hidden);

    send(true);
    hidden = false; // WebView проснулся, само окно ещё свёрнуто.
    window.document.dispatchEvent(new window.Event('visibilitychange'));
    assert(click('repeat'));
    assert(panel.hidden);
    window.setWindowHidden(false);
    assert.equal(state().libraryMode, 'order');
    assert.equal(state().repeat, 'one');
});

test('taskbar rejects missing and displaced controls, navigation, auth, ads and a replaced owner', async t => {
    const { window, q, go, messages } = fixture(t, { host: true });
    const latest = () => messages.findLast(({ desktop }) => desktop === 'playbackModes');
    const repeat = q('.repeatControl'), root = q('.playControls');
    const click = data => window.__scDesktop.control('repeat', data ?? latest(), 'test');
    let clicks = 0;
    repeat.onclick = () => clicks++;
    window.fixtureOwner = 11;
    window.sendTrack(11, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/first' });
    window.setWindowHidden(true);
    await Promise.resolve();
    const first = latest();
    for (const suffix of ['/login', '/artist/first/s-private', '/artist/first?sig=x', '/discover']) {
        go(suffix);
        assert(!click(first));
    }
    go('/artist/first');
    await Promise.resolve();
    assert(!click(first));
    window.fixtureOwner = 12;
    assert(!click());
    window.fixtureOwner = 11;
    root.setAttribute('data-ad-state', 'playing');
    assert(!click());
    await Promise.resolve();
    assert.equal(latest().repeat, null);
    root.removeAttribute('data-ad-state');
    await Promise.resolve();
    assert.equal(latest().repeat, 'off');
    const adBadge = window.document.createElement('span');
    adBadge.className = 'playControls__adBadge';
    root.append(adBadge);
    await Promise.resolve();
    assert.equal(latest().repeat, null);
    adBadge.classList.remove('playControls__adBadge');
    await Promise.resolve();
    assert.equal(latest().repeat, 'off');
    repeat.classList.remove('repeatControl');
    await Promise.resolve();
    assert.equal(latest().repeat, null);
    repeat.classList.add('repeatControl');
    await Promise.resolve();
    assert.equal(latest().repeat, 'off');
    root.setAttribute('data-ad-state', 'playing');
    window.sendTrack(11, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/first' });
    assert.equal(messages.findLast(message => message.desktop === 'state').track, null);
    root.removeAttribute('data-ad-state');
    assert(!click());
    window.sendTrack(11, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/first' });
    assert.equal(latest().repeat, 'off');
    const field = window.document.createElement('input');
    field.type = 'email';
    window.document.body.append(field);
    field.focus();
    assert.equal(latest().repeat, null);
    assert(!click());
    field.blur();
    await Promise.resolve();
    assert.equal(latest().repeat, 'off');
    const consent = window.document.createElement('div');
    consent.id = 'onetrust-banner-sdk';
    consent.hidden = true;
    window.document.body.append(consent);
    await Promise.resolve();
    consent.hidden = false;
    await Promise.resolve();
    assert.equal(latest().repeat, null);
    consent.setAttribute('aria-hidden', 'true');
    await Promise.resolve();
    assert.equal(latest().repeat, 'off');
    repeat.disabled = true;
    assert(!click());
    await Promise.resolve();
    assert.equal(latest().repeat, null);
    repeat.remove();
    await Promise.resolve();
    assert(!click());
    assert.equal(clicks, 0);
});

test('a delayed repeat click does not block shuffle or run twice before the site updates', async t => {
    const { window, q, messages } = fixture(t, { host: true });
    const repeat = q('.repeatControl'), shuffle = q('.shuffleControl');
    const latest = () => messages.findLast(({ desktop }) => desktop === 'playbackModes');
    const click = (name, data = latest()) => window.__scDesktop.control(name, data, 'test');
    let repeatClicks = 0;
    repeat.onclick = () => repeatClicks++;
    shuffle.onclick = () => shuffle.classList.add('m-shuffling');
    window.fixtureOwner = 0;
    window.sendTrack(0, 'soundcloud:track-update', { url: 'https://soundcloud.com/artist/first' });
    const shown = latest();
    assert(click('repeat', shown));
    assert(click('shuffle', shown));
    assert(!click('repeat'));
    assert.equal(repeatClicks, 1);
    repeat.classList.add('m-one');
    await Promise.resolve();
    assert(!click('repeat', shown));
    assert(click('repeat'));
    assert.equal(repeatClicks, 2);
});

test('a playback wake keeps the player panel and its sampling stopped until the window returns', t => {
    const { window, q, state, wake, advance, runTimers, queueLog } = fixture(t, { snapshot });
    let hidden = false;
    Object.defineProperty(window.document, 'hidden', { get: () => hidden });
    const visibility = value => {
        hidden = value;
        window.document.dispatchEvent(new window.Event('visibilitychange'));
    };
    window.fakeQueue.position = () => null;
    q('.playControls__play').classList.add('playing');
    wake();
    const clock = q('.playbackTimeline__timePassed span');
    clock.textContent = '0:01';
    advance(1000);
    assert.equal(state().playing, true);

    window.setWindowHidden(true);
    assert.equal(q('#volna-player').hidden, true);
    const reads = queueLog.length;
    visibility(true);
    visibility(false);
    runTimers(1000);
    assert.equal(state().visible, false);
    assert.equal(queueLog.length, reads);

    clock.textContent = '0:02';
    window.setWindowHidden(false);
    assert.equal(q('#volna-player').hidden, false);
    assert.equal(state().playing, true);
    assert.ok(queueLog.length > reads);
});

test('ordinary empty page exposes diagnostics only and no player switch', t => {
    const { api, q, state } = fixture(t, { markup: '' });
    assert.equal(state().visible, true);
    assert.equal(state().id, 0);
    assert.equal(state().tracks.length, 0);
    assert(!q('#volna-player').hidden);
    assert.deepEqual(Object.keys(api), ['diagnostics']);

    const active = fixture(t);
    const diag = active.api.diagnostics();
    assert.deepEqual(Object.keys(diag).sort(), [
        'can', 'duration', 'hasCover', 'hasWave', 'id', 'muted', 'playing', 'queueLength',
        'repeat', 'shuffle', 'starting', 'time', 'visible', 'volume',
    ]);
    assert.equal(diag.id, -1);
    assert(diag.hasCover);
    assert(!JSON.stringify(diag).includes('Artist'));
    assert(!JSON.stringify(diag).includes('sndcdn'));
    assert.equal(active.window.__scPanel, undefined);
});

test('my music cycles its own queue and ignores the native flag until the source changes', t => {
    const { q, deck, window, wake, state } = fixture(t);
    let order = 'order', clicks = 0;
    const site = q('.shuffleControl');
    site.classList.add('m-shuffling');
    site.addEventListener('click', () => clicks++);
    window.bindMode({ read: () => order, cycle: expected => {
        assert.equal(order, expected);
        order = { order: 'shuffle', shuffle: 'smart', smart: 'order' }[order];
        return true;
    } });
    wake();
    assert(!state().shuffle);
    for (const mode of ['shuffle', 'smart', 'order']) {
        assert(deck.toggleShuffle());
        assert.equal(state().libraryMode, mode);
        assert.equal(state().shuffle, mode !== 'order');
    }
    order = null;
    assert(!deck.toggleShuffle());
    assert.equal(clicks, 0);
    assert(state().shuffle);
    assert(deck.toggleShuffle());
    assert.equal(clicks, 1);
});

test('real DOM buttons drive progress, seek, volume, repeat and shuffle', t => {
    const { q, deck, state, advance } = fixture(t);
    q('.playControls__play').addEventListener('click', event => event.currentTarget.classList.toggle('playing'));
    q('.shuffleControl').addEventListener('click', event => event.currentTarget.classList.toggle('m-shuffling'));
    q('.repeatControl').addEventListener('click', event => {
        const control = event.currentTarget;
        control.className = 'repeatControl ' + (control.matches('.m-one') ? 'm-all' : control.matches('.m-all') ? 'm-none' : 'm-one');
    });
    q('.volume__button').addEventListener('click', event => event.currentTarget.classList.toggle('muted'));
    q('.volume__sliderBackground').addEventListener('mousedown', event => {
        q('.volume__sliderWrapper').setAttribute('aria-valuenow', ((789 - event.clientY) / 120).toFixed(2));
    });
    const seek = [];
    q('.playbackTimeline__progressWrapper').addEventListener('mousedown', event => seek.push(event.clientX));

    assert(deck.toggle());
    assert(state().starting && !state().playing);
    q('.playbackTimeline__timePassed span').textContent = '0:01';
    advance(1100);
    assert(state().playing && !state().starting);
    assert(deck.seek(84, -1, state().trackRevision));
    assert.deepEqual(seek, [460]);
    assert(deck.setVolume(0.65));
    assert(Math.abs(state().volume - 0.65) <= 0.01);
    assert(deck.toggleMute());
    assert(state().muted);
    assert(deck.toggleShuffle());
    assert(state().shuffle);
    for (const repeat of ['one', 'all', 'off']) {
        assert(deck.cycleRepeat());
        assert.equal(state().repeat, repeat);
    }
    assert(deck.toggle());
    assert(!state().playing && !state().starting);
});

test('old gestures and duplicated likes cannot affect a different or QA track', t => {
    const { q, deck, state } = fixture(t);
    const button = q('.playbackSoundBadge__like');
    let likes = 0, seeks = 0;
    button.addEventListener('click', () => { likes++; button.classList.toggle('sc-button-selected'); });
    q('.playbackTimeline__progressWrapper').addEventListener('mousedown', () => { seeks++; });
    const first = state().trackRevision;
    assert(deck.like(-1, first));
    assert.equal(state().liked[0], -1);
    assert.equal(deck.like(-1, first), false);
    q('.playbackSoundBadge__titleLink').href = '/artist/second';
    assert.equal(deck.like(-1, first), false);
    assert.equal(deck.seek(7, -1, first), false);
    assert.equal(likes, 1);
    assert.equal(seeks, 0);
    assert.notEqual(state().trackRevision, first);
    assert(deck.seek(7, -1, state().trackRevision));

    const qa = fixture(t, { qa: true });
    assert.equal(qa.state().can.like, false);
    assert.equal(qa.deck.like(-1, qa.state().trackRevision), false);
});

test('a pending like stays guarded by track path across a restricted route', t => {
    const { q, deck, state, go, advance } = fixture(t);
    let likes = 0;
    q('.playbackSoundBadge__like').addEventListener('click', () => { likes++; });
    const before = state().trackRevision;
    assert(deck.like(-1, before));
    go('/settings');
    go('/artist/first');
    const after = state().trackRevision;
    assert.notEqual(after, before);
    assert.equal(deck.like(-1, before), false);
    assert.equal(deck.like(-1, after), false);
    assert.equal(likes, 1);
    advance(4100);
    assert(deck.like(-1, after));
    assert.equal(likes, 2);
});

test('queue edits act on the published view, skip closed entries, and preserve references on ticks', t => {
    const { q, state, deck, advance, queueLog, setQueue } = fixture(t, { snapshot });
    const first = state();
    assert.equal(first.id, 21);
    assert.equal(first.tracks[0].path, '/artist/first');
    assert.equal(first.tracks[2].title, 'Недоступный трек');
    assert.equal(first.tracks[2].disabled, true);
    assert.equal(first.tracks[2].path, '');
    advance(250);
    assert.equal(state().tracks, first.tracks);
    assert.equal(state().order, first.order);
    assert.equal(queueLog.filter(([name]) => name === 'read').length, 1);
    assert.equal(deck.select(23), false);
    assert.equal(deck.move(21, 2), false);
    assert(deck.move(22, 2));
    assert.deepEqual(queueLog.slice(-2), [['move', 22, 2], ['read']]);
    assert(deck.resetOrder());
    assert(deck.select(22));
    const reads = queueLog.filter(([name]) => name === 'read').length;
    q('.shuffleControl').addEventListener('click', () => setQueue({ ...snapshot, order: [21, 23, 22] }));
    assert(deck.toggleShuffle());
    assert.equal(queueLog.filter(([name]) => name === 'read').length, reads + 1);
    assert.equal(state().order[1], 23);
});

test('navigation and protected content temporarily release the bar, then the custom panel returns', t => {
    const { q, window, api, deck, state, go, wake } = fixture(t);
    const bar = q('.playControls');
    assert(bar.hasAttribute('data-sc-rust-panel-bar'));
    for (const url of ['/account', '/notifications', '/%73ettings', '/messages', '/artist/private/s-secret']) {
        go(url);
        assert.equal(state().visible, false);
        assert(!bar.hasAttribute('data-sc-rust-panel-bar'));
        assert.equal(q('#volna-player'), null);
        assert(q('html').classList.contains('theme-light'));
        go('/artist/first');
        assert(bar.hasAttribute('data-sc-rust-panel-bar'));
    }
    const modal = window.document.createElement('form');
    modal.innerHTML = '<input type="password">';
    window.document.body.append(modal);
    wake();
    assert.equal(state().visible, false);
    assert.equal(deck.toggle(), false);
    modal.remove();
    bar.classList.add('m-ad');
    wake();
    assert(!bar.hasAttribute('data-sc-rust-panel-bar'));
    bar.classList.remove('m-ad');
    wake();
    q('.playControls__play').focus();
    wake();
    assert(api.diagnostics().visible);
    assert(bar.hasAttribute('data-sc-rust-panel-bar'));
    assert.notEqual(window.document.activeElement, q('.playControls__play'));
});

test('a mount or render failure removes the overlay and releases native controls', t => {
    for (const key of ['mountFailure', 'renderFailure']) {
        const { q, api, destroyed } = fixture(t, { [key]: true });
        assert.equal(api.diagnostics().visible, false);
        assert.equal(q('#volna-player'), null);
        assert(!q('.playControls').hasAttribute('data-sc-rust-panel-bar'));
        assert(q('html').classList.contains('theme-light'));
        assert.equal(destroyed(), key === 'renderFailure' ? 1 : 0);
    }
});

test('body replacement reattaches the overlay or leaves the new native player visible', t => {
    for (const mountFailure of [false, 2]) {
        const { q, window, api, destroyed } = fixture(t, { mountFailure });
        const firstHost = q('#volna-player');
        const firstBar = q('.playControls');
        const body = window.document.createElement('body');
        body.innerHTML = player;
        window.document.body.replaceWith(body);
        window.dispatchEvent(new window.PopStateEvent('popstate'));

        assert(!firstHost.isConnected);
        assert(!firstBar.hasAttribute('data-sc-rust-panel-bar'));
        assert.equal(destroyed(), 1);
        assert.equal(api.diagnostics().visible, !mountFailure);
        assert.equal(q('.playControls').hasAttribute('data-sc-rust-panel-bar'), !mountFailure);
        assert.equal(!!q('#volna-player'), !mountFailure);
        if (!mountFailure) {
            assert.equal(q('#volna-player').parentElement, body);
            assert.equal(api.toggleSite, undefined);
            assert(q('.playControls').hasAttribute('data-sc-rust-panel-bar'));
        } else {
            window.dispatchEvent(new window.PopStateEvent('popstate'));
            assert(!q('#volna-player'));
        }
    }
});

test('a transient mounting failure recovers automatically without toggling a player', t => {
    const { api, q, advance } = fixture(t, { mountFailure: 1 });
    assert.equal(api.diagnostics().visible, false);
    advance(1600);
    assert(api.diagnostics().visible);
    assert.equal(q('#volna-player').hidden, false);
    assert(q('.playControls').hasAttribute('data-sc-rust-panel-bar'));
});

test('returns from a restricted route after pushState even without a navigation event', t => {
    const { q, window, api, go, runTimers } = fixture(t);
    go('/settings');
    assert.equal(api.diagnostics().visible, false);
    const query = window.document.querySelector;
    let queried = 0;
    window.document.querySelector = (...args) => { queried++; return query.apply(window.document, args); };
    runTimers(1000);
    assert.equal(queried, 0);
    assert.equal(api.diagnostics().visible, false);

    window.history.pushState(null, '', '/artist/first');
    runTimers(1000);
    assert.equal(api.diagnostics().visible, true);
    assert(q('#volna-player')?.isConnected);
    assert(q('.playControls').hasAttribute('data-sc-rust-panel-bar'));
});

test('waveforms use public CDN only, cancel stale requests, and cap bodies and samples', async t => {
    const { q, state, requests, wake } = fixture(t);
    const root = q('.playControls');
    root.setAttribute('data-waveform-url', 'https://wave.sndcdn.com/x.json?token=hidden');
    wake();
    assert.equal(requests.length, 0);
    root.setAttribute('data-waveform-url', 'https://wave.sndcdn.com/old.json');
    wake();
    assert.equal(requests[0].options.credentials, 'omit');
    assert.equal(requests[0].options.redirect, 'error');
    assert.equal(requests[0].options.referrerPolicy, 'no-referrer');
    q('.playbackSoundBadge__titleLink').href = '/artist/second';
    root.setAttribute('data-waveform-url', 'https://wave.sndcdn.com/large.json');
    wake();
    assert(requests[0].options.signal.aborted);
    requests[0].resolve(new Response(JSON.stringify({ samples: [2, 4] })));
    requests[1].resolve(new Response('{}', { headers: { 'content-length': '131073' } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state().tracks[0].peaks.length, 0);
    wake();
    assert.equal(requests.length, 2);

    root.setAttribute('data-waveform-url', 'https://wave.sndcdn.com/current.json');
    wake();
    requests[2].resolve(new Response(JSON.stringify({ samples: Array.from({ length: 512 }, (_, index) => index) })));
    await new Promise(resolve => setImmediate(resolve));
    const peaks = state().tracks[0].peaks;
    assert.equal(peaks.length, 256);
    assert.equal(peaks.at(-1), 1);
    assert(peaks[0] > 0 && peaks[0] < 0.01);
    wake();
    assert.equal(state().tracks[0].peaks, peaks);
    assert.equal(requests.length, 3);

    root.setAttribute('data-waveform-url', 'https://wave.sndcdn.com/streamed.json');
    wake();
    let cancelled = false;
    const body = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(128 * 1024 + 1)); },
        cancel() { cancelled = true; },
    });
    requests[3].resolve(new Response(body));
    await new Promise(resolve => setImmediate(resolve));
    assert(cancelled);
    assert.equal(state().tracks[0].peaks.length, 0);
});
