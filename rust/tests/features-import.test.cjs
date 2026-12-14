'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { migrate } = require('../worker/migrate.cjs');
const { createServices } = require('../worker/services.cjs');
const { ClassicLevel } = require('../tools/level-reader/node_modules/classic-level');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const compiled = process.env.VOLNA_LEGACY_DIR || resolve(__dirname, '../../tsc');
const prefs = {discordRichPresence:true, autoUpdateEnabled:true, discordIncognito:true,
    currentAccountId:'default', accounts:[{id:'default', name:'Main'}]};
const values = {
    scDesktopWave:{mode:'fresh',genre:'techno',recentGenres:['techno'],preset:'sad'},
    scDesktopWavePins:[{kind:'artist', title:'Артист', url:'https://soundcloud.com/fixture'}],
    scDesktopWaveMoods:{sad:{a:{'12':3},t:{techno:1}}},
    scDesktopWavePlaylistMoods:[[15,0,0.2,0.3,1,0.8]],
};

async function setup(t) {
    const dir=fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(),'sc-feature-test-')));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const root=join(dir,'VolnaPreview'), source=join(dir,'soundcloud-desktop');
    const legacyDirectory=join(dir,'legacy');
    fs.mkdirSync(root);
    fs.mkdirSync(join(source,'wave'),{recursive:true});
    fs.mkdirSync(legacyDirectory);
    for (const name of ['services','settings','utils','ipc','history','validation.js']) {
        const from=join(compiled,name);
        if (fs.existsSync(from)) fs.cpSync(from,join(legacyDirectory,name),{recursive:true});
    }
    fs.symlinkSync(resolve(__dirname,'../tools/level-reader/node_modules'),join(legacyDirectory,'node_modules'),'junction');
    write(join(source,'preferences.json'),prefs);
    write(join(source,'wave','journal-77.json'),[102,103]);
    const level=join(source,'Local Storage','leveldb');
    fs.mkdirSync(level,{recursive:true});
    const db=new ClassicLevel(level,{keyEncoding:'buffer', valueEncoding:'buffer'});
    try {
        for(const [key,value] of Object.entries(values)){
            await db.put(Buffer.from('_https://soundcloud.com\0\x01'+key),
                Buffer.concat([Buffer.from([0]),Buffer.from(JSON.stringify(value),'utf16le')]));
        }
    } finally {await db.close();}
    const run=(pageAvailable=true)=>migrate({source,root,legacyDirectory,pageAvailable});
    const storage=join(root,'Accounts','account-01','StorageV1');
    return {source,root,storage,run};
}

test('перенос страницы и включённых настроек доступен только подтверждённому владельцу',async t=>{
    const {storage,run}=await setup(t);
    const result=await run();
    assert.equal(result.ok,true,JSON.stringify(result));
    assert.equal(read(join(storage,'desktop-settings.json')).discordRichPresence,true);
    assert.equal(read(join(storage,'release-check.json')).enabled,true);
    assert.deepEqual(read(join(storage,'PageImportV1.json')).values,values);
    const client=createServices({directory:storage,legacyDirectory:compiled,qa:true});
    try {
        const fetch=(user,id)=>client.dispatch({id,user,args:[id],channel:'soundcloud:wave-import:load'});
        assert.deepEqual((await fetch(78,78)).value,{values:{}, claimLocal:false});
        assert.deepEqual((await fetch(77,77)).value,{values, claimLocal:true});
        assert.equal((await fetch(78,77)).error,'invalid-user');
    } finally {await client.close();}
});

test('дополнение R3 сохраняет более новые настройки, журнал и номер профиля',async t=>{
    const {root,storage,run}=await setup(t);
    const first=await run();
    assert(first.active);
    const registry=fs.readFileSync(join(root,'PlatformV1.json'));
    const legacy=join(storage,'PageImportV1.json');
    fs.unlinkSync(legacy);
    fs.unlinkSync(join(storage,'release-check.json'));
    write(join(storage,'desktop-settings.json'),{discordRichPresence:false,discordIncognito:false});
    write(join(storage,'wave','journal-77.json'),[111,102,103]);
    const next=await run();
    assert(next.existing && next.id===first.id);
    assert.deepEqual(read(legacy).values,values);
    assert.deepEqual(read(join(storage,'desktop-settings.json')),{discordRichPresence:false,discordIncognito:false});
    assert.equal(read(join(storage,'release-check.json')).enabled,true);
    assert.deepEqual(read(join(storage,'wave','journal-77.json')),[111,102,103]);
    assert.deepEqual(fs.readFileSync(join(root,'PlatformV1.json')),registry);
    write(join(storage,'release-check.json'),{enabled:false});
    assert((await run()).existing);
    assert.equal(read(join(storage,'release-check.json')).enabled,false);
});

test('недоступная база страницы не мешает переносу библиотеки и повтору без дублей',async t=>{
    const {storage,run}=await setup(t);
    const result=await run(false);
    assert(result.active);
    assert.deepEqual(read(join(storage,'wave','journal-77.json')),[102,103]);
    assert(!fs.existsSync(join(storage,'PageImportV1.json')));
    const client=createServices({directory:storage,legacyDirectory:compiled,qa:true});
    try {
        const reply=await client.dispatch({id:1,user:77,args:[77],channel:'soundcloud:wave-import:load'});
        assert(!reply.ok);
    } finally {await client.close();}
    const retry=await run();
    assert.equal(retry.id,result.id);
    assert(retry.existing);
    assert.deepEqual(read(join(storage,'PageImportV1.json')).values,values);
});

test('закрепления не привязываются к первому из двух пользователей',async t=>{
    const {source,storage,run}=await setup(t);
    write(join(source,'wave','journal-78.json'),[123]);
    assert((await run()).ok);
    const page=read(join(storage,'PageImportV1.json'));
    assert.equal(page.owner,null);
    assert.equal(page.state,'ambiguous');
    assert.deepEqual(page.values,{});
    const client=createServices({directory:storage,legacyDirectory:compiled,qa:true});
    try {
        for(const user of [77,78]) {
            const result=await client.dispatch({id:user,user,args:[user],channel:'soundcloud:wave-import:load'});
            assert.deepEqual(result.value,{values:{},claimLocal:false});
        }
    } finally {await client.close();}
});
