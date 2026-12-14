'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, relative, toNamespacedPath } = require('node:path');
const test = require('node:test');
const { inspectPackage } = require('../tools/installer.cjs');
const { stageReader } = require('../tools/worker-package.cjs');

const addon = 'node_modules/classic-level/prebuilds/win32-x64/classic-level.node';
const loader = 'node_modules/classic-level/binding.js';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const nodeHash = 'd702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5';
const isWindowsX64 = process.platform === 'win32' && process.arch === 'x64';

function lab(t) {
    const base = fs.realpathSync.native(tmpdir());
    const path = fs.mkdtempSync(join(base, 'volna-reader-'));
    t.after(() => {
        assert.match(relative(base, fs.realpathSync.native(path)), /^volna-reader-[a-z0-9]+$/i);
        fs.rmSync(path, { recursive: true });
    });
    return path;
}

function write(file, bytes) {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
}

test('загрузчик читает базу с обычным путём и префиксом Windows, сохраняя проверку модуля', { skip: !isWindowsX64 }, t => {
    const root = lab(t);
    const legacy = join(root, 'worker', 'legacy');
    stageReader(legacy);
    const files = fs.readdirSync(legacy, { recursive: true }).map(name => name.replaceAll('\\', '/'));
    assert.deepEqual(files.filter(name => name.endsWith('.node')), [addon]);
    assert.ok(files.includes('node_modules/classic-level/deps/leveldb/leveldb-1.20/LICENSE'));
    assert.ok(files.includes('node_modules/classic-level/deps/snappy/snappy/COPYING'));
    assert.ok(files.every(name => !/node-gyp-build|napi-macros|\.(cc|cpp|h|gyp)$/.test(name)));

    const fake = join(root, 'fake');
    write(join(fake, 'prebuilds', 'win32-x64', 'unrelated.node'), 'unrelated binary');
    const source = `
        const assert = require('node:assert/strict');
        const { realpathSync } = require('node:fs');
        const { join } = require('node:path');
        const [legacy, dbPath] = process.argv.slice(1);
        const { ClassicLevel } = require(join(legacy, 'node_modules', 'classic-level'));
        const addons = Object.keys(require.cache).filter(path => path.endsWith('.node'));
        assert.deepEqual(addons.map(path => realpathSync.native(path)),
            [realpathSync.native(join(legacy, ${JSON.stringify(addon)}))]);
        const options = { keyEncoding: 'buffer', valueEncoding: 'buffer' };
        const key = Buffer.from([0, 0x80, 1]);
        const value = Buffer.from([0xff, 1, 0xfe, 2]);
        (async () => {
            const writer = new ClassicLevel(dbPath, options);
            await writer.put(key, value);
            await writer.close();
            const reader = new ClassicLevel(dbPath, { ...options, createIfMissing: false });
            try { assert.deepEqual(await reader.iterator().all(), [[key, value]]); }
            finally { await reader.close(); }
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `;
    const env = { ...process.env, CLASSIC_LEVEL_PREBUILD: fake, npm_config_platform: 'linux', npm_config_arch: 'arm64', PREBUILDS_ONLY: '1' };
    delete env.NODE_OPTIONS;
    delete env.NODE_PATH;
    const namespaced = toNamespacedPath(legacy);
    assert.match(namespaced, /^\\\\\?\\[a-z]:\\/i);
    const run = directory => spawnSync(process.execPath, ['-e', source, directory, join(root, 'sample.ldb')], { env, encoding: 'utf8' });
    for (const directory of [legacy, namespaced]) {
        const loaded = run(directory);
        assert.ifError(loaded.error);
        assert.equal(loaded.status, 0, loaded.stderr);
    }
    const file = join(legacy, addon);
    const bad = fs.readFileSync(file);
    bad[bad.length - 1] ^= 1;
    fs.writeFileSync(file, bad);
    const rejected = run(namespaced);
    assert.ifError(rejected.error);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /не совпадает SHA-256 модуля Windows x64/);

    bad[bad.length - 1] ^= 1;
    fs.writeFileSync(file, bad);
    const relocated = join(root, 'relocated');
    fs.renameSync(dirname(file), relocated);
    fs.symlinkSync(relocated, dirname(file), 'junction');
    const redirected = run(namespaced);
    assert.ifError(redirected.error);
    assert.equal(redirected.status, 1);
    assert.match(redirected.stderr, /неверный путь модуля Windows x64/);
});

