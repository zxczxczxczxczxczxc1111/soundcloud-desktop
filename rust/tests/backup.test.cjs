'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');
const { gzipSync, gunzipSync } = require('node:zlib');
const test = require('node:test');
const { createBackup } = require('../worker/backup.cjs');
const { importProfile } = require('../worker/activate.cjs');
const { services } = require('../tools/package.cjs');

const scratch = fs.realpathSync(tmpdir());
const legacyDirectory = resolve(__dirname, '../../tsc');
const sourceFile = (...parts) => join(legacyDirectory, 'services', ...parts);
const { LibraryService } = require(sourceFile('libraryService.js'));
const { WaveJournal } = require(sourceFile('waveJournal.js'));
const { WaveSignals } = require(sourceFile('waveSignals.js'));
const { WaveExclusions } = require(sourceFile('waveExclusions.js'));
const { readBackup } = require(sourceFile('backup.js'));
const user = 77201;
const privateTitle = 'Тестовое личное название';
const privateSetting = 'fixture-proxy-account';
const track = { id: 501, title: privateTitle, kind: 'track', duration: 200000,
    user_id: 713, user: { id: 713, username: 'Тестовый артист' } };
const music = { mode: 'smart', pick: { [user]: ['likes', 'playlist:7'] } };

function platformAccount(id, name, enabled = true) {
    return { id, name, enabled, settings: {
        proxy: { enabled: false, host: '', port: '', username: '', encrypted: '' },
        minimize_to_tray: false, navigation_controls_enabled: true, ad_blocker: true,
    } };
}

function fixture(t) {
    const localAppData = fs.mkdtempSync(join(scratch, 'backup-test-'));
    t.after(() => {
        assert.match(relative(scratch, fs.realpathSync(localAppData)), /^backup-test-[a-z0-9]+$/i);
        fs.rmSync(localAppData, { recursive: true, force: true });
    });
    const root = join(localAppData, 'VolnaPreview', 'StorageV1');
    const wave = join(root, 'wave');
    fs.mkdirSync(wave, { recursive: true });
    return { localAppData, root, wave, tool: createBackup({ localAppData, legacyDirectory }) };
}

async function libraryAt(wave, work) {
    const library = new LibraryService(wave, () => undefined, sourceFile('libraryWorker.js'));
    try {
        return await work(library);
    } finally {
        await library.close();
    }
}

async function seed(wave) {
    const signals = new WaveSignals(wave);
    signals.add(user, [{
        at: Date.now() - 300000, id: track.id, artist: track.user_id, title: privateTitle, artistName: track.user.username,
        dur: 200000, pos: 195000, heard: 190000, end: 'done', source: 'wave:similar',
        why: 'similar', liked: true, likedNow: true, disliked: false, hiddenArtist: false,
        genre: 'techno', tags: 'dark', v: 4, endedBy: 'auto', origin: 'similar',
    }]);
    signals.flush();
    const journal = new WaveJournal(wave);
    journal.add(user, [track.id, 502]);
    journal.flush();
    assert.equal(new WaveExclusions(wave).set(user, 'track', { id: 502, title: privateTitle }, true), true);
    await libraryAt(wave, async (library) => {
        await library.request('saveMix', user, privateTitle, [track]);
        await library.request('setRemoved', user, 'artist', track.user_id, true);
        await library.request('recordUploads', user, [track, { ...track, id: 502 }]);
        assert.equal(await library.request('setRecordingLink', user, 'sc:track:501', 'sc:track:502', true), true);
    });
}

function digests(folder) {
    return Object.fromEntries(fs.readdirSync(folder).sort().map((name) =>
        [name, createHash('sha256').update(fs.readFileSync(join(folder, name))).digest('hex')]));
}

