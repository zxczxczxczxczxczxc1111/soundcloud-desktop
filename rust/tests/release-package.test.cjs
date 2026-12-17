'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, generateKeyPairSync } = require('node:crypto');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildRelease } = require('../tools/release-package.cjs');
const { parseManifest } = require('../tools/installer.cjs');

const { publicKey } = generateKeyPairSync('ed25519');
const key = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

test('проверяет метку канала до записи и не пишет в чекаут Electron', async () => {
    const checkout = fs.realpathSync.native(path.resolve(__dirname, '../..'));
    const output = path.join(checkout, 'r5-test-forbidden-output');
    const options = { packageDir: checkout, output, version: '0.17.0', publicKey: key, testOnly: true };
    await assert.rejects(() => buildRelease({ ...options, version: '../0.17.0' }), /версия установщика/);
    await assert.rejects(() => buildRelease({ ...options, version: '0.65536.0' }), /версия установщика/);
    await assert.rejects(() => buildRelease({ ...options, testOnly: 'false' }), /testOnly/);
    await assert.rejects(() => buildRelease({ ...options, publicKey: 'not-base64' }), /Ed25519/);
    await assert.rejects(() => buildRelease(options), /вне чекаута/);
    await assert.rejects(() => buildRelease({ ...options, testOnly: false }), /вне чекаута/);
    assert.ok(!fs.existsSync(output));
});

test('тестовый выпуск разрешает запись только под обычным внешним SC_UPGRADE_SCRATCH', async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'sc-upgrade-path-'));
    const previous = process.env.SC_UPGRADE_SCRATCH;
    const scratch = path.join(root, 'scratch');
    const packageDir = path.join(root, 'package');
    fs.mkdirSync(scratch);
    fs.mkdirSync(packageDir);
    const output = path.join(root, 'outside');
    t.after(() => {
        if (previous === undefined) delete process.env.SC_UPGRADE_SCRATCH;
        else process.env.SC_UPGRADE_SCRATCH = previous;
        fs.rmdirSync(packageDir);
        fs.rmdirSync(scratch);
        fs.rmdirSync(root);
    });
    const options = { packageDir, output, version: '0.17.0', publicKey: key, testOnly: true };
    process.env.SC_UPGRADE_SCRATCH = 'relative';
    await assert.rejects(() => buildRelease(options), /абсолютный SC_UPGRADE_SCRATCH/);
    process.env.SC_UPGRADE_SCRATCH = path.parse(root).root;
    await assert.rejects(() => buildRelease(options), /вне чекаута/);
    process.env.SC_UPGRADE_SCRATCH = scratch;
    await assert.rejects(() => buildRelease(options), /внутри SC_UPGRADE_SCRATCH/);
    assert.ok(!fs.existsSync(output));
});

test('тестовый NSIS прерывается до обновления, а установка блокирует передачу удаления профиля', () => {
    const macros = fs.readFileSync(path.resolve(__dirname, '../tools/release-installer.nsh'), 'utf8');
    assert.match(macros, /!macro preInit\s+!ifndef BUILD_UNINSTALLER\s+!ifdef VOLNA_TEST_ONLY\s+SetErrorLevel 1\s+Quit/);
    assert.match(macros, /!macro customCheckAppRunning\s+!ifdef VOLNA_TEST_ONLY\s+;[^\n]*\n\s*SetErrorLevel 1\s+Quit\s+!endif/);
    assert.match(macros, /nsProcess::FindProcess/);
    assert.doesNotMatch(macros, /nsProcess::KillProcess|taskkill/i);
    assert.match(macros, /\$\{If\} \$\{isDeleteAppData\}\s+SetErrorLevel 1\s+Quit/);
    assert.match(macros, /!macro customUnInit[\s\S]*?"--delete-app-data"[\s\S]*?SetErrorLevel 1\s+Quit/);
    assert.match(macros, /Software\\Classes\\soundcloud-desktop/);
    assert.match(macros, /"\$INSTDIR\\\$\{PRODUCT_FILENAME\}\.exe" -- "%1"/);
    assert.match(macros, /!macro customUnInstall\s+\$\{IfNot\} \$\{isUpdated\}[\s\S]*?ReadRegStr[\s\S]*?DeleteRegKey/);
    assert.doesNotMatch(macros, /^[ \t]*(?:RMDir|Delete|ExecWait|Exec)\b/im);
});

test('NSIS открывает окно только при тихом обновлении с перезапуском', () => {
    const tools = path.resolve(__dirname, '../tools');
    const progress = fs.readFileSync(path.join(tools, 'update-progress.nsh'), 'utf8');
    const installer = fs.readFileSync(path.join(tools, 'release-installer.nsh'), 'utf8');
    assert.match(progress, /^!ifndef BUILD_UNINSTALLER/);
    assert.match(progress, /\$\{If\} \$\{Silent\}\s+\$\{AndIf\} \$\{isUpdated\}\s+\$\{AndIf\} \$\{isForceRun\}\s+Call VolnaStartProgressWindow/);
    assert.match(installer, /!macro customInit\s+!insertmacro VolnaBeginProgress\s+!macroend/);
    assert.match(installer, /!macro customFiles_x64\s+!insertmacro VolnaProgressStage finishing\s+!macroend/);
    assert.match(installer, /\$\{Loop\}\s+!ifndef BUILD_UNINSTALLER\s+!insertmacro VolnaProgressStage installing/);
    assert.match(installer, /!insertmacro VolnaFinishProgress done\s+!macroend/);
});

