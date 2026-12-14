'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readerFiles, verifyReader, isReaderPackage } = require('./worker-package.cjs');

const project = path.resolve(__dirname, '..');
const manifest = 'SHA256SUMS';
const app = 'SoundCloudDesktop.exe';
const modulesPath = 'worker/legacy/node_modules/';
const runtimeHash = 'd702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5';
const rootFiles = [app, 'Backup.ps1', 'EasyList-NOTICE.txt', 'Onest-OFL.txt', 'runtime/LICENSE.txt', 'runtime/node.exe'];
const serviceRoots = [
    'services/libraryService', 'services/libraryWorker', 'services/waveJournal', 'services/waveShelf',
    'services/diagnosticJournal', 'services/updateService', 'services/awayTracker', 'ipc/libraryIpc',
    'ipc/radarIpc', 'ipc/waveIpc', 'history/recap', 'settings/validateSetting', 'services/presenceService', 'validation',
];
const requiredPackages = ['@xhayper/discord-rpc', 'discord-api-types'];
const qaMarkers = ['Беззвучная проверка', 'live-qa-', 'Допустимый аргумент QA', 'diagnostics.jsonl'];
const npmFile = /(?:\.(?:cjs|cts|html|js|json|map|md|mjs|mts|ts|txt|yaml)|(?:^|\/)(?:LICENSE(?:-[A-Z]+)?|NOTICE|\.gitkeep))$/i;

function digest(bytes) {
    return createHash('sha256').update(bytes).digest('hex');
}

function normalPath(raw) {
    const parts = raw.split(/[\\/]/);
    if (raw.length > 240 || parts.some(part =>
        !/^[a-zA-Z0-9._@-]+$/.test(part) || part.endsWith('.') ||
        /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part)
    )) throw Error('Недопустимый путь пакета: ' + JSON.stringify(raw));
    return parts.join('/');
}

function parseManifest(bytes) {
    const text = bytes.toString('utf8');
    if (!text.endsWith('\n') || text.length > 1024 * 1024) throw Error('Некорректный SHA256SUMS');
    const entries = new Map();
    const seen = new Set();
    const lines = text.split(/\r?\n/);
    lines.pop();
    for (const line of lines) {
        const match = /^([a-f0-9]{64}) {2}(.+)$/.exec(line);
        if (!match) throw Error('Некорректная запись SHA256SUMS');
        const name = normalPath(match[2]);
        const key = name.toLowerCase();
        if (key === manifest.toLowerCase() || seen.has(key)) throw Error('Дублирующийся путь в SHA256SUMS: ' + name);
        seen.add(key);
        entries.set(name, match[1]);
    }
    return entries;
}

function readDirectory(root, expected) {
    const files = new Set();
    const directories = new Set();
    const expectedDirs = new Set();
    for (const name of expected.keys()) {
        for (let dir = path.posix.dirname(name); dir !== '.'; dir = path.posix.dirname(dir)) expectedDirs.add(dir);
    }

    function walk(dir, base) {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
            const name = normalPath(base + item.name);
            if (item.isDirectory() && expectedDirs.has(name)) {
                if (fs.realpathSync.native(path.join(dir, item.name)) !== path.join(root, name)) {
                    throw Error('Путь каталога перенаправлен: ' + name);
                }
                directories.add(name);
                walk(path.join(dir, item.name), name + '/');
            } else if (item.isFile() && (expected.has(name) || name === manifest)) {
                files.add(name);
            } else {
                throw Error('Посторонний файл, каталог или ссылка: ' + name);
            }
        }
    }

    walk(root, '');
    for (const name of expected.keys()) {
        if (!files.has(name)) throw Error('Файл из SHA256SUMS отсутствует: ' + name);
    }
    return [...directories];
}

function checkedFile(root, name) {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || fs.realpathSync.native(file) !== file) throw Error('Ожидался обычный файл: ' + name);
    const limit = name === 'runtime/node.exe' ? 200 * 1024 * 1024 : 16 * 1024 * 1024;
    if (stat.size > limit) throw Error('Слишком большой файл: ' + name);
    return fs.readFileSync(file);
}