test('сохраняет музыкальные данные через копию файлов и проверяет результат оригинальным парсером', async (t) => {
    const { tool, root, wave, localAppData } = fixture(t);
    await seed(wave);
    fs.writeFileSync(join(wave, 'my-music-' + user + '.json'), JSON.stringify(music));
    fs.writeFileSync(join(wave, 'cookie-bait.json'), 'данные вне музыкального формата');
    const browser = join(localAppData, 'VolnaPreview', 'WebView2');
    fs.mkdirSync(browser);
    fs.writeFileSync(join(browser, 'Cookies'), 'данные браузера в тесте');
    const before = digests(wave);
    const saved = await tool.run('save');
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.musicPreferences, 'included');
    assert.deepEqual(digests(wave), before);
    assert.deepEqual(fs.readdirSync(join(root, dirname(saved.path))), ['music.scbackup']);
    const parsed = readBackup(join(root, saved.path));
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.backup.settings, { myMusic: music });
    const parts = parsed.backup.manifest.parts.map((part) => part.name);
    assert.equal(parts.filter((name) => /^signals-\d{4}-\d{2}$/.test(name)).length, 1);
    assert.deepEqual(parts.filter((name) => !name.startsWith('signals-')).sort(),
        ['exclusions', 'journal', 'mixes', 'recommend', 'settings', 'taste-overrides']);
    const summary = await tool.run('inspect', join(root, saved.path));
    assert.equal(summary.ok, true);
    assert.match(summary.hash, /^[a-f0-9]{64}$/);
    assert.equal(summary.accounts, 1);
    assert.equal(summary.plays, 1);
    assert.equal(summary.links, 1);
    assert.equal(summary.tasteRemoved, 1);
    assert.equal(JSON.stringify(summary).includes(privateTitle), false);
    assert.equal('path' in summary, false);
    const again = await tool.run('save');
    assert.equal(again.ok, true);
    assert.notEqual(again.path, saved.path);
});

test('оригинальная копия 0.16.2 восстанавливается отдельно, чужие настройки не переносятся', async (t) => {
    const { tool, wave, root, localAppData } = fixture(t);
    const old = join(localAppData, 'old-format-fixture');
    fs.mkdirSync(old);
    await seed(old);
    const archive = join(localAppData, 'legacy.scbackup');
    const made = await libraryAt(old, (library) => library.request('backupSave', archive, {
        myMusic: music, proxyUsername: privateSetting, proxyPassword: 'fixture-not-a-secret',
    }, { version: '0.16.2', build: 'electron' }, 0));
    assert.equal(made.ok, true);
    assert.equal(readBackup(archive).backup.settings.proxyUsername, privateSetting);
    fs.writeFileSync(join(wave, 'journal-' + user + '.json'), '[999]');
    const oldWave = digests(wave);
    const summary = await tool.run('inspect', archive);
    assert.equal(summary.ok, true);
    assert.equal(summary.mixes, 1);
    assert.equal(summary.journal, 2);
    assert.equal(JSON.stringify(summary).includes(privateSetting), false);
    assert.deepEqual(await tool.run('restore', archive, summary.hash, false), { ok: false, reason: 'confirmation-required' });
    assert.equal(fs.existsSync(join(root, 'Restored')), false);
    assert.deepEqual(await tool.run('restore', archive, 'a'.repeat(64), true), { ok: false, reason: 'changed' });
    assert.deepEqual(fs.readdirSync(join(root, 'Restored')), []);

    const restored = await tool.run('restore', archive, summary.hash.toUpperCase(), true);
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(restored.plays, 1);
    assert.equal(restored.mixes, 1);
    assert.equal(restored.musicProfiles, 1);
    const staged = join(root, restored.path);
    assert.deepEqual(digests(wave), oldWave);
    assert.equal(fs.existsSync(join(staged, 'restore-guard')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(join(staged, 'my-music-' + user + '.json'), 'utf8')), music);
    assert.deepEqual(new WaveJournal(staged).load(user), [501, 502]);
    assert.deepEqual(new WaveExclusions(staged).load(user).tracks.map((entry) => entry.id), [502]);
    await libraryAt(staged, async (library) => {
        assert.equal((await library.request('listMixes', user))[0].title, privateTitle);
        assert.equal((await library.request('recordingLinks', user)).length, 1);
        assert.equal((await library.request('overview', user, null, Date.now())).counted, 1);
        assert.equal((await library.request('view', user)).removed.artists[0].id, track.user_id);
    });
    for (const name of fs.readdirSync(staged)) {
        assert.equal(fs.readFileSync(join(staged, name)).includes(Buffer.from(privateSetting)), false);
    }
});