test('установщик принимает закреплённый reader и отклоняет дополнительные файлы и подмену с пересчитанным SHA256SUMS',
    { skip: !isWindowsX64 || process.version !== 'v24.22.1' }, t => {
        const root = lab(t);
        const entries = new Map();
        const put = (name, bytes) => {
            write(join(root, name), bytes);
            entries.set(name, hash(bytes));
        };
        const manifest = () => write(join(root, 'SHA256SUMS'), [...entries].map(([name, sum]) => `${sum}  ${name}\n`).join(''));
        const app = Buffer.alloc(512);
        app.writeUInt16LE(0x5a4d, 0);
        app.writeUInt32LE(64, 60);
        app.writeUInt32LE(0x4550, 64);
        app.writeUInt16LE(0x8664, 68);
        app.writeUInt16LE(0x20b, 88);
        app.write('VolnaPreview StorageV1 const VOLNA_QA = ', 96);
        app.write('name="Microsoft.Windows.Common-Controls" version="6.0.0.0" requestedExecutionLevel level="asInvoker"', 260);
        put('SoundCloudDesktop.exe', app);
        const runtime = fs.readFileSync(process.execPath);
        assert.equal(hash(runtime), nodeHash);
        put('runtime/node.exe', runtime);
        for (const file of ['Backup.ps1', 'EasyList-NOTICE.txt', 'Onest-OFL.txt', 'runtime/LICENSE.txt']) put(file, 'fixture');
        for (const name of fs.readdirSync(join(__dirname, '../worker')).filter(name => name.endsWith('.cjs'))) {
            put('worker/' + name, 'fixture');
        }
        const prefix = 'worker/legacy/';
        for (const file of ['services/libraryService', 'services/libraryWorker', 'services/waveJournal', 'services/waveShelf',
            'services/diagnosticJournal', 'services/updateService', 'services/awayTracker', 'ipc/libraryIpc', 'ipc/radarIpc',
            'ipc/waveIpc', 'history/recap', 'settings/validateSetting', 'services/presenceService', 'validation']) {
            put(prefix + file + '.js', 'module.exports = {};');
        }
        for (const name of ['@xhayper/discord-rpc', 'discord-api-types']) {
            put(prefix + 'node_modules/' + name + '/package.json', JSON.stringify({ name }));
            put(prefix + 'node_modules/' + name + '/LICENSE', 'fixture');
        }
        const legacy = join(root, prefix);
        stageReader(legacy);
        for (const file of fs.readdirSync(join(legacy, 'node_modules'), { recursive: true })) {
            const name = 'node_modules/' + file.replaceAll('\\', '/');
            if (fs.statSync(join(legacy, name)).isFile()) entries.set(prefix + name, hash(fs.readFileSync(join(legacy, name))));
        }
        manifest();
        const inspected = inspectPackage(root);
        assert.ok(inspected.files.includes(prefix + addon));
        assert.ok(inspected.files.includes('Backup.ps1'));
        assert.ok(inspected.files.includes(prefix + 'node_modules/discord-api-types/LICENSE'));
        for (const name of ['node_modules/classic-level/prebuilds/linux-x64/classic-level.node',
            'node_modules/classic-level/deps/extra.js', 'node_modules/discord-api-types/arbitrary.node']) {
            put(prefix + name, 'extra');
            manifest();
            assert.throws(() => inspectPackage(root), /Неожиданный файл в SHA256SUMS/);
            fs.unlinkSync(join(legacy, name));
            entries.delete(prefix + name);
            if (name.includes('/linux-x64/')) fs.rmdirSync(dirname(join(legacy, name)));
        }
        const binary = fs.readFileSync(join(legacy, addon));
        const changed = Buffer.from(binary);
        changed[changed.length - 1] ^= 1;
        put(prefix + addon, changed);
        manifest();
        assert.throws(() => inspectPackage(root), /не совпадает SHA-256 модуля Windows x64/);
        put(prefix + addon, binary);
        put(prefix + loader, 'module.exports = require("node-gyp-build")(__dirname);');
        manifest();
        assert.throws(() => inspectPackage(root), /Неизвестный состав файлов classic-level/);
    });
