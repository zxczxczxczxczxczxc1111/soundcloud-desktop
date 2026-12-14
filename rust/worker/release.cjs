'use strict';

const { createHash, createPublicKey, randomUUID, verify } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, isAbsolute, join, parse, sep } = require('node:path');

const repo = '/zxczxczxczxczxczxc1111/soundcloud-desktop/releases';
const manifestName = 'soundcloud-rust-update.json';
const manifestUrl = `https://github.com${repo}/latest/download/${manifestName}`;
const releaseHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com',
    'github-releases.githubusercontent.com']);
const keys = ['schema', 'version', 'filename', 'size', 'sha512', 'signature'];
const channelKeys = ['schema', 'version', 'publicKey', 'testOnly'];
const messageLimit = 16 * 1024;
const installerLimit = 512 * 1024 * 1024;
const retryInterval = 24 * 60 * 60 * 1000;
const version = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const assetId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const device = /^(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i;
const windows = process.platform === 'win32';
const inflight = new Set();
const fail = code => { throw new Error(code); };
const check = (condition, code) => { if (!condition) fail(code); };
const samePath = (a, b) => windows ? a.toLowerCase() === b.toLowerCase() : a === b;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const sameStamp = (a, b) => sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const noFollow = fs.constants.O_NOFOLLOW ?? 0;
const qa = () => process.env.SC_DESKTOP_QA === '1';
const ownFields = (value, fields) => !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function versionOrder(left, right) {
    const a = left.split('.').map(Number);
    const b = right.split('.').map(Number);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

function ordinary(file, type, links = 1n) {
    const info = fs.lstatSync(file, { bigint: true });
    check(info[type]() && !info.isSymbolicLink() && samePath(fs.realpathSync.native(file), file), 'update-path');
    if (type === 'isFile') check(info.nlink === links, 'update-path');
    return info;
}

function localDirectory(input) {
    check(typeof input === 'string', 'update-path');
    const value = windows && /^\\\\\?\\[a-z]:\\/i.test(input) ? input.slice(4) : input;
    const root = parse(value).root;
    check(isAbsolute(value) && (!windows || /^[a-z]:\\$/i.test(root)), 'update-path');
    let path = root;
    ordinary(path, 'isDirectory');
    for (const part of value.slice(root.length).split(sep)) {
        check(part && part !== '.' && part !== '..' && (!windows ||
            !(/[<>:"|?*\/\p{Cc}]|[ .]$/u.test(part) || device.test(part))), 'update-path');
        path = join(path, part);
        ordinary(path, 'isDirectory');
    }
    return path;
}

function childDirectory(parent, name, create) {
    const path = join(parent, name);
    if (create) {
        try { fs.mkdirSync(path); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    return { path, stamp: ordinary(path, 'isDirectory') };
}

function updateDirectory(directory, create) {
    const storage = localDirectory(directory);
    check(samePath(basename(storage), 'StorageV1'), 'update-path');
    return childDirectory(storage, 'Updates', create);
}

function bytesOf(value, length) {
    if (typeof value !== 'string' || value.length !== Math.ceil(length / 3) * 4) return null;
    const decoded = Buffer.from(value, 'base64');
    return decoded.length === length && decoded.toString('base64') === value ? decoded : null;
}

function channelKey(channel) {
    check(channel?.schema === 1 && typeof channel.version === 'string' && version.test(channel.version) &&
        typeof channel.testOnly === 'boolean', 'update-channel');
    const der = bytesOf(channel.publicKey, 44);
    check(der, 'update-channel');
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    check(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'der', type: 'spki' }).equals(der), 'update-channel');
    return key;
}

function record(bytes, fields) {
    let result;
    let text;
    try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        result = JSON.parse(text);
    } catch { fail('update-json'); }
    check(result && typeof result === 'object' && !Array.isArray(result), 'update-json');
    if (fields) {
        const names = [...text.matchAll(/(?:^|[{,])\s*"([a-z0-9]+)"\s*:/gi)].map(match => match[1]);
        check(Object.keys(result).length === fields.length && names.length === fields.length &&
            fields.every(key => Object.hasOwn(result, key) && names.includes(key)), 'update-json');
    }
    return result;
}

function inspectFile(file, limit, read) {
    const before = ordinary(file, 'isFile');
    check(before.size > 0n && before.size <= BigInt(limit), 'update-size');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | noFollow);
    try {
        const opened = fs.fstatSync(fd, { bigint: true });
        check(opened.isFile() && opened.nlink === 1n && sameStamp(before, opened), 'update-changed');
        const value = read(fd, Number(opened.size));
        const after = fs.fstatSync(fd, { bigint: true });
        check(after.nlink === 1n && sameStamp(opened, after) && sameStamp(after, ordinary(file, 'isFile')), 'update-changed');
        return { value, stamp: after };
    } finally { fs.closeSync(fd); }
}

function readSmall(file) {
    return inspectFile(file, messageLimit, (fd, size) => {
        const bytes = Buffer.alloc(size);
        for (let done = 0; done < size;) {
            const count = fs.readSync(fd, bytes, done, size - done, done);
            check(count > 0, 'update-changed');
            done += count;
        }
        return bytes;
    });
}

function readDocument(file, fields) {
    const { value: bytes, stamp } = readSmall(file);
    return { value: record(bytes, fields), stamp };
}

function installedChannel(legacyDirectory) {
    try {
        const legacy = localDirectory(legacyDirectory);
        check(samePath(basename(legacy), 'legacy') && samePath(basename(dirname(legacy)), 'worker'), 'update-path');
        const root = dirname(dirname(legacy));
        ordinary(join(root, 'SoundCloud.exe'), 'isFile');
        const { value: location } = readSmall(join(root, 'rust-install-location.txt'));
        check(location.length >= 4 && location.readUInt16LE(0) === 0xfeff, 'update-installation');
        const recorded = new TextDecoder('utf-16le', { fatal: true }).decode(location.subarray(2)).replace(/\r?\n$/, '');
        check(samePath(localDirectory(recorded), root), 'update-installation');
        const { value } = readDocument(join(root, 'rust-channel.json'), channelKeys);
        channelKey(value);
        return value;
    } catch { return null; }
}

function signedBytes({ schema, version, filename, size, sha512 }) {
    return Buffer.from('soundcloud-desktop/rust-update/v1\0' + JSON.stringify({ schema, version, filename, size, sha512 }), 'utf8');
}

function checkedManifest(value, key) {
    check(ownFields(value, keys) && value.schema === 1 && typeof value.version === 'string' && version.test(value.version) &&
        value.filename === `soundcloud-desktop-${value.version}-setup-x64.exe` &&
        Number.isSafeInteger(value.size) && value.size > 0 && value.size <= installerLimit &&
        bytesOf(value.sha512, 64), 'update-manifest');
    const signature = bytesOf(value.signature, 64);
    check(signature && verify(null, signedBytes(value), key, signature), 'update-signature');
    return value;
}

function allowed(url, name, release) {
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash || url.href.length > 8192) return false;
    if (url.hostname === 'github.com') {
        const base = `${repo}/download/v`;
        if (url.search) return false;
        if (release !== null) return url.pathname === `${base}${release}/${name}`;
        if (url.pathname === `${repo}/latest/download/${name}`) return true;
        const path = url.pathname.slice(base.length).split('/');
        return url.pathname.startsWith(base) && path.length === 2 && version.test(path[0]) && path[1] === name;
    }
    return releaseHosts.has(url.hostname) && /^\/github-production-release-asset(?:-[a-z0-9]+)?\/[^/]/.test(url.pathname);
}

async function fetchFile(fetchRelease, url, name, release, signal) {
    let target = new URL(url);
    for (let remaining = 4; remaining >= 0; remaining--) {
        signal.throwIfAborted();
        check(allowed(target, name, release), 'update-redirect');
        const response = await fetchRelease(target.href, { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' });
        if (response.status === 200 && !response.redirected && response.body) return response;
        await response.body?.cancel().catch(() => undefined);
        check(!response.redirected && [301, 302, 303, 307, 308].includes(response.status), 'update-download');
        const location = response.headers.get('location');
        check(location && location.length <= 8192, 'update-redirect');
        target = new URL(location, target);
    }
    fail('update-redirect');
}

function activeSignal(signal, timeout) {
    const limit = AbortSignal.timeout(timeout);
    return signal ? AbortSignal.any([signal, limit]) : limit;
}

async function manifestFromNetwork(channel, key, fetchRelease, signal) {
    const request = activeSignal(signal, 15000);
    const response = await fetchFile(fetchRelease, manifestUrl, manifestName, null, request);
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
        request.throwIfAborted();
        bytes += chunk.length;
        check(bytes <= messageLimit, 'update-size');
        chunks.push(chunk);
    }
    request.throwIfAborted();
    const manifest = checkedManifest(record(Buffer.concat(chunks, bytes), keys), key);
    return versionOrder(manifest.version, channel.version) > 0 ? manifest : null;
}

function payloadPath(updates, { id, manifest }) {
    const asset = childDirectory(updates.path, '.asset-' + id, false);
    return join(asset.path, manifest.filename);
}

function verifyPayload(file, manifest) {
    const { stamp } = inspectFile(file, manifest.size, (fd, size) => {
        check(size === manifest.size, 'update-size');
        const buffer = Buffer.allocUnsafe(256 * 1024);
        const hash = createHash('sha512');
        for (let done = 0; done < size;) {
            const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - done), done);
            check(count > 0, 'update-changed');
            hash.update(buffer.subarray(0, count));
            done += count;
        }
        check(hash.digest('base64') === manifest.sha512, 'update-hash');
    });
    return stamp;
}

function prepareRun(source, target, manifest, verified, remember) {
    let owned;
    const { stamp } = inspectFile(source, manifest.size, (input, size) => {
        check(size === manifest.size, 'update-size');
        const output = fs.openSync(target, 'wx');
        try {
            owned = fs.fstatSync(output, { bigint: true });
            remember(owned);
            const buffer = Buffer.allocUnsafe(256 * 1024);
            for (let done = 0; done < size;) {
                const count = fs.readSync(input, buffer, 0, Math.min(buffer.length, size - done), done);
                check(count > 0, 'update-changed');
                for (let written = 0; written < count;) {
                    const bytes = fs.writeSync(output, buffer, written, count - written);
                    check(bytes > 0, 'update-write');
                    written += bytes;
                }
                done += count;
            }
            fs.fsyncSync(output);
        } finally { fs.closeSync(output); }
    });
    check(sameStamp(verified, stamp), 'update-changed');
    const prepared = verifyPayload(target, manifest);
    check(sameFile(owned, prepared), 'update-changed');
    return prepared;
}

function pending(updates, key) {
    const file = join(updates.path, 'pending.json');
    try {
        const { value, stamp } = readDocument(file);
        check(ownFields(value, ['id', 'manifest']) && typeof value.id === 'string' && assetId.test(value.id), 'update-state');
        return { file, stamp, id: value.id, manifest: checkedManifest(value.manifest, key) };
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function recoverablePending(updates, key) {
    const file = join(updates.path, 'pending.json');
    const stamp = optionalOrdinary(file, 'isFile');
    if (!stamp) return null;
    try { return pending(updates, key); }
    catch (error) {
        check(sameStamp(stamp, ordinary(file, 'isFile')), 'update-changed');
        const invalid = ['update-json', 'update-state', 'update-manifest', 'update-signature', 'update-size'];
        if (!invalid.includes(error.message)) throw error;
        return { file, stamp, invalid: true };
    }
}

function optionalOrdinary(file, type, links = 1n) {
    try { return ordinary(file, type, links); }
    catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function unchangedDirectory(updates) {
    check(sameFile(updates.stamp, ordinary(updates.path, 'isDirectory')), 'update-changed');
}

function removeFile(file, stamp, links = 1n) {
    if (!stamp || stamp.ino === 0n) return false;
    const now = optionalOrdinary(file, 'isFile', links);
    if (!now || !sameFile(stamp, now)) return false;
    fs.unlinkSync(file);
    return true;
}

function clearPending(updates, entry) {
    if (!entry) return false;
    unchangedDirectory(updates);
    const now = optionalOrdinary(entry.file, 'isFile');
    if (!now || !sameStamp(entry.stamp, now)) return false;
    return removeFile(entry.file, now);
}

function pendingUpdate({ directory, channel }) {
    if (qa() || channel?.testOnly) return null;
    try {
        const key = channelKey(channel);
        const updates = updateDirectory(directory, false);
        const entry = pending(updates, key);
        if (!entry || versionOrder(entry.manifest.version, channel.version) <= 0) return null;
        verifyPayload(payloadPath(updates, entry), entry.manifest);
        return { version: entry.manifest.version };
    } catch { return null; }
}

function clearUpdate({ directory, channel }) {
    if (qa() || channel?.testOnly) return false;
    try {
        const key = channelKey(channel);
        const updates = updateDirectory(directory, false);
        const entry = pending(updates, key);
        if (!clearPending(updates, entry)) return false;
        cleanVerified(updates, '.asset-', entry);
        return true;
    } catch { return false; }
}

function writeMarker(updates, name, value, entry) {
    unchangedDirectory(updates);
    const file = join(updates.path, '.state-' + randomUUID() + '.tmp');
    const fd = fs.openSync(file, 'wx');
    let stamp;
    try {
        stamp = fs.fstatSync(fd, { bigint: true });
        fs.writeFileSync(fd, JSON.stringify(value), 'utf8');
        fs.fsyncSync(fd);
        unchangedDirectory(updates);
        const published = join(updates.path, name);
        if (entry) {
            check(sameStamp(entry.stamp, ordinary(published, 'isFile')), 'update-changed');
            fs.renameSync(file, published);
        } else {
            fs.linkSync(file, published);
            check(removeFile(file, stamp, 2n), 'update-changed');
        }
    } finally {
        fs.closeSync(fd);
        removeFile(file, stamp);
    }
}

function validPayload(updates, entry) {
    try { return verifyPayload(payloadPath(updates, entry), entry.manifest); }
    catch { return null; }
}

function reuseOrRetry(updates, entry, manifest) {
    if (!entry || entry.invalid || versionOrder(entry.manifest.version, manifest.version) < 0) return null;
    if (validPayload(updates, entry)) return { version: entry.manifest.version };
    check(entry.manifest.version === manifest.version, 'update-version');
    return null;
}

function quarantinePending(updates, entry) {
    unchangedDirectory(updates);
    check(sameStamp(entry.stamp, ordinary(entry.file, 'isFile')), 'update-changed');
    const path = join(updates.path, '.damaged-' + randomUUID());
    fs.mkdirSync(path);
    ordinary(path, 'isDirectory');
    fs.renameSync(entry.file, join(path, 'pending.json'));
}

async function writePayload(file, manifest, fetchRelease, signal, onProgress, remember) {
    const request = activeSignal(signal, 600000);
    const url = `https://github.com${repo}/download/v${manifest.version}/${manifest.filename}`;
    const response = await fetchFile(fetchRelease, url, manifest.filename, manifest.version, request);
    const length = response.headers.get('content-length');
    if (length !== null && length !== String(manifest.size)) {
        await response.body.cancel().catch(() => undefined);
        fail('update-size');
    }
    let output;
    try {
        output = await fs.promises.open(file, 'wx');
        remember(await output.stat({ bigint: true }));
        const hash = createHash('sha512');
        let total = 0;
        let percent = 0;
        onProgress(0);
        for await (const chunk of response.body) {
            request.throwIfAborted();
            total += chunk.length;
            check(total <= manifest.size, 'update-size');
            hash.update(chunk);
            await output.writeFile(chunk);
            const step = Math.min(99, Math.floor(total * 100 / manifest.size));
            if (step > percent) onProgress(percent = step);
        }
        request.throwIfAborted();
        check(total === manifest.size && hash.digest('base64') === manifest.sha512, 'update-hash');
        await output.sync();
    } finally {
        await output?.close();
        await response.body.cancel().catch(() => undefined);
    }
}

function cleanStage(stage, file, stamp) {
    try {
        if (!sameFile(stage.stamp, ordinary(stage.path, 'isDirectory'))) return;
        removeFile(file, stamp);
        fs.rmdirSync(stage.path);
    } catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
}

function cleanVerified(updates, prefix, entry) {
    if (!entry || !assetId.test(entry.id ?? '')) return;
    try {
        unchangedDirectory(updates);
        const directory = childDirectory(updates.path, prefix + entry.id, false);
        const file = join(directory.path, entry.manifest.filename);
        const stamp = verifyPayload(file, entry.manifest);
        unchangedDirectory(directory);
        if (removeFile(file, stamp)) fs.rmdirSync(directory.path);
    } catch { return; }
}

function cleanCompletedRun(directory, channel, key) {
    try {
        const updates = updateDirectory(directory, false);
        const entry = attempt(updates, key);
        if (entry && versionOrder(channel.version, entry.manifest.version) >= 0) cleanVerified(updates, '.run-', entry);
    } catch { return; }
}

async function downloadUpdate({ directory, channel, signal, checkOnly = false, onProgress = () => {}, fetchRelease = fetch }) {
    check(!qa() && channel?.testOnly === false, 'update-unavailable');
    const key = channelKey(channel);
    const storage = localDirectory(directory);
    check(samePath(basename(storage), 'StorageV1'), 'update-path');
    const id = windows ? storage.toLowerCase() : storage;
    check(checkOnly || !inflight.has(id), 'update-busy');
    if (!checkOnly) inflight.add(id);
    try {
        if (!checkOnly) cleanCompletedRun(storage, channel, key);
        const manifest = await manifestFromNetwork(channel, key, fetchRelease, signal);
        if (!manifest || checkOnly) return manifest ? { version: manifest.version } : null;
        signal?.throwIfAborted();
        const updates = updateDirectory(storage, true);
        const current = recoverablePending(updates, key);
        const ready = reuseOrRetry(updates, current, manifest);
        if (ready) return ready;
        const local = { id: randomUUID(), manifest };
        const path = join(updates.path, '.asset-' + local.id);
        fs.mkdirSync(path);
        const stage = { path, stamp: ordinary(path, 'isDirectory') };
        const file = join(path, manifest.filename);
        let stamp;
        let retained = false;
        try {
            await writePayload(file, manifest, fetchRelease, signal, onProgress, owned => { stamp = owned; });
            check(sameFile(stamp, verifyPayload(file, manifest)), 'update-changed');
            signal?.throwIfAborted();
            const previous = recoverablePending(updates, key);
            const raced = reuseOrRetry(updates, previous, manifest);
            if (raced) return raced;
            if (previous?.invalid) quarantinePending(updates, previous);
            writeMarker(updates, 'pending.json', local, previous?.invalid ? null : previous);
            retained = true;
            if (!previous?.invalid) cleanVerified(updates, '.asset-', previous);
            onProgress(100);
            return { version: manifest.version };
        } finally {
            if (!retained) cleanStage(stage, file, stamp);
        }
    } finally { if (!checkOnly) inflight.delete(id); }
}

function applicationChoice(directory) {
    let root = dirname(directory);
    if (/^account-\d\d$/.test(basename(root)) && basename(dirname(root)) === 'Accounts') {
        root = dirname(dirname(root));
    }
    if (basename(root) !== 'VolnaPreview' || basename(directory) !== 'StorageV1') return null;
    if (fs.realpathSync.native(directory).toLowerCase() !== directory.toLowerCase()) throw Error('update-profile');
    return join(root,'InstalledUpdatesV1.json');
}

function updatesEnabled(directory) {
    if (qa()) return false;
    try {
        const storage = localDirectory(directory);
        if (!samePath(basename(storage), 'StorageV1')) return false;
        const shared = applicationChoice(storage);
        if (shared && optionalOrdinary(shared, 'isFile') && readDocument(shared).value.enabled !== true) return false;
        const { value } = readDocument(join(storage, 'release-check.json'));
        return Object.hasOwn(value, 'enabled') && value.enabled === true;
    } catch { return false; }
}

function attempt(updates, key) {
    try {
        const { value, stamp } = readDocument(join(updates.path, 'attempted.json'));
        check(ownFields(value, ['at', 'id', 'manifest']) && Number.isSafeInteger(value.at) && value.at > 0 &&
            typeof value.id === 'string' && assetId.test(value.id), 'update-attempt');
        return { stamp, at: value.at, id: value.id, manifest: checkedManifest(value.manifest, key) };
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function recent(entry, requested) {
    return !!entry && entry.manifest.version === requested && Date.now() - entry.at < retryInterval;
}

function recentlyAttempted({ directory, channel, version: requested }) {
    try {
        if (qa() || channel?.testOnly || typeof requested !== 'string' || !version.test(requested)) return true;
        return recent(attempt(updateDirectory(directory, false), channelKey(channel)), requested);
    } catch (error) { return error.code !== 'ENOENT'; }
}

function claimUpdate({ directory, channel, mode = 'manual' }) {
    check(!qa() && channel?.testOnly === false && updatesEnabled(directory), 'update-unavailable');
    const updates = updateDirectory(directory, false);
    const key = channelKey(channel);
    const entry = pending(updates, key);
    check(entry && versionOrder(entry.manifest.version, channel.version) > 0, 'update-missing');
    const { manifest } = entry;
    const file = payloadPath(updates, entry);
    const asset = ordinary(dirname(file), 'isDirectory');
    const verified = verifyPayload(file, manifest);
    let previous;
    let damaged = false;
    try { previous = attempt(updates, key); }
    catch (error) {
        const invalid = ['update-json', 'update-attempt', 'update-manifest', 'update-signature', 'update-size'];
        if (mode !== 'manual' || !invalid.includes(error.message)) throw error;
        damaged = true;
    }
    check(mode === 'manual' || !recent(previous, manifest.version), 'update-recently-attempted');
    const id = randomUUID();
    const path = join(updates.path, '.run-' + id);
    fs.mkdirSync(path);
    const stage = { path, stamp: ordinary(path, 'isDirectory') };
    const target = join(path, manifest.filename);
    let stamp;
    try {
        stamp = prepareRun(file, target, manifest, verified, owned => { stamp = owned; });
        if (!damaged) writeMarker(updates, 'attempted.json', { at: Date.now(), id, manifest }, previous);
        check(clearPending(updates, entry) && sameStamp(verified, ordinary(file, 'isFile')), 'update-changed');
        removeFile(file, verified);
        if (previous && versionOrder(channel.version, previous.manifest.version) >= 0) cleanVerified(updates, '.run-', previous);
        try {
            if (sameFile(asset, ordinary(dirname(file), 'isDirectory'))) fs.rmdirSync(dirname(file));
        }
        catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
        return {
            file: target, directory: stage.path,
            verify() { check(sameStamp(stamp, verifyPayload(target, manifest)), 'update-changed'); },
            discard() { cleanStage(stage, target, stamp); },
        };
    } catch (error) {
        cleanStage(stage, target, stamp);
        throw error;
    }
}

module.exports = { applicationChoice, installedChannel, signedBytes, downloadUpdate, pendingUpdate, clearUpdate, recentlyAttempted, claimUpdate, updatesEnabled };
