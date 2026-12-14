'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const buildPanels = require('../tools/panels.cjs');

const desktop = path.join(__dirname, '../..');
const requireDesktop = createRequire(path.join(desktop, 'package.json'));
const { JSDOM } = requireDesktop('jsdom');
const paths = {
    legacy: process.env.VOLNA_LEGACY_DIR || path.join(desktop, 'tsc'),
    source: path.join(desktop, 'src'),
};
const built = buildPanels(paths);

test('сайту встраиваются только проверяемые настройки, без транспорта и истории', () => {
    const listeners = new Map();
    const window = { localStorage: { getItem: key => listeners.get(key), setItem: (key, value) => listeners.set(key, value) } };
    const site = buildPanels.site(paths);
    const api = vm.runInNewContext(site + '\n({scSettings, scChangeSetting, scSubscribeSettings})', { window });
    assert.equal(api.scSettings().siteLanguage, 'ru');
    assert.equal(api.scChangeSetting('siteLanguage', 'en'), true);
    assert.equal(api.scChangeSetting('proxyPassword', 'secret'), false);
    assert.equal(api.scSettings().siteLanguage, 'en');
    assert.doesNotMatch(site, /history:|desktop:|platform:|webview|scOpenPanel/);
});

function fixture({ user = 7, settings, request } = {}) {
    const dom = new JSDOM('<body><input id="outside"></body>', {
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        url: 'https://fixture.invalid/',
    });
    const { window } = dom;
    const roots = new WeakMap();
    const attachShadow = window.Element.prototype.attachShadow;
    window.Element.prototype.attachShadow = function (options) {
        const root = attachShadow.call(this, options);
        if (this.id === 'volna-client-panel') roots.set(this, root);
        return root;
    };
    const calls = [];
    let activeUser = user;
    let listener;
    window.fixtureUser = async () => activeUser;
    window.fixtureSubscribe = fn => {
        listener = fn;
        return () => { listener = undefined; };
    };
    window.fixtureRequest = async (...args) => {
        calls.push(args);
        return request?.(...args);
    };
    if (settings) window.localStorage.setItem('volna-player.settings.v1', JSON.stringify(settings));
    vm.runInContext(
        'window.fixture = (() => { const scUser = window.fixtureUser; const scRequest = window.fixtureRequest;\n' +
            'const scSubscribeUser = window.fixtureSubscribe;\n' +
            built + '\nreturn { scOpenPanel, scSettings, scChangeSetting, scSubscribeSettings }; })();',
        dom.getInternalVMContext(),
    );
    return {
        window, calls, ...window.fixture,
        get root() { return roots.get(window.document.getElementById('volna-client-panel')); },
        changeUser(user) { activeUser = user; listener?.(user); },
        settle: () => new Promise(resolve => setImmediate(resolve)),
        close() { window.close(); },
    };
}

test('доверенный транспорт завершает старые запросы и принимает ответы только текущей сессии', async () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
    try {
        const { window } = dom;
        const sent = [];
        let receive;
        window.chrome = { webview: {
            addEventListener(_type, listener) { receive = listener; },
            postMessage(raw) { assert.equal(typeof raw, 'string'); sent.push(JSON.parse(raw)); },
        } };
        const api = vm.runInContext(built + '\n({scSettings, scChangeSetting, request: scPanelTransport.request})', dom.getInternalVMContext());
        const deliver = data => receive({ data: JSON.stringify(data) });
        assert.deepEqual(sent[0], { type: 'ready' });
        deliver({ type: 'open', kind: 'settings', session: 11, user: 0, settings: { siteLanguage: 'en', proxyPassword: 'fake' } });
        assert.equal(api.scSettings().siteLanguage, 'en');
        assert.equal(api.scSettings().proxyPassword, undefined);
        assert.equal(api.scChangeSetting('reduceMotion', true), true);
        assert.deepEqual(sent.find(item => item.type === 'apply'), { type: 'apply', key: 'reduceMotion', value: true, session: 11 });
        const previous = api.request('desktop:diagnostics', []);
        const old = sent.at(-1);
        const closed = assert.rejects(previous, /Панель закрыта/);
        deliver({ type: 'open', kind: 'settings', session: 21, user: 0, settings: { siteLanguage: 'ru' } });
        await closed;
        const pending = api.request('desktop:diagnostics', []);
        const current = sent.at(-1);
        assert.equal(current.session, 21);
        assert.notEqual(current.id, old.id);
        deliver({ type: 'reply', session: 11, id: current.id, ok: true, value: 'stale' });
        deliver({ type: 'reply', session: 21, id: current.id, ok: true, value: 'current' });
        assert.equal(await pending, 'current');
        deliver({ type: 'close', session: 11 });
        assert.ok(window.document.getElementById('volna-client-panel'));
        deliver({ type: 'close', session: 21 });
        assert.equal(window.document.getElementById('volna-client-panel'), null);
    } finally { dom.window.close(); }
});