test('архив с изменённой частью или новой версией отклоняется без записи в рабочий профиль', async (t) => {
    const { localAppData, root, wave, tool } = fixture(t);
    await seed(wave);
    const saved = await tool.run('save');
    assert.equal(saved.ok, true);
    const archive = join(root, saved.path);
    const checked = await tool.run('inspect', archive);
    assert.equal(checked.ok, true);
    const data = gunzipSync(fs.readFileSync(archive));
    const damaged = join(localAppData, 'damaged.scbackup');
    data[data.length - 1] ^= 1;
    fs.writeFileSync(damaged, gzipSync(data));
    assert.deepEqual(await tool.run('inspect', damaged), { ok: false, reason: 'damaged' });
    assert.deepEqual(await tool.run('restore', damaged, checked.hash, true), { ok: false, reason: 'damaged' });
    const newer = join(localAppData, 'newer.scbackup');
    fs.writeFileSync(newer, gzipSync(Buffer.from('SCBACKUP 999\n')));
    assert.deepEqual(await tool.run('inspect', newer), { ok: false, reason: 'newer-format' });
    assert.deepEqual(await tool.run('inspect', '..\\untrusted.scbackup'), { ok: false, reason: 'invalid-archive-path' });
    assert.deepEqual(fs.readdirSync(join(root, 'Restored')), []);
});

test('перенаправленный путь к хранилищу или архиву отклоняется', async (t) => {
    const { localAppData, wave, tool } = fixture(t);
    await seed(wave);
    const saved = await tool.run('save');
    assert.equal(saved.ok, true);
    const store = dirname(wave);
    const archive = join(store, saved.path);
    const alias = join(localAppData, 'archive-redirect');
    fs.symlinkSync(dirname(archive), alias, 'junction');
    assert.deepEqual(await tool.run('inspect', join(alias, 'music.scbackup')), { ok: false, reason: 'no-access' });

    fs.renameSync(wave, join(store, 'wave-original'));
    fs.symlinkSync(join(store, 'wave-original'), wave, 'junction');
    assert.deepEqual(await tool.run('save'), { ok: false, reason: 'no-access' });
    assert.equal(fs.readdirSync(join(store, 'Backups')).length, 1);
});

test('офлайн Save и Restore используют активный профиль и отказываются при испорченном реестре', async (t) => {
    const { tool, root, wave } = fixture(t);
    const profile = dirname(root);
    const config = join(profile, 'PlatformV1.json');
    const active = join(profile, 'Accounts', 'account-07', 'StorageV1');
    const activeWave = join(active, 'wave');
    fs.mkdirSync(activeWave, { recursive: true });
    fs.writeFileSync(join(wave, 'journal-' + user + '.json'), '[999]');
    await seed(activeWave);
    const existing = { schema: 1, active: 'account-07',
        accounts: [platformAccount('default', 'Основной'), platformAccount('account-07', 'Активный')] };
    const validConfig = JSON.stringify(existing);
    fs.writeFileSync(config, validConfig);
    const original = digests(wave);
    const activeData = digests(activeWave);

    const saved = await tool.run('save');
    assert.equal(saved.ok, true, JSON.stringify(saved));
    const archive = join(active, saved.path);
    const checked = await tool.run('inspect', archive);
    assert.equal(checked.plays, 1);
    assert.deepEqual(readBackup(archive).backup.accounts[0].journal, [501, 502]);
    const restored = await tool.run('restore', archive, checked.hash, true);
    assert.equal(restored.ok, true);
    assert.deepEqual(new WaveJournal(join(active, restored.path)).load(user), [501, 502]);
    assert.deepEqual(digests(activeWave), activeData);
    assert.deepEqual(digests(wave), original);
    assert.equal(fs.readFileSync(config, 'utf8'), validConfig);
    assert.equal(fs.existsSync(join(root, 'Backups')), false);
    assert.equal(fs.existsSync(join(root, 'Restored')), false);

    const badConfig = JSON.stringify({ ...existing, active: 'account-08' });
    fs.writeFileSync(config, badConfig);
    assert.deepEqual(await tool.run('save'), { ok: false, reason: 'platform-config' });
    assert.deepEqual(await tool.run('restore', archive, checked.hash, true), { ok: false, reason: 'platform-config' });
    assert.equal(fs.readFileSync(config, 'utf8'), badConfig);
    assert.equal(fs.readdirSync(join(active, 'Backups')).length, 1);
    assert.equal(fs.readdirSync(join(active, 'Restored')).length, 1);
});

