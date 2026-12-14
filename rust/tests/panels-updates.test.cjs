'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const { createRequire } = require('node:module');
const buildPanels = require('../tools/panels.cjs');

const desktop = path.join(__dirname, '../..');
const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const bundle = buildPanels({
    legacy: process.env.VOLNA_LEGACY_DIR || path.join(desktop, 'tsc'),
    source: path.join(desktop, 'src'),
});
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { lang = 'ru', qa = false, ...initial } = {}) {
    const dom = new JSDOM('<body></body>', {
        runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/',
    });
    const { window } = dom;
    t.after(() => window.close());
    const requests = [];
    const timers = new Map();
    let serial = 0, at = 0, receive, panel, failRead = false;
    let state = {
        mode: 'installer', version: '0.1.0', enabled: true, phase: 'downloading', progress: 18, autoRestart: false,
        availableVersion: '0.2.0', canInstall: false, releaseUrl: '', status: 'Fixture status', hint: '',
        ...initial,
    };
    const original = window.Element.prototype.attachShadow;
    window.Element.prototype.attachShadow = function (options) {
        const root = original.call(this, options);
        if (this.id === 'volna-client-panel') panel = root;
        return root;
    };
    window.setTimeout = (fn, delay) => {
        timers.set(++serial, { fn, at: at + delay });
        return serial;
    };
    window.clearTimeout = id => timers.delete(id);
    async function advance(ms) {
        at += ms;
        for (const [id, timer] of [...timers]) {
            if (timer.at <= at && timers.delete(id)) timer.fn();
        }
        await settle();
    }

    const deliver = data => receive({ data: JSON.stringify(data) });
    window.chrome = { webview: {
        addEventListener(_type, listener) { receive = listener; },
        postMessage(raw) {
            const request = JSON.parse(raw);
            if (request.type !== 'request') return;
            requests.push(request);
            const value = request.channel === 'desktop:updates' ? state : {};
            const ok = request.channel !== 'desktop:updates' || !failRead;
            queueMicrotask(() => deliver({ type: 'reply', id: request.id, session: request.session, ok, value }));
        },
    } };
    vm.runInContext(bundle, dom.getInternalVMContext());
    deliver({ type: 'open', kind: 'settings', session: 11, user: 7, settings: { siteLanguage: lang }, qa });
    const tab = id => panel.querySelector('[data-target="' + id + '"]').click();
    tab('advanced');
    return {
        node: id => panel.getElementById(id),
        select: selector => panel.querySelector(selector),
        active: () => panel.activeElement,
        updateReads: () => requests.filter(item => item.channel === 'desktop:updates').map(item => item.args),
        installs: () => requests.filter(item => item.channel === 'panel:install-update'),
        state(next) { state = { ...state, ...next }; },
        failure(value) { failRead = value; },
        advance, tab,
        close() { deliver({ type: 'close', session: 11 }); },
    };
}

test('загрузка обновляется отдельно от формы, а опрос останавливается вне вкладки и при закрытии', async t => {
    const f = fixture(t);
    await settle();
    const field = f.node('proxyHost');
    const progress = f.select('.volna-update-download progress');
    assert.equal(progress.value, 18);
    assert.equal(f.node('volna-install-update').hidden, true);
    assert.match(f.select('.volna-updates').textContent, /при выходе.+Сворачивание в трей/);
    assert.deepEqual(f.updateReads(), [['get', 'ru']]);
    field.value = 'draft.proxy.test';
    field.focus();
    field.setSelectionRange(4, 4);
    f.state({ progress: 61 });
    await f.advance(650);
    assert.equal(progress.value, 61);
    assert.equal(f.node('proxyHost'), field);
    assert.equal(field.value, 'draft.proxy.test');
    assert.equal(field.selectionStart, 4);
    assert.equal(f.active(), field);

    f.state({ phase: 'ready', progress: 100, canInstall: true, autoRestart: true });
    await f.advance(650);
    assert(f.select('.volna-update-download').hidden);
    assert.equal(f.node('volna-install-update').hidden, false);
    assert.match(f.select('.volna-updates').textContent, /при выходе.+Сворачивание в трей/);
    f.node('volna-install-update').click();
    assert.equal(f.installs().length, 0, 'isTrusted защищает установку от программного клика');

    f.tab('general');
    await f.advance(10000);
    assert.equal(f.updateReads().length, 3);
    f.tab('advanced');
    await settle();
    assert.equal(f.updateReads().length, 4);
    f.close();
    await f.advance(10000);
    assert.equal(f.updateReads().length, 4);
});

test('портативный выпуск оставляет адрес для ручной установки, а QA скрывает установку', async t => {
    const portable = fixture(t, {
        lang: 'en', mode: 'portable', enabled: false, phase: 'available', progress: null,
        canInstall: true, releaseUrl: 'https://github.com/fixture/volna/releases/tag/v0.2.0',
    });
    const qa = fixture(t, { lang: 'en', qa: true, phase: 'ready', canInstall: true });
    await settle();
    assert.equal(portable.node('volna-install-update').hidden, true);
    assert.equal(portable.node('volna-check-updates').disabled, false);
    assert.match(portable.select('.volna-updates').textContent, /Check for updates/);
    assert.equal(portable.select('.volna-copy-area').value, 'https://github.com/fixture/volna/releases/tag/v0.2.0');
    assert.equal(qa.node('volna-install-update').hidden, true);
    assert.equal(qa.node('volna-check-updates').disabled, true);
    assert.equal(qa.node('autoUpdateEnabled').disabled, true);
    assert.deepEqual(portable.updateReads(), [['get', 'en']]);
});

test('отключённая автоматика допускает проверку, но установка скрыта, ошибка опроса восстанавливается', async t => {
    const f = fixture(t, { lang: 'en', enabled: false, phase: 'checking', canInstall: true });
    await settle();
    assert.equal(f.node('volna-check-updates').disabled, true);
    f.state({ phase: 'available', status: 'Update available. Automatic updates are off.' });
    await f.advance(650);
    assert.equal(f.node('volna-install-update').hidden, true);
    assert.equal(f.node('volna-check-updates').disabled, false);
    f.failure(true);
    f.tab('general');
    f.tab('advanced');
    await settle();
    assert.match(f.select('.volna-updates').textContent, /Could not get the update status/);
    f.failure(false);
    await f.advance(2500);
    assert.doesNotMatch(f.select('.volna-updates').textContent, /Could not get the update status/);
});

test('после неудачной установки остаётся ручной повтор без обещания установки на выходе', async t => {
    const f = fixture(t, {
        phase: 'ready', canInstall: true, autoRestart: false,
        status: 'Версия 0.2.0 не установилась. Можно повторить вручную.',
    });
    await settle();
    assert.equal(f.node('volna-install-update').hidden, false);
    assert.equal(f.node('volna-install-update').disabled, false);
    const text = f.select('.volna-updates').textContent;
    assert.match(text, /не установилась.+повторить вручную/);
    assert.doesNotMatch(text, /при выходе|трей/);
});
