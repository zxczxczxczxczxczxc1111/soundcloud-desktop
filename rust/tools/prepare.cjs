'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Script } = require('node:vm');
const { createHash } = require('node:crypto');

const project = path.resolve(__dirname, '..');
const desktop = path.resolve(project, '..');
const source = path.join(desktop, 'src');
const read = file => fs.readFileSync(path.join(project, file), 'utf8');

// Старая сборка tsc может принадлежать другой версии. Собираем из исходников в каталоге Cargo.
function compile(out) {
    const legacy = path.join(out, 'desktop-js');
    execFileSync(process.execPath, [
        path.join(desktop, 'node_modules/typescript/bin/tsc'), '-p', path.join(desktop, 'tsconfig.json'),
        '--outDir', legacy, '--sourceMap', 'false', '--noEmitOnError', '--pretty', 'false'
    ], { cwd: desktop, stdio: 'inherit', windowsHide: true });
    return legacy;
}

function prepare(out) {
    fs.mkdirSync(out, { recursive: true });
    const legacy = compile(out);
    const options = { legacy, source };
    const panels = require('./panels.cjs');
    const local = panels(options);
    new Script('(() => { "use strict";\n' + local + '\n})();', { filename: 'panel.js' });
    const script = '(()=>{"use strict";\n' + local.replace(/<\/script/gi, '<\\/script').replace(/\r\n?/g, '\n') + '\n})();';
    const digest = createHash('sha256').update(script).digest('base64');
    const policy = "default-src 'none'; script-src 'sha256-" + digest + "'; style-src 'unsafe-inline'; img-src https://*.sndcdn.com data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";
    const html = '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer">' +
        '<meta http-equiv="Content-Security-Policy" content="' + policy + '"><title>SoundCloud Desktop</title>' +
        '<style>html,body{margin:0;height:100%;overflow:hidden;background:transparent;color-scheme:dark}</style></head>' +
        '<body><script>' + script + '<\/script></body></html>';
    if (Buffer.byteLength(html) >= 2 * 1024 * 1024) throw Error('Локальная панель не помещается в WebView2');
    fs.writeFileSync(path.join(out, 'panel.html'), html);
    const layers = [
        read('src/desktop.js'),
        panels.site(options),
        require('./site.cjs')(options)
    ];
    if (layers.some(code => typeof code !== 'string' || !code.trim())) throw Error('Пустой модуль клиента');
    const code = layers.join('\n;\n');
    new Script('(() => { "use strict";\n' + code + '\n})();', { filename: 'desktop.js' });
    fs.writeFileSync(path.join(out, 'desktop.js'), code);
}

if (require.main === module) {
    if (!process.argv[2]) throw Error('Укажи папку для сборки');
    prepare(path.resolve(process.argv[2]));
}
module.exports = { compile, prepare };
