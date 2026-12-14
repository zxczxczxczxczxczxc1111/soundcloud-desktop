'use strict';

// Сборка никогда не публикует выпуск. Один комплект предназначен и для последнего
// Electron, и для уже установленных Rust-клиентов с тем же открытым ключом.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { createRequire } = require('node:module');
const legacy = createRequire(path.resolve(__dirname, '../../package.json'));
const { GitHubProvider } = legacy('electron-updater/out/providers/GitHubProvider.js');
const { findFile } = legacy('electron-updater/out/providers/Provider.js');
const semver = createRequire(legacy.resolve('electron-updater/out/providers/GitHubProvider.js'))('semver');
const { name, build } = legacy('./package.json');
const fromVersion = '0.16.2';
const repository = 'zxczxczxczxczxczxc1111/soundcloud-desktop';
const descriptor = 'soundcloud-rust-update.json';
const hash = (bytes, algorithm, encoding) => crypto.createHash(algorithm).update(bytes).digest(encoding);
const assert = (ok, message) => { if (!ok) throw Error(message); };

// Подставляется только доставка. Разбор Atom, latest.yml, URL exe и карты блоков
// производится тем же провайдером, который использован в клиенте 0.16.2.
async function checkLegacy({version, filename, yaml, bytes, blockmap}) {
    assert(name === 'soundcloud-desktop' && build.publish.provider === 'github' &&
        build.publish.owner + '/' + build.publish.repo === repository, 'Изменился исходный канал');
    assert(semver.valid(version) === version && semver.gt(version, fromVersion) &&
        /^\d+\.\d+\.\d+$/.test(version), 'Нужна новая стабильная версия');
    assert(filename === 'soundcloud-desktop-' + version + '-setup-x64.exe', 'Неожиданное имя установщика');
    const base = '/' + repository + '/releases';
    const tag = 'v' + version;
    const download = base + '/download/' + tag + '/';
    const executor = { async request({protocol,hostname,path: location}) {
        assert(protocol === 'https:' && hostname === 'github.com', 'Неверный сервер обновлений');
        const resource = location.split('?')[0];
        if (resource === base + '.atom') return '<feed><entry><title>SoundCloud</title><link href="https://github.com' +
            base + '/tag/' + tag + '"/><content>Upgrade</content></entry></feed>';
        if (resource === base + '/latest') return JSON.stringify({tag_name:tag});
        if (resource === download + 'latest.yml') return yaml;
        throw Error('Неожиданный запрос старого клиента');
    }};
    const provider = new GitHubProvider(build.publish,
        {allowPrerelease:false,currentVersion:semver.parse(fromVersion),fullChangelog:false},
        {platform:'win32',executor});
    const info = await provider.getLatestVersion();
    const files = provider.resolveFiles(info);
    const exe = findFile(files,'exe');
    const sha512 = hash(bytes,'sha512','base64');
    assert(info.tag === tag && info.version === version && files.length === 1 && exe &&
        exe.url.href === 'https://github.com' + download + filename &&
        exe.info.sha512 === sha512 && exe.info.size === bytes.length && info.sha512 === sha512 &&
        info.path === filename && info.stagingPercentage === undefined && !info.packages, 'Electron выбрал неверный пакет');
    const [,map] = provider.getBlockMapFiles(exe.url,fromVersion,version);
    assert(map.href === exe.url.href + '.blockmap', 'Неверная ссылка на карту блоков');
    const data = JSON.parse(gunzipSync(blockmap, {maxOutputLength:16 * 1024 * 1024}));
    assert(data.version === '2' && data.files.length === 1 && data.files[0].offset === 0 &&
        data.files[0].sizes.length === data.files[0].checksums.length &&
        data.files[0].sizes.every(n=>Number.isSafeInteger(n) && n>0) &&
        data.files[0].sizes.reduce((n,v)=>n+v,0) === bytes.length, 'Карта блоков не соответствует установщику');
    return {schema:1,version,filename,size:bytes.length,sha512};
}

function publicPart(key) {
    assert(key.type === 'private' && key.asymmetricKeyType === 'ed25519', 'Нужен ключ подписи Ed25519');
    return crypto.createPublicKey(key).export({format:'der',type:'spki'}).toString('base64');
}

async function assemble({packageDir, output, version, privateKey, expectedPublicKey, testOnly}) {
    const publicKey = publicPart(privateKey);
    assert(typeof testOnly === 'boolean' && (testOnly || publicKey === expectedPublicKey), 'Ключ выпуска не совпадает');
    assert(semver.valid(version) === version && semver.gt(version,fromVersion) && /^\d+\.\d+\.\d+$/.test(version),
        'Укажи новую стабильную версию');
    const { buildRelease } = require('./release-package.cjs');
    const { signedBytes } = require('../worker/release.cjs');
    const paths = await buildRelease({packageDir,output,version,publicKey,testOnly});
    const {installer,blockmap,latest} = paths;
    const filename = path.basename(installer);
    const bytes = fs.readFileSync(installer);
    const meta = await checkLegacy({version,filename,bytes,blockmap:fs.readFileSync(blockmap),
        yaml:fs.readFileSync(latest,'utf8')});
    const body = signedBytes(meta);
    const signature = crypto.sign(null,body,privateKey);
    assert(crypto.verify(null,body,crypto.createPublicKey(privateKey),signature), 'Подпись не прошла проверку');
    const manifest = path.join(output,descriptor);
    fs.writeFileSync(manifest, JSON.stringify({...meta,signature:signature.toString('base64')})+'\n',{flag:'wx'});
    const checksums = [installer,blockmap,latest,manifest].map(file=>
        hash(fs.readFileSync(file),'sha256','hex') + '  ' + path.basename(file) + '\n').join('');
    fs.writeFileSync(path.join(output,'SHA256SUMS'),checksums,{flag:'wx'});
    return {...paths,manifest,publicKey,version};
}

if (require.main === module) {
    (async()=>{
        const [mode,packageDir,output,version,...rest] = process.argv.slice(2);
        assert(['--test','--release'].includes(mode) && !rest.length && packageDir && output && version,
            'node tools/upgrade.cjs --test|--release <полный путь к комплекту> <новый каталог> <версия>');
        const testOnly = mode === '--test';
        let privateKey, expectedPublicKey;
        if (testOnly) privateKey = crypto.generateKeyPairSync('ed25519').privateKey;
        else {
            const keyFile = process.env.SC_RELEASE_KEY;
            const pin = path.join(__dirname,'release-public-key.txt');
            assert(keyFile && path.isAbsolute(keyFile) && fs.existsSync(pin),
                'Нужны внешний ключ SC_RELEASE_KEY и проверенный открытый ключ tools/release-public-key.txt');
            const file = fs.realpathSync.native(keyFile);
            const relative = path.relative(fs.realpathSync.native(path.resolve(__dirname,'../..')),file);
            assert((path.isAbsolute(relative) || relative.startsWith('..'+path.sep)) &&
                fs.statSync(file).isFile() && fs.statSync(file).size < 16384, 'Закрытый ключ должен храниться вне проекта');
            expectedPublicKey = fs.readFileSync(pin,'utf8').trim();
            privateKey = crypto.createPrivateKey(fs.readFileSync(file));
        }
        await assemble({packageDir,output,version,privateKey,expectedPublicKey,testOnly});
        console.log(testOnly?'Проверочный пакет. Не публиковать.':'Локальный пакет выпуска проверен.');
    })().catch(error=>{console.error(error.message);process.exitCode=1;});
}
module.exports = {checkLegacy,assemble,publicPart};
