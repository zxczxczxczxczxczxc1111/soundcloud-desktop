'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { createRequire, isBuiltin } = require('node:module');
const { dirname, isAbsolute, join, relative, resolve } = require('node:path');

// Используем только рабочие файлы из tools/level-reader/package-lock.json.
// node-gyp-build и napi-macros не нужны готовому модулю с нашим загрузчиком.
const readerPackages = new Map([
    ['abstract-level', [
        'LICENSE', 'index.js', 'abstract-chained-batch.js', 'abstract-iterator.js', 'abstract-level.js', 'abstract-snapshot.js',
        'lib/abstract-sublevel-iterator.js', 'lib/abstract-sublevel.js', 'lib/common.js', 'lib/default-chained-batch.js',
        'lib/default-kv-iterator.js', 'lib/deferred-iterator.js', 'lib/deferred-queue.js', 'lib/errors.js', 'lib/event-monitor.js',
        'lib/hooks.js', 'lib/prefixes.js', 'lib/prewrite-batch.js', 'lib/range-options.js',
    ]],
    ['base64-js', ['LICENSE', 'index.js']],
    ['buffer', ['LICENSE', 'index.js']],
    ['classic-level', [
        'LICENSE', 'index.js', 'binding.js', 'chained-batch.js', 'iterator.js', 'prebuilds/win32-x64/classic-level.node',
        'deps/leveldb/leveldb-1.20/LICENSE', 'deps/snappy/snappy/COPYING',
    ]],
    ['ieee754', ['LICENSE', 'index.js']],
    ['is-buffer', ['LICENSE', 'index.js']],
    ['level-supports', ['LICENSE', 'index.js']],
    ['level-transcoder', ['LICENSE', 'index.js', 'lib/encoding.js', 'lib/encodings.js', 'lib/formats.js', 'lib/text-endec.js']],
    ['maybe-combine-errors', ['LICENSE.md', 'index.js']],
    ['module-error', ['LICENSE', 'index.js']],
]);
const readerFiles = Object.freeze([...readerPackages]
    .flatMap(([name, files]) => ['package.json', ...files].map(file => 'node_modules/' + name + '/' + file)).sort());
const readerBinding = 'node_modules/classic-level/binding.js';
const readerAddon = 'node_modules/classic-level/prebuilds/win32-x64/classic-level.node';
const readerAddonBytes = 541696;
const readerAddonHash = '3537a4724d84912b85ff873d0e4f2665580ba7bc917d4f19aa2ed164a76ea7cf';
const readerHash = '140c37657ec6be78d2795fc5e24478630de9a4f2320a69c6c477af53b7ed4009';

const fixedBinding = String.raw`'use strict';

const { lstatSync, realpathSync, readFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const { join } = require('node:path');

function comparablePath(path) {
    // realpath может вернуть DOS-путь без префикса, даже если Node загрузил файл с ним.
    return path.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
}

if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('classic-level: нужна Windows x64');
const addon = join(__dirname, 'prebuilds', 'win32-x64', 'classic-level.node');
const stat = lstatSync(addon);
if (!stat.isFile() || comparablePath(realpathSync.native(addon)) !== comparablePath(addon)) {
    throw Error('classic-level: неверный путь модуля Windows x64');
}
if (stat.size !== ${readerAddonBytes} || createHash('sha256').update(readFileSync(addon)).digest('hex') !== '${readerAddonHash}') {
    throw Error('classic-level: не совпадает SHA-256 модуля Windows x64');
}
module.exports = require(addon);
`;

function verifyReader(read) {
    const combined = createHash('sha256');
    for (const file of readerFiles) {
        const bytes = read(file);
        const hash = createHash('sha256').update(bytes).digest('hex');
        if (file === readerAddon && (bytes.length !== readerAddonBytes || hash !== readerAddonHash)) {
            throw Error('classic-level: не совпадает SHA-256 модуля Windows x64');
        }
        combined.update(file + '\0' + hash + '\n');
    }
    const hash = combined.digest('hex');
    if (hash !== readerHash) throw Error('Неизвестный состав файлов classic-level: ' + hash);
}

