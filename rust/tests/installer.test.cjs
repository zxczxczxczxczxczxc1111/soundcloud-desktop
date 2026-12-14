'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createHash } = require('node:crypto');
const { parseManifest, checkRelease, inspectPackage, compilePayload, buildInstaller } = require('../tools/installer.cjs');

const sum = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = '0'.repeat(64);

function fakeExe(markers = '') {
    const binary = Buffer.alloc(512);
    binary.writeUInt16LE(0x5a4d, 0);
    binary.writeUInt32LE(64, 60);
    binary.writeUInt32LE(0x4550, 64);
    binary.writeUInt16LE(0x8664, 68);
    binary.writeUInt16LE(0x20b, 88);
    binary.write('VolnaPreview StorageV1 const VOLNA_QA = ' + markers, 96);
    binary.write('name="Microsoft.Windows.Common-Controls" version="6.0.0.0" requestedExecutionLevel level="asInvoker"', 260);
    return binary;
}

test('пакет без зависимости TaskDialogIndirect не проходит сборку',()=>{
    const bytes=fakeExe();
    bytes.fill(0,260);
    assert.throws(()=>checkRelease(bytes),/Common Controls 6/);
});

function fixture(t) {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'volna-nsis-test-'));
    const installDir = path.join(root, 'package');
    fs.mkdirSync(installDir);
    const exe = path.join(installDir, 'SoundCloudDesktop.exe');
    const localSums = path.join(installDir, 'SHA256SUMS');
    const files = fakeExe();
    fs.writeFileSync(exe, files);
    fs.writeFileSync(localSums, sum(files) + '  SoundCloudDesktop.exe\n');
    t.after(() => {
        for (const name of fs.readdirSync(installDir)) fs.unlinkSync(path.join(installDir, name));
        fs.rmdirSync(installDir);
        const out = path.join(root, 'existing.exe');
        if (fs.existsSync(out)) fs.unlinkSync(out);
        fs.rmdirSync(root);
    });
    return { root, installDir, exe, localSums };
}

test('reads package hashes with Windows and portable separators', () => {
    const manifest = Buffer.from(digest + '  runtime\\node.exe\r\n' + digest + '  worker/server.cjs\r\n');
    assert.deepEqual([...parseManifest(manifest)], [['runtime/node.exe', digest], ['worker/server.cjs', digest]]);
    for (const name of ['../foreign', './app', 'runtime/../node.exe', 'runtime//node.exe', 'C:\\foreign',
        '\\\\server\\file', 'file.exe:alt', 'file.exe.', 'NUL.exe', 'worker/AUX/file.exe',
        'file with spaces.js', 'payload.nsh$', 'SHA256SUMS']) {
        assert.throws(() => parseManifest(Buffer.from(digest + '  ' + name + '\n')), name);
    }
    assert.throws(() => parseManifest(Buffer.from(digest + '  App.exe\n' + digest + '  app.EXE\n')), /Дублирующийся/);
    assert.throws(() => parseManifest(Buffer.from('fake  App.exe\n')), /Некорректная запись/);
});

test('rejects renamed QA and unrelated executables', () => {
    assert.doesNotThrow(() => checkRelease(fakeExe()));
    assert.throws(() => checkRelease(fakeExe('Беззвучная проверка')), /QA/);
    assert.throws(() => checkRelease(fakeExe('diagnostics.jsonl')), /QA/);
    assert.throws(() => checkRelease(Buffer.alloc(512)), /64-битный/);
    const wrongMachine = fakeExe();
    wrongMachine.writeUInt16LE(0xaa64, 68);
    assert.throws(() => checkRelease(wrongMachine), /64-битный/);
});

test('rejects files outside the manifest, missing files and a changed digest', t => {
    const { installDir, exe, localSums } = fixture(t);
    const stray = path.join(installDir, 'notes.txt');
    fs.writeFileSync(stray, 'different product');
    assert.throws(() => inspectPackage(installDir), /Посторонний файл/);
    fs.unlinkSync(stray);
    fs.appendFileSync(localSums, digest + '  runtime\\node.exe\n');
    assert.throws(() => inspectPackage(installDir), /отсутствует/);
    const expected = fs.readFileSync(exe);
    fs.writeFileSync(localSums, sum(expected) + '  SoundCloudDesktop.exe\n');
    fs.appendFileSync(exe, 'changed');
    assert.throws(() => inspectPackage(installDir), /SHA-256 не совпадает/);
});

test('declines replacing an existing installer before running the compiler', t => {
    const { root, installDir } = fixture(t);
    const out = path.join(root, 'existing.exe');
    fs.writeFileSync(out, 'existing data');
    assert.throws(() => buildInstaller(installDir, out), /уже существует/);
    assert.equal(fs.readFileSync(out, 'utf8'), 'existing data');
    assert.throws(() => buildInstaller(installDir, 'relative.exe'), /абсолютных/);
    assert.throws(() => buildInstaller(installDir, path.join(installDir, 'next.exe')), /вне каталога/);
});

test('formats only exact payload paths and removes directories from deepest to shallowest', () => {
    const data = compilePayload({
        manifestHash: digest,
        files: ['SoundCloudDesktop.exe', 'worker/legacy/graph.js', 'worker/server.cjs'],
        dirs: ['worker', 'worker/legacy'],
        entries: new Map([['SoundCloudDesktop.exe', digest], ['worker/legacy/graph.js', digest], ['worker/server.cjs', digest]]),
    });
    assert.match(data, /File "package\\worker\\legacy\\graph\.js"/);
    assert.match(data, /Push "\$INSTDIR\\worker\\legacy\\graph\.js"\r\nPush "[0-9a-f]{64}"\r\nCall un\.RemoveOwned/);
    assert.match(data, /RMDir "\$INSTDIR\\worker\\legacy"\r\nRMDir "\$INSTDIR\\worker"/);
    assert.match(data, /!insertmacro RequireDirectory "\$INSTDIR\\worker\\legacy" un\.invalid_tree 1/);
    const script = fs.readFileSync(path.resolve(__dirname, '../tools/install.nsi'), 'utf8');
    assert.match(script, /^RequestExecutionLevel user$/m);
    assert.match(script, /FileSeek \$2 0 END/);
    assert.doesNotMatch(script + data, /^\s*(?:RMDir \/r|WriteReg\w* |DeleteReg\w* |Exec\w* )/im);
});