test('предпросмотр Discord обновляет трек и режим инкогнито без потери шаблона и фокуса', async () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true });
    try {
        const { window } = dom;
        const attachShadow = window.Element.prototype.attachShadow;
        let panel;
        let receive;
        let presence = 'Первый трек';
        let holdPresence = false;
        let delayedPresence;
        window.Element.prototype.attachShadow = function (options) {
            const root = attachShadow.call(this, options);
            if (this.id === 'volna-client-panel') panel = root;
            return root;
        };
        const deliver = data => receive({ data: JSON.stringify(data) });
        const replies = {
            'platform:get': () => ({}),
            'desktop:get': () => ({ discordLine1: '{track}', richPresencePreviewEnabled: true, discordIncognito: false }),
            'desktop:presence': () => ({ card: { details: presence } }),
        };
        window.chrome = { webview: {
            addEventListener(_type, listener) { receive = listener; },
            postMessage(raw) {
                const { type, id, channel, session } = JSON.parse(raw);
                if (type !== 'request') return;
                const value = replies[channel]();
                const reply = () => deliver({ type: 'reply', id, session, ok: true, value });
                if (channel === 'desktop:presence' && holdPresence) delayedPresence = reply;
                else setImmediate(reply);
            },
        } };
        vm.runInContext(built, dom.getInternalVMContext());
        const context = { session: 11, user: 7, settings: { siteLanguage: 'ru' } };
        const settle = () => new Promise(resolve => setImmediate(resolve));
        deliver({ type: 'open', kind: 'settings', ...context });
        panel.querySelector('[data-target="discord"]').click();
        await settle();
        await settle();
        assert.match(panel.querySelector('.volna-presence-area').textContent, /Первый трек/);
        const input = panel.getElementById('discordLine1');
        input.focus();
        input.value = 'Набранный шаблон';
        presence = 'Следующий трек';
        deliver({ type: 'state', ...context, track: { url: 'https://soundcloud.com/fixture/track', isPlaying: true } });
        await settle();
        assert.match(panel.querySelector('.volna-presence-area').textContent, /Следующий трек/);
        const toggle = panel.getElementById('discordIncognito');
        deliver({ type: 'incognito', enabled: 'true' });
        deliver({ type: 'incognito', enabled: true, session: 99 });
        assert.equal(toggle.checked, false);
        holdPresence = true;
        presence = 'Устаревший статус';
        deliver({ type: 'state', ...context, track: { url: 'https://soundcloud.com/fixture/track', isPlaying: false } });
        deliver({ type: 'incognito', enabled: true });
        assert.equal(toggle.checked, true);
        assert.match(panel.querySelector('.volna-presence-area').textContent, /Статус скрыт/);
        assert.equal(panel.querySelector('.volna-presence-preview'), null);
        deliver({ type: 'incognito', enabled: false });
        assert.equal(toggle.checked, false);
        holdPresence = false;
        presence = 'Актуальный статус';
        delayedPresence();
        await settle();
        await settle();
        assert.match(panel.querySelector('.volna-presence-area').textContent, /Актуальный статус/);
        assert.equal(panel.getElementById('discordLine1'), input);
        assert.equal(panel.activeElement, input);
        assert.equal(input.value, 'Набранный шаблон');
        deliver({ type: 'incognito', enabled: true });
        panel.querySelector('[data-target="account"]').click();
        assert.equal(panel.getElementById('volna-profile-name').maxLength, 60);
        panel.querySelector('[data-target="discord"]').click();
        assert.equal(panel.getElementById('discordIncognito').checked, true);
    } finally { dom.window.close(); }
});