function stageReader(dest) {
    if (!isAbsolute(dest)) throw Error('Нужен абсолютный путь к комплекту classic-level');
    const source = fs.realpathSync.native(join(__dirname, 'level-reader'));
    for (const name of readerPackages.keys()) {
        if (fs.existsSync(join(dest, 'node_modules', name))) throw Error('Пакет уже есть в комплекте: ' + name);
    }
    const files = new Map();
    verifyReader(file => {
        const path = join(source, file);
        const stat = fs.lstatSync(path);
        if (!stat.isFile() || stat.size > readerAddonBytes || fs.realpathSync.native(path) !== path) {
            throw Error('Ожидался обычный файл classic-level: ' + file);
        }
        const bytes = file === readerBinding ? Buffer.from(fixedBinding) : fs.readFileSync(path);
        files.set(file, bytes);
        return bytes;
    });
    for (const [file, bytes] of files) {
        const target = join(dest, file);
        fs.mkdirSync(dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes, { flag: 'wx' });
    }
    return files.size;
}

function packageRoot(name, from) {
    // У некоторых пакетов экспортируются только подмодули, например /v10.
    // Пути поиска Node позволяют найти их manifest без импорта точки входа.
    const lookup = createRequire(join(from, 'package.json')).resolve.paths(name) ?? [];
    for (const directory of lookup) {
        const manifest = join(directory, name, 'package.json');
        if (!fs.existsSync(manifest)) continue;
        const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (data.name === name) return { root: fs.realpathSync.native(dirname(manifest)), data };
    }
    throw new Error('Пакет не найден в старой сборке: ' + name);
}

function stage({ legacy, dest, worker, desktop }) {
    if (![legacy, dest, worker, desktop].every(isAbsolute)) throw new Error('Нужны абсолютные пути сборки worker');
    fs.accessSync(join(worker, 'integrations.cjs'));
    const dependencyRoot = fs.realpathSync.native(join(desktop, 'node_modules'));
    const packages = new Map();
    function install(name, from) {
        const { root, data } = packageRoot(name, from);
        const location = relative(dependencyRoot, root);
        if (isAbsolute(location) || location.startsWith('..')) throw new Error('Пакет находится вне node_modules');
        if (packages.has(name)) {
            if (packages.get(name) !== root) throw new Error('Найдено несколько версий пакета worker');
            return;
        }
        packages.set(name, root);
        const target = join(dest, 'node_modules', name);
        fs.mkdirSync(dirname(target), { recursive: true });
        fs.cpSync(root, target, {
            recursive: true,
            force: false,
            errorOnExist: true,
            filter: (file) => !relative(root, file).split(/[\\/]/).includes('node_modules'),
        });
        for (const dependency of Object.keys(data.dependencies ?? {})) install(dependency, root);
    }
    install('@xhayper/discord-rpc', desktop);
    install('discord-api-types', desktop);

    const seen = new Set();
    function copy(name) {
        const source = require.resolve(resolve(legacy, name));
        if (seen.has(source)) return;
        const file = relative(legacy, source);
        if (isAbsolute(file) || file.startsWith('..') || !/\.(?:js|json)$/.test(file))
            throw new Error('Зависимость вышла за пределы старой сборки');
        seen.add(source);
        const target = join(dest, file);
        fs.mkdirSync(dirname(target), { recursive: true });
        if (!fs.existsSync(target)) fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
        if (!file.endsWith('.js')) return;
        for (const [, ref] of fs.readFileSync(source, 'utf8').matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
            if (isBuiltin(ref)) continue;
            if (ref.startsWith('.')) copy(join(dirname(file), ref));
            else if (!packages.has(ref) && ref !== 'discord-api-types/v10') throw new Error('Неожиданный пакет worker: ' + ref);
        }
    }
    for (const name of ['services/presenceService', 'services/awayTracker', 'validation', 'history/recap']) copy(name);
    return { modules: seen.size, packages: packages.size, reader: stageReader(dest) };
}

module.exports = { stage, stageReader, readerFiles, verifyReader, isReaderPackage: name => readerPackages.has(name) };
