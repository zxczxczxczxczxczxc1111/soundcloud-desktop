'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const vm = require('node:vm');
const test = require('node:test');

const desktop = path.resolve(__dirname, '../..');
const options = { legacy: process.env.VOLNA_LEGACY_TSC || path.join(desktop, 'tsc'), source: path.join(desktop, 'src') };
const { WAVE_TEXTS } = require(path.join(options.legacy, 'services/waveTexts.js'));
const { getSiteDictionary } = require(path.join(options.legacy, 'services/siteDictionary.js'));
const buildSite = require('../tools/site.cjs');
const buildPanels = require('../tools/panels.cjs');

function installFixture(input) {
    const { lang, cache, restored, day = 14, hour = 21, user = 77, profile = 'fixture', libraryPick = ['likes'],
        waveImport = {}, local = {}, localOwner = 0, holdIdentity = false, holdImport = [], rejectImport = [] } = {
        ...input, ...window.volnaFixtureDefaults,
    };
    const date = new Date(2026, 11, day, hour);
    let at = date.getTime() - Date.now();
    const RealDate = Date;
    window.Date = class FixtureDate extends RealDate {
        constructor(...args) { super(...(args.length ? args : [FixtureDate.now()])); }
        static now() { return RealDate.now() + at; }
    };
    const snapshot = {
        day: '2026-12-' + day, v: 6,
        cards: [
            { kind: 'daily', ids: [1, 2] },
            { kind: 'group', title: 'Техно и Хаус', sub: 'Исполнитель из примера', ids: [1, 2], keys: ['techno', 'house'] },
            { kind: 'group', title: 'Rhythm and Blues', sub: 'Fixture artist', ids: [1, 2], keys: ['rnb'] },
        ],
    };
    const tracks = Array.from({ length: 14 }, (_, i) => ({
        id: i + 1, title: 'Fixture track ' + (i + 1), kind: 'track', duration: 180000, genre: i % 2 ? 'Техно' : 'Хаус',
        user_id: 500 + i, user: { id: 500 + i, username: 'Fixture artist ' + (i + 1) },
        permalink_url: 'https://soundcloud.com/fixture/track-' + (i + 1),
    }));
    const calls = [], held = new Map(), reads = [];
    const fixture = window.fixture = { calls, tracks, changed: 0, desktop: [], history: [], reads, waveImport, holdIdentity };
    fixture.advanceHours = hours => { at += hours * 3600000; };
    fixture.setAccount = (id, name) => {
        fixture.account = id ? { id, permalink: name, username: 'Fixture listener ' + id } : null;
        const nav = document.getElementById('fixture-auth');
        const link = document.createElement(id ? 'a' : 'button');
        link.className = id ? 'header__userNavUsernameButton' : 'header__loginButton';
        if (id) link.href = '/' + name;
        link.textContent = id ? name : 'Sign in';
        nav.replaceChildren(link);
    };
    fixture.setAccount(user, profile);
    for (const [key, value] of Object.entries(local)) localStorage.setItem(key, value);
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
        if (/^(?:volna\.wave\.v1\.\d+\.)?scDesktopWave/.test(key)) reads.push({ key, source: new Error().stack });
        return getItem.call(this, key);
    };
    window.fetch = () => Promise.reject(new Error('Fixture: network disabled'));
    localStorage.setItem('volna-player.settings.v1', JSON.stringify({ siteLanguage: lang }));
    if (restored) {
        window.performance.getEntriesByType = name => name === 'navigation' ? [{ type: 'reload' }] : [];
        sessionStorage.setItem('soundcloud.desktop.resume', JSON.stringify({ user: 77, at: Date.now() }));
    }
    if (cache) localStorage.setItem('scDesktopWaveMoment', JSON.stringify({
        user: 77, day: snapshot.day, slot: Math.floor(hour / 6) * 2 + Number([0, 6].includes(date.getDay())),
        card: { title: 'Вечер понедельника', sub: 'Техно и Хаус', ids: [1, 2] },
    }));
    const bridge = new EventTarget();
    window.chrome = { webview: bridge };
    bridge.postMessage = raw => {
        const message = JSON.parse(raw);
        const { desktop, id, channel, user: requestUser, args, value: historyValue } = message;
        if (desktop === 'state' || desktop === 'playbackModes') fixture.desktop.push(message);
        if (desktop === 'historyResult') window.fixture.history.push({ id, value: historyValue });
        if (!id || !channel) return;
        calls.push({ channel, args, user: requestUser });
        const reply = (value, ok = true) => bridge.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ id, ok, value }) }));
        if (channel === 'soundcloud:wave-import:load') {
            const finish = (value = fixture.waveImport[requestUser] ?? {}, ok = !rejectImport.includes(requestUser)) =>
                reply({ values: value, claimLocal: requestUser === localOwner }, ok);
            if (holdImport.includes(requestUser)) held.set(requestUser, finish);
            else queueMicrotask(() => finish());
            return;
        }
        const library = { pick: ['likes'], mode: 'order', left: [2, 3, 4] };
        const value = ({
            'soundcloud:wave-shelf:load': { snapshot: cache ? snapshot : null, heard: [], today: [] },
            'soundcloud:wave-shelf:save': true,
            'soundcloud:wave-exclusions:load': {},
            'soundcloud:wave-taste': { artists: [[500, 1]], tags: [], tracks: [] },
            'soundcloud:library:loadCatalog': { tracks },
            'soundcloud:library:saveCatalog': true,
            'soundcloud:library:saveSession': true,
            'soundcloud:radar:state': {},
            'soundcloud:wave-library:load': { mode: 'order', pick: { 77: libraryPick } },
            'soundcloud:wave-library:save': true,
            'soundcloud:library:loadSession': restored ? {
                version: 1, index: 0, items: [{ track: tracks[0], wave: true }, { track: tracks[1], wave: true }], position: 0,
                seed: { kind: 'library', title: 'Likes', own: [], tracks: [], library, order: 'fixed', mode: 'similar' },
                active: true, mode: 'similar', paused: false, fallback: true,
            } : null,
        })[channel] ?? null;
        if (channel === 'soundcloud:wave-shelf:load' && fixture.holdShelf) {
            fixture.releaseShelf = () => reply(value);
        } else queueMicrotask(() => reply(value));
    };
    fixture.resolveImport = (user, value, ok) => {
        const finish = held.get(user);
        held.delete(user);
        finish?.(value, ok);
    };
}