test('профиль доступен только в текущей авторизованной сессии истории', () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/' });
    try {
        let receive;
        dom.window.chrome = { webview: {
            addEventListener(_type, listener) { receive = listener; },
            postMessage() {},
        } };
        const profile = vm.runInContext(built + '\nscPanelTransport.profile', dom.getInternalVMContext());
        const deliver = data => receive({ data: JSON.stringify(data) });
        const first = { username: 'Первый профиль', avatar: 'https://i1.sndcdn.com/avatars-fixture-large.jpg', permalink: 'fixture' };
        deliver({ type: 'open', kind: 'history', session: 1, user: 7, profile: first });
        assert.deepEqual({ ...profile() }, first);
        deliver({ type: 'open', kind: 'history', session: 2, user: 8,
            profile: { username: 'Второй профиль', avatar: 'https://fixture.invalid/a.jpg', permalink: 'a/b' } });
        assert.deepEqual({ ...profile() }, { username: 'Второй профиль', avatar: '', permalink: '' });
        deliver({ type: 'close', session: 1 });
        assert.equal(profile().username, 'Второй профиль');
        deliver({ type: 'state', session: 2, user: 0 });
        assert.equal(profile(), null);
        deliver({ type: 'open', kind: 'history', session: 3, user: 0, profile: first });
        assert.equal(profile(), null);
        deliver({ type: 'open', kind: 'settings', session: 4, user: 7, profile: first });
        assert.equal(profile(), null);
        deliver({ type: 'open', kind: 'history', session: 5, user: 7, profile: first });
        deliver({ type: 'close', session: 5 });
        assert.equal(profile(), null);
    } finally { dom.window.close(); }
});

test('настройки и история держат закрытый корень, недоступный странице через shadowRoot', async () => {
    const probe = fixture({ user: 0 });
    try {
        for (const [kind, title] of [['settings', 'Настройки'], ['history', 'История']]) {
            assert.equal(probe.scOpenPanel(kind), true);
            await probe.settle();
            const host = probe.window.document.getElementById('volna-client-panel');
            assert.equal(host.shadowRoot, null);
            assert.equal(host.querySelector('h1'), null);
            assert.equal(probe.root.mode, 'closed');
            assert.equal(probe.root.querySelector('h1').textContent, title);
        }
    } finally { probe.close(); }
});

test('настройки проверяются по списку и сохраняются без неизвестных полей', () => {
    const probe = fixture({ settings: {
        siteLanguage: 'en', crossfade: false, crossfadeSeconds: 30, homeLikes: 'yes',
        radarDay: -1, radarZone: 'wrong-zone', token: 'ignore',
    } });
    try {
        const settings = probe.scSettings();
        assert.equal(settings.siteLanguage, 'en');
        assert.equal(settings.crossfade, false);
        assert.equal(settings.crossfadeSeconds, 5);
        assert.equal(settings.homeLikes, true);
        assert.equal(settings.radarDay, 6);
        assert.equal(settings.token, undefined);
        const changes = [];
        const unsubscribe = probe.scSubscribeSettings((data, key) => changes.push([key, data[key]]));
        assert.equal(probe.scChangeSetting('radarZone', 'Europe/Moscow'), true);
        assert.equal(probe.scChangeSetting('radarTime', '05:40'), true);
        assert.equal(probe.scChangeSetting('radarTime', '25:40'), false);
        assert.equal(probe.scChangeSetting('token', 'secret'), false);
        assert.ok(changes.some(([key, value]) => key === 'radarTime' && value === '05:40'));
        unsubscribe();
        const saved = JSON.parse(probe.window.localStorage.getItem('volna-player.settings.v1'));
        assert.equal(saved.radarTime, '05:40');
        assert.equal(saved.token, undefined);
    } finally { probe.close(); }
});

