'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createHash, createPublicKey } = require('node:crypto');
const { inspectPackage } = require('./installer.cjs');

const desktop = path.resolve(__dirname, '../..');
const name = 'soundcloud-desktop';
const productName = 'SoundCloud';
const appId = 'io.github.zxczxczxczxczxczxc1111.soundcloud-desktop';
const guid = '5e671142-3398-55ed-879a-eee7ec47041b';
const sourceExe = 'SoundCloudDesktop.exe';
const targetExe = productName + '.exe';
const packageMarker = 'rust-channel.json';
const artifactName = 'soundcloud-desktop-${version}-setup-${arch}.${ext}';
const rust = path.resolve(__dirname, '..');
const windowsTarget = 'x86_64-pc-windows-msvc';
const progressName = 'update-progress';

function releaseMarker(version, publicKey, testOnly) {
    if (typeof version !== 'string' || version.length > 64 ||
        !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version) ||
        version.split('-')[0].split('.').some(part => Number(part) > 65535) ||
        version.split(/-(.*)/)[1]?.split('.').some(part => /^0\d+$/.test(part))) {
        throw Error('Некорректная версия установщика');
    }
    if (typeof testOnly !== 'boolean') throw Error('testOnly должен быть boolean');
    if (typeof publicKey !== 'string' || !/^[A-Za-z0-9+/]{59}=$/.test(publicKey)) throw Error('Ожидался публичный ключ Ed25519 SPKI DER');
    const bytes = Buffer.from(publicKey, 'base64');
    if (bytes.toString('base64') !== publicKey ||
        createPublicKey({ key: bytes, format: 'der', type: 'spki' }).asymmetricKeyType !== 'ed25519') {
        throw Error('Ожидался публичный ключ Ed25519 SPKI DER');
    }
    return { schema: 1, version, publicKey, testOnly };
}