function startFakeSite() {
    const { tracks } = window.fixture;
    let items = [], current = -1, playing = false;
    class Item { constructor(_, value) { Object.assign(this, value); } }
    class Sound {
        constructor(track) { this.id = track.id; this.attributes = track; this.position = 6000; }
        isPlayable() { return true; }
        isSnippetized() { return false; }
        isBlocked() { return false; }
        seek(position) { this.position = position; }
        currentTime() { return this.position; }
        getMediaDuration() { return 180000; }
    }
    const playbackQueue = { model: Item, slice: (a, b) => items.slice(a, b), reset: value => { items = value; } };
    const player = {
        replaceQueue(value, index) { items = value; current = index; },
        getQueue: () => playbackQueue,
        getQueueState: () => ({ currentIndex: current }),
        getCurrentSound: () => items[current]?.sound ?? null,
        getCurrentQueueItem: () => items[current] ?? null,
        playCurrent: () => { playing = true; },
        pauseCurrent: () => { playing = false; },
        toggleState() {},
        getState: name => name === 'globalPlayLock' ? window.fixture.locked === true : true,
        setCurrentItem: item => { current = items.indexOf(item); },
        isPlaying: () => playing,
    };
    window.fixture.player = player;
    const api = {
        callEndpointByUrl: async () => ({ body: { collection: [] } }),
        async callEndpoint(name, _, query) {
            const fakeResponse = await window.fixture.endpoint?.(name, query);
            if (fakeResponse !== undefined) return fakeResponse;
            if (name === 'me') {
                if (window.fixture.holdIdentity) await new Promise(resolve => {
                    window.fixture.releaseIdentity = () => { window.fixture.holdIdentity = false; resolve(); };
                });
                return { body: window.fixture.account };
            }
            const ids = query?.ids?.split(',').map(Number) ?? [];
            const collection = name === 'soundLikesIds' ? tracks.map(track => track.id) :
                name === 'trackBatch' ? tracks.filter(track => ids.includes(track.id)) : [];
            return { body: { collection } };
        },
    };
    function linguaFactory(module) {
        function LinguaClass() {}
        LinguaClass.prototype.initialize = function () {
            this.i18n = {
                phrases: { Home: 'Home', Search: 'Search', 'Sign in': 'Sign in' },
                extend(phrases) { Object.assign(this.phrases, phrases); },
                t(key, args) { return String(this.phrases[key] ?? key).replace('%d', args?.['%d']); },
            };
        };
        LinguaClass.prototype.t = function (key) { return this.i18n.t(key); };
        LinguaClass.prototype.tp = function (_, plural, count) { return count + ' ' + plural; };
        LinguaClass.prototype.getIntlLocale = () => 'en';
        module.exports = { LinguaClass };
    }
    const loaders = { c: { player: { exports: player }, api: { exports: api }, sound: { exports: Sound } } };
    const queue = window.webpackJsonp ?? (window.webpackJsonp = []);
    queue.push = ([, modules, entries]) => {
        for (const [id] of entries) {
            const module = { exports: {} };
            modules[id](module, module.exports, loaders);
            if (id === 'lingua') {
                const site = new module.exports.LinguaClass();
                site.initialize();
                window.fixture.lingua = site;
                document.getElementById('stock-nav').textContent = ['Home', 'Search', 'Sign in', 'Privacy'].map(key => site.t(key)).join(' · ');
            }
        }
    };
    queue.push([[], { lingua: linguaFactory }, [['lingua']]]);
}

function fixtureHtml(source, config) {
    const escapeScript = text => text.replace(/<\/script/gi, '<\\/script');
    const resume = /\bfunction scResumePlayback\(/.test(source) ? '' : 'const scResumePlayback = () => true;';
    return `<!doctype html><meta charset="utf-8"><title>Wave fixture</title>
<style>body{margin:0;background:#121212;color:#eee;font:14px Arial,sans-serif}.l-content{max-width:1180px;margin:auto;padding:20px}header{padding:12px 20px}</style>
<header><span id="stock-nav"></span> <span class="header__userNav" id="fixture-auth"></span></header>
<main class="l-content"><div class="modular-home-mixed-selection"></div></main>
${config.pausedTrack ? `<div class="playControls"><a class="playbackSoundBadge__titleLink" href="/fixture/track-1">Track 1</a>
<button class="playControls__play"></button><button class="shuffleControl"></button><button class="repeatControl"></button></div>` : ''}
<script>(${installFixture})(${JSON.stringify(config)})</script>
<script>(()=>{const VOLNA_QA=true,SC_NONCE='test'; const SC_PLAYER_LANG=${JSON.stringify(config.lang)};
function scBindLibraryMode(mode){window.fixture.mode=mode}
function scReportLibraryMode(){
    const mode = window.fixture.mode?.read() ?? null;
    if (mode === (window.fixture.lastMode ?? null)) return;
    window.fixture.lastMode = mode;
    window.fixture.changed++;
}
let fixtureWindowHidden = false;
const fixtureVisibilityListeners = new Set();
const scIsWindowHidden = () => fixtureWindowHidden;
function scSubscribeWindowHidden(listener) {
    fixtureVisibilityListeners.add(listener);
    return () => fixtureVisibilityListeners.delete(listener);
}
function scSetWindowHidden(value) {
    if (fixtureWindowHidden === value) return;
    fixtureWindowHidden = value;
    for (const listener of fixtureVisibilityListeners) listener();
}
${resume}
${config.pausedTrack ? "const scReadPlaybackModes = () => ({ track: '/fixture/track-1', shuffle:'off', repeat:'off' });" : ''}
${escapeScript(source)}
window.fixture.setLanguage = value => scChangeSetting('siteLanguage', value);
window.fixture.setWindowHidden = value => scControl('windowHidden', value);
window.fixture.matchesOwner = scMatchesOwner;
window.fixture.queryHistory = (id, play, argument, queueAction) =>
    scControl('historyQuery', { user: 77, session: 11, id, play, argument, queueAction });
})()</script><script>(${startFakeSite})()</script>`;
}

if (process.argv[2] === '--fixture') {
    const [bundle, output, lang = 'en', mode = 'cache', day = '14', hour = '21'] = process.argv.slice(3);
    fs.writeFileSync(output, fixtureHtml(fs.readFileSync(bundle, 'utf8'), {
        lang, cache: mode !== 'fresh', restored: mode === 'resume', day: Number(day), hour: Number(hour),
    }));
    return;
}

const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const site = buildSite(options);
const js = [fs.readFileSync(path.join(__dirname, '../src/desktop.js'), 'utf8'), buildPanels.site(options), site].join('\n;\n');

function setup(t, config) {
    const dom = new JSDOM(fixtureHtml(js, config), {
        url: 'https://soundcloud.com/discover', pretendToBeVisual: true, runScripts: 'dangerously',
        beforeParse(window) {
            window.TextEncoder = TextEncoder;
            window.HTMLCanvasElement.prototype.getContext = () => null;
            window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
            window.HTMLDialogElement.prototype.close = function () {
                this.open = false;
                this.dispatchEvent(new window.Event('close'));
            };
            window.HTMLElement.prototype.scrollIntoView = () => {};
            window.HTMLElement.prototype.getClientRects = function () { return this.hidden ? [] : [{}]; };
            Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', { get() { return this.parentElement; } });
        },
    });
    t.after(() => dom.window.close());
    return dom.window;
}

async function until(get, wait = 5000) {
    const ends = Date.now() + wait;
    do {
        const value = get();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 15));
    } while (Date.now() < ends);
    assert.fail('Fixture did not reach the expected state');
}