test('английские настройки используют прежние разделы без несвязанных функций', () => {
    const probe = fixture({ settings: { siteLanguage: 'en' } });
    try {
        assert.equal(probe.scOpenPanel('settings'), true);
        assert.equal(probe.root.querySelector('h1').textContent, 'Settings');
        assert.equal(probe.root.getElementById('siteLanguage').value, 'en');
        assert.equal(probe.root.querySelector('[data-target="advanced"]'), null);
        assert.equal(probe.window.historyAPI, undefined);
        assert.equal(probe.window.scSettings, undefined);
        probe.root.querySelector('[data-target="soundcloud"]').click();
        assert.equal(probe.root.getElementById('volna-settings-soundcloud').hidden, false);
        assert.equal(probe.root.getElementById('volna-settings-general').hidden, true);
        assert.equal(probe.scOpenPanel('settings'), true);
        assert.equal(probe.root, undefined);
    } finally { probe.close(); }
});

test('история без пользователя не читает журнал', async () => {
    const probe = fixture({ user: 0 });
    try {
        assert.equal(probe.scOpenPanel('history'), true);
        await probe.settle();
        assert.deepEqual(probe.calls, []);
        assert.match(probe.root.getElementById('view').textContent, /Войди в аккаунт SoundCloud/);
        assert.equal(probe.root.querySelector('[data-act="recap"]'), null);
    } finally { probe.close(); }
});

test('история и отметки закрываются при смене аккаунта, маршрута или ссылки профиля', async () => {
    const probe = fixture({ request: (_, channel) => channel === 'history:init' ? { signedIn: false } : { tracks: [] } });
    try {
        probe.scOpenPanel('history');
        await probe.settle();
        probe.changeUser(9);
        assert.equal(probe.root, undefined);
        probe.scOpenPanel('history');
        await probe.settle();
        probe.window.history.pushState({}, '', '/login');
        probe.window.dispatchEvent(new probe.window.PopStateEvent('popstate'));
        assert.equal(probe.root, undefined);

        const { document } = probe.window;
        const profile = document.createElement('a');
        profile.className = 'header__userNavUsernameButton';
        profile.href = '/music';
        document.body.append(profile);
        probe.scOpenPanel('settings');
        probe.root.querySelector('[data-target="wave"]').click();
        await probe.settle();
        assert.ok(probe.calls.some(([user, channel]) => user === 9 && channel === 'soundcloud:wave-exclusions:load'));
        profile.href = '/new-music';
        await probe.settle();
        assert.equal(probe.root, undefined);
    } finally { probe.close(); }
});

