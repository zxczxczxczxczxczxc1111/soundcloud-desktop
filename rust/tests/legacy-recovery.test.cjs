'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { dirname, join, resolve } = require('node:path');
const test = require('node:test');
const { activeAccount, importProfile, recoverLegacyImport } = require('../worker/activate.cjs');

const scratch = fs.realpathSync.native(tmpdir());
const modulePath = resolve(__dirname, '../worker/activate.cjs');
const name = 'SoundCloud 0.16.2';
const marker = 'LegacyImportPendingV1.json';
const platform = { minimize_to_tray: true, navigation_controls_enabled: false, ad_blocker: true };

function restore(storage) {
    const fs = require('node:fs');
    const { join } = require('node:path');
    const receipt = { schema: 1, files: 1, plays: 4, settings: 2 };
    fs.writeFileSync(join(storage, 'FromElectronV1.json'), JSON.stringify(receipt));
    fs.writeFileSync(join(storage, 'SiteSettingsV1.json'), '{"siteLanguage":"en"}');
    fs.mkdirSync(join(storage, 'wave'));
    fs.writeFileSync(join(storage, 'wave', 'journal-77.json'), '[101,102]');
    return { ...receipt, platform, ok: true };
}

function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(scratch, 'volna-legacy-recovery-')));
    t.after(() => {
        assert.equal(dirname(fs.realpathSync.native(root)), scratch);
        fs.rmSync(root, { recursive: true, force: true });
    });
    const home = join(root, 'Accounts');
    const registry = join(root, 'PlatformV1.json');
    const intent = join(root, marker);
    const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
    const failRestore = () => assert.fail('Изменённый или уже скопированный профиль нельзя переносить повторно');
    const run = (withRestore = restore) => importProfile({ root, name, restore: withRestore, legacy: true });
    return { root, home, intent, registry, read, run, finish: () => recoverLegacyImport({ root, name }), failRestore };
}

function stopChild(f, phase, recover = false) {
    const program = `
const fs = require('node:fs');
const path = require('node:path');
const [file, root, phase, name, settings, recover] = process.argv.slice(1);
const platform = JSON.parse(settings);
const restore = (${restore});
const move = fs.renameSync;
const link = fs.linkSync;
function stop() {
    fs.writeSync(1, 'stopped:' + phase);
    process.kill(process.pid, 'SIGKILL');
}
fs.renameSync = (from, to) => {
    if (path.basename(from) === 'Account' && phase === 'before-target') stop();
    if (path.basename(from) === 'StorageV1' && path.basename(to) === 'StorageV1') {
        if (phase === 'before-move') stop();
        const value = move(from, to);
        if (phase === 'after-move') stop();
        return value;
    }
    return move(from, to);
};
fs.linkSync = (from, to) => {
    if (path.basename(to) === 'LegacyImportPendingV1.json' && phase === 'before-intent') stop();
    const value = link(from, to);
    if (path.basename(to) === 'PlatformV1.json' && phase === 'after-publish') stop();
    return value;
};
const activate = require(file);
if (recover === 'true') fs.writeSync(1, JSON.stringify(activate.recoverLegacyImport({ root, name })));
else activate.importProfile({ root, name, restore, legacy: true }).then(value => fs.writeSync(1, JSON.stringify(value)));
`;
    const child = spawnSync(process.execPath, ['-e', program, modulePath, f.root, phase, name, JSON.stringify(platform), String(recover)],
        { windowsHide: true, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.error, undefined);
    assert.equal(child.stdout, 'stopped:' + phase, child.stderr);
    assert.notEqual(child.status, 0);
    if (phase === 'before-intent') return null;
    const record = f.read(f.intent);
    const target = join(f.home, record.id);
    return { record, target, storage: join(target, 'StorageV1'), journal: join(target, 'StorageV1', 'wave', 'journal-77.json') };
}

for (const phase of ['before-target', 'before-move', 'after-move', 'after-publish']) {
    test('после остановки завершает регистрацию той же копии: ' + phase, async t => {
        const f = fixture(t);
        const { target, record, journal } = stopChild(f, phase);
        assert.equal(fs.existsSync(journal), phase === 'after-move' || phase === 'after-publish');
        assert.equal(fs.existsSync(f.registry), phase === 'after-publish');
        assert.equal(record.original, null);
        assert.deepEqual(record.settings, platform);
        assert.equal(Object.keys(record).includes('proxy'), false);
        if (phase === 'after-publish') {
            assert.equal(fs.statSync(f.registry).nlink, 2);
            assert.equal(activeAccount(f.root), null);
        }
        const result = phase === 'after-move' ? await f.run(f.failRestore) : f.finish();
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.id, record.id);
        assert.equal(result.existing, phase === 'after-publish');
        assert.equal(result.active, true);
        assert.equal(fs.statSync(f.registry).nlink, 1);
        assert.equal(activeAccount(f.root), record.id);
        assert.equal(f.read(f.registry).active, record.id);
        const account = f.read(f.registry).accounts.find(entry => entry.id === record.id);
        assert.deepEqual({ ...account.settings, proxy: undefined }, { ...platform, proxy: undefined });
        assert.equal(account.settings.proxy.enabled, false);
        assert.deepEqual(f.read(journal), [101, 102]);
        assert.deepEqual(fs.readdirSync(f.home), [record.id]);
        assert.deepEqual(fs.readdirSync(target), ['StorageV1']);
        assert(!fs.existsSync(f.intent));
        assert.equal(f.finish(), null);
        assert.equal((await f.run(f.failRestore)).existing, true);
    });
}

