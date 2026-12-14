'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isBuiltin } = require('node:module');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const project = path.resolve(__dirname, '..');

// Берём только граф зависимостей сервисов. Исполняемые файлы Electron и тесты не поставляются.
function services(legacy, dest) {
    const visited = new Set();
    function copy(name) {
        const file = require.resolve(path.resolve(legacy, name));
        if (visited.has(file)) return;
        const relative = path.relative(legacy, file);
        if (relative.startsWith('..') || path.isAbsolute(relative) || !/\.(?:js|json)$/.test(file)) {
            throw Error('Зависимость вне папки сервисов');
        }
        visited.add(file);
        const target = path.join(dest, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(file, target, fs.constants.COPYFILE_EXCL);
        if (file.endsWith('.json')) return;
        for (const [, ref] of fs.readFileSync(file, 'utf8').matchAll(/\brequire\(["']([^"']+)["']\)/g)) {
            if (isBuiltin(ref)) continue;
            if (!ref.startsWith('.')) throw Error('Неожиданная внешняя зависимость ' + ref);
            copy(path.join(path.dirname(relative), ref));
        }
    }
    for (const name of [
        'services/libraryService', 'services/libraryWorker', 'services/waveJournal', 'services/waveShelf', 'services/diagnosticJournal',
        'services/updateService', 'services/awayTracker',
        'ipc/libraryIpc', 'ipc/radarIpc', 'ipc/waveIpc', 'history/recap', 'settings/validateSetting'
    ]) copy(name);
    return visited.size;
}

function packageDesktop(dir, qa) {
    if (fs.existsSync(dir)) throw Error('Для сборки нужна новая папка');
    const nodeHash = createHash('sha256').update(fs.readFileSync(process.execPath)).digest('hex');
    if (process.version !== 'v24.22.1' || nodeHash !== 'd702daa815eabbff763c7d3808e235cf031cf2ca70211b56847bc72f51e240e5') {
        throw Error('Для локального комплекта нужна проверенная сборка Node.js 24.22.1 для Windows x64');
    }
    const args = ['build', '--locked', '--offline', '--release', '--message-format=json-render-diagnostics',
        qa ? '--features=qa' : '--no-default-features'];
    const output = execFileSync('cargo', args, { cwd: project, windowsHide: true, encoding: 'utf8',
        env: { ...process.env, VOLNA_NODE_SHA256: nodeHash },
        maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
    const messages = output.trim().split(/\r?\n/).map(line => JSON.parse(line));
    const artifact = messages.find(row => row.executable && row.target.name === 'volnaplayer');
    const build = messages.find(row => row.reason === 'build-script-executed' && row.package_id === artifact?.package_id);
    if (!artifact || !build) throw Error('Не найден результат сборки Cargo');
    fs.mkdirSync(dir);
    const worker = path.join(dir, 'worker');
    fs.mkdirSync(worker);
    for (const name of fs.readdirSync(path.join(project, 'worker'))) {
        if (name.endsWith('.cjs')) fs.copyFileSync(path.join(project, 'worker', name), path.join(worker, name));
    }
    fs.accessSync(path.join(worker, 'server.cjs'));
    const legacy = path.join(build.out_dir, 'desktop-js');
    const dest = path.join(worker, 'legacy');
    const count = services(legacy, dest);
    const { reader } = require('./worker-package.cjs').stage({
        legacy, dest, worker, desktop: path.resolve(project, '..'),
    });
    const runtime = path.join(dir, 'runtime');
    fs.mkdirSync(runtime);
    fs.copyFileSync(process.execPath, path.join(runtime, 'node.exe'));
    fs.copyFileSync(path.join(__dirname, 'node-v24.22.1-LICENSE.txt'), path.join(runtime, 'LICENSE.txt'));
    fs.copyFileSync(path.join(__dirname, 'Backup.ps1'), path.join(dir, 'Backup.ps1'));
    fs.copyFileSync(path.join(project, 'assets/EasyList-NOTICE.txt'), path.join(dir, 'EasyList-NOTICE.txt'));
    fs.copyFileSync(path.join(project, 'src/ui/fonts/OFL.txt'), path.join(dir, 'Onest-OFL.txt'));
    const target = path.join(dir, qa ? 'VolnaPlayer.exe' : 'SoundCloudDesktop.exe');
    fs.copyFileSync(artifact.executable, target);
    const sums = fs.readdirSync(dir, { recursive: true }).sort().filter(file => fs.statSync(path.join(dir, file)).isFile())
        .map(file => createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex') + '  ' + file);
    fs.writeFileSync(path.join(dir, 'SHA256SUMS'), sums.join('\n') + '\n');
    console.log(target, count, 'модулей сервисов, classic-level:', reader, 'файлов');
}
if (require.main === module) {
    if (!process.argv[2] || (process.argv[3] && process.argv[3] !== '--qa')) throw Error('package.cjs <dir> [--qa]');
    packageDesktop(path.resolve(process.argv[2]), process.argv[3] === '--qa');
}
module.exports = { services };