test('прежний журнал вызывает сервисы с отдельным id, экранирует подписи и пропускает чужие картинки', async () => {
    const date = Date.now() - 300;
    const row = {
        id: 21, at: date, artist: 5, heard: 35000, dur: 70000, end: 'done', source: '',
        liked: false, away: false, title: '<script>music</script>', artistName: 'Группа',
        path: '/artist/song', artwork: 'https://example.invalid/art.jpg', resolved: 1,
    };
    const overview = {
        total: 1, from: date - 86400000, to: date, heard: 35000, counted: 1, artistCount: 1, fresh: 1,
        firstAt: date, artists: [], tracks: [], genres: [], heat: Array(168).fill(0),
        wave: { from: date - 86400000, binHours: 24, bins: [0, 1] },
    };
    const probe = fixture({ request: (_, channel) => ({
        'history:init': { signedIn: true, playing: 21 }, 'history:overview': overview,
        'history:day': { rows: [row], before: null, after: null },
        'history:taste': { artists: [], tags: [], removed: { artists: [], tags: [] } },
    })[channel] });
    try {
        probe.scOpenPanel('history');
        await probe.settle();
        const journal = probe.root.querySelector('#journal');
        assert.ok(journal);
        assert.match(journal.textContent, /<script>music<\/script>/);
        assert.equal(journal.querySelector('script'), null);
        assert.equal(journal.querySelector('img'), null);
        assert.equal(journal.querySelector('.row').classList.contains('playing'), true);
        assert.ok(probe.calls.every(([user]) => user === 7));
        assert.deepEqual(probe.calls.map(([, channel, args]) => [channel, args.length]), [
            ['history:init', 0], ['history:overview', 2], ['history:taste', 0], ['history:day', 2],
        ]);
    } finally { probe.close(); }
});

test('запоздавшие ответы истории не заменяют последний выбранный период и день', async () => {
    const day = 86400000;
    const pending = [];
    let hold = '';
    const overview = (from, to) => ({
        total: 1, from, to, heard: 35000, counted: 1, artistCount: 1, fresh: 1, firstAt: from,
        artists: [], tracks: [], genres: [], heat: Array(168).fill(0),
        wave: { from, binHours: 24, bins: Array(Math.round((to - from) / day)).fill(1) },
    });
    const probe = fixture({ request: (_, channel, [from, to] = []) => {
        if (channel === 'history:init') return { signedIn: true };
        if (channel === 'history:taste') return { artists: [], tags: [], removed: { artists: [], tags: [] } };
        const value = channel === 'history:overview' ? overview(from, to) : { rows: [], before: null, after: null };
        if (channel !== hold) return value;
        return new Promise(resolve => pending.push(() => resolve(value)));
    } });
    try {
        probe.scOpenPanel('history');
        await probe.settle();
        hold = 'history:overview';
        assert.ok(probe.root.querySelector('[data-period="7"]'), probe.root.querySelector('#view')?.textContent);
        probe.root.querySelector('[data-period="7"]').click();
        probe.root.querySelector('[data-period="30"]').click();
        await probe.settle();
        assert.equal(pending.length, 2);
        pending.pop()();
        await probe.settle();
        pending.pop()();
        await probe.settle();
        assert.equal(probe.root.querySelectorAll('[data-wave="period"] rect:not(.echo)').length, 30);

        hold = 'history:day';
        const [earlier, later] = [...probe.root.querySelectorAll('.pwave-x [data-day]')];
        earlier.click();
        later.click();
        await probe.settle();
        assert.equal(pending.length, 2);
        pending.pop()();
        await probe.settle();
        pending.pop()();
        await probe.settle();
        assert.equal(probe.root.querySelector('.pwave-x [aria-pressed="true"]').dataset.day, later.dataset.day);
    } finally { probe.close(); }
});