test('восстановление без прежнего temp переживает повторную остановку после публикации', t => {
    const f = fixture(t);
    const { record } = stopChild(f, 'after-move');
    fs.unlinkSync(join(f.root, record.configTemp));
    const resumed = stopChild(f, 'after-publish', true);
    assert.notEqual(resumed.record.configTemp, record.configTemp);
    assert.equal(resumed.record.published, record.published);
    assert.equal(fs.statSync(f.registry).nlink, 2);
    assert.equal(activeAccount(f.root), null);
    assert.equal(f.finish().ok, true);
    assert.equal(fs.statSync(f.registry).nlink, 1);
    assert.equal(activeAccount(f.root), record.id);
    assert.equal(fs.existsSync(join(f.root, resumed.record.configTemp)), false);
});

test('копия с теми же байтами не заменяет подтверждённую вторую ссылку из журнала', t => {
    const f = fixture(t);
    const { record } = stopChild(f, 'after-publish');
    const expected = join(f.root, record.configTemp);
    const actual = join(f.root, 'unrelated-platform.tmp');
    fs.renameSync(expected, actual);
    fs.copyFileSync(actual, expected);

    assert.deepEqual(f.finish(), { ok: false, reason: 'platform-config' });
    assert.equal(fs.existsSync(f.intent), true);
    assert.equal(fs.existsSync(actual), true);
    assert.equal(fs.existsSync(expected), true);
    assert.equal(fs.statSync(f.registry).nlink, 2);
});

test('остановка до записи намерения не занимает слот и оставляет временные файлы в покое', async t => {
    const f = fixture(t);
    stopChild(f, 'before-intent');
    assert(!fs.existsSync(f.intent));
    const [stage] = fs.readdirSync(f.home);
    assert.match(stage, /^\.pending-import-/);
    assert.deepEqual(f.read(join(f.home, stage, 'StorageV1', 'wave', 'journal-77.json')), [101, 102]);
    assert.equal((await f.run()).id, 'account-01');
    assert.deepEqual(fs.readdirSync(f.home).sort(), [stage, 'account-01'].sort());
});

test('после записи намерения не заменяет папку, которую кто-то успел занять', t => {
    const f = fixture(t);
    const { target } = stopChild(f, 'before-target');
    fs.mkdirSync(target);
    fs.writeFileSync(join(target, 'keep.txt'), 'outside');
    assert.deepEqual(f.finish(), { ok: false, reason: 'legacy-copy-changed' });
    assert(!fs.existsSync(f.registry));
    assert.equal(fs.readFileSync(join(target, 'keep.txt'), 'utf8'), 'outside');
});

test('Windows не заменяет даже пустой каталог, появившийся в момент перестановки',
    { skip: process.platform !== 'win32' }, async t => {
        const f = fixture(t);
        const target = join(f.home, 'account-01');
        const move = fs.renameSync;
        let foreign;
        t.mock.method(fs, 'renameSync', function (from, to) {
            if (to === target) {
                fs.mkdirSync(target);
                foreign = fs.lstatSync(target, { bigint: true }).ino;
            }
            return move.call(this, from, to);
        });
        assert.deepEqual(await f.run(), { ok: false, reason: 'platform-save' });
        assert.equal(fs.lstatSync(target, { bigint: true }).ino, foreign);
        assert(!fs.existsSync(f.registry));
        assert(!fs.existsSync(f.intent));
    });

test('после изменения скопированных байтов не регистрирует профиль и не запускает повторный перенос', async t => {
    const f = fixture(t);
    const { journal } = stopChild(f, 'after-move');
    const before = fs.statSync(journal);
    fs.writeFileSync(journal, '[201,202]');
    fs.utimesSync(journal, before.atime, before.mtime);
    assert.deepEqual(await f.run(f.failRestore), { ok: false, reason: 'legacy-copy-changed' });
    assert(!fs.existsSync(f.registry));
    assert.deepEqual(f.read(journal), [201, 202]);
    assert(fs.existsSync(f.intent));
});