test('Import открывает архив в новом профиле и не меняет ни active, ни занятые папки', async (t) => {
    const { tool, root, wave } = fixture(t);
    await seed(wave);
    const saved = await tool.run('save');
    const archive = join(root, saved.path);
    const { hash } = await tool.run('inspect', archive);
    const profile = dirname(root);
    const accounts = join(profile, 'Accounts');
    fs.mkdirSync(accounts);
    const old = [
        platformAccount('default', 'Основной'),
        platformAccount('account-02', 'Выбранный'),
        platformAccount('account-03', 'Выключенный', false),
    ];
    old[1].settings.proxy = { enabled: true, host: 'proxy.example.test', port: '8042',
        username: 'test-proxy-name', encrypted: Buffer.from('mock-ciphertext').toString('base64') };
    const existing = { schema: 1, active: 'account-02', accounts: old };
    const config = join(profile, 'PlatformV1.json');
    fs.writeFileSync(config, JSON.stringify(existing));
    const orphan = join(accounts, 'account-01');
    fs.mkdirSync(orphan);
    fs.writeFileSync(join(orphan, 'untouched'), 'Ранее созданный файл');
    fs.writeFileSync(join(accounts, 'account-04'), 'Занятое имя');
    const mainBefore = digests(wave);
    const configBefore = fs.readFileSync(config);

    assert.deepEqual(await tool.run('import', archive, hash, false, 'Новый профиль'),
        { ok: false, reason: 'confirmation-required' });
    assert.deepEqual(await tool.run('import', archive, 'f'.repeat(64), true, 'Новый профиль'),
        { ok: false, reason: 'changed' });
    assert.deepEqual(await tool.run('import', archive, hash, true, 'профиль\u0000'),
        { ok: false, reason: 'invalid-profile-name' });
    assert.deepEqual(fs.readFileSync(config), configBefore);

    const imported = await tool.run('import', archive, hash, true, 'Архив "2026"');
    assert.equal(imported.ok, true, JSON.stringify(imported));
    assert.equal(imported.id, 'account-05');
    const importedAccount = platformAccount('account-05', 'Архив "2026"');
    assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { ...existing, accounts: [...old, importedAccount] });
    assert.deepEqual(digests(wave), mainBefore);
    assert.equal(fs.readFileSync(join(orphan, 'untouched'), 'utf8'), 'Ранее созданный файл');
    assert.equal(fs.readFileSync(join(accounts, 'account-04'), 'utf8'), 'Занятое имя');
    assert.deepEqual(fs.readdirSync(join(accounts, imported.id)), ['StorageV1']);
    const importedWave = join(profile, imported.path);
    assert.deepEqual(new WaveJournal(importedWave).load(user), [501, 502]);
    await libraryAt(importedWave, async (library) => {
        assert.equal((await library.request('listMixes', user))[0].title, privateTitle);
        assert.equal((await library.request('overview', user, null, Date.now())).counted, 1);
    });
});

