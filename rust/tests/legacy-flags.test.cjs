'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const test = require('node:test');
const { stageLegacySettings, supplementLegacySettings } = require('../worker/legacy-settings.cjs');
const { createUpdates } = require('../worker/updates.cjs');
const { createIntegrations } = require('../worker/integrations.cjs');

const legacyDirectory = process.env.VOLNA_LEGACY_DIR || resolve(__dirname, '../../tsc');
const scratch = fs.realpathSync.native(tmpdir());
const { FIRST_CHECK_DELAY_MS, RELEASES_URL } = require(join(legacyDirectory, 'services/updateService.js'));
const account = { id: 'default', name: 'Основной аккаунт' };
const user = 77201;
const other = 77202;
const track = { title: 'Neon - Light', author: 'Neon', url: 'https://soundcloud.com/neon-fixture/light',
    artwork: 'https://i1.sndcdn.com/artworks-fixture-large.jpg', isPlaying: true, elapsed: '0:02', duration: '3:20' };

function fixture(t) {
    const root = fs.mkdtempSync(join(scratch, 'volna-legacy-flags-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = join(root, 'soundcloud-desktop');
    const storage = join(root, 'staging', 'StorageV1');
    fs.mkdirSync(source);
    fs.mkdirSync(storage, { recursive: true });
    const preferences = join(source, 'preferences.json');
    return {
        source, storage, root, preferences,
        read(file) { return JSON.parse(fs.readFileSync(join(storage, file), 'utf8')); },
        write(values) { fs.writeFileSync(preferences, JSON.stringify(values)); },
        stage(users = [user]) { return stageLegacySettings({ source, storage, users, legacyDirectory }); },
        supplement(users = [user]) { return supplementLegacySettings({ source, storage, users, legacyDirectory }); },
    };
}

test('свежий перенос сохраняет явные true и false, а отсутствие флагов оставляет настройку нетронутой', (t) => {
    for (const enabled of [true, false]) {
        const f = fixture(t);
        f.write({ discordRichPresence: enabled, autoUpdateEnabled: enabled, webhookEnabled: true,
            githubToken: 'синтетический токен', proxyEnabled: true, notify: true });
        const original = fs.readFileSync(f.preferences);
        assert.equal(f.stage().settings, 2);
        assert.deepEqual(f.read('desktop-settings.json'), { discordRichPresence: enabled });
        assert.deepEqual(f.read('release-check.json'), { enabled });
        assert.deepEqual(fs.readFileSync(f.preferences), original);
    }
    const absent = fixture(t);
    absent.write({ discordRichPresence: 'true', autoUpdateEnabled: 1 });
    assert.equal(absent.stage().settings, 0);
    assert.deepEqual(fs.readdirSync(absent.storage), []);
});

test('владельца страницы определяет только однозначный основной аккаунт', (t) => {
    for (const [preferences, users, owner] of [
        [{ accounts: [account], currentAccountId: 'default', myMusic: { mode: 'order', pick: { [user]: ['likes'] } } }, [user], user],
        [{}, [user, user], user],
        [{ accounts: [account] }, [user], user],
        [{ currentAccountId: 'default' }, [user], user],
        [{}, [user, other], null],
        [{}, [Number.MAX_SAFE_INTEGER + 1], null],
        [{ accounts: [account, { id: 'acc_1', name: 'Другой' }] }, [user], null],
        [{ accounts: [account], currentAccountId: 'acc_1' }, [user], null],
        [{ accounts: [null] }, [user], null],
        [{ currentAccountId: null }, [user], null],
        [{ myMusic: { mode: 'order', pick: { [user]: [], [other]: ['likes'] } } }, [user], null],
        [{ myMusic: { mode: 'order', pick: { [other]: ['likes'] } } }, [user], null],
        [{ myMusic: { mode: 'order', pick: { [user]: ['likes'] } } }, [], null],
    ]) {
        const f = fixture(t);
        f.write(preferences);
        assert.equal(f.supplement(users).pageOwner, owner);
        assert.equal(f.stage(users).pageOwner, owner);
    }
});

test('добавление поверх R3 сохраняет явное false и чужие параметры, повтор не перезаписывает ничего', (t) => {
    const f = fixture(t);
    f.write({ discordRichPresence: true, autoUpdateEnabled: false, discordLine1: '{artist}', webhookEnabled: true });
    fs.writeFileSync(join(f.storage, 'desktop-settings.json'), '{"discordRichPresence":false,"discordLine1":"из R3"}');
    fs.writeFileSync(join(f.storage, 'release-check.json'), '{"anotherSetting":7}');
    assert.deepEqual(f.supplement(), { pageOwner: user, settings: 1 });
    assert.deepEqual(f.read('desktop-settings.json'), { discordRichPresence: false, discordLine1: 'из R3' });
    assert.deepEqual(f.read('release-check.json'), { anotherSetting: 7, enabled: false });

    const prior = fs.readdirSync(f.storage).map(file => fs.statSync(join(f.storage, file), { bigint: true }).ino);
    f.write({ discordRichPresence: true, autoUpdateEnabled: true });
    assert.deepEqual(f.supplement(), { pageOwner: user, settings: 0 });
    assert.deepEqual(fs.readdirSync(f.storage).map(file => fs.statSync(join(f.storage, file), { bigint: true }).ino), prior);
    assert.deepEqual(f.read('release-check.json'), { anotherSetting: 7, enabled: false });

    const empty = fixture(t);
    empty.write({ discordRichPresence: false, autoUpdateEnabled: true, discordLine1: 'пропустить' });
    assert.deepEqual(empty.supplement(), { pageOwner: user, settings: 2 });
    assert.deepEqual(empty.read('desktop-settings.json'), { discordRichPresence: false });
    assert.deepEqual(empty.read('release-check.json'), { enabled: true });
});

test('повреждение, ссылки и изменение целевого файла не затирают текущую настройку', (t) => {
    const f = fixture(t);
    f.write({ discordRichPresence: true, autoUpdateEnabled: true });
    const updates = join(f.storage, 'release-check.json');
    fs.writeFileSync(updates, '{"enabled":"false"}');
    assert.throws(() => f.supplement(), /invalid-legacy-settings-target/);
    assert.deepEqual(fs.readdirSync(f.storage), ['release-check.json']);
    assert.equal(fs.readFileSync(updates, 'utf8'), '{"enabled":"false"}');
    fs.writeFileSync(f.preferences, '{broken');
    assert.throws(() => f.supplement(), /invalid-legacy-preferences/);
    f.write({ autoUpdateEnabled: true });
    fs.unlinkSync(updates);
    const unrelated = join(f.root, 'outside.json');
    fs.writeFileSync(unrelated, '{"other":1}');
    fs.linkSync(unrelated, updates);
    assert.throws(() => f.supplement(), /redirected-legacy-settings-path/);
    assert.equal(fs.readFileSync(unrelated, 'utf8'), '{"other":1}');
    fs.unlinkSync(updates);

    const sync = fs.fsyncSync;
    const race = t.mock.method(fs, 'fsyncSync', (...args) => {
        fs.writeFileSync(updates, '{"enabled":false,"outsideWrite":true}', { flag: 'wx' });
        return sync(...args);
    });
    assert.throws(() => f.supplement(), /legacy-settings-target-changed/);
    race.mock.restore();
    assert.deepEqual(f.read('release-check.json'), { enabled: false, outsideWrite: true });
    assert.deepEqual(fs.readdirSync(f.storage), ['release-check.json']);

    fs.writeFileSync(updates, '{"prior":1}');
    const overlay = t.mock.method(fs, 'fsyncSync', (...args) => {
        fs.writeFileSync(updates, '{"enabled":false,"newValue":2}');
        return sync(...args);
    });
    assert.throws(() => f.supplement(), /legacy-settings-target-changed/);
    overlay.mock.restore();
    assert.deepEqual(f.read('release-check.json'), { enabled: false, newValue: 2 });
    assert.deepEqual(fs.readdirSync(f.storage), ['release-check.json']);
});

test('явное согласие из старых настроек запускает проверку только сборки Rust, а false и QA оставляют её выключенной', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const page = RELEASES_URL.replace('latest', 'tag/v1.0.0');
    for (const [enabled, qa, expected] of [[true, false, 1], [false, false, 0], [true, true, 0]]) {
        const f = fixture(t);
        f.write({ autoUpdateEnabled: enabled });
        f.stage();
        const calls = [];
        const runtime = createUpdates({ directory: f.storage, legacyDirectory, qa, async fetchRelease(url) {
            calls.push(url);
            return { ok: true, json: async () => [
                { tag_name: 'v2.0.0', html_url: RELEASES_URL.replace('latest', 'tag/v2.0.0'), assets: [{ name: 'SoundCloud-Setup.exe' }] },
                { tag_name: 'v1.0.0', html_url: page, assets: [{ name: 'soundcloud-desktop-rust-portable.zip' }] },
            ] };
        } });
        try {
            t.mock.timers.tick(FIRST_CHECK_DELAY_MS);
            await new Promise(setImmediate);
            const state = await runtime.run('get');
            assert.equal(calls.length, expected);
            assert.equal(state.enabled, enabled && !qa);
            assert.equal(state.canInstall, false);
            assert.equal(state.releaseUrl, expected ? page : '');
            if (qa) {
                assert.equal((await runtime.run('check')).releaseUrl, '');
                assert.equal(calls.length, 0);
            }
        } finally { runtime.close(); }
    }
});

test('перенесённый флаг управляет реальным обработчиком Discord, QA закрывает отправку', async (t) => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('Внешний запрос в тесте'));
    for (const [enabled, qa, incognito, expected] of [[true, false, false, 1], [false, false, false, 0],
        [true, false, true, 0], [true, true, false, 0]]) {
        const f = fixture(t);
        f.write({ discordRichPresence: enabled, discordIncognito: incognito });
        fs.writeFileSync(join(f.storage, 'desktop-settings.json'), JSON.stringify({ discordIncognito: incognito }));
        f.supplement();
        const sent = [];
        const app = createIntegrations({ directory: f.storage, load: name => require(join(legacyDirectory, name)), qa,
            fetcher: () => assert.fail('Вызов вебхука в тесте'),
            presenceFactory: () => ({ clearActivity() {}, updatePresence(value) { sent.push(value); }, dispose() {} }),
        });
        try {
            app.playback(user, track, null);
            assert.equal(sent.length, expected);
            if (expected) assert.equal(sent[0].url, track.url);
        } finally { await app.close(); }
    }
});
