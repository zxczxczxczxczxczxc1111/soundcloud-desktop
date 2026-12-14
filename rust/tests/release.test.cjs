'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const { basename, join } = require('node:path');
const test = require('node:test');
const { installedChannel, signedBytes, downloadUpdate, pendingUpdate, clearUpdate, recentlyAttempted } = require('../worker/release.cjs');
const { applyUpdate } = require('../worker/apply-update.cjs');

const scratch = fs.realpathSync.native(tmpdir());
const manifestName = 'soundcloud-rust-update.json';
const sample = Buffer.from('синтетический файл для проверки подписи, без исполняемого кода');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const channel = { schema: 1, version: '0.1.0', publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), testOnly: false };

function manifest(version = '0.1.1', bytes = sample) {
    const body = { schema: 1, version, filename: `soundcloud-desktop-${version}-setup-x64.exe`, size: bytes.length,
        sha512: createHash('sha512').update(bytes).digest('base64') };
    return { ...body, signature: sign(null, signedBytes(body), privateKey).toString('base64') };
}

function fixture(t) {
    const root = fs.realpathSync.native(fs.mkdtempSync(join(scratch, 'signed-test-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const directory = join(root, 'StorageV1');
    const legacyDirectory = join(root, 'installed', 'worker', 'legacy');
    const packageRoot = join(root, 'installed');
    const state = join(directory, 'release-check.json');
    const updates = join(directory, 'Updates');
    const pending = join(updates, 'pending.json');
    fs.mkdirSync(legacyDirectory, { recursive: true });
    fs.mkdirSync(directory);
    const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
    const marker = join(packageRoot, 'rust-channel.json');
    const location = join(packageRoot, 'rust-install-location.txt');
    const locate = path => fs.writeFileSync(location, '\ufeff' + path + '\r\n', 'utf16le');
    write(marker, channel);
    locate(packageRoot);
    write(state, { enabled: true });
    fs.writeFileSync(join(packageRoot, 'SoundCloud.exe'), 'science fixture');
    return { root, directory, legacyDirectory, packageRoot, marker, location, state, updates, pending, write, locate,
        download: options => downloadUpdate({ directory, channel, ...options }),
        ready: () => pendingUpdate({ directory, channel }),
        clear: () => clearUpdate({ directory, channel }),
        recent: (version = '0.1.1') => recentlyAttempted({ directory, channel, version }),
        apply: options => applyUpdate({ directory, legacyDirectory, pid: process.pid === 123 ? 124 : 123, mode: 'restart',
            wait: async () => {}, launch: async () => assert.fail('Несанкционированная попытка запуска'), ...options }),
        file() {
            const state = JSON.parse(fs.readFileSync(pending, 'utf8'));
            return join(updates, '.asset-' + state.id, state.manifest.filename);
        },
    };
}

function fixtureFetch(metadata, body = sample, seen = []) {
    return async (url, opts) => {
        seen.push(url);
        assert.equal(opts.redirect, 'manual');
        assert.equal(opts.credentials, 'omit');
        assert.equal(new URL(url).protocol, 'https:');
        if (url.endsWith(manifestName)) return new Response(JSON.stringify(metadata));
        assert.match(url, /\/releases\/download\/v0\.1\.1\/soundcloud-desktop-0\.1\.1-setup-x64\.exe$/);
        return new Response(body);
    };
}

test('доверяет только установленному комплекту и строгому публичному ключу Ed25519', t => {
    const f = fixture(t);
    assert.deepEqual(installedChannel(f.legacyDirectory), channel);
    assert.deepEqual(installedChannel('\\\\?\\' + f.legacyDirectory), channel);
    f.locate('\\\\?\\' + f.packageRoot.toUpperCase());
    assert.deepEqual(installedChannel(f.legacyDirectory), channel);
    const copy = join(f.root, 'copied');
    fs.cpSync(f.packageRoot, copy, { recursive: true });
    assert.equal(installedChannel(join(copy, 'worker', 'legacy')), null);
    fs.writeFileSync(f.location, f.packageRoot, 'utf8');
    assert.equal(installedChannel(f.legacyDirectory), null);
    f.locate(f.packageRoot);
    fs.renameSync(join(f.packageRoot, 'SoundCloud.exe'), join(f.packageRoot, 'SoundCloudDesktop.exe'));
    assert.equal(installedChannel(f.legacyDirectory), null);
    fs.renameSync(join(f.packageRoot, 'SoundCloudDesktop.exe'), join(f.packageRoot, 'SoundCloud.exe'));
    f.write(f.marker, { ...channel, publicKey: channel.publicKey.slice(0, -1) });
    assert.equal(installedChannel(f.legacyDirectory), null);
    fs.unlinkSync(f.marker);
    const other = join(f.root, 'outside.json');
    f.write(other, channel);
    fs.linkSync(other, f.marker);
    assert.equal(installedChannel(f.legacyDirectory), null);
});

test('проверяет подпись без записей при checkOnly и отказывает при версии не выше установленной', async t => {
    const f = fixture(t);
    const seen = [];
    assert.deepEqual(await f.download({ checkOnly: true, fetchRelease: fixtureFetch(manifest(), sample, seen) }), { version: '0.1.1' });
    assert.deepEqual(seen, ['https://github.com/zxczxczxczxczxczxc1111/soundcloud-desktop/releases/latest/download/' + manifestName]);
    assert.equal(fs.existsSync(f.updates), false);
    assert.equal(await f.download({ fetchRelease: fixtureFetch(manifest('0.1.0')) }), null);
    assert.equal(fs.existsSync(f.updates), false);
    const bad = { ...manifest(), sha512: Buffer.alloc(64).toString('base64') };
    await assert.rejects(f.download({ checkOnly: true, fetchRelease: fixtureFetch(bad) }), /update-signature/);
    await assert.rejects(f.download({ checkOnly: true, fetchRelease: async () =>
        new Response(JSON.stringify(manifest()).replace('{', '{"schema":2,')) }), /update-json/);
});

test('проверяет оба sha512, выдерживает CDN-переход и восстанавливает повреждённый локальный кеш', async t => {
    const f = fixture(t);
    const intervals = [];
    const obj = manifest();
    const fetchRelease = async (url, opts) => {
        assert.equal(opts.redirect, 'manual');
        if (url.endsWith(manifestName)) return new Response(JSON.stringify(obj));
        if (url.startsWith('https://github.com/')) return Response.redirect('https://release-assets.githubusercontent.com/github-production-release-asset/42?test=1');
        assert.equal(url, 'https://release-assets.githubusercontent.com/github-production-release-asset/42?test=1');
        return new Response(sample, { headers: { 'content-length': String(sample.length) } });
    };
    assert.deepEqual(await f.download({ fetchRelease, onProgress: value => intervals.push(value) }), { version: '0.1.1' });
    assert.deepEqual(intervals, [0, 99, 100]);
    assert.deepEqual(f.ready(), { version: '0.1.1' });
    const corrupted = f.file();
    fs.writeFileSync(corrupted, Buffer.alloc(sample.length));
    assert.equal(f.ready(), null);
    assert.deepEqual(await f.download({ fetchRelease }), { version: '0.1.1' });
    assert.notEqual(f.file(), corrupted);
    assert.deepEqual(fs.readFileSync(corrupted), Buffer.alloc(sample.length));
    assert.deepEqual(fs.readFileSync(f.file()), sample);
    const valid = f.file();
    assert.equal(f.clear(), true);
    assert.equal(f.ready(), null);
    assert.equal(fs.existsSync(corrupted), true);
    assert.equal(fs.existsSync(valid), false);
});

test('переносит повреждённую заявку целиком и готовит подписанное обновление заново', async t => {
    const f = fixture(t);
    const fetchRelease = fixtureFetch(manifest());
    await f.download({ fetchRelease });
    const original = f.file();
    fs.writeFileSync(f.pending, '{неполная запись');
    assert.equal(f.clear(), false);
    await f.download({ fetchRelease });
    assert.deepEqual(f.ready(), { version: '0.1.1' });
    assert.notEqual(f.file(), original);
    assert.deepEqual(fs.readFileSync(original), sample);
    const saved = fs.readdirSync(f.updates).filter(name => name.startsWith('.damaged-'));
    assert.equal(saved.length, 1);
    assert.equal(fs.readFileSync(join(f.updates, saved[0], 'pending.json'), 'utf8'), '{неполная запись');
});

test('чужие переходы, неподписанные поля, неправильный размер, SHA и отмена не публикуют заявку', async t => {
    const f = fixture(t);
    for (const target of [
        'http://github.com/example', 'https://github.com/another/project/releases/latest/download/' + manifestName,
        'https://release-assets.githubusercontent.com.example.invalid/github-production-release-asset/1',
        'https://release-assets.githubusercontent.com:8888/github-production-release-asset/1',
        'https://name@release-assets.githubusercontent.com/github-production-release-asset/1',
    ]) await assert.rejects(f.download({ fetchRelease: async () => Response.redirect(target) }), /update-redirect/);
    await assert.rejects(f.download({ fetchRelease: fixtureFetch({ ...manifest(), path: '/any.exe' }) }), /update-json/);
    await assert.rejects(f.download({ fetchRelease: fixtureFetch(manifest(), Buffer.alloc(sample.length + 1)) }), /update-size/);
    await assert.rejects(f.download({ fetchRelease: fixtureFetch(manifest(), Buffer.alloc(sample.length)) }), /update-hash/);
    const controller = new AbortController();
    await assert.rejects(f.download({ signal: controller.signal, fetchRelease: fixtureFetch(manifest()),
        onProgress: () => controller.abort() }), { name: 'AbortError' });
    assert.deepEqual(fs.readdirSync(f.updates), []);
    assert.equal(f.ready(), null);
});

test('QA, testOnly и выключенные обновления закрывают применение', async t => {
    const f = fixture(t);
    const fetchRelease = fixtureFetch(manifest());
    await f.download({ fetchRelease });
    f.write(f.state, { enabled: false });
    await assert.rejects(f.apply(), /update-unavailable/);
    f.write(f.state, { enabled: true });
    f.write(f.marker, { ...channel, testOnly: true });
    await assert.rejects(f.apply(), /update-unavailable/);
    await assert.rejects(f.download({ channel: { ...channel, testOnly: true }, fetchRelease }), /update-unavailable/);
    f.write(f.marker, channel);
    const prior = process.env.SC_DESKTOP_QA;
    process.env.SC_DESKTOP_QA = '1';
    try {
        await assert.rejects(f.apply(), /update-unavailable/);
        await assert.rejects(f.download({ fetchRelease }), /update-unavailable/);
        assert.equal(f.ready(), null);
        assert.equal(f.clear(), false);
    } finally {
        if (prior === undefined) delete process.env.SC_DESKTOP_QA;
        else process.env.SC_DESKTOP_QA = prior;
    }
    assert.deepEqual(f.ready(), { version: '0.1.1' });
});

test('запуск ждёт родителя, проверяет подписанный файл повторно и помнит даже неудачную попытку', async t => {
    const f = fixture(t);
    const fetchRelease = fixtureFetch(manifest());
    await f.download({ fetchRelease });
    let announced = false;
    let waited = false;
    await assert.rejects(f.apply({ onReady: () => { announced = true; }, wait: async () => {
        assert.equal(announced, true);
        waited = true;
    }, launch: async (path, args, cwd) => {
        assert.equal(waited, true);
        assert.equal(basename(path), manifest().filename);
        assert.match(basename(cwd), /^\.run-/);
        assert.deepEqual(fs.readFileSync(path), sample);
        assert.deepEqual(args, ['--updated', '/S', '--force-run']);
        assert.equal(fs.existsSync(f.pending), false);
        throw new Error('synthetic launch failure');
    } }), /synthetic launch failure/);
    assert.equal(f.ready(), null);
    assert.equal(f.recent(), true);
    await f.download({ fetchRelease });
    for (const mode of ['restart', 'quit']) await assert.rejects(f.apply({ mode,
        onReady: () => assert.fail('Автоматика подтвердила недавнюю попытку'),
        wait: () => assert.fail('Автоматика начала ожидание при недавней попытке') }), /update-recently-attempted/);
    assert.deepEqual(f.ready(), { version: '0.1.1' });
    let manual = false;
    await f.apply({ mode: 'manual', launch: async (path, args) => {
        manual = true;
        assert.deepEqual(fs.readFileSync(path), sample);
        assert.deepEqual(args, ['--updated', '/S', '--force-run']);
    } });
    assert.equal(manual, true);
    assert.equal(f.ready(), null);
    const file = join(f.updates, 'attempted.json');
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    f.write(file, { ...old, at: Date.now() - 86400001 });
    assert.equal(f.recent(), false);
});

test('после установки чистит только подтверждённый использованный установщик', async t => {
    const f = fixture(t);
    const fetchRelease = fixtureFetch(manifest());
    await f.download({ fetchRelease });
    let installed;
    await f.apply({ mode: 'quit', launch: async (path, args) => {
        installed = path;
        assert.deepEqual(args, ['--updated', '/S']);
        fs.writeFileSync(join(path, '..', 'preserve.txt'), 'чужой файл');
    } });
    const outside = join(f.updates, '.run-unrelated');
    fs.mkdirSync(outside);
    fs.writeFileSync(join(outside, basename(installed)), sample);
    assert.equal(await f.download({ fetchRelease, channel: { ...channel, version: '0.1.1' }, checkOnly: true }), null);
    assert.equal(fs.existsSync(installed), true);
    assert.equal(await f.download({ fetchRelease, channel: { ...channel, version: '0.1.1' } }), null);
    assert.equal(fs.existsSync(installed), false);
    assert.equal(fs.readFileSync(join(installed, '..', 'preserve.txt'), 'utf8'), 'чужой файл');
    assert.deepEqual(fs.readFileSync(join(outside, basename(installed))), sample);
});

test('изменение файла после ожидания и подмена каталога не запускают установщик', async t => {
    const f = fixture(t);
    await f.download({ fetchRelease: fixtureFetch(manifest()) });
    await assert.rejects(f.apply({ wait: async () => fs.writeFileSync(f.file(), Buffer.alloc(sample.length)) }), /update-not-ready/);
    assert.equal(f.recent(), false);
    const outside = join(f.root, 'elsewhere');
    fs.renameSync(f.updates, outside);
    fs.symlinkSync(outside, f.updates, 'junction');
    assert.equal(f.ready(), null);
    assert.equal(f.clear(), false);
    await assert.rejects(f.download({ fetchRelease: fixtureFetch(manifest()) }), /update-path/);
    assert.equal(fs.existsSync(join(outside, 'pending.json')), true);
});

test('CLI пишет только ASCII READY после проверки, а битую заявку отклоняет без сигнала', { timeout: 5000 }, async t => {
    const f = fixture(t);
    const script = join(f.packageRoot, 'worker', 'apply-update.cjs');
    fs.copyFileSync(join(__dirname, '..', 'worker', 'apply-update.cjs'), script);
    fs.copyFileSync(join(__dirname, '..', 'worker', 'release.cjs'), join(f.packageRoot, 'worker', 'release.cjs'));
    const run = async (expectReady) => {
        // Пока этот тестовый процесс остаётся родителем, helper не может дойти до запуска установщика.
        const child = spawn(process.execPath, ['--no-warnings', script, f.directory, String(process.pid), 'manual'],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        const out = [];
        const err = [];
        t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
        child.stdout.on('data', chunk => {
            out.push(chunk);
            if (expectReady && Buffer.concat(out).length >= 6) child.kill();
        });
        child.stderr.on('data', chunk => err.push(chunk));
        const [code] = await once(child, 'close');
        return { code, out: Buffer.concat(out), err: Buffer.concat(err) };
    };
    await f.download({ fetchRelease: fixtureFetch(manifest()) });
    const accepted = await run(true);
    assert.deepEqual(accepted.out, Buffer.from('READY\n', 'ascii'));
    assert.equal(accepted.err.length, 0);
    assert.deepEqual(f.ready(), { version: '0.1.1' });

    fs.writeFileSync(f.file(), Buffer.alloc(sample.length));
    const rejected = await run(false);
    assert.equal(rejected.code, 1);
    assert.equal(rejected.out.length, 0);
    assert.match(rejected.err.toString('ascii'), /update-not-applied/);
});

test('подмена готового временного файла блокирует запуск и сохраняет оба файла для проверки', async t => {
    const f = fixture(t);
    await f.download({ fetchRelease: fixtureFetch(manifest()) });
    const sync = fs.fsyncSync;
    let calls = 0;
    let replaced;
    const replace = t.mock.method(fs, 'fsyncSync', (...args) => {
        if (++calls === 2) {
            const stage = fs.readdirSync(f.updates).find(name => name.startsWith('.run-'));
            replaced = join(f.updates, stage, manifest().filename);
            fs.renameSync(replaced, replaced + '.other');
            fs.writeFileSync(replaced, Buffer.alloc(sample.length));
        }
        return sync(...args);
    });
    try { await assert.rejects(f.apply(), /update-hash/); }
    finally { replace.mock.restore(); }
    assert.deepEqual(fs.readFileSync(replaced), Buffer.alloc(sample.length));
    assert.deepEqual(fs.readFileSync(replaced + '.other'), sample);
    assert.equal(f.ready(), null);
});