test('Import отказывается от регистра с дублированным полем и не создаёт профиль', async (t) => {
    const { tool, root, wave } = fixture(t);
    await seed(wave);
    const saved = await tool.run('save');
    const archive = join(root, saved.path);
    const { hash } = await tool.run('inspect', archive);
    const profile = dirname(root);
    const config = join(profile, 'PlatformV1.json');
    const invalid = '{"schema":2,"schema":1,"active":"default","accounts":'
        + JSON.stringify([platformAccount('default', 'Основной')]) + '}';
    fs.writeFileSync(config, invalid);

    assert.deepEqual(await tool.run('import', archive, hash, true, 'Копия'), { ok: false, reason: 'platform-config' });
    assert.equal(fs.readFileSync(config, 'utf8'), invalid);
    assert.equal(fs.existsSync(join(profile, 'Accounts')), false);
});

test('отказ при коммите возвращает новую папку, а появившийся чужой файл сохраняется', async (t) => {
    const { tool, root, wave } = fixture(t);
    await seed(wave);
    const saved = await tool.run('save');
    const archive = join(root, saved.path);
    const { hash } = await tool.run('inspect', archive);
    const profile = dirname(root);
    const config = join(profile, 'PlatformV1.json');
    const old = JSON.stringify({ schema: 1, active: 'default', accounts: [platformAccount('default', 'Основной')] });
    fs.writeFileSync(config, old);
    const accounts = join(profile, 'Accounts');
    const target = join(accounts, 'account-01');
    const rename = fs.renameSync;
    let foreign = false;
    fs.renameSync = (source, destination) => {
        if (destination !== config) return rename(source, destination);
        if (foreign) fs.writeFileSync(join(target, 'untouched'), 'Чужой файл');
        throw Object.assign(new Error('Искусственный отказ записи'), { code: 'EACCES' });
    };
    try {
        assert.deepEqual(await tool.run('import', archive, hash, true, 'Копия'), { ok: false, reason: 'platform-save' });
        assert.deepEqual(fs.readdirSync(accounts), []);
        assert.equal(fs.readFileSync(config, 'utf8'), old);

        foreign = true;
        assert.deepEqual(await tool.run('import', archive, hash, true, 'Копия'), { ok: false, reason: 'rollback-needed' });
        assert.deepEqual(fs.readdirSync(target), ['untouched']);
        assert.equal(fs.readFileSync(join(target, 'untouched'), 'utf8'), 'Чужой файл');
        assert.equal(fs.readFileSync(config, 'utf8'), old);
    } finally {
        fs.renameSync = rename;
    }
});

test('Import замечает редактирование реестра или занятую папку между восстановлением и записью', async (t) => {
    const { root } = fixture(t);
    const profile = dirname(root);
    const config = join(profile, 'PlatformV1.json');
    const initial = JSON.stringify({ schema: 1, active: 'default', accounts: [platformAccount('default', 'Основной')] });
    const newer = JSON.stringify({ schema: 1, active: 'default', accounts: [platformAccount('default', 'Переименованный')] });
    fs.writeFileSync(config, initial);
    const accounts = join(profile, 'Accounts');
    const rename = await importProfile({ root: profile, name: 'Копия', restore(storage) {
        fs.mkdirSync(join(storage, 'wave'));
        fs.writeFileSync(config, newer);
        return { ok: true };
    } });
    assert.deepEqual(rename, { ok: false, reason: 'platform-config-changed' });
    assert.equal(fs.readFileSync(config, 'utf8'), newer);
    assert.deepEqual(fs.readdirSync(accounts), []);

    const occupied = await importProfile({ root: profile, name: 'Копия', restore(storage) {
        fs.mkdirSync(join(storage, 'wave'));
        fs.writeFileSync(join(accounts, 'account-01'), 'Занято извне', { flag: 'wx' });
        return { ok: true };
    } });
    assert.deepEqual(occupied, { ok: false, reason: 'profile-occupied' });
    assert.equal(fs.readFileSync(join(accounts, 'account-01'), 'utf8'), 'Занято извне');
    assert.equal(fs.readFileSync(config, 'utf8'), newer);
});

