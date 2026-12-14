'use strict';

const fs = require('node:fs');
const { join } = require('node:path');
const { randomUUID } = require('node:crypto');
const { readLegacyPage, sanitizePage } = require('./legacy-page.cjs');

const pageFile = 'PageImportV1.json';
const limit = 2 * 1024 * 1024;
function ordinary(file, type) {
    const info = fs.lstatSync(file, {bigint:true});
    if (info.isSymbolicLink() || !info[type]() || fs.realpathSync.native(file).toLowerCase() !== file.toLowerCase() ||
        (type === 'isFile' && info.nlink !== 1n)) throw Error('legacy-page-path');
    return info;
}

function pageSettings(directory, user, localOwner) {
    const file = join(directory, pageFile);
    let info;
    try { info = ordinary(file, 'isFile'); }
    catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // Пока профиль R3 не дополнен, страница должна повторить запрос при следующем запуске.
        if (fs.existsSync(join(directory, 'FromElectronV1.json'))) throw Error('legacy-page-pending');
        return {values:{},claimLocal:localOwner === user};
    }
    if (info.size > BigInt(limit)) throw Error('legacy-page-size');
    const fd = fs.openSync(file, 'r');
    try {
        const held = fs.fstatSync(fd,{bigint:true});
        if (held.dev !== info.dev || held.ino !== info.ino || held.size !== info.size) throw Error('legacy-page-changed');
        const bytes = Buffer.alloc(Number(info.size) + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = fs.readSync(fd, bytes, length, bytes.length - length, length);
            if (!count) break;
            length += count;
        }
        if (length !== Number(info.size)) throw Error('legacy-page-changed');
        const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,length)));
        if (data.schema !== 1) throw Error('legacy-page-version');
        const owner = data.owner === user && data.state === 'ready';
        return {values:owner ? sanitizePage(data.values) : {},claimLocal:owner && localOwner === user};
    } finally { fs.closeSync(fd); }
}

// R3 уже содержит историю и настройки. Только дополняем её, не запускаем перенос библиотеки заново.
function musicOwners(folder) {
    const wave = join(folder, 'wave');
    if (!fs.existsSync(wave)) return [];
    ordinary(wave, 'isDirectory');
    const owners = new Set();
    for (const file of fs.readdirSync(wave)) {
        const match = /^(?:(?:history|recommend)-(\d+)\.sqlite|(?:my-music|session|session-progress|shelf|journal|mixes|exclusions|taste-overrides)-(\d+)\.json|signals-(\d+)-\d{4}-\d{2}\.jsonl)$/.exec(file);
        const id = match && Number(match[1] || match[2] || match[3]);
        if (id > 0 && Number.isSafeInteger(id)) owners.add(id);
    }
    return [...owners];
}

async function writePage({source, storage, legacyDirectory, pageOwner, pageMissing}) {
    const target = join(storage,pageFile);
    if (fs.existsSync(target)) return;
    const owner = Number.isSafeInteger(pageOwner) && pageOwner > 0 ? pageOwner : null;
    const exists = (!pageMissing && fs.existsSync(join(source,'Local Storage','leveldb'))) || fs.existsSync(join(source,'Partitions'));
    const values = owner && !pageMissing ? await readLegacyPage({source,storage,legacyDirectory}) : {};
    const state = owner || !exists ? 'ready' : 'ambiguous';
    const bytes = Buffer.from(JSON.stringify({schema:1,state,owner,values}));
    if (bytes.length > limit) throw Error('legacy-page-size');
    const temp = join(storage, pageFile + '.' + randomUUID() + '.tmp');
    const fd = fs.openSync(temp,'wx');
    const initial = fs.fstatSync(fd,{bigint:true});
    try {
        fs.writeFileSync(fd,bytes);
        fs.fsyncSync(fd);
        const info = ordinary(temp,'isFile');
        if (info.dev !== initial.dev || info.ino !== initial.ino) throw Error('legacy-page-changed');
        fs.linkSync(temp,target);
    } finally {
        fs.closeSync(fd);
        const info = fs.lstatSync(temp,{bigint:true});
        if (info.dev === initial.dev && info.ino === initial.ino) fs.unlinkSync(temp);
    }
}
module.exports = {pageSettings, musicOwners, writePage};
