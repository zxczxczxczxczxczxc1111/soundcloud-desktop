'use strict';

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = 'x86_64-pc-windows-msvc';
const nodeVersion = 'v24.22.1';
const nodeHash = 'd702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5';

function verifyNode() {
    if (process.version !== nodeVersion || process.platform !== 'win32' || process.arch !== 'x64' ||
        createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex') !== nodeHash) {
        throw new Error('Для сборки нужен проверенный Node.js 24.22.1 для Windows x64.');
    }
}

const [action, ...args] = process.argv.slice(2);
try {
    if (action === 'verify-node' && args.length === 0) {
        verifyNode();
        console.log('Node.js 24.22.1 Windows x64 и SHA-256 проверены.');
    } else if (action === 'package') {
        const qa = args[0] === '--qa';
        const output = args[qa ? 1 : 0];
        if (args.length !== (qa ? 2 : 1) || !output || output.startsWith('-')) {
            throw new Error('Укажите новую папку: pnpm build-win <путь> или pnpm build-win:qa <путь>.');
        }
        verifyNode();
        const options = [path.join(root, 'rust', 'tools', 'package.cjs'), path.resolve(output)];
        if (qa) options.push('--qa');
        const result = spawnSync(process.execPath, options, { cwd: root, stdio: 'inherit', windowsHide: true,
            env: { ...process.env, RUSTUP_TOOLCHAIN: 'stable-' + target, CARGO_BUILD_TARGET: target, CARGO_NET_OFFLINE: 'true' } });
        if (result.error) throw result.error;
        process.exitCode = result.status ?? 1;
    } else {
        throw new Error('Неизвестная команда подготовки Windows.');
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