test('комплектный PowerShell берёт mutex до чтения, видит незанятый mutex клиента как занятый профиль', { timeout: 20000 }, async (t) => {
    const { localAppData, root, wave } = fixture(t);
    const pack = join(localAppData, 'pack');
    const worker = join(pack, 'worker');
    fs.mkdirSync(worker, { recursive: true });
    for (const name of ['backup.cjs', 'activate.cjs', 'library.cjs', 'quiet.cjs']) {
        fs.copyFileSync(resolve(__dirname, '../worker', name), join(worker, name));
    }
    services(legacyDirectory, join(worker, 'legacy'));
    const script = join(pack, 'Backup.ps1');
    // У синтетического теста свой mutex, чтобы не ждать закрытия рабочей программы.
    const source = fs.readFileSync(resolve(__dirname, '../tools/Backup.ps1'), 'utf8');
    const productionMutex = 'Local\\VolnaPreview.WebView2.v1';
    const testMutex = 'Local\\VolnaBackupTest.' + randomUUID();
    assert.equal(source.split(productionMutex).length, 2);
    fs.writeFileSync(script, source.replace(productionMutex, testMutex), 'utf8');
    await seed(wave);

    const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
    const env = { ...process.env, LOCALAPPDATA: localAppData, VOLNA_TEST_SCRIPT: script, VOLNA_TEST_MUTEX: testMutex };
    const busy = spawnSync(ps, [...args, '-Command', [
        '$created = $false',
        '$handle = [Threading.Mutex]::new($false, $env:VOLNA_TEST_MUTEX, [ref]$created)',
        'try { & $env:VOLNA_TEST_SCRIPT -Action Save; exit $LASTEXITCODE } finally { $handle.Dispose() }',
    ].join('; ')], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(busy.status, 1);
    assert.equal(fs.existsSync(join(root, 'Backups')), false);

    const launch = (environment, ...options) => spawnSync(ps, [...args, '-File', script, ...options], {
        env: environment, encoding: 'utf8', windowsHide: true,
    });
    const saved = launch(env, '-Action', 'Save');
    assert.equal(saved.status, 0, saved.stderr + saved.stdout);
    const archive = join(root, JSON.parse(saved.stdout).path);
    const inspect = launch(env, '-Action', 'Inspect', '-Archive', archive);
    assert.equal(inspect.status, 0, inspect.stderr + inspect.stdout);
    const summary = JSON.parse(inspect.stdout);
    assert.equal(summary.ok, true);
    const unconfirmed = launch(env, '-Action', 'Restore', '-Archive', archive, '-Hash', summary.hash);
    assert.equal(unconfirmed.status, 1);
    assert.equal(fs.existsSync(join(root, 'Restored')), false);
    const restored = launch(env, '-Action', 'Restore', '-Archive', archive, '-Hash', summary.hash, '-ConfirmRestore');
    assert.equal(restored.status, 0, restored.stderr + restored.stdout);
    assert.equal(JSON.parse(restored.stdout).plays, 1);

    const runtime = join(pack, 'runtime');
    fs.mkdirSync(runtime);
    fs.copyFileSync(process.execPath, join(runtime, 'node.exe'));
    const noSystemNode = Object.fromEntries(Object.entries(env).filter(([key]) => key.toLowerCase() !== 'path'));
    noSystemNode.Path = dirname(ps);
    const fromBundle = launch(noSystemNode, '-Action', 'Inspect', '-Archive', archive);
    assert.equal(fromBundle.status, 0, fromBundle.stderr + fromBundle.stdout);
    assert.deepEqual(JSON.parse(fromBundle.stdout), summary);

    const imported = launch(noSystemNode, '-Action', 'Import', '-Archive', archive, '-Hash', summary.hash,
        '-ConfirmRestore', '-Name', 'Архив 2026');
    assert.equal(imported.status, 0, imported.stderr + imported.stdout);
    const result = JSON.parse(imported.stdout);
    const profile = dirname(root);
    const registry = JSON.parse(fs.readFileSync(join(profile, 'PlatformV1.json'), 'utf8'));
    assert.equal(registry.active, 'default');
    assert.equal(registry.accounts.find((account) => account.id === result.id).name, 'Архив 2026');
    assert.ok(fs.existsSync(join(profile, result.path)));
});
