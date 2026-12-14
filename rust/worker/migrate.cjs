'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { importProfile, recoverLegacyImport } = require('./activate.cjs');
const name = 'SoundCloud 0.16.2';
const { stageLegacyData } = require('./legacy-data.cjs');
const { stageLegacySettings, supplementLegacySettings } = require('./legacy-settings.cjs');
const { writePage, musicOwners } = require('./page-import.cjs');

function localRoot(input, allowed) {
    const raw = input.startsWith('\\\\?\\') ? input.slice(4) : input;
    if (!/^[a-z]:\\/i.test(raw) || /[:/]/.test(raw.slice(2)) || !allowed.includes(path.basename(raw))) throw Error('directory');
    let cursor = raw.slice(0, 3);
    for (const part of raw.slice(3).split('\\')) {
        if (!part || /[ .]$/.test(part)) throw Error('directory');
        cursor = path.join(cursor, part);
        const info = fs.lstatSync(cursor);
        if (!info.isDirectory() || info.isSymbolicLink()) throw Error('directory');
    }
    if (fs.realpathSync.native(raw).toLowerCase() !== raw.toLowerCase()) throw Error('directory');
    return raw;
}

// Запускается только хостом до открытия WebView2 и рабочего хранилища.
// К профилю обращаемся исключительно как к источнику для отдельной копии.
async function migrate({ source, root, legacyDirectory, pageAvailable = true, pageMissing = false }) {
    root = localRoot(root, ['VolnaPreview']);
    if (source === '--recover') return recoverLegacyImport({root, name}) || {ok:false, reason:'no-pending-import'};
    source = localRoot(source, ['soundcloud-desktop', 'soundcloud-desktop-data']);
    for (const [a,b] of [[source,root],[root,source]]) {
        const rel = path.relative(a,b);
        if (!path.isAbsolute(rel) && !rel.startsWith('..' + path.sep)) throw Error('overlap');
    }
    const result = await importProfile({
        root, name, legacy: true,
        async restore(storage) {
            const { users, files, plays } = await stageLegacyData({ source, storage, legacyDirectory });
            const { platform, settings, pageOwner } = stageLegacySettings({ source, storage, users, legacyDirectory });
            if (!files && !settings) return { ok:false, reason:'empty' };
            // Повреждение хранилища страницы не должно лишить пользователя его истории.
            if (pageAvailable) {
                try { await writePage({source, storage, legacyDirectory, pageOwner, pageMissing}); }
                catch { console.warn('legacy-page-import-pending'); }
            }
            const summary = { schema:1, files, plays, settings };
            fs.writeFileSync(path.join(storage,'FromElectronV1.json'), JSON.stringify(summary), { flag:'wx' });
            return { ...summary, platform, ok:true };
        }
    });
    if (!result.ok) return { ok:false, reason:result.reason };
    if (result.existing) {
        const storage = localRoot(path.join(root,'Accounts',result.id,'StorageV1'), ['StorageV1']);
        if (!fs.existsSync(path.join(storage,'PageImportV1.json'))) {
            const users = musicOwners(source);
            const registered = musicOwners(storage);
            if (registered.length && !users.some(id => registered.includes(id))) return {ok:false, reason:'source-mismatch'};
            const { pageOwner } = supplementLegacySettings({source, storage, users, legacyDirectory});
            if (pageAvailable) await writePage({source, storage, legacyDirectory, pageOwner, pageMissing});
        }
    }
    return { ok:true, id:result.id, existing:!!result.existing, active:!!result.active };
}

if (require.main === module) {
    require('./quiet.cjs').protectLogs();
    const [source, root, mode] = process.argv.slice(2);
    if (process.argv.length !== 5 || !['--with-page','--skip-page','--no-page'].includes(mode) ||
        process.env.SC_DESKTOP_QA === '1') process.exitCode = 1;
    else migrate({ source, root, pageAvailable:mode !== '--skip-page', pageMissing:mode === '--no-page',
        legacyDirectory:path.join(__dirname, 'legacy') }).then(result => {
        process.stdout.write(JSON.stringify(result));
        if (!result.ok) process.exitCode = 1;
    }).catch(() => { process.exitCode = 1; });
}
module.exports = { migrate };
