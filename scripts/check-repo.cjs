'use strict';

const { execFileSync, spawnSync } = require('node:child_process');
const { createPublicKey } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = fs.realpathSync.native(path.resolve(__dirname, '..'));
const gitOptions = { cwd: root, encoding: 'utf8' };
const publicKeyFile = 'rust/tools/release-public-key.txt';
const allowedText = new Set([
    'rust/assets/EasyList-NOTICE.txt',
    'rust/assets/easylist-domains.txt',
    'rust/tools/node-v24.22.1-LICENSE.txt',
    publicKeyFile,
]);
const ignoredFolders = /(^|\/)(docs|node_modules|build|tsc|target|target-[^/]+|dist|artifacts)(\/|$)/i;
const credentials = /(^|\/)(?:\.env(?:$|\.)|\.npmrc$|\.netrc$|\.pypirc$|credentials(?:\.toml|\.json)$|(?:private|signing)[-_.]?key(?:$|\.))/i;
const outputs = /\.(?:pem|pfx|p12|p8|ppk|key|jks|keystore|log|exe|dll|msi|msix|appx|dmg|appimage|deb|node|zip|7z|scbackup|blockmap)$/i;
const releaseMetadata = /(^|\/)(?:SHA256SUMS|latest\.ya?ml|soundcloud-rust-update\.json|rust-channel\.json|rust-install-location\.txt)$/i;

function fromGit(args) {
    return execFileSync('git', args, gitOptions);
}

function samePath(a, b) {
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function validPublicKey(text) {
    const match = /^([A-Za-z0-9+/]{59}=)(?:\r?\n)?$/.exec(text);
    if (!match) return false;
    try {
        const der = Buffer.from(match[1], 'base64');
        const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
        return match[1] === der.toString('base64') && der.length === 44 &&
            key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der);
    } catch { return false; }
}

function checkPublicKey(files) {
    if (files.includes(publicKeyFile) && !validPublicKey(fromGit(['show', ':' + publicKeyFile]))) return false;
    const file = path.join(root, publicKeyFile);
    try {
        const stat = fs.lstatSync(file);
        return stat.isFile() && stat.nlink === 1 && stat.size <= 62 && samePath(fs.realpathSync.native(file), file) &&
            validPublicKey(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return !files.includes(publicKeyFile);
    }
}

function checkRepo() {
    const checkout = fromGit(['rev-parse', '--show-toplevel']).trimEnd();
    if (!samePath(fs.realpathSync.native(checkout), root)) throw new Error('Проверку нужно запускать из корня чекаута SoundCloud Desktop.');
    const files = fromGit(['ls-files', '--cached', '-z']).split('\0').filter(Boolean);
    if (!files.length) throw new Error('Git не видит отслеживаемых файлов.');
    // Учитываем и принудительно добавленные файлы, игнорирование проверяем за пределами индекса.
    const ignored = spawnSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], { ...gitOptions, input: files.join('\0') + '\0' });
    if (ignored.error) throw ignored.error;
    if (ignored.status !== 0 && ignored.status !== 1) throw new Error('Не удалось проверить исключения Git.');
    const excluded = new Set(ignored.stdout.split('\0').filter(Boolean));
    const forbidden = files.filter(file => {
        if (excluded.has(file) || ignoredFolders.test(file) || credentials.test(file) || outputs.test(file) || releaseMetadata.test(file)) return true;
        if (!/\.(md|txt)$/i.test(file)) return false;
        return !/^(?:README\.md|LICENSE(?:\.txt)?)$/i.test(file) && !/(^|\/)fonts\/OFL\.txt$/.test(file) && !allowedText.has(file);
    });
    if (!checkPublicKey(files)) forbidden.push(publicKeyFile + ' (ожидается публичный ключ Ed25519 в base64 DER)');
    if (forbidden.length) {
        console.error('Недопустимые файлы в индексе или файле публичного ключа:\n' + [...new Set(forbidden)].map(file => JSON.stringify(file)).join('\n'));
        process.exitCode = 1;
    } else console.log('Состав отслеживаемых и добавленных в индекс файлов проверен.');
}

try { checkRepo(); }
catch (error) {
    console.error('Нужны Git в PATH и чекаут с индексом. ' + error.message);
    process.exitCode = 1;
}