test('после подмены каталога не подключает его даже с настоящей квитанцией и данными', t => {
    const f = fixture(t);
    const { target, storage } = stopChild(f, 'after-move');
    const original = join(f.home, 'displaced');
    fs.renameSync(target, original);
    fs.mkdirSync(target);
    fs.cpSync(join(original, 'StorageV1'), storage, { recursive: true });
    assert.deepEqual(f.finish(), { ok: false, reason: 'legacy-copy-changed' });
    assert(!fs.existsSync(f.registry));
    assert(fs.existsSync(join(original, 'StorageV1', 'FromElectronV1.json')));
    assert(fs.existsSync(join(storage, 'FromElectronV1.json')));
});

test('при появлении нового реестра оставляет его и оба каталога в покое', async t => {
    const f = fixture(t);
    const interrupted = stopChild(f, 'after-move');
    const normal = await importProfile({ root: f.root, name: 'Профиль из копии', restore });
    assert.equal(normal.ok, true);
    assert.notEqual(normal.id, interrupted.record.id);
    const bytes = fs.readFileSync(f.registry);
    assert.equal(f.read(f.registry).active, 'default');
    assert.deepEqual(f.finish(), { ok: false, reason: 'platform-config-changed' });
    assert.deepEqual(fs.readFileSync(f.registry), bytes);
    assert.deepEqual(f.read(interrupted.journal), [101, 102]);
});

test('завершает перенос со старым реестром, оставляя настройки действующего профиля', async t => {
    const f = fixture(t);
    const normal = await importProfile({ root: f.root, name: 'Текущий профиль', restore(storage) {
        fs.writeFileSync(join(storage, 'own.txt'), 'Keep working profile');
        return { ok: true };
    } });
    const existing = f.read(f.registry);
    existing.active = normal.id;
    const proxy = existing.accounts.find(account => account.id === normal.id).settings.proxy;
    Object.assign(proxy, { enabled: true, host: 'proxy.fixture.invalid', port: '8080',
        username: 'fixture', encrypted: Buffer.from('mock-ciphertext').toString('base64') });
    const before = Buffer.from(JSON.stringify(existing));
    fs.writeFileSync(f.registry, before);
    const { record } = stopChild(f, 'after-move');
    assert.equal(record.original, createHash('sha256').update(before).digest('hex'));
    assert.equal(record.activate, false);
    assert(!fs.readFileSync(f.intent, 'utf8').includes('proxy'));
    const recovered = f.finish();
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.active, false);
    const current = f.read(f.registry);
    assert.equal(current.active, normal.id);
    assert.deepEqual(current.accounts.find(account => account.id === normal.id).settings.proxy, proxy);
    assert.equal(current.accounts.find(account => account.id === recovered.id).settings.proxy.enabled, false);
});

test('новая библиотека по умолчанию блокирует автоматическую активацию незавершённого импорта', t => {
    const f = fixture(t);
    stopChild(f, 'after-move');
    const newStorage = join(f.root, 'StorageV1');
    fs.mkdirSync(newStorage);
    fs.writeFileSync(join(newStorage, 'keep.txt'), 'new owner data');
    assert.deepEqual(f.finish(), { ok: false, reason: 'platform-config-changed' });
    assert(!fs.existsSync(f.registry));
    assert.equal(fs.readFileSync(join(newStorage, 'keep.txt'), 'utf8'), 'new owner data');
});

test('обычная ошибка перестановки освобождает намерение и допускает повтор', async t => {
    const f = fixture(t);
    const original = fs.renameSync;
    const mocked = t.mock.method(fs, 'renameSync', function (from, to) {
        if (from.includes('.pending-import-') && to.endsWith('StorageV1')) throw new Error('Временный отказ');
        return original.call(this, from, to);
    });
    assert.deepEqual(await f.run(), { ok: false, reason: 'platform-save' });
    assert(!fs.existsSync(f.intent));
    assert(!fs.existsSync(f.registry));
    assert.deepEqual(fs.readdirSync(f.home), []);
    mocked.mock.restore();
    assert.equal((await f.run()).id, 'account-01');
});

test('повреждённое намерение не даёт начать вторую копию', async t => {
    const f = fixture(t);
    const { record } = stopChild(f, 'after-move');
    fs.writeFileSync(f.intent, JSON.stringify({ ...record, stage: '../redirect' }));
    assert.deepEqual(await f.run(f.failRestore), { ok: false, reason: 'invalid-legacy-intent' });
    assert(!fs.existsSync(f.registry));
});

test('неполная квитанция ранее зарегистрированного импорта отклоняется', async t => {
    const f = fixture(t);
    const result = await f.run();
    assert.equal(result.ok, true);
    fs.writeFileSync(join(f.home, result.id, 'StorageV1', 'FromElectronV1.json'), '{ "schema": 1 }');
    assert.deepEqual(await f.run(f.failRestore), { ok: false, reason: 'invalid-receipt' });
});
