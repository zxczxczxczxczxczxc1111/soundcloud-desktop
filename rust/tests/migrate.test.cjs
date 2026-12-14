'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve, toNamespacedPath } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { migrate } = require('../worker/migrate.cjs');
const { createServices } = require('../worker/services.cjs');

const legacyDirectory = process.env.VOLNA_LEGACY_DIR || resolve(__dirname, '../../tsc');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const fingerprint = root => fs.readdirSync(root, {recursive:true}).sort().filter(file => fs.statSync(join(root,file)).isFile())
    .map(file => [file,createHash('sha256').update(fs.readFileSync(join(root,file))).digest('hex')]);

function fixture(t) {
    const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'sc-migration-')));
    const root = join(home, 'VolnaPreview');
    const source = join(home, 'soundcloud-desktop');
    fs.mkdirSync(root);
    fs.mkdirSync(source);
    t.after(() => fs.rmSync(home, { recursive:true, force:true }));
    fs.writeFileSync(join(source,'preferences.json'), JSON.stringify({
        siteLanguage:'en', reduceMotion:true, navigationControlsEnabled:false, minimizeToTray:true, discordIncognito:true,
        myMusic:{mode:'smart',pick:{77:['likes']}}, webhookUrl:'https://invalid.invalid/example', token:'ignored',
    }));
    const run = () => migrate({ source: toNamespacedPath(source), root: toNamespacedPath(root), legacyDirectory });
    const registry = () => read(join(root,'PlatformV1.json'));
    return {root,source,run,registry};
}

test('перенос 0.16.2 сохраняет очередь и историю только её владельцу и не дублирует данные', async t => {
    const {root,source,run,registry} = fixture(t);
    const user = 77;
    const track = { id:501, kind:'track', title:'Synthetic', duration:200000, user_id:713, user:{id:713,username:'Test'} };
    const at = Date.now()-300000;
    const signal = {at, id:501, artist:713, title:'Synthetic', artistName:'Test', dur:200000, pos:195000, heard:190000,
        end:'done',source:'wave:similar',why:'similar',liked:true,likedNow:true,disliked:false,hiddenArtist:false,
        genre:'techno',tags:'dark',v:4,endedBy:'auto',origin:'similar'};
    let serial = 0;
    const client = directory => {
        const service = createServices({directory,legacyDirectory,qa:true});
        return { close:service.close, async request(channel,args=[],owner=user) {
            const reply = await service.dispatch({id:++serial,user:owner,channel,args,trusted:true});
            assert.equal(reply.ok,true);
            return reply.value;
        }};
    };
    const old = client(source);
    try {
        await old.request('soundcloud:wave-signals:add',[user,[signal]]);
        assert.equal(await old.request('soundcloud:library:saveSession',[user,{
            version:1,index:0,position:52000,paused:true,items:[{track,explicit:true,wave:false}],
            mode:'similar',active:false,fallback:true,genre:null,seed:null,
        }]),true);
        assert.equal((await old.request('history:overview',[null,at+1])).counted,1);
    } finally { await old.close(); }
    const original = fingerprint(source);
    const result = await run();
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(registry().active,result.id);
    const folder=join(root,'Accounts',result.id,'StorageV1');
    const next=client(folder);
    try {
        assert.equal((await next.request('history:overview',[null,at+1])).counted,1);
        assert.equal((await next.request('history:overview',[null,at+1],88)).counted,0);
        assert.equal((await next.request('history:search',['Synthetic']))[0].title,'Synthetic');
        assert.equal((await next.request('soundcloud:library:loadSession',[user])).position,52000);
        assert.equal((await next.request('soundcloud:wave-library:load')).mode,'smart');
        assert.equal((await next.request('desktop:get')).discordIncognito,true);
        await next.request('soundcloud:wave-signals:add',[user,[{...signal,id:502,at:at+210000,title:'Second'}]]);
        assert.equal(await next.request('soundcloud:library:saveSession',[user,{
            version:1,progress:true,index:0,count:1,current:501,position:91000,paused:true,
        }]),true);
    } finally { await next.close(); }
    const after = fingerprint(root);
    assert.equal((await run()).existing,true);
    assert.deepEqual(fingerprint(root),after);
    const restarted=client(folder);
    try {
        assert.equal((await restarted.request('history:overview',[null,Date.now()])).counted,2);
        assert.equal((await restarted.request('history:overview',[null,Date.now()],88)).counted,0);
        assert.equal((await restarted.request('soundcloud:library:loadSession',[user])).position,91000);
    } finally { await restarted.close(); }
    assert.deepEqual(fingerprint(source),original);
    assert.equal(read(join(folder,'SiteSettingsV1.json')).siteLanguage,'en');
    assert.equal(registry().accounts.find(item=>item.id===result.id).settings.minimize_to_tray,true);
    fs.writeFileSync(join(folder,'FromElectronV1.json'),'{');
    const damaged = fingerprint(root);
    assert.deepEqual(await run(),{ok:false,reason:'invalid-receipt'});
    assert.deepEqual(fingerprint(root),damaged);
});

test('существующая библиотека Rust остаётся на месте, повреждённые настройки не активируются',async t=>{
    const {root,source,run,registry}=fixture(t);
    const storage=join(root,'StorageV1');
    fs.mkdirSync(storage);
    fs.writeFileSync(join(storage,'keep.txt'),'keep');
    const original = fingerprint(storage);
    const prefs=join(source,'preferences.json');
    const bytes=fs.readFileSync(prefs);
    fs.writeFileSync(prefs,'{');
    assert.deepEqual(await run(), { ok:false, reason:'platform-save' });
    assert(!fs.existsSync(join(root,'PlatformV1.json')));
    fs.writeFileSync(prefs,bytes);
    const result=await run();
    assert.equal(result.ok,true);
    assert.equal(registry().active,'default');
    assert.deepEqual(fingerprint(storage),original);
    assert.notEqual(result.id,'default');
});