const modeKey = 'scDesktopWave';
const pinsKey = 'scDesktopWavePins';
const moodsKey = 'scDesktopWaveMoods';
const playlistMoodsKey = 'scDesktopWavePlaylistMoods';
const userKey = (user, key) => 'volna.wave.v1.' + user + '.' + key;
const getPrefs = (window, user, key) => JSON.parse(window.localStorage.getItem(userKey(user, key)));
const stored = window => Object.fromEntries(Object.keys(window.localStorage).map(key => [key, window.localStorage.getItem(key)]));
const pins = window => [...window.document.querySelectorAll('#sc-wave [data-act="pin-play"]')].map(button => button.textContent);
const testsForImport = window => [...window.fixture.calls].filter(call => call.channel === 'soundcloud:wave-import:load');
const genrePin = title => ({ kind: 'genre', url: '', title });

test('перенос сохраняет весь словарь фраз и склонений сайта 0.16.2', () => {
    const setup = site.slice(0, site.indexOf('var scSiteReadUser;'));
    const dictionary = vm.runInNewContext(setup + '\nJSON.stringify(scLegacySite.dictionary)');
    assert.deepEqual(JSON.parse(dictionary), getSiteDictionary());
});

test('кэш момента сохраняет день недели и часть суток при смене языка во всех 28 случаях', () => {
    const source = fs.readFileSync(path.join(__dirname, '../src/site/mix-labels.js'), 'utf8');
    const { scCachedMomentLabel } = vm.runInNewContext(source + '\n({scCachedMomentLabel})');
    const ruOf = 'воскресенья,понедельника,вторника,среды,четверга,пятницы,субботы'.split(',');
    const ruOn = 'воскресенье,понедельник,вторник,среду,четверг,пятницу,субботу'.split(',');
    const en = 'Sunday,Monday,Tuesday,Wednesday,Thursday,Friday,Saturday'.split(',');
    for (let day = 0; day < 7; day++)
        for (let part = 0; part < 4; part++) {
            const date = '2026-12-' + (13 + day);
            const slot = 2 * part + Number(day === 0 || day === 6);
            assert.equal(scCachedMomentLabel(WAVE_TEXTS.en, date, slot), ['Night before ' + en[day], en[day] + ' morning', en[day] + ' afternoon', en[day] + ' evening'][part]);
            assert.equal(scCachedMomentLabel(WAVE_TEXTS.ru, date, slot), ['Ночь на ' + ruOn[day], 'Утро ' + ruOf[day], 'День ' + ruOf[day], 'Вечер ' + ruOf[day]][part]);
        }
});

for (const lang of ['en', 'ru']) {
    test('ПКМ плеера вызывает исходные 12 команд на языке страницы (' + lang + ')', async t => {
        const window = setup(t, { lang, cache: true });
        await until(() => window.document.querySelector('.scw-shelf'));
        const host = window.document.createElement('div');
        host.id = 'volna-player';
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<button class="deck-open" data-action="expand" data-volna-track-path="/fixture/track-1">Track</button>';
        window.document.body.append(host);
        root.firstElementChild.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true }));
        const menu = window.document.querySelector('.scw-menu');
        assert.equal(menu.querySelectorAll('[role="menuitem"]').length, 12);
        assert.equal(menu.querySelector('[data-menu="queue-next"]').textContent, WAVE_TEXTS[lang].menuQueueNext);
        assert.equal(menu.querySelector('[data-menu="queue-last"]').textContent, WAVE_TEXTS[lang].menuQueueLast);
        assert.equal(menu.style.zIndex, '2147482002');
    });

    test('собранная страница переводит обе подписи, кэш полки и раскрытие (' + lang + ')', async t => {
        const window = setup(t, { lang, cache: true });
        const select = selector => window.document.querySelector(selector);
        const moment = await until(() => select('.scw-card[data-kind="moment"]'));
        const title = lang === 'en' ? 'Monday evening' : 'Вечер понедельника';
        assert.equal(moment.querySelector('.scw-face b').textContent, title);
        assert.equal(moment.querySelector('.scw-t1').textContent, title);
        assert.equal(moment.querySelector('.scw-t2').textContent, lang === 'en' ? 'Techno and House' : 'Техно и Хаус');
        assert.equal(select('.scw-card[data-card="1"] .scw-t1').textContent, lang === 'en' ? 'Techno and House' : 'Техно и Хаус');
        assert.equal(select('.scw-card[data-card="2"] .scw-t1').textContent, 'Rhythm and Blues');
        assert.equal(select('.scw-card[data-card="1"] .scw-t2').textContent, 'Исполнитель из примера');
        assert.equal(select('.scw-shelf-h + .scw-shelf').previousElementSibling.textContent, lang === 'en' ? 'Mixes' : 'Подборки');
        assert.equal(window.fixture.lingua.getIntlLocale(), lang);
        assert.equal(select('#stock-nav').textContent, lang === 'en' ? 'Home · Search · Sign in · Privacy' : 'Главная · Поиск · Войти · Конфиденциальность');
        const plural = [1, 2, 5].map(count => window.fixture.lingua.tp('%d track', '%d tracks', count));
        if (lang === 'ru') assert.deepEqual(plural, ['1 трек', '2 трека', '5 треков']);
        window.fixture.player.playCurrent();
        assert.equal(window.fixture.mode.read(), null);
        assert.equal(window.fixture.mode.cycle('shuffle'), false);
        assert.ok(moment.querySelector('[data-act="shelf-play"]').getAttribute('aria-label').endsWith(': ' + title));
        moment.querySelector('.scw-card-open').click();
        assert.equal(select('.scw-shelf > .scw-mix').getAttribute('aria-label'), title);
        assert.equal(select('.scw-shelf .scw-mix-title b').textContent, title);
        window.fixture.setLanguage(lang === 'en' ? 'ru' : 'en');
        assert.equal(select('.scw-shelf .scw-mix-title b').textContent, title);
        assert.ok(!window.fixture.calls.some(call => call.channel === 'soundcloud:wave-shelf:save'));
    });
}