function checkRelease(bytes) {
    const pe = bytes.length >= 64 && bytes.readUInt16LE(0) === 0x5a4d && bytes.readUInt32LE(60);
    if (!pe || pe > bytes.length - 26 || bytes.readUInt32LE(pe) !== 0x4550 ||
        bytes.readUInt16LE(pe + 4) !== 0x8664 || bytes.readUInt16LE(pe + 24) !== 0x20b) {
        throw Error('Ожидался 64-битный Windows EXE');
    }
    if (qaMarkers.some(marker => bytes.includes(marker)) ||
        !['VolnaPreview', 'StorageV1', 'const VOLNA_QA = '].every(marker => bytes.includes(marker))) {
        throw Error('Ожидался обычный Rust-клиент, обнаружен QA или другой EXE');
    }
    // Без этой зависимости загрузчик Windows завершает процесс до входа в main.
    if (!['"', "'"].some(q => bytes.includes(`name=${q}Microsoft.Windows.Common-Controls${q} version=${q}6.0.0.0${q}`) &&
        bytes.includes(`requestedExecutionLevel level=${q}asInvoker${q}`))) {
        throw Error('Нет манифеста Common Controls 6 для окна обновления');
    }
}

function expectedPackage(read, entries) {
    const expected = new Set(rootFiles);
    for (const file of fs.readdirSync(path.join(project, 'worker'))) {
        if (file.endsWith('.cjs')) expected.add('worker/' + file);
    }
    const legacy = 'worker/legacy/';
    for (const file of readerFiles) expected.add(legacy + file);
    function visit(fileBase) {
        const file = [fileBase, fileBase + '.js', fileBase + '.json', fileBase + '/index.js']
            .find(name => name.startsWith(legacy) && !name.startsWith(modulesPath) && entries.has(name));
        if (!file) throw Error('Модуль комплекта отсутствует: ' + fileBase);
        if (expected.has(file)) return;
        expected.add(file);
        if (!file.endsWith('.js')) return;
        for (const [, ref] of read(file).toString('utf8').matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
            if (ref.startsWith('.')) visit(path.posix.join(path.posix.dirname(file), ref));
        }
    }
    for (const root of serviceRoots) visit(legacy + root);

    const npm = new Set();
    function visitPackage(name) {
        if (npm.has(name)) return;
        if (isReaderPackage(name)) throw Error('Совпали имена зависимостей classic-level и других модулей: ' + name);
        if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/.test(name) || normalPath(name) !== name) {
            throw Error('Некорректное имя зависимости: ' + name);
        }
        const file = modulesPath + name + '/package.json';
        const data = JSON.parse(read(file).toString('utf8'));
        if (data.name !== name) throw Error('Имя пакета не соответствует каталогу: ' + name);
        npm.add(name);
        for (const dependency of Object.keys(data.dependencies ?? {})) visitPackage(dependency);
    }
    for (const name of requiredPackages) visitPackage(name);

    for (const file of entries.keys()) {
        if (!file.startsWith(modulesPath)) continue;
        const [first, second] = file.slice(modulesPath.length).split('/');
        const name = first.startsWith('@') ? first + '/' + second : first;
        const inner = file.slice(modulesPath.length + name.length + 1);
        if (npm.has(name) && npmFile.test(inner) && !inner.split('/').includes('node_modules')) expected.add(file);
    }
    for (const file of expected) if (!entries.has(file)) throw Error('Не хватает файла комплекта: ' + file);
    for (const file of entries.keys()) if (!expected.has(file)) throw Error('Неожиданный файл в SHA256SUMS: ' + file);
    verifyReader(file => read(legacy + file));
}

function inspectPackage(input, stage) {
    const root = fs.realpathSync.native(input);
    if (!fs.lstatSync(input).isDirectory() || root !== input) throw Error('Нужен обычный каталог пакета');
    const sums = checkedFile(root, manifest);
    const entries = parseManifest(sums);
    const dirs = readDirectory(root, entries);
    const read = name => {
        if (!entries.has(name)) throw Error('Файл отсутствует в SHA256SUMS: ' + name);
        const bytes = checkedFile(root, name);
        if (digest(bytes) !== entries.get(name)) throw Error('SHA-256 не совпадает: ' + name);
        return bytes;
    };
    checkRelease(read(app));
    if (entries.get('runtime/node.exe') !== runtimeHash) throw Error('Неизвестный Node.js в комплекте');
    expectedPackage(read, entries);
    for (const name of entries.keys()) {
        const bytes = read(name);
        if (stage) {
            const file = path.join(stage, name);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, bytes, { flag: 'wx' });
        }
    }
    if (stage) fs.writeFileSync(path.join(stage, manifest), sums, { flag: 'wx' });
    return { files: [...entries.keys()].sort(), dirs, manifestHash: digest(sums), entries };
}

