'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const test = require('node:test');
const { stageLegacySettings } = require('../worker/legacy-settings.cjs');

const legacyDirectory = process.env.VOLNA_LEGACY_DIR || resolve(__dirname, '../../tsc');
const defaults = { minimize_to_tray: false, navigation_controls_enabled: true, ad_blocker: true };
const scratch = fs.realpathSync.native(tmpdir());

function fixture(t, name = 'soundcloud-desktop') {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(scratch, 'volna-legacy-settings-')));
    t.after(() => {
        assert.equal(dirname(fs.realpathSync.native(root)), scratch);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const source = join(root, name);
    const storage = join(root, 'staging', 'StorageV1');
    fs.mkdirSync(source);
    fs.mkdirSync(storage, { recursive: true });
    const file = join(source, 'preferences.json');
    return {
        root, source, storage, file,
        write(value) { fs.writeFileSync(file, JSON.stringify(value)); },
        read(...parts) { return JSON.parse(fs.readFileSync(join(storage, ...parts), 'utf8')); },
        stage(users = []) { return stageLegacySettings({ source, storage, users, legacyDirectory }); },
    };
}

test('переносит проверенные плоские настройки 0.16.2 без подключений и секретов', t => {
    const f = fixture(t, 'soundcloud-desktop-data');
    const input = {
        siteLanguage: 'en', reduceMotion: true, homeMore: false, crossfadeSeconds: 12, radarDay: 0,
        radarTime: '00:00', radarZone: 'Europe/Moscow',
        navigationControlsEnabled: false, minimizeToTray: true, adBlocker: false,
        discordLine1: '{track}', discordIncognito: true, discordHiddenGenres: 'Jazz,\nTechno', trackParserEnabled: false,
        webhookTriggerPercentage: 0, webhookEnabled: true, webhookUrl: 'https://fixture.invalid/token',
        discordRichPresence: true, autoUpdateEnabled: true, backupAutoEnabled: true, backupLastAt: 123,
        proxyEnabled: true, proxyHost: 'proxy.fixture.invalid', proxyPort: '7890', proxyUsername: 'fixture',
        proxyPassword: 'fake-input', proxyPasswordEncrypted: 'fake-dpapi',
        login: 'fake-login', accessToken: 'fake-token', cookie: 'fake-cookie',
        currentAccountId: 'old-account', accounts: [{ id: 'old-account', name: 'Old' }], gpuCompatibilityMode: 'on',
        recapSeen: '77:2026-48', myMusic: { mode: 'smart', pick: { 77: ['playlist:91', 'likes'], 90: [] } },
    };
    f.write(input);
    fs.writeFileSync(join(f.source, 'settings.json'), Buffer.from([255, 254, 0]));
    const snapshot = fs.readFileSync(f.file);
    const result = f.stage([88, 88, 77, -1, '12', Number.MAX_SAFE_INTEGER + 1]);
    assert.deepEqual(result, {
        platform: { minimize_to_tray: true, navigation_controls_enabled: false, ad_blocker: false },
        settings: 19, users: [77, 88, 90], pageOwner: null,
    });
    assert.deepEqual(f.read('SiteSettingsV1.json'), {
        siteLanguage: 'en', reduceMotion: true, homeMore: false, crossfadeSeconds: 12, radarDay: 0, radarTime: '00:00', radarZone: 'Europe/Moscow',
    });
    assert.deepEqual(f.read('desktop-settings.json'), {
        discordLine1: '{track}', discordIncognito: true, discordHiddenGenres: 'Jazz,\nTechno',
        trackParserEnabled: false, discordRichPresence: true, webhookTriggerPercentage: 0,
    });
    assert.deepEqual(f.read('release-check.json'), { enabled: true });
    assert.deepEqual(f.read('wave', 'my-music-77.json'), { mode: 'smart', pick: { 77: ['playlist:91', 'likes'] } });
    assert.deepEqual(f.read('wave', 'my-music-88.json'), { mode: 'smart', pick: {} });
    assert.deepEqual(f.read('wave', 'my-music-90.json'), { mode: 'smart', pick: { 90: [] } });
    assert.equal(f.read('recap-seen-77.json'), '2026-48');
    assert.deepEqual(fs.readFileSync(f.file), snapshot);
    assert.deepEqual(fs.readdirSync(f.storage).sort(), ['SiteSettingsV1.json', 'desktop-settings.json', 'recap-seen-77.json', 'release-check.json', 'wave']);
});

test('использует текущие значения по умолчанию, если preferences.json отсутствует', t => {
    const f = fixture(t);
    fs.writeFileSync(join(f.source, 'config.json'), '{ "siteLanguage": "en", "minimizeToTray": true }');
    assert.deepEqual(f.stage([77]), { platform: defaults, settings: 0, users: [77], pageOwner: 77 });
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('отбрасывает неверные значения, неизвестные поля и отметку чужого пользователя', t => {
    const f = fixture(t);
    fs.writeFileSync(f.file, `{
        "__proto__":{"siteLanguage":"en","proxyEnabled":true},"siteLanguage":"de","homeWave":false,
        "navigationControlsEnabled":"false","crossfadeSeconds":2.5,"radarDay":7,"radarTime":"24:00",
        "radarZone":"invalid/zone","discordCoverText":"line\\nnext","statusDisplayType":3,
        "myMusic":{"mode":"smart","pick":{"77":["../playlist"]}},"recapSeen":"99:2026-48"
    }`);
    assert.deepEqual(f.stage([77]), { platform: defaults, settings: 1, users: [77], pageOwner: null });
    assert.deepEqual(f.read('SiteSettingsV1.json'), { homeWave: false });
    assert.deepEqual(fs.readdirSync(f.storage), ['SiteSettingsV1.json']);
});

test('некорректная неделя пропускается даже для известного пользователя', t => {
    const f = fixture(t);
    f.write({ recapSeen: '77:2026-54' });
    assert.deepEqual(f.stage([77]), { platform: defaults, settings: 0, users: [77], pageOwner: 77 });
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('проверяет формат и предельный размер перед созданием файлов настроек', t => {
    const f = fixture(t);
    fs.writeFileSync(f.file, Buffer.from([255, 253, 0]));
    assert.throws(() => f.stage(), /invalid-legacy-preferences/);
    f.write([]);
    assert.throws(() => f.stage(), /invalid-legacy-preferences/);
    fs.truncateSync(f.file, 1024 * 1024 + 1);
    assert.throws(() => f.stage(), /legacy-preferences-too-large/);
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('отклоняет направленный на другой каталог preferences.json', t => {
    const f = fixture(t);
    const other = join(f.root, 'outside');
    fs.mkdirSync(other);
    fs.writeFileSync(join(other, 'preferences.json'), '{ "siteLanguage": "en" }');
    fs.symlinkSync(other, f.file, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => f.stage(), /redirected-legacy-settings-path/);
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('отклоняет файл с жёсткой ссылкой за пределами исходного каталога', t => {
    const f = fixture(t);
    const other = join(f.root, 'outside.json');
    fs.writeFileSync(other, '{ "siteLanguage": "en" }');
    fs.linkSync(other, f.file);
    assert.throws(() => f.stage(), /redirected-legacy-settings-path/);
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('отклоняет подмену исходного файла после получения его размера', t => {
    const f = fixture(t);
    f.write({ siteLanguage: 'en' });
    const alternate = join(f.source, 'swapped.json');
    fs.writeFileSync(alternate, '{ "siteLanguage": "ru" }');
    const original = fs.openSync;
    t.mock.method(fs, 'openSync', function (file, ...args) {
        if (file === f.file) fs.renameSync(alternate, f.file);
        return original.call(this, file, ...args);
    });
    assert.throws(() => f.stage(), /legacy-preferences-changed/);
    assert.deepEqual(fs.readdirSync(f.storage), []);
});

test('запись в staging не перезаписывает существующий файл', t => {
    const f = fixture(t);
    f.write({ siteLanguage: 'en' });
    fs.writeFileSync(join(f.storage, 'SiteSettingsV1.json'), '{"siteLanguage":"ru"}');
    assert.throws(() => f.stage(), { code: 'EEXIST' });
    assert.deepEqual(f.read('SiteSettingsV1.json'), { siteLanguage: 'ru' });
});

test('рабочий сервис читает перенесённые параметры и соблюдает инкогнито и запрет вебхука', async t => {
    const f = fixture(t);
    f.write({
        myMusic: { mode: 'order', pick: { 77: ['playlist:5', 'likes'] } },
        discordLine1: '{artist}', discordIncognito: true, discordRichPresence: true,
        webhookEnabled: true, webhookUrl: 'https://fixture.invalid/token', backupAutoEnabled: true, autoUpdateEnabled: true,
    });
    f.stage([88]);
    const { createServices } = require('../worker/services.cjs');
    let externalCalls = 0;
    t.mock.method(globalThis, 'fetch', () => { externalCalls++; throw new Error('Внешняя отправка в тесте'); });
    const app = createServices({
        directory: f.storage, legacyDirectory, qa: false,
        integrationOptions: {
            fetcher: () => { externalCalls++; throw new Error('Внешняя отправка в тесте'); },
            presenceFactory: () => { externalCalls++; throw new Error('Внешнее подключение в тесте'); },
        },
    });
    try {
        let id = 0;
        const request = async (user, channel, args = []) => {
            const reply = await app.dispatch({ id: ++id, user, channel, args, trusted: true });
            assert.equal(reply.ok, true);
            return reply.value;
        };
        assert.deepEqual(await request(77, 'soundcloud:wave-library:load'), { mode: 'order', pick: { 77: ['playlist:5', 'likes'] } });
        assert.deepEqual(await request(88, 'soundcloud:wave-library:load'), { mode: 'order', pick: {} });
        const prefs = await request(0, 'desktop:get');
        assert.equal(prefs.discordLine1, '{artist}');
        assert.equal(prefs.discordIncognito, true);
        assert.equal(prefs.discordRichPresence, true);
        assert.equal(prefs.hasWebhookUrl, false);
        assert.equal(prefs.webhookEnabled, false);
        assert.equal(prefs.backupAutoEnabled, false);
        assert.equal((await request(0, 'desktop:updates', ['get'])).enabled, true);
        assert.equal(externalCalls, 0);
    } finally {
        await app.close();
    }
});