test('новая локальная подборка использует язык страницы и сохраняет жанры без склейки', async t => {
    const window = setup(t, { lang: 'en', cache: false });
    const now = await until(() => window.document.querySelector('.scw-card[data-kind="moment"]'));
    assert.equal(now.querySelector('.scw-t1').textContent, 'Monday evening');
    assert.match(now.querySelector('.scw-t2').textContent, /^(Techno and House|House and Techno)$/);
    const cached = JSON.parse(window.localStorage.getItem('scDesktopWaveMoment'));
    assert.equal(cached.card.labels.length, 2);
    assert.ok(window.fixture.calls.some(call => call.channel === 'soundcloud:wave-shelf:save'));
});

test('служебное пробуждение оставляет графику и обе подборки в покое до показа окна', async t => {
    const window = setup(t, { lang: 'en', cache: true, hour: 13 });
    const { document, fixture } = window;
    const wave = await until(() => document.getElementById('sc-wave'));
    await until(() => wave.querySelector('.scw-shelf .scw-card[data-kind="moment"]'));
    const shelfLoads = () => fixture.calls.filter(call => call.channel === 'soundcloud:wave-shelf:load').length;
    const moment = () => JSON.parse(window.localStorage.getItem('scDesktopWaveMoment'));
    const loads = shelfLoads();
    const slot = moment().slot;
    const setInterval = window.setInterval;
    const intervals = [];
    window.setInterval = (callback, delay, ...args) => {
        intervals.push(delay);
        return setInterval.call(window, callback, delay, ...args);
    };
    let hidden = false;
    Object.defineProperties(document, {
        hidden: { get: () => hidden },
        visibilityState: { get: () => hidden ? 'hidden' : 'visible' },
    });
    const browserVisibility = value => {
        hidden = value;
        document.dispatchEvent(new window.Event('visibilitychange'));
    };

    assert.equal(fixture.setWindowHidden(true), true);
    browserVisibility(true);
    fixture.advanceHours(6);
    browserVisibility(false);
    wave.querySelector('[data-mode="fresh"]').click();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(moment().slot, slot);
    assert.equal(shelfLoads(), loads);
    assert.equal(wave.classList.contains('scw-window-hidden'), true);
    assert.equal(intervals.includes(250), false);

    assert.equal(fixture.setWindowHidden(false), true);
    assert.equal(wave.classList.contains('scw-window-hidden'), false);
    assert.equal(intervals.filter(delay => delay === 250).length, 2);
    await until(() => moment().slot !== slot);

    const previousDay = moment().day;
    fixture.setWindowHidden(true);
    browserVisibility(true);
    fixture.advanceHours(6);
    browserVisibility(false);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(shelfLoads(), loads);
    fixture.holdShelf = true;
    fixture.setWindowHidden(false);
    await until(() => shelfLoads() === loads + 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(moment().day, previousDay);
    fixture.releaseShelf();
    await until(() => moment().day !== previousDay);
});

test('переключатель режима доступен только для играющей «Моей музыки», в том числе вне главной', async t => {
    const window = setup(t, { lang: 'en', cache: true, restored: true });
    const mode = await until(() => window.fixture.mode);
    await until(() => mode.read() === 'order');
    assert.equal(window.fixture.player.isPlaying(), true);
    assert.equal(window.sessionStorage.getItem('soundcloud.desktop.resume'), null);
    assert.equal(mode.cycle('shuffle'), false);
    const initialNotifications = window.fixture.changed;
    window.history.pushState(null, '', '/fixture');
    window.dispatchEvent(new window.Event('popstate'));
    await until(() => !window.document.getElementById('sc-wave'));
    assert.equal(mode.cycle('order'), true);
    assert.equal(mode.read(), 'shuffle');
    assert.equal(mode.cycle('shuffle'), true);
    assert.equal(mode.read(), 'smart');
    assert.equal(mode.cycle('smart'), true);
    assert.equal(mode.read(), 'order');
    assert.equal(window.fixture.changed, initialNotifications + 3);
    await until(() => window.fixture.calls.filter(call => call.channel === 'soundcloud:wave-library:save').length === 3);
    await until(() => window.fixture.calls.some(call => call.channel === 'soundcloud:library:saveSession'));
    window.__disposeWave();
    assert.equal(mode.read(), null);
    assert.equal(mode.cycle('order'), false);
});

test('режим «Моей музыки» возвращается после последнего отказа и подтверждается после повтора', async t => {
    const window = setup(t, { lang: 'en', cache: true, restored: true, libraryPick: ['playlist:41'] });
    const { fixture } = window;
    const mode = await until(() => fixture.mode?.read() === 'order' && fixture.mode);
    fixture.player.pauseCurrent();
    fixture.setWindowHidden(true);
    const requests = [];
    fixture.endpoint = name => name === 'playlist' ? new Promise(resolve => requests.push(resolve)) : undefined;
    const before = fixture.changed;
    assert(mode.cycle('order'));
    await until(() => requests.length === 1);
    assert.equal(fixture.lastMode, 'shuffle');
    assert(mode.cycle('shuffle'));
    await until(() => requests.length === 2);
    assert.equal(fixture.lastMode, 'smart');

    requests[0]({ body: {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fixture.lastMode, 'smart');
    assert.equal(fixture.changed, before + 2);

    requests[1]({ body: {} });
    await until(() => fixture.lastMode === 'order');
    assert.equal(fixture.changed, before + 3);
    assert(mode.cycle('order'));
    await until(() => requests.length === 3);
    requests[2]({ body: { title: 'Fixture list', tracks: fixture.tracks } });
    await until(() => fixture.calls.some(call => call.channel === 'soundcloud:library:saveSession' && call.args[1]?.seed?.library?.mode === 'shuffle'));
    assert.equal(mode.read(), 'shuffle');
    assert.equal(fixture.lastMode, 'shuffle');
    assert.equal(fixture.changed, before + 4);
});

test('подтверждение того же профиля получает свежий трек на паузе, смена профиля отзывает старый снимок', async t => {
    for (const switched of [false, true]) {
        const window = setup(t, { lang: 'en', holdIdentity: true, pausedTrack: true });
        const { fixture } = window;
        const track = 'https://soundcloud.com/fixture/track-1';
        const snapshots = user => fixture.desktop.filter(message => message.desktop === 'state' && message.user === user);
        await until(() => fixture.releaseIdentity && snapshots(0).some(message => message.track?.url === track));
        assert(!fixture.desktop.some(message => message.desktop === 'playbackModes' && message.shuffle));
        const releaseOld = fixture.releaseIdentity;
        if (switched) {
            fixture.setAccount(84, 'another');
            await until(() => fixture.releaseIdentity !== releaseOld);
        }
        fixture.releaseIdentity();
        const owner = switched ? 84 : 77;
        await until(() => snapshots(owner).length);
        if (switched) {
            assert(snapshots(owner).every(message => message.track === null));
            assert(!fixture.desktop.some(message => message.desktop === 'playbackModes' && message.user === owner));
            releaseOld();
        } else {
            assert.deepEqual(Array.from(snapshots(owner), message => message.track?.url), [track]);
            assert.equal(snapshots(owner)[0].track.isPlaying, false);
            assert.equal(fixture.desktop.filter(message => message.desktop === 'playbackModes' && message.user === owner &&
                message.track === track && message.shuffle === 'off' && message.repeat === 'off').length, 1);
        }
        assert.equal(fixture.player.isPlaying(), false);
    }
});

test('история добавляет в оба положения очереди без смены трека, позиции и режима', async t => {
    const window = setup(t, { lang: 'en', cache: true, restored: true });
    const { fixture, document } = window;
    await until(() => fixture.mode?.read() === 'order');
    assert.equal(fixture.mode.cycle('order'), true);
    assert.equal(fixture.mode.read(), 'shuffle');
    const { player } = fixture;
    await until(() => player.getQueue().slice().length > 2);
    const current = player.getCurrentQueueItem();
    const sound = player.getCurrentSound();
    const position = sound.currentTime();
    const before = player.getQueue().slice();
    const index = player.getQueueState().currentIndex;
    const anchor = document.createElement('div');
    anchor.id = 'volna-player';
    document.body.append(anchor);
    const resets = [];
    const queue = player.getQueue(), reset = queue.reset;
    queue.reset = value => {
        resets.push(anchor.hasAttribute('data-volna-reordering'));
        reset(value);
    };
    const forward = '/fixture/requested-next', last = '/fixture/requested-last';
    fixture.endpoint = (name, query) => name === 'resolve' ? {
        body: { ...fixture.tracks[0], id: query.url.endsWith(forward) ? 9201 : 9202, permalink_url: query.url },
    } : undefined;
    assert.equal(fixture.queryHistory(81, true, forward, 'next'), true);
    assert.equal((await until(() => fixture.history.find(reply => reply.id === 81))).value, 'queued');
    assert.equal(fixture.queryHistory(82, true, last, 'last'), true);
    assert.equal((await until(() => fixture.history.find(reply => reply.id === 82))).value, 'queued');

    const after = queue.slice();
    const ids = before.map(row => row.sound.id);
    ids.splice(index + 1, 0, 9201);
    ids.push(9202);
    assert.deepEqual(Array.from(after, row => row.sound.id), Array.from(ids));
    assert.equal(player.getCurrentQueueItem(), current);
    assert.equal(player.getCurrentSound(), sound);
    assert.equal(sound.currentTime(), position);
    assert.equal(player.isPlaying(), true);
    assert.equal(fixture.mode.read(), 'shuffle');
    assert.deepEqual(resets, [true, true]);
    assert.equal(anchor.hasAttribute('data-volna-reordering'), false);
});

test('история отбрасывает закрытую цель, потерю очереди и смену аккаунта во время запроса', async t => {
    const window = setup(t, { lang: 'en', cache: true, restored: true });
    const { fixture } = window;
    await until(() => fixture.mode?.read() === 'order');
    const { player } = fixture;
    const before = player.getQueue().slice();
    const result = async id => (await until(() => fixture.history.find(reply => reply.id === id))).value;
    const model = (path, fields = {}) => ({ ...fixture.tracks[0], id: 9203,
        permalink_url: 'https://soundcloud.com' + path, ...fields });
    let done;
    fixture.endpoint = (name, query) => {
        if (name !== 'resolve') return undefined;
        if (query.url.endsWith('/private')) return { body: model('/fixture/private', { sharing: 'private' }) };
        if (query.url.endsWith('/wrong-link')) return { body: model('/fixture/elsewhere') };
        return new Promise(resolve => { done = resolve; });
    };
    fixture.queryHistory(91, true, '/fixture/private', 'next');
    assert.equal(await result(91), 'unavailable');
    fixture.queryHistory(92, true, '/fixture/wrong-link', 'next');
    assert.equal(await result(92), 'unavailable');
    fixture.queryHistory(93, true, '/fixture/moving', 'last');
    await until(() => done);
    player.setCurrentItem(before[1]);
    done({ body: model('/fixture/moving') });
    assert.equal(await result(93), 'superseded');
    done = undefined;
    fixture.queryHistory(94, true, '/fixture/old-owner', 'last');
    await until(() => done);
    fixture.setAccount(92, 'another-listener');
    done({ body: model('/fixture/old-owner') });
    assert.equal(await result(94), 'superseded');
    assert.deepEqual(player.getQueue().slice(), before);
});

test('история подтверждает только реальную вставку и не запускает пустую очередь', async t => {
    const window = setup(t, { lang: 'en', cache: true, restored: true });
    const { fixture } = window;
    await until(() => fixture.mode?.read() === 'order');
    let resolves = 0;
    fixture.endpoint = (name, query) => {
        if (name !== 'resolve') return undefined;
        resolves++;
        return { body: { ...fixture.tracks[0], id: 9204, permalink_url: query.url } };
    };
    const { player } = fixture;
    const before = player.getQueue().slice();
    player.getQueue().reset = () => {};
    fixture.queryHistory(95, true, '/fixture/reject-write', 'last');
    assert.equal((await until(() => fixture.history.find(reply => reply.id === 95))).value, 'failed');
    assert.deepEqual(player.getQueue().slice(), before);
    player.pauseCurrent();
    player.replaceQueue([], -1);
    fixture.queryHistory(96, true, '/fixture/no-current', 'next');
    assert.equal((await until(() => fixture.history.find(reply => reply.id === 96))).value, 'not-ready');
    assert.equal(player.getQueue().slice().length, 0);
    assert.equal(player.isPlaying(), false);
    assert.equal(resolves, 1);
});

for (const lang of ['ru', 'en']) {
    test(`ПКМ модальной очереди, кнопки и Esc сохраняют трек и перемешивание (${lang})`, async t => {
        const window = setup(t, { lang, cache: true, restored: true });
        const { fixture, document } = window;
        await until(() => fixture.mode?.read() === 'order');
        assert(fixture.mode.cycle('order'));
        const { player } = fixture;
        await until(() => player.getQueue().slice().length > 5);
        const anchor = document.createElement('div');
        anchor.id = 'volna-player';
        document.body.append(anchor);
        const queue = player.getQueue(), reset = queue.reset;
        const clears = [];
        queue.reset = value => { clears.push(anchor.hasAttribute('data-volna-reordering')); reset(value); };
        const index = player.getQueueState().currentIndex;
        const current = player.getCurrentQueueItem();
        const sound = player.getCurrentSound();
        const position = sound.currentTime();
        const pause = player.setCurrentItem;
        let changedTrack = 0;
        player.setCurrentItem = (...args) => { changedTrack++; pause(...args); };
        window.__scQueue();
        const modal = document.getElementById('sc-desktop-queue');
        const row = at => modal.querySelector(`.scq-list [data-index="${at}"]`);
        const context = at => row(at).dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        const menu = () => modal.querySelector('[role="menu"]');
        const buttons = () => [...menu().querySelectorAll('[role="menuitem"]')];
        assert(modal.open);
        assert(context(index));
        assert.equal(menu(), null);
        assert(!context(index + 3));
        assert.deepEqual(buttons().map(button => button.textContent), lang === 'ru'
            ? ['Слушать следующим', 'В конец очереди'] : ['Play next', 'Move to end of queue']);
        document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        assert.equal(menu(), null);
        assert(modal.open);
        assert.equal(document.activeElement, row(index + 3).querySelector('.scq-name'));

        const chosen = queue.slice()[index + 3];
        document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {
            key: 'F10', shiftKey: true, bubbles: true, cancelable: true,
        }));
        buttons()[0].click();
        assert.equal(queue.slice()[index + 1], chosen);
        assert(!context(index + 1));
        assert(buttons()[0].disabled);
        buttons()[1].click();
        assert.equal(queue.slice().at(-1), chosen);
        assert.equal(queue.slice().filter(item => item === chosen).length, 1);

        const moved = queue.slice()[index + 3];
        row(index + 3).querySelector('[data-queue-action="up"]').click();
        assert.equal(queue.slice()[index + 2], moved);
        row(index + 2).querySelector('[data-queue-action="remove"]').click();
        assert(!queue.slice().includes(moved));
        assert.equal(player.getCurrentQueueItem(), current);
        assert.equal(player.getCurrentSound(), sound);
        assert.equal(sound.currentTime(), position);
        assert.equal(player.isPlaying(), true);
        assert.equal(fixture.mode.read(), 'shuffle');
        assert.equal(changedTrack, 0);
        assert.deepEqual(clears, [true, true, true, true]);
        assert(!anchor.hasAttribute('data-volna-reordering'));

        assert(!context(index + 3));
        const stale = buttons()[0];
        const before = queue.slice();
        pause(before[index + 1]);
        stale.click();
        assert.deepEqual(queue.slice(), before);
        assert.equal(clears.length, 4);
    });
}

test('добор истории подтверждает только пачки с успешным ответом и ожидаемой формой', async t => {
    const window = setup(t, { lang: 'en', cache: true });
    await until(() => window.document.querySelector('.scw-shelf'));
    const warnings = [];
    window.console.warn = text => warnings.push(text);
    const resolve = window.__scResolveTracks;
    for (const response of [
        { status: 429, body: { errors: [{ message: 'Too many requests' }] } },
        { status: 429, body: { collection: [] } },
        { status: 200, body: { errors: [{ message: 'Unavailable' }], collection: [] } },
        { status: 200, body: { status: 503, collection: [] } },
        { ok: false, body: [] },
        { status: 200, body: { collection: { unexpected: true } } },
        { status: 200, body: [{ message: 'Unexpected row' }] },
        { status: 200, body: null },
    ]) {
        window.fixture.endpoint = name => name === 'trackBatch' ? response : undefined;
        const result = await resolve([1, 2]);
        assert.deepEqual([...result.asked], []);
        assert.deepEqual([...result.tracks], []);
    }
    window.fixture.endpoint = name => {
        if (name === 'trackBatch') throw Error('Fixture: request rejected');
    };
    assert.deepEqual([...(await resolve([1])).asked], []);
    for (const body of [[], { collection: [], errors: [] }]) {
        window.fixture.endpoint = name => name === 'trackBatch' ? { status: 200, body } : undefined;
        assert.deepEqual([...(await resolve([1, 2])).asked], [1, 2]);
    }
    const requested = Array.from({ length: 51 }, (_, index) => index + 1);
    window.fixture.endpoint = (name, query) => name !== 'trackBatch' ? undefined :
        query.ids === '51' ? { status: 200, body: { collection: [{ ...window.fixture.tracks[0], id: 51 }] } } :
            { status: 429, body: { errors: ['Try later'] } };
    assert.equal(window.fixture.queryHistory(1, false, requested), true);
    const partial = (await until(() => window.fixture.history.find(item => item.id === 1))).value;
    assert.deepEqual([...partial.asked], [51]);
    assert.deepEqual(Array.from(partial.tracks, track => track.id), [51]);
    assert.equal(warnings.filter(text => text === 'История: треки не добраны').length, 10);
});

test('после смены владельца история теряет добор и не включает разрешённый ранее трек', async t => {
    const window = setup(t, { lang: 'en', cache: true });
    await until(() => window.document.querySelector('.scw-shelf'));
    const { fixture } = window;
    const isOwner = () => fixture.matchesOwner(77);
    assert.equal(isOwner(), true);
    assert.equal(fixture.matchesOwner(99), false);
    const open = window.__scOpenTrack;
    fixture.endpoint = name => name === 'resolve' ? { body: fixture.tracks[0] } : undefined;
    assert.equal(await open('/fixture/track-1', false, isOwner), 'played');
    fixture.player.pauseCurrent();
    let checks = 0;
    assert.equal(await open('/fixture/track-1', false, () => ++checks === 1), 'superseded');
    assert.equal(fixture.player.isPlaying(), false);
    let finishResolve, finishBatch, batches = 0;
    fixture.endpoint = name => {
        if (name === 'resolve') return new Promise(resolve => { finishResolve = resolve; });
        if (name === 'trackBatch') {
            batches++;
            return new Promise(resolve => { finishBatch = resolve; });
        }
    };
    assert.equal(fixture.queryHistory(1, true, '/fixture/track-2'), true);
    const requested = Array.from({ length: 51 }, (_, index) => index + 1);
    const batch = window.__scResolveTracks(requested, isOwner);
    await until(() => finishResolve && finishBatch);
    window.document.querySelector('.header__userNavUsernameButton').setAttribute('href', '/changed');
    assert.equal(isOwner(), false);
    finishResolve({ body: fixture.tracks[1] });
    finishBatch({ status: 200, body: { collection: [fixture.tracks[0]] } });
    assert.equal((await until(() => fixture.history.find(item => item.id === 1))).value, 'superseded');
    assert.equal(await batch, null);
    assert.equal(batches, 1);
    assert.equal(fixture.player.getCurrentSound().id, 1);
    assert.equal(fixture.player.isPlaying(), false);
});

test('до подтверждения владельца Волна не читает и не показывает локальные или импортированные данные', async t => {
    const local = { [pinsKey]: JSON.stringify([genrePin('Techno')]) };
    const guest = setup(t, { lang: 'en', cache: true, user: 0, local });
    await until(() => guest.soundcloudAPI);
    assert.equal(guest.document.getElementById('sc-wave'), null);
    assert.equal(guest.localStorage.getItem('volna.wave.v1.unscoped-owner'), null);
    assert.equal(guest.localStorage.getItem(pinsKey), local[pinsKey]);
    assert.deepEqual(testsForImport(guest), []);
    const window = setup(t, { lang: 'en', cache: true, local, localOwner: 77, holdIdentity: true, holdImport: [77] });
    await until(() => window.fixture.releaseIdentity);
    assert.equal(window.document.getElementById('sc-wave'), null);
    assert.equal(window.localStorage.getItem('volna.wave.v1.unscoped-owner'), null);
    assert.equal(window.localStorage.getItem(pinsKey), local[pinsKey]);
    assert.deepEqual(testsForImport(window), []);
    window.fixture.releaseIdentity();
    await until(() => testsForImport(window).length);
    assert.deepEqual(testsForImport(window).map(({ args, user }) => ({ args: [...args], user })), [{ args: [77], user: 77 }]);
    assert.equal(window.document.getElementById('sc-wave'), null);
    assert.equal(window.localStorage.getItem('volna.wave.v1.unscoped-owner'), null);
    window.fixture.resolveImport(77);
    await until(() => pins(window).length);
    assert.deepEqual(pins(window), ['techno']);
});

test('локальные R3-настройки приоритетнее импорта, а закрепления и режим работают через настоящую Волну', async t => {
    const user = 77;
    const presetMarks = { calm: { a: { 501: 2 }, t: { ambient: 1 } } };
    const playlistMoods = [[1, 0, 0, 0, 1, 0]];
    const window = setup(t, {
        lang: 'en', cache: true, localOwner: 77,
        local: { [modeKey]: JSON.stringify({ mode: 'fresh', genre: 'techno', preset: 'calm' }),
            [pinsKey]: JSON.stringify([genrePin('Techno')]) },
        waveImport: { [user]: { [modeKey]: { mode: 'similar' }, [pinsKey]: [genrePin('Jazz')],
            [moodsKey]: presetMarks, [playlistMoodsKey]: playlistMoods } },
    });
    const mode = await until(() => window.document.querySelector('#sc-wave [data-mode][aria-checked="true"]'));
    assert.equal(mode.dataset.mode, 'fresh');
    assert.deepEqual(pins(window), ['techno']);
    assert.deepEqual(getPrefs(window, user, moodsKey), presetMarks);
    assert.deepEqual(getPrefs(window, user, playlistMoodsKey), playlistMoods);
    assert.equal(window.localStorage.getItem(pinsKey), null);
    assert.equal(window.localStorage.getItem(modeKey), null);
    assert.equal(window.localStorage.getItem('volna.wave.v1.unscoped-owner'), 'done:77');
    assert.equal(window.document.querySelector('#sc-wave [data-preset][aria-checked="true"]').dataset.preset, 'calm');
    window.document.querySelector('#sc-wave [data-mode="similar"]').click();
    assert.equal(getPrefs(window, user, modeKey).mode, 'similar');
    window.document.querySelector('#sc-wave [data-act="pin-remove"]').click();
    assert.deepEqual(getPrefs(window, user, pinsKey), []);
    assert.deepEqual(pins(window), []);
    for (const key of [modeKey, pinsKey, moodsKey]) {
        assert.ok(window.fixture.reads.some(read => read.key === userKey(user, key) && read.source.includes('installWave')));
    }

    window.localStorage.removeItem(userKey(user, pinsKey));
    window.localStorage.setItem(userKey(user, modeKey), '');
    const reopened = setup(t, {
        lang: 'en', cache: true, local: stored(window),
        waveImport: { [user]: { [modeKey]: { mode: 'fresh' }, [pinsKey]: [genrePin('Jazz')] } },
    });
    await until(() => reopened.document.querySelector('#sc-wave [data-mode][aria-checked=true]'));
    assert.deepEqual(pins(reopened), []);
    assert.equal(reopened.localStorage.getItem(userKey(user, pinsKey)), null);
    assert.equal(reopened.localStorage.getItem(userKey(user, modeKey)), '');
    assert.deepEqual(testsForImport(reopened), []);
});

test('поздний ответ после смены аккаунта отбрасывается, новые и прежние закрепления не смешиваются', async t => {
    const local = { [pinsKey]: JSON.stringify([genrePin('Techno')]) };
    const window = setup(t, {
        lang: 'en', cache: true, local, localOwner: 77, holdImport: [77],
        waveImport: { 92: { [pinsKey]: [genrePin('Jazz')] } },
    });
    await until(() => testsForImport(window).some(call => call.user === 77));
    window.fixture.setAccount(92, 'other');
    await until(() => pins(window).includes('jazz'));
    assert.deepEqual(pins(window), ['jazz']);
    window.fixture.resolveImport(77, { [moodsKey]: { calm: { a: { 2: 5 }, t: {} } } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(window.localStorage.getItem(userKey(77, moodsKey)), null);
    assert.equal(window.localStorage.getItem(userKey(77, 'imported')), null);
    assert.deepEqual(getPrefs(window, 92, pinsKey), [genrePin('Jazz')]);
    window.fixture.setAccount(77, 'fixture');
    await until(() => testsForImport(window).filter(call => call.user === 77).length === 2);
    assert.equal(window.document.getElementById('sc-wave'), null);
    window.fixture.resolveImport(77, { [pinsKey]: [genrePin('Blues')] });
    await until(() => pins(window).includes('techno'));
    assert.deepEqual(pins(window), ['techno']);
    window.fixture.setAccount(0, '');
    await until(() => !window.document.getElementById('sc-wave'));
    assert.equal(testsForImport(window).length, 3);
});

test('первый подтверждённый аккаунт без разрешения не трогает ключи R3, их получает только владелец', async t => {
    const local = { [pinsKey]: JSON.stringify([genrePin('Techno')]) };
    const window = setup(t, {
        lang: 'en', cache: true, user: 92, profile: 'other', local, localOwner: 77,
        waveImport: { 92: { [pinsKey]: [genrePin('Jazz')] }, 77: { [pinsKey]: [genrePin('Blues')] } },
    });
    await until(() => pins(window).includes('jazz'));
    assert.deepEqual(pins(window), ['jazz']);
    assert.equal(window.fixture.reads.some(read => read.key === pinsKey), false);
    assert.equal(window.localStorage.getItem('volna.wave.v1.unscoped-owner'), null);
    assert.equal(window.localStorage.getItem(pinsKey), local[pinsKey]);
    window.fixture.setAccount(77, 'fixture');
    await until(() => pins(window).includes('techno'));
    assert.deepEqual(pins(window), ['techno']);
    assert.equal(window.localStorage.getItem('volna.wave.v1.unscoped-owner'), 'done:77');
    assert.equal(window.localStorage.getItem(pinsKey), null);
    assert.deepEqual(getPrefs(window, 92, pinsKey), [genrePin('Jazz')]);
    assert.deepEqual(testsForImport(window).map(call => call.user), [92, 77]);
});

test('ошибка моста оставляет Волну рабочей, а пустой ответ при повторе завершает импорт', async t => {
    const first = setup(t, { lang: 'en', cache: true, rejectImport: [77] });
    await until(() => first.document.querySelector('#sc-wave [data-mode]'));
    assert.equal(first.localStorage.getItem(userKey(77, 'imported')), null);
    first.document.querySelector('#sc-wave [data-mode="fresh"]').click();
    const second = setup(t, { lang: 'en', cache: true, local: stored(first) });
    await until(() => second.document.querySelector('#sc-wave [data-mode="fresh"][aria-checked=true]'));
    assert.equal(second.localStorage.getItem(userKey(77, 'imported')), '1');
    assert.deepEqual(testsForImport(second).map(call => call.user), [77]);
});

test('зависший ответ не задерживает Волну после тайм-аута и не перезаписывает открытую страницу', async t => {
    const window = setup(t, { lang: 'en', cache: true, holdImport: [77] });
    await until(() => testsForImport(window).length === 1);
    await until(() => window.document.querySelector('#sc-wave [data-mode]'));
    assert.equal(window.localStorage.getItem(userKey(77, 'imported')), null);
    window.fixture.resolveImport(77, { [pinsKey]: [genrePin('Jazz')] });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pins(window), []);
    assert.equal(window.localStorage.getItem(userKey(77, pinsKey)), null);
});
