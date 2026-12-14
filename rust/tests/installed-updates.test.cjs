'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startInstalledUpdates } = require('../worker/installed-updates.cjs');
const tick = () => new Promise(resolve=>setImmediate(resolve));

test('выключение в первом профиле сохраняется после перехода в другой аккаунт',async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'sc-update-profiles-'));
    t.after(()=>fs.rmSync(root,{recursive:true}));
    const a=path.join(root,'VolnaPreview','StorageV1');
    const b=path.join(root,'VolnaPreview','Accounts','account-01','StorageV1');
    for (const dir of [a,b]) fs.mkdirSync(dir,{recursive:true});
    let calls=0;
    const delivery={pendingUpdate:()=>null,clearUpdate:()=>{},downloadUpdate:async()=>{calls++;return null;}};
    const open=directory=>startInstalledUpdates({directory,channel:{version:'0.17.0'},delivery,interval:21600000});
    const first=open(a);
    await first.run('disable');
    await first.close();
    const initial=calls;
    const second=open(b);
    assert.equal((await second.run('get')).enabled,false);
    await tick();
    assert.equal(calls,initial);
    assert.equal(JSON.parse(fs.readFileSync(path.join(b,'release-check.json'))).enabled,false);
    await second.close();
});

function fixture(t, enabled, retry = false) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(),'sc-auto-update-'));
    const choice = path.join(directory,'release-check.json');
    if (enabled !== undefined) fs.writeFileSync(choice,JSON.stringify({enabled}));
    const calls = [];
    let pending;
    const delivery = {
        pendingUpdate:()=>pending,
        recentlyAttempted:()=>retry,
        clearUpdate:()=>{ pending = null; },
        downloadUpdate: input=>new Promise((resolve,reject)=>calls.push({...input,resolve,reject})),
    };
    const app = startInstalledUpdates({directory,channel:{version:'0.17.0'},delivery,interval:21600000});
    t.after(async()=>{
        for(const call of calls) call.resolve(null);
        await app.close();
        fs.rmSync(directory,{recursive:true});
    });
    const version = {version:'0.17.1'};
    const finish = i=>{pending=version;calls[i].resolve(version);};
    return {app,calls,choice,finish,pending:()=>pending,version};
}

test('загрузка начинается на старте, проверка и кнопка установки не дублируют запрос', async t=>{
    const {app,calls,choice,finish}=fixture(t);
    await tick();
    assert.equal(JSON.parse(fs.readFileSync(choice)).enabled,true);
    assert.equal(calls.length,1);
    assert.equal((await app.run('check')).phase,'checking');
    calls[0].onProgress(56.7);
    assert.equal((await app.run('get')).progress,57);
    assert.equal((await app.run('get')).canInstall,false);
    finish(0);
    await tick();
    const state=await app.run('get','en');
    assert.equal(state.phase,'ready');
    assert.equal(state.canInstall,true);
    assert.equal(state.autoRestart,true);
    assert.match(state.status,/0\.17\.1/);
    await app.run('check');
    await tick();
    assert.equal(calls.length,1);
    assert.equal((await app.run('get')).canInstall,true);
});

test('после недавней попытки эта версия не заставляет клиента снова выйти при запуске', async t=>{
    const {app,finish}=fixture(t,true,true);
    await tick();
    finish(0);
    await tick();
    const state=await app.run('get');
    assert(!state.autoRestart && state.canInstall);
});

test('при выключенной автоматике ручной запрос ограничен получением подписанных метаданных', async t=>{
    const {app,calls,version}=fixture(t,false);
    await tick();
    assert.equal(calls.length,0);
    await app.run('check');
    assert.equal(calls[0].checkOnly,true);
    calls[0].resolve(version);
    await tick();
    const info=await app.run('get');
    assert.equal(info.phase,'available');
    assert.equal(info.canInstall,false);
    assert.equal(info.enabled,false);
});

test('отключение под конец загрузки снимает заявку, включение ждёт завершения отмены', async t=>{
    const {app,calls,finish,pending}=fixture(t,true);
    await tick();
    assert.equal((await app.run('disable')).enabled,false);
    assert(calls[0].signal.aborted);
    await app.run('enable');
    finish(0);
    await tick();
    assert.equal(pending(),null);
    assert.equal(calls.length,2);
    calls[1].reject(Error('download rejected'));
    await tick();
    const state=await app.run('get');
    assert.equal(state.phase,'failed');
    assert.equal(state.canInstall,false);
});

test('после сетевой ошибки проверка повторяется через шесть часов и останавливается при закрытии', async t=>{
    t.mock.timers.enable({apis:['setInterval']});
    const {app,calls}=fixture(t,true);
    await tick();
    calls[0].reject(Error('offline'));
    await tick();
    t.mock.timers.tick(21599999);
    assert.equal(calls.length,1);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(calls.length,2);
    calls[1].resolve(null);
    await tick();
    assert.equal((await app.run('get')).phase,'latest');
    await app.close();
    t.mock.timers.tick(21600000);
    await tick();
    assert.equal(calls.length,2);
});
