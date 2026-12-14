'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createUpdates } = require('../worker/updates.cjs');
const legacyDirectory = process.env.VOLNA_LEGACY_DIR || path.resolve(__dirname, '../../tsc');
const { RELEASES_URL } = require(path.join(legacyDirectory, 'services/updateService.js'));

function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-release-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    return directory;
}

test('проверка переносимого клиента не выдаёт установщик Electron или чужую ссылку', async t => {
    let response, calls = 0;
    const directory = fixture(t);
    const fetchRelease = async (url, opts) => {
        assert(url.startsWith('https://api.github.com/repos/'));
        assert.equal(opts.redirect, 'error');
        calls++;
        assert.match(url, /\/releases\?per_page=100&page=1$/);
        return { ok: true, json: async () => [response] };
    };
    const app = createUpdates({ directory, legacyDirectory, fetchRelease });
    t.after(() => app.close());
    const initial = await app.run('get');
    assert.equal(initial.enabled, false);
    assert.equal(initial.version, require('../../package.json').version);
    assert.equal(calls, 0);
    const page = RELEASES_URL.replace('latest', 'tag/v1.0.0');
    response = { tag_name: 'v1.0.0', html_url: page, assets: [{ name: 'SoundCloud-Setup.exe' }] };
    assert.equal((await app.run('check')).releaseUrl, '');
    response.assets = [{ name: 'SoundCloudDesktop-rust-x64.zip' }];
    const state = await app.run('check');
    assert.equal(state.releaseUrl, page);
    assert.equal(state.enabled, false);
    assert.equal(state.canInstall, false);
    response.html_url = 'https://other.invalid/example';
    assert.equal((await app.run('check')).releaseUrl, '');
    assert.equal((await app.run('enable')).enabled, true);
    app.close();
    const restart = createUpdates({ directory, legacyDirectory, fetchRelease });
    t.after(() => restart.close());
    assert.equal((await restart.run('get')).enabled, true);
    assert.equal((await restart.run('disable')).enabled, false);
});

test('поиск за релизами Electron, старые ссылки пропадают при сбое', async t => {
    let fail = false;
    const page = RELEASES_URL.replace('latest', 'tag/v1.0.0');
    const rust = { tag_name: 'v1.0.0', html_url: page, assets: [{ name: 'SoundCloudDesktop-rust-x64.zip' }] };
    const app = createUpdates({ directory: fixture(t), legacyDirectory, fetchRelease: async url => ({
        ok: !fail, json: async () => url.endsWith('page=1') ? Array(100).fill({ tag_name: 'v1.1.0', assets: [] })
            : [{ ...rust, tag_name: 'v1.0.1', draft: true }, rust, { ...rust, tag_name: 'v0.9.9', html_url: '' }]
    }) });
    t.after(() => app.close());
    const states = await Promise.all([app.run('check'), app.run('check')]);
    for (const state of states) assert.equal(state.releaseUrl, page);
    fail = true;
    assert.equal((await app.run('check')).releaseUrl, '');
});

test('QA не проверяет версии по сети', async t => {
    let calls = 0;
    const app = createUpdates({ directory: fixture(t), legacyDirectory, qa: true, fetchRelease: () => { calls++; } });
    t.after(() => app.close());
    assert.equal((await app.run('enable')).enabled, false);
    assert.equal((await app.run('check')).releaseUrl, '');
    assert.equal(calls, 0);
});