function below(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function testScratch(checkout) {
    const external = process.env.SC_UPGRADE_SCRATCH;
    if (!external || !path.isAbsolute(external)) throw Error('Укажите абсолютный SC_UPGRADE_SCRATCH');
    const scratch = path.resolve(external);
    if (path.parse(scratch).root === scratch || below(checkout, scratch) || below(scratch, checkout) ||
        fs.realpathSync.native(scratch) !== scratch || !fs.lstatSync(scratch).isDirectory()) {
        throw Error('SC_UPGRADE_SCRATCH должен быть отдельной обычной папкой вне чекаута');
    }
    return scratch;
}

function newOutput(packageDir, output, testOnly) {
    if (!path.isAbsolute(packageDir) || !path.isAbsolute(output)) throw Error('Нужны абсолютные пути');
    const target = path.resolve(output);
    const parent = path.dirname(target);
    if (fs.realpathSync.native(parent) !== parent || !fs.lstatSync(parent).isDirectory()) throw Error('Нужен обычный каталог для выпуска');
    const checkout = fs.realpathSync.native(desktop);
    if (below(checkout, target) || below(fs.realpathSync.native(packageDir), target)) {
        throw Error('Укажите отдельный выходной каталог вне чекаута и входного комплекта');
    }
    if (testOnly) {
        const scratch = testScratch(checkout);
        if (target === scratch || !below(scratch, target)) throw Error('Тестовый выпуск должен лежать в отдельной папке внутри SC_UPGRADE_SCRATCH');
    }
    fs.mkdirSync(target);
    return target;
}

function preparePayload(packageDir, destination, marker) {
    fs.mkdirSync(destination);
    const { entries } = inspectPackage(packageDir, destination);
    fs.renameSync(path.join(destination, sourceExe), path.join(destination, targetExe));
    entries.set(targetExe, entries.get(sourceExe));
    entries.delete(sourceExe);
    const markerBytes = Buffer.from(JSON.stringify(marker) + '\n');
    fs.writeFileSync(path.join(destination, packageMarker), markerBytes, { flag: 'wx' });
    entries.set(packageMarker, createHash('sha256').update(markerBytes).digest('hex'));
    const sums = [...entries.keys()].sort().map(file => entries.get(file) + '  ' + file).join('\n') + '\n';
    fs.writeFileSync(path.join(destination, 'SHA256SUMS'), sums);
}

function buildProgressWindow(work) {
    const cargoTarget = path.resolve(rust, process.env.CARGO_TARGET_DIR || 'target');
    const messages = execFileSync('cargo', [
        '+stable-' + windowsTarget, 'build', '--bin', progressName, '--locked', '--offline', '--release',
        '--message-format=json-render-diagnostics', '--target', windowsTarget, '--target-dir', cargoTarget,
        '--no-default-features',
    ], { cwd: rust, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'] });
    const artifact = messages.trim().split(/\r?\n/).map(line => JSON.parse(line)).find(row =>
        row.reason === 'compiler-artifact' && row.target?.name === progressName &&
        row.target.kind?.includes('bin') && path.normalize(row.manifest_path ?? '') === path.join(rust, 'Cargo.toml'));
    const file = artifact?.executable;
    const expected = path.join(fs.realpathSync.native(cargoTarget), windowsTarget, 'release', progressName + '.exe');
    if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.lstatSync(file).isFile() ||
        fs.realpathSync.native(file) !== expected) {
        throw Error('Не найден исполняемый файл окна обновления из сборки Cargo');
    }
    const staged = path.join(work, progressName + '.exe');
    fs.copyFileSync(file, staged, fs.constants.COPYFILE_EXCL);
    return staged;
}

function writeInstallerInclude(file, progressExe, { version, testOnly }) {
    if (/["\r\n]/.test(progressExe)) throw Error('Недопустимый путь к окну обновления');
    // Макрос раскрывается один раз. Вставленный им доллар не превращается в подстановку NSIS.
    const literalPath = progressExe.replaceAll('$', () => '${VOLNA_LITERAL_DOLLAR}');
    const progressMacros = fs.readFileSync(path.join(__dirname, 'update-progress.nsh'), 'utf8');
    const releaseMacros = fs.readFileSync(path.join(__dirname, 'release-installer.nsh'), 'utf8');
    fs.writeFileSync(file, [
        testOnly ? '!define VOLNA_TEST_ONLY' : '',
        `!define VOLNA_UPDATE_PROGRESS_VERSION "${version.split('-')[0]}"`,
        '!define VOLNA_LITERAL_DOLLAR "$"',
        '!macro VolnaEmbedProgress',
        `  File /oname=$PLUGINSDIR\\update-progress.exe "${literalPath}"`,
        '!macroend',
        progressMacros, releaseMacros,
    ].join('\n'));
}

function builderConfig(output, include, icon, electronVersion) {
    return {
        appId, productName, electronVersion, publish: null, npmRebuild: false, forceCodeSigning: false,
        directories: { output },
        win: { icon, artifactName, signExecutable: false, signAndEditExecutable: false },
        nsis: {
            include, guid, oneClick: true, perMachine: false, runAfterFinish: true, createDesktopShortcut: true,
            createStartMenuShortcut: true, shortcutName: productName, deleteAppDataOnUninstall: false, differentialPackage: true,
            packElevateHelper: false,
        },
    };
}

function checkIdentity([defines]) {
    const expected = {
        APP_ID: appId, APP_GUID: guid, UNINSTALL_APP_KEY: guid, APP_FILENAME: name,
        PRODUCT_NAME: productName, PRODUCT_FILENAME: productName, SHORTCUT_NAME: productName,
    };
    for (const [key, value] of Object.entries(expected)) {
        if (defines[key] !== value) throw Error(`Изменился идентификатор NSIS ${key}`);
    }
    return false;
}

async function writeLatest(installer, latest, version) {
    const hash = createHash('sha512');
    for await (const chunk of fs.createReadStream(installer)) hash.update(chunk);
    const sha512 = hash.digest('base64');
    const file = path.basename(installer);
    const size = fs.statSync(installer).size;
    const date = new Date().toISOString();
    fs.writeFileSync(latest, [
        `version: ${version}`, 'files:', `  - url: ${file}`, `    sha512: ${sha512}`, `    size: ${size}`,
        `path: ${file}`, `sha512: ${sha512}`, `releaseDate: '${date}'`, '',
    ].join('\n'), { flag: 'wx' });
}

async function buildRelease({ packageDir, output, version, publicKey, testOnly }) {
    const marker = releaseMarker(version, publicKey, testOnly);
    const target = newOutput(packageDir, output, testOnly);
    const work = fs.mkdtempSync(path.join(target, '.build-'));
    try {
        const prepackaged = path.join(work, 'payload');
        preparePayload(path.resolve(packageDir), prepackaged, marker);
        const include = path.join(work, 'release-installer.nsh');
        writeInstallerInclude(include, buildProgressWindow(work), marker);
        const { description, author } = require(path.join(desktop, 'package.json'));
        fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name, version, description, author }));
        const electronVersion = require(path.join(desktop, 'node_modules/electron/package.json')).version;
        const { build, Platform, Arch } = require(path.join(desktop, 'node_modules/electron-builder'));
        const dist = path.join(work, 'dist');
        await build({
            projectDir: work, prepackaged, publish: 'never', targets: Platform.WINDOWS.createTarget('nsis', Arch.x64),
            effectiveOptionComputed: checkIdentity,
            config: builderConfig(dist, include, path.join(desktop, 'assets/icons/soundcloud-win.ico'), electronVersion),
        });
        const setup = `${name}-${version}-setup-x64.exe`;
        const block = setup + '.blockmap';
        const latest = 'latest.yml';
        if (![setup, block].every(file => fs.lstatSync(path.join(dist, file)).isFile())) throw Error('Нет полного комплекта NSIS');
        await writeLatest(path.join(dist, setup), path.join(dist, latest), version);
        for (const file of [setup, block, latest]) fs.renameSync(path.join(dist, file), path.join(target, file));
        return { installer: path.join(target, setup), blockmap: path.join(target, block), latest: path.join(target, latest) };
    } finally {
        if (fs.realpathSync.native(work) === work && path.dirname(work) === target) fs.rmSync(work, { recursive: true });
    }
}

module.exports = { buildRelease };