function compilePayload({ files, dirs, manifestHash, entries }) {
    const windows = name => name.replaceAll('/', '\\');
    const relative = (name, root = '$INSTDIR') => name === '.' ? root : root + '\\' + windows(name);
    const install = ['!macro CopyPayload'];
    const uninstall = ['!macro RemovePayload'];
    let last = '';
    for (const name of files) {
        const dir = path.posix.dirname(name);
        if (last !== dir) {
            install.push('SetOutPath "' + relative(dir) + '"', 'IfErrors failed');
            last = dir;
        }
        install.push('File "package\\' + windows(name) + '"', 'IfErrors failed');
        uninstall.push('Push "' + relative(name) + '"', 'Push "' + entries.get(name) + '"', 'Call un.RemoveOwned');
    }
    const validate = ['!macro CheckPayloadDirectories'];
    dirs = [...dirs].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    for (const dir of dirs) {
        validate.push('!insertmacro RequireDirectory "' + relative(dir) + '" un.invalid_tree 1');
    }
    validate.push('!macroend');
    for (const dir of dirs.reverse()) uninstall.push('RMDir "' + relative(dir) + '"');
    return ['!define MANIFEST_HASH "' + manifestHash + '"',
        ...install, '!macroend', ...uninstall, '!macroend', ...validate, ''].join('\r\n');
}

function absolute(value) {
    return typeof value === 'string' && /^[a-z]:[\\/]/i.test(value);
}

function buildInstaller(input, dest) {
    if (!absolute(input) || !absolute(dest) || !/\.exe$/i.test(dest)) {
        throw Error('Укажите два абсолютных локальных пути, второй до .exe');
    }
    input = path.resolve(input);
    dest = path.resolve(dest);
    const output = fs.realpathSync.native(path.dirname(dest));
    if (fs.existsSync(dest)) throw Error('Файл установщика уже существует');
    const withinInput = path.relative(input, dest);
    if (!withinInput.startsWith('..' + path.sep) && !path.isAbsolute(withinInput)) {
        throw Error('Установщик должен лежать вне каталога пакета');
    }
    const programFiles = process.env['ProgramFiles(x86)'] ?? process.env.ProgramFiles;
    const installedCompiler = programFiles && path.join(programFiles, 'NSIS', 'Bin', 'makensis.exe');
    const compiler = installedCompiler && fs.existsSync(installedCompiler) ? installedCompiler : 'makensis.exe';
    const stage = fs.mkdtempSync(path.join(output, '.rust-installer-'));
    try {
        fs.mkdirSync(path.join(stage, 'package'));
        const payload = inspectPackage(input, path.join(stage, 'package'));
        fs.writeFileSync(path.join(stage, 'payload.nsh'), compilePayload(payload), { flag: 'wx' });
        fs.copyFileSync(path.resolve(project, '../assets/icons/soundcloud-win.ico'),
            path.join(stage, 'app.ico'), fs.constants.COPYFILE_EXCL);
        execFileSync(compiler, ['/NOCD', '/INPUTCHARSET', 'UTF8', '/V2', '/WX', path.join(__dirname, 'install.nsi')], {
            cwd: stage, stdio: 'inherit', windowsHide: true,
        });
        fs.copyFileSync(path.join(stage, 'SoundCloudDesktopRustSetup.exe'), dest, fs.constants.COPYFILE_EXCL);
        return { count: payload.files.length + 1, dest };
    } finally {
        if (fs.realpathSync.native(stage) === stage && path.dirname(stage) === output && path.basename(stage).startsWith('.rust-installer-')) {
            fs.rmSync(stage, { recursive: true, force: true });
        }
    }
}

if (require.main === module) {
    try {
        if (process.argv.length !== 4) throw Error('node tools/installer.cjs <abs package dir> <abs dest exe>');
        const result = buildInstaller(process.argv[2], process.argv[3]);
        console.log(result.dest + ' (' + result.count + ' файлов пакета)');
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = { parseManifest, checkRelease, inspectPackage, compilePayload, buildInstaller };