test('NSIS закрывает своё окно перед выходом при ошибке старого деинсталлятора', () => {
    const tools = path.resolve(__dirname, '../tools');
    const installer = fs.readFileSync(path.join(tools, 'release-installer.nsh'), 'utf8');
    for (const macro of ['customUnInstallCheck', 'customUnInstallCheckCurrentUser']) {
        assert.match(installer, new RegExp(`!macro ${macro}\\s+!insertmacro VolnaCheckUninstallResult\\s+!macroend`));
    }
    const result = /!macro VolnaCheckUninstallResult([\s\S]*?)!macroend/.exec(installer)?.[1];
    assert.ok(result);
    assert.match(result, /IfErrors 0 \+3\s+DetailPrint [^\n]+\s+Return/);
    assert.match(result, /\$\{If\} \$R0 != 0\s+!insertmacro VolnaFinishProgress failed\s+MessageBox [^\n]+\$R0[^\n]*\s+DetailPrint [^\n]+\s+SetErrorLevel 2\s+Quit/);

    const progress = fs.readFileSync(path.join(tools, 'update-progress.nsh'), 'utf8');
    assert.match(progress, /WaitForSingleObject\(p \$VolnaProgressProcess, i 1500\) i\.r0'\s+\$\{If\} \$0 = 258[^\n]*\s+System::Call 'kernel32::TerminateProcess\(p \$VolnaProgressProcess, i 1\)'\s+System::Call 'kernel32::WaitForSingleObject\(p \$VolnaProgressProcess, i 250\)'/);
});

test('собирает и статически извлекает совместимый тестовый комплект', {
    skip: !process.env.SC_UPGRADE_SCRATCH || !process.env.VOLNA_RELEASE_FIXTURE || !process.env.VOLNA_RELEASE_7Z,
}, async t => {
    const lab = fs.realpathSync.native(process.env.SC_UPGRADE_SCRATCH);
    const packageDir = fs.realpathSync.native(process.env.VOLNA_RELEASE_FIXTURE);
    const fixturePath = path.relative(lab, packageDir);
    assert.ok(fixturePath && !fixturePath.startsWith('..') && !path.isAbsolute(fixturePath));
    const temporary = fs.mkdtempSync(path.join(lab, 'release-test-'));
    t.after(() => {
        const resolved = fs.realpathSync.native(temporary);
        assert.match(path.relative(lab, resolved), /^release-test-[a-z0-9]+$/i);
        fs.rmSync(resolved, { recursive: true });
    });
    const original = path.join(packageDir, 'SHA256SUMS');
    const before = fs.readFileSync(original);
    const output = path.join(temporary, 'out');
    const version = '0.17.0';
    const result = await buildRelease({ packageDir: packageDir.replaceAll('\\', '/'), output, version, publicKey: key, testOnly: true });
    const filename = 'soundcloud-desktop-' + version + '-setup-x64.exe';
    assert.deepEqual(result, {
        installer: path.join(output, filename), blockmap: path.join(output, filename + '.blockmap'),
        latest: path.join(output, 'latest.yml'),
    });
    assert.deepEqual(fs.readdirSync(output).sort(), [filename, filename + '.blockmap', 'latest.yml'].sort());
    await assert.rejects(() => buildRelease({ packageDir, output, version, publicKey: key, testOnly: true }), { code: 'EEXIST' });
    const { checkLegacy } = require('../tools/upgrade.cjs');
    await checkLegacy({ version, filename, yaml: fs.readFileSync(result.latest, 'utf8'), bytes: fs.readFileSync(result.installer),
        blockmap: fs.readFileSync(result.blockmap) });

    const sevenZip = process.env.VOLNA_RELEASE_7Z;
    assert.ok(path.isAbsolute(sevenZip));
    const extract = path.join(temporary, 'extract');
    const nested = '$PLUGINSDIR\\app-64.7z';
    const progress = '$PLUGINSDIR\\update-progress.exe';
    execFileSync(sevenZip, ['x', result.installer, nested, progress, '-o' + extract, '-y']);
    const progressBytes = fs.readFileSync(path.join(extract, progress));
    assert.equal(progressBytes.subarray(0, 2).toString('ascii'), 'MZ');
    const files = path.join(temporary, 'files');
    execFileSync(sevenZip, ['x', path.join(extract, nested), '-o' + files, '-y']);
    assert.ok(!fs.existsSync(path.join(files, 'update-progress.exe')));
    const marker = fs.readFileSync(path.join(files, 'rust-channel.json'));
    assert.deepEqual(JSON.parse(marker), { schema: 1, version, publicKey: key, testOnly: true });
    const expected = parseManifest(before);
    expected.set('SoundCloud.exe', expected.get('SoundCloudDesktop.exe'));
    expected.set('rust-channel.json', digest(marker));
    expected.delete('SoundCloudDesktop.exe');
    const sums = parseManifest(fs.readFileSync(path.join(files, 'SHA256SUMS')));
    assert.deepEqual(sums, expected);
    const extractedFiles = fs.readdirSync(files, { recursive: true, withFileTypes: true })
        .filter(file => file.isFile()).map(file => path.relative(files, path.join(file.parentPath, file.name)).replaceAll('\\', '/'));
    assert.deepEqual(extractedFiles.sort(), [...sums.keys(), 'SHA256SUMS'].sort());
    for (const [file, hash] of sums) assert.equal(digest(fs.readFileSync(path.join(files, file))), hash, file);
    assert.deepEqual(fs.readFileSync(original), before);
});