test('история отмечает доступные строки для меню, блокирует программный вызов и закрывается при смене аккаунта', async () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/' });
    const { window } = dom;
    let root;
    const attachShadow = window.Element.prototype.attachShadow;
    window.Element.prototype.attachShadow = function (options) {
        root = attachShadow.call(this, options);
        return root;
    };
    const at = Date.now();
    const row = { id: 21, at, heard: 35000, dur: 70000, end: 'done', title: 'Трек', artistName: 'Группа',
        path: '/artist/track', artwork: '', source: '', resolved: 1 };
    const replies = {
        'history:init': { signedIn: true, playing: 21 },
        'history:overview': { total: 1, from: at - 86400000, to: at, heard: 35000, counted: 1, artistCount: 1,
            fresh: 1, firstAt: at, artists: [], tracks: [{ ...row, name: row.title, plays: 1, ms: 35000 }],
            genres: [], heat: Array(168).fill(0), wave: { from: at - 86400000, binHours: 24, bins: [0, 1] } },
        'history:taste': { artists: [], tags: [], removed: { artists: [], tags: [] } },
        'history:day': { rows: [row, { ...row, id: 22, path: '' }], before: null, after: null },
    };
    const requests = [];
    let listener;
    const deliver = value => listener({ data: JSON.stringify(value) });
    window.chrome = { webview: {
        addEventListener(_type, callback) { listener = callback; },
        postMessage(raw) {
            const message = JSON.parse(raw);
            if (message.type !== 'request') return;
            requests.push(message.channel);
            queueMicrotask(() => deliver({ type: 'reply', id: message.id, session: message.session,
                ok: true, value: replies[message.channel] }));
        },
    } };
    try {
        vm.runInContext(built, dom.getInternalVMContext());
        deliver({ type: 'open', kind: 'history', user: 7, session: 11, qa: true });
        await new Promise(resolve => setImmediate(resolve));
        const menu = root.querySelector('[role="menu"]');
        const rows = [...root.querySelectorAll('.play[data-path]')];
        assert.equal(rows.length, 2);
        for (const row of rows) {
            assert.equal(row.getAttribute('aria-haspopup'), 'menu');
            row.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
            row.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }));
            assert.equal(menu.hidden, true);
        }
        assert.equal(root.querySelector('#journal .row:not(.play)').hasAttribute('aria-haspopup'), false);
        deliver({ type: 'state', user: 8, session: 11 });
        assert.equal(window.document.getElementById('volna-client-panel'), null);
        assert.ok(!requests.includes('history:play'));
    } finally { window.close(); }
});

test('аварийная панель без сеанса ограничивает интерфейс и транспорт настройками прокси', async () => {
    const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/' });
    const { window } = dom;
    let root;
    const attachShadow = window.Element.prototype.attachShadow;
    window.Element.prototype.attachShadow = function (options) {
        root = attachShadow.call(this, options);
        return root;
    };
    const messages = [];
    let listener;
    const deliver = value => listener({ data: JSON.stringify(value) });
    window.chrome = { webview: {
        addEventListener(_type, callback) { listener = callback; },
        postMessage(raw) {
            const message = JSON.parse(raw);
            messages.push(message);
            if (message.type !== 'request') return;
            queueMicrotask(() => deliver({ type: 'reply', id: message.id, session: message.session,
                ok: true, value: { proxyEnabled: true, proxyHost: 'proxy.fixture.invalid', proxyPort: '3128' } }));
        },
    } };
    try {
        const transport = vm.runInContext(built + '\nscPanelTransport', dom.getInternalVMContext());
        const recovery = { type: 'open', kind: 'settings', user: 0, session: 11,
            proxyRecovery: true, settings: { siteLanguage: 'en' } };
        deliver({ ...recovery, kind: 'history' });
        deliver({ ...recovery, user: 7 });
        assert.equal(root, undefined);
        deliver(recovery);
        await new Promise(resolve => setImmediate(resolve));
        assert.match(root.querySelector('#volna-proxy-recovery-description').textContent, /Could not load SoundCloud/);
        assert.equal(root.getElementById('proxyHost').value, 'proxy.fixture.invalid');
        assert.equal(root.querySelector('.nav-list, .volna-updates, #webhookUrl'), null);
        await assert.rejects(transport.request('desktop:get', []));
        await assert.rejects(transport.request('history:init', []));
        assert.equal(transport.action('reload'), false);
        assert.equal(transport.apply('reduceMotion', true), false);
        assert.deepEqual(messages.filter(message => message.type === 'request').map(message => message.channel), ['platform:get']);
        root.querySelector('button[aria-label="Close"]').click();
        assert.deepEqual(messages.at(-1), { type: 'close', session: 11 });
        assert.equal(window.document.getElementById('volna-client-panel'), null);
        assert.equal(transport.proxyRecovery(), false);
    } finally { window.close(); }
});
