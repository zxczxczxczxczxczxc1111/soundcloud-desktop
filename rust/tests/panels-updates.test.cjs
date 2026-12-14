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

function fixture(t, { lang = 'ru', qa = false, deferGet, replies = {}, ...initial } = {}) {
    const dom = new JSDOM('<body></body>', {
        runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/',
    });
    const { window } = dom;
    t.after(() => window.close());
    const requests = [];
    const timers = new Map();
    const backupClicks = new WeakMap();
    const addEventListener = window.EventTarget.prototype.addEventListener;
    window.EventTarget.prototype.addEventListener = function (type, listener, options) {
        if (type === 'click' && ['volna-save-backup', 'volna-export-file'].includes(this.id)) {
            backupClicks.set(this, listener);
        }
        return addEventListener.call(this, type, listener, options);
    };
    const deferred = [];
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
            const value = request.channel === 'desktop:updates' ? state :
                replies[request.channel] ?? (request.channel === 'panel:backup-settings-ready' ? true : {});
            const ok = request.channel !== 'desktop:updates' || !failRead;
            const reply = () => deliver({ type: 'reply', id: request.id, session: request.session, ok, value });
            if (request.channel === deferGet) deferred.push(reply);
            else queueMicrotask(reply);
        },
    } };
    vm.runInContext(bundle, dom.getInternalVMContext());
    const open = session => deliver({ type: 'open', kind: 'settings', session, user: 7, settings: { siteLanguage: lang }, qa });
    open(11);
    const tab = id => panel.querySelector('[data-target="' + id + '"]').click();
    tab('advanced');
    return {
        node: id => panel.getElementById(id),
        select: selector => panel.querySelector(selector),
        active: () => panel.activeElement,
        requests,
        updateReads: () => requests.filter(item => item.channel === 'desktop:updates').map(item => item.args),
        installs: () => requests.filter(item => item.channel === 'panel:install-update'),
        state(next) { state = { ...state, ...next }; },
        failure(value) { failRead = value; },
        finishGet() { deferred.shift()(); },
        saveBackup(id) { backupClicks.get(panel.getElementById(id))({ isTrusted: true }); },
        advance, tab, open,
        close() { deliver({ type: 'close', session: 11 }); },
    };
}

test('загрузка расширенных настроек не перерисовывает соседнюю заполненную форму', async t => {
    const f = fixture(t, { deferGet: 'desktop:get' });
    await settle();
    const input = f.node('proxyHost');
    input.value = 'draft.proxy.test';
    input.focus();
    input.setSelectionRange(4, 4);
    f.finishGet();
    await settle();
    assert.ok(f.node('webhookUrl'));
    assert.equal(f.node('proxyHost'), input);
    assert.equal(f.active(), input);
    assert.equal(input.value, 'draft.proxy.test');
    assert.equal(input.selectionStart, 4);
});

test('резервная копия описывает безопасные настройки и отдельное восстановление на двух языках', async t => {
    const ru = fixture(t, { lang: 'ru' });
    const en = fixture(t, { lang: 'en' });
    for (const f of [ru, en]) f.tab('backup');
    await settle();
    const backupText = f => f.select('#volna-settings-backup').textContent;
    assert.match(backupText(ru), /настройки окна, сайта, оформления Discord и процента проигрывания для вебхука/);
    assert.match(backupText(ru), /данные входа в копию не входят/);
    assert.match(backupText(ru), /отдельную папку.+отдельный профиль.+Import/);
    assert.match(backupText(en), /safe window and site settings, Discord appearance and the webhook playback percentage/);
    assert.match(backupText(en), /shared update setting and sign-in data/);
    assert.match(backupText(en), /separate folder.+separate profile.+Import/);
});

test('оба способа сохранения показывают неполные настройки на русском и английском', async t => {
    for (const [lang, incomplete, complete] of [
        ['ru', 'Копия сохранена без части настроек.', 'Копия сохранена'],
        ['en', 'Backup saved with some settings missing.', 'Backup saved'],
    ]) {
        const replies = {};
        const f = fixture(t, { lang, replies });
        f.tab('backup');
        await settle();
        for (const [button, channel] of [
            ['volna-save-backup', 'desktop:backup'],
            ['volna-export-file', 'panel:export-file'],
        ]) {
            replies[channel] = { ok: true, settingsIncomplete: true };
            f.saveBackup(button);
            await settle();
            assert.equal(f.select('#volna-settings-backup .volna-native-notice').textContent, incomplete);
            replies[channel] = { ok: true };
            f.saveBackup(button);
            await settle();
            assert.equal(f.select('#volna-settings-backup .volna-native-notice').textContent, complete);
        }
    }
});

test('ручные копии ждут подтверждение настроек, предупреждают при таймауте и не продолжают закрытую сессию', async t => {
    const verify = 'panel:backup-settings-ready';
    const save = 'desktop:backup';
    const exportFile = 'panel:export-file';
    const replies = { [verify]: true, [save]: { ok: true }, [exportFile]: { ok: true } };
    const f = fixture(t, { deferGet: verify, replies });
    const backupRequests = () => f.requests.filter(message => [verify, save, exportFile].includes(message.channel))
        .map(message => [message.session, message.channel]);
    const notice = () => f.select('#volna-settings-backup .volna-native-notice').textContent;
    f.tab('backup');
    await settle();
    f.saveBackup('volna-save-backup');
    await f.advance(1999);
    assert.deepEqual(backupRequests(), [[11, verify]]);
    f.finishGet();
    await settle();
    assert.deepEqual(backupRequests(), [[11, verify], [11, save]]);
    assert.equal(notice(), 'Копия сохранена');

    f.saveBackup('volna-export-file');
    await f.advance(2000);
    assert.deepEqual(backupRequests().slice(-2), [[11, verify], [11, exportFile]]);
    assert.equal(notice(), 'Копия сохранена без части настроек.');
    f.finishGet();
    await settle();
    assert.equal(notice(), 'Копия сохранена без части настроек.');

    f.saveBackup('volna-save-backup');
    f.close();
    f.open(12);
    f.tab('backup');
    await settle();
    replies[verify] = false;
    f.saveBackup('volna-save-backup');
    f.finishGet();
    await settle();
    assert.deepEqual(backupRequests().slice(-2), [[11, verify], [12, verify]]);
    f.finishGet();
    await settle();
    assert.deepEqual(backupRequests().slice(-3), [[11, verify], [12, verify], [12, save]]);
    assert.equal(notice(), 'Копия сохранена без части настроек.');
});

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
