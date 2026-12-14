'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { gzipSync } = require('node:zlib');
const { createHash, generateKeyPairSync } = require('node:crypto');
const { checkLegacy, publicPart, assemble } = require('../tools/upgrade.cjs');

function fixture() {
    const bytes=Buffer.from('fixture-only');
    const version='0.17.0';
    const filename='soundcloud-desktop-0.17.0-setup-x64.exe';
    const sha512=createHash('sha512').update(bytes).digest('base64');
    const yaml=JSON.stringify({version,files:[{url:filename,sha512,size:bytes.length}],path:filename,sha512});
    const blockmap=gzipSync(JSON.stringify({version:'2',files:[{offset:0,checksums:['a'],sizes:[bytes.length]}]}));
    return {version,filename,bytes,yaml,blockmap};
}

test('провайдер установленного Electron выбирает один полный пакет Rust по старому каналу', async()=>{
    const f=fixture();
    const manifest=await checkLegacy(f);
    assert.equal(manifest.filename,f.filename);
    assert.equal(manifest.size,f.bytes.length);
    await assert.rejects(checkLegacy({...f,version:'0.16.2'}));
    await assert.rejects(checkLegacy({...f,bytes:Buffer.from('tampered!')}));
    await assert.rejects(checkLegacy({...f,blockmap:Buffer.from('tampered!')}));
    const meta=JSON.parse(f.yaml);
    for (const edit of [{stagingPercentage:0},{stagingPercentage:50},{version:'1.0.0'},
        {files:[{...meta.files[0],url:'https://example.invalid/x.exe'}]},{files:meta.files.concat(meta.files)}]) {
        await assert.rejects(checkLegacy({...f,yaml:JSON.stringify({...meta,...edit})}));
    }
});

test('несовпадающий ключ останавливает выпуск до сборки пакета',async()=>{
    const one=generateKeyPairSync('ed25519'),two=generateKeyPairSync('ed25519');
    await assert.rejects(assemble({version:'0.17.0',testOnly:false,privateKey:one.privateKey,
        expectedPublicKey:publicPart(two.privateKey)}),/Ключ выпуска/);
});
