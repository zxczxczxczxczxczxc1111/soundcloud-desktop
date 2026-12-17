'use strict';

const { tmpdir } = require('node:os');

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { join, relative, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createServices } = require('../worker/services.cjs');
const { createIntegrations } = require('../worker/integrations.cjs');
const { createMaintenance } = require('../worker/maintenance.cjs');
const { stage } = require('../tools/worker-package.cjs');

const scratch = fs.realpathSync(tmpdir());
const desktop = resolve(__dirname, '../..');
const legacyDirectory = process.env.VOLNA_LEGACY_DIR || join(desktop, 'tsc');
const load = (file) => require(join(legacyDirectory, file));
const user = 77123;
const track = { title: 'Neon - Light', author: 'Label', artwork: 'https://i1.sndcdn.com/art.jpg',
    elapsed: '0:01', duration: '1:00', isPlaying: true, isLiked: false,
    url: 'https://soundcloud.com/label/light', artistUrl: 'https://soundcloud.com/label' };
const meta = { id: 501, url: track.url, genre: 'Techno', tags: 'dark', plays: 2200, likes: 23,
    artist: 'Label', avatar: '', artwork: track.artwork, wave: '' };
const webhookUrl = 'https://hooks.example.test/events/private-fixture-token';

function scratchDirectory(t, close) {
    const directory = fs.mkdtempSync(join(scratch, 'integrations-test-'));
    t.after(async () => {
        await close?.();
        assert.match(relative(scratch, fs.realpathSync(directory)), /^integrations-test-[a-z0-9]+$/i);
        fs.rmSync(directory, { recursive: true, force: true });
    });
    return directory;
}

function fixture(t, options = {}) {
    let service;
    const directory = scratchDirectory(t, () => service.close());
    service = createServices({ ...options, directory, legacyDirectory });
    let id = 0;
    const dispatch = (channel, args = [], account = user, trusted = true) =>
        service.dispatch({ id: ++id, user: account, channel, args, trusted });
    const request = async (...input) => {
        const reply = await dispatch(...input);
        assert.equal(reply.ok, true, JSON.stringify(reply));
        return reply.value;
    };
    return { directory, service, dispatch, request };
}

const waitForTimers = () => delay(25);

test('удалённая страница и QA не могут включить внешнюю интеграцию или получить секрет', async (t) => {
    const { dispatch, request, directory } = fixture(t, {
        qa: true, integrationOptions: {
            fetcher: () => assert.fail('В QA пытались отправить вебхук'),
            presenceFactory: () => assert.fail('В QA пытались подключить Discord'),
        },
    });
    assert.equal((await dispatch('desktop:get', [], user, false)).error, 'forbidden-channel');
    assert.equal((await dispatch('history:init', [], user, false)).error, 'forbidden-channel');
    assert.equal((await dispatch('history:init', [], 0)).error, 'invalid-user');
    assert.equal((await request('desktop:get', [], 0)).discordRichPresence, false);
    for (const [key, value] of [['discordRichPresence', true], ['webhookEnabled', true], ['webhookUrl', webhookUrl]]) {
        assert.equal((await dispatch('desktop:set', [key, value])).error, 'invalid-args');
    }
    await request('desktop:set', ['discordLine1', '{artist}']);
    await request('desktop:playback', [track, meta]);
    assert.equal((await request('desktop:presence')).hidden, 'off');
    assert.equal((await request('history:init')).playing, meta.id);
    assert.equal((await request('history:init', [], user + 1)).playing, 0);
    const written = fs.readFileSync(join(directory, 'desktop-settings.json'), 'utf8');
    assert.equal(written.includes('webhookUrl'), false);
    assert.equal(written.includes('private-fixture-token'), false);
});

test('вебхук ждёт явного включения, распознаёт повтор, не повторяет отправку от обычной перемотки', async (t) => {
    let now = Date.now();
    const sent = [];
    const { request, dispatch, directory, service } = fixture(t, { qa: false, integrationOptions: {
        now: () => now,
        fetcher: (url, options) => {
            sent.push({ url, options });
            return Promise.resolve({ ok: sent.length > 1, status: 409 });
        },
    } });
    assert.equal((await dispatch('desktop:set', ['webhookUrl', 'https://127.0.0.1/secret'])).error, 'invalid-args');
    assert.equal((await dispatch('desktop:set', ['webhookUrl', 'https://user:pass@example.test'])).error, 'invalid-args');
    assert.equal((await request('desktop:set', ['webhookUrl', webhookUrl])).hasWebhookUrl, true);
    await request('desktop:set', ['webhookTriggerPercentage', 0]);
    await request('desktop:playback', [track, meta]);
    await waitForTimers();
    assert.equal(sent.length, 0);
    const enabled = await request('desktop:set', ['webhookEnabled', true]);
    assert.equal(enabled.webhookEnabled, true);
    assert.equal('webhookUrl' in enabled, false);
    await waitForTimers();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, webhookUrl);
    assert.equal(sent[0].options.redirect, 'error');
    const payload = JSON.parse(sent[0].options.body);
    assert.equal(payload.artist, 'Neon');
    assert.equal(payload.track, 'Light');
    assert.equal(payload.originUrl, track.url);
    const delivery = (await request('desktop:diagnostics')).events.find((event) => event.component === 'webhookService');
    assert.equal(delivery?.errorCode, 409);
    assert.equal(JSON.stringify(delivery).includes('private-fixture-token'), false);

    now += 1000;
    await request('desktop:playback', [{ ...track, elapsed: '0:32' }, meta]);
    now += 1000;
    await request('desktop:playback', [{ ...track, elapsed: '0:01' }, meta]);
    await waitForTimers();
    assert.equal(sent.length, 1);
    now += 1000;
    await request('desktop:playback', [{ ...track, elapsed: '0:59' }, meta]);
    now += 1000;
    await request('desktop:playback', [track, meta]);
    await waitForTimers();
    assert.equal(sent.length, 2);

    await request('desktop:playback', [{ ...track, url: track.url + '/s-hidden' }, meta]);
    await request('desktop:playback', [null, null], user + 1);
    await waitForTimers();
    assert.equal(sent.length, 2);
    assert.equal((await request('desktop:presence')).track, null);
    await request('desktop:incognito');
    await request('desktop:playback', [track, meta], user + 1);
    await waitForTimers();
    assert.equal(sent.length, 2);
    const disk = fs.readFileSync(join(directory, 'desktop-settings.json'), 'utf8');
    assert.equal(disk.includes('private-fixture-token'), false);
    await service.close();
    const restarted = createServices({ directory, legacyDirectory });
    try {
        const state = await restarted.dispatch({ id: 1, user, channel: 'desktop:get', args: [], trusted: true });
        assert.equal(state.value.webhookEnabled, false);
        assert.equal(state.value.hasWebhookUrl, false);
    } finally {
        await restarted.close();
    }
});

test('обнуление трека и смена профиля отменяют ожидающее внешнее действие', async (t) => {
    const called = [];
    const { request } = fixture(t, { qa: false, integrationOptions: {
        fetcher: (_url, options) => {
            called.push(options.signal);
            return new Promise((_resolve, reject) => {
                options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
        },
    } });
    await request('desktop:set', ['webhookUrl', webhookUrl]);
    await request('desktop:set', ['webhookEnabled', true]);
    await request('desktop:playback', [track, meta]);
    await request('desktop:playback', [null, null], user + 1);
    await request('desktop:set', ['webhookTriggerPercentage', 0]);
    await waitForTimers();
    assert.equal(called.length, 0);
    await request('desktop:playback', [track, meta], user + 1);
    await waitForTimers();
    assert.equal(called.length, 1);
    await request('desktop:playback', [null, null], user + 1);
    assert.equal(called[0].aborted, true);
});

test('старое формирование карточки Discord работает с подставным RPC и соблюдает приватность', async (t) => {
    const sent = [];
    let disconnected = 0;
    const rpc = require.resolve('@xhayper/discord-rpc', { paths: [desktop] });
    const original = require.cache[rpc];
    class FakeClient {
        isConnected = false;
        transport = { on() {} };
        user = { setActivity: async (value) => sent.push(value), clearActivity: async () => undefined };
        on() { return this; }
        async login() { this.isConnected = true; }
        async destroy() { this.isConnected = false; disconnected++; }
    }
    require.cache[rpc] = { id: rpc, filename: rpc, loaded: true, exports: { Client: FakeClient } };
    t.after(() => {
        if (original) require.cache[rpc] = original;
        else delete require.cache[rpc];
        delete require.cache[require.resolve(join(legacyDirectory, 'services/presenceService.js'))];
    });
    const { request } = fixture(t, { qa: false });
    await request('desktop:set', ['discordHiddenGenres', 'Techno']);
    await request('desktop:set', ['discordCoverText', '{artist} / {track}']);
    await request('desktop:playback', [track, meta]);
    await request('desktop:set', ['discordRichPresence', true]);
    await waitForTimers();
    assert.equal((await request('desktop:presence')).hidden, 'genre');
    assert.equal(sent.length, 0);
    await request('desktop:set', ['discordHiddenGenres', '']);
    await waitForTimers();
    const preview = (await request('desktop:presence')).card;
    assert.equal(preview.details, 'Light');
    assert.equal(preview.image, track.artwork);
    assert.equal(preview.largeText, 'Neon / Light');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].state, 'Neon');
    for (const other of [user + 1, 0]) {
        const preview = await request('desktop:presence', [], other);
        assert.deepEqual(preview, { track: null, card: null, hidden: 'idle' });
        assert.equal((await request('desktop:diagnostics', [], other)).summary.hasTrack, false);
    }
    await request('desktop:incognito');
    assert.equal((await request('desktop:presence')).hidden, 'incognito');
    await waitForTimers();
    assert.ok(disconnected > 0);
    await request('desktop:playback', [null, null], user + 1);
    assert.equal((await request('desktop:presence')).track, null);
    await request('desktop:incognito');
    await request('desktop:playback', [{ ...track, url: track.url + '?secret=hidden' }, meta], user + 1);
    await waitForTimers();
    assert.equal(sent.length, 1);
});

test('пауза очищает IPC: неподтверждённое соединение закрывается, здоровое переживает короткий переход', async (t) => {
    const rpc = require.resolve('@xhayper/discord-rpc', { paths: [desktop] });
    const original = require.cache[rpc];
    const library = require(rpc);
    const frames = [];
    const connections = [];
    const closed = [];
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    class LocalIpc extends library.IPC.IPCTransport {
        async connect() {
            connections.push(this);
            this.socket = { readyState: 'open', write: (packet) => {
                assert.equal(packet.readUInt32LE(0), library.IPC.IPC_OPCODE.FRAME);
                assert.equal(packet.readUInt32LE(4), packet.length - 8);
                const frame = JSON.parse(packet.subarray(8).toString('utf8'));
                frames.push({ connection: this, frame });
                // Первый статус остаётся без ответа, как при зависшем обработчике Discord.
                if (frames.length !== 1) queueMicrotask(() => this.emit('message', {
                    cmd: 'SET_ACTIVITY', nonce: frame.nonce, data: null, evt: undefined,
                }));
            } };
            this.isConnected = true;
            this.emit('open');
            this.emit('message', { cmd: 'DISPATCH', evt: 'READY', nonce: null,
                data: { user: { id: '1', username: 'fixture' } } });
        }
        async close() {
            this.socket = undefined;
            this.isConnected = false;
            closed.push(this);
            this.emit('close');
        }
    }
    class FixtureDiscord extends library.Client {
        constructor(options) { super({ ...options, transport: { type: LocalIpc } }); }
    }
    require.cache[rpc] = { id: rpc, filename: rpc, loaded: true, exports: { ...library, Client: FixtureDiscord } };
    t.after(() => {
        if (original) require.cache[rpc] = original;
        else delete require.cache[rpc];
        delete require.cache[require.resolve(join(legacyDirectory, 'services/presenceService.js'))];
    });
    const { request } = fixture(t, { qa: false });
    await request('desktop:set', ['discordRichPresence', true]);
    const playing = { ...track, elapsed: '2:16', duration: '2:35' };
    await request('desktop:playback', [playing, meta]);
    await waitForTimers();
    assert.equal(frames[0].frame.args.activity.timestamps.end, clock + 19000);

    await request('desktop:playback', [{ ...playing, isPlaying: false }, meta]);
    await waitForTimers();
    assert.equal(frames.length, 2);
    assert.deepEqual(frames[1].frame.args, { pid: process.pid });
    assert.equal(frames[1].connection, frames[0].connection);
    assert.deepEqual(closed, [connections[0]]);
    for (let n = 0; n < 5; n++) await request('desktop:playback', [{ ...playing, isPlaying: false }, meta]);
    assert.equal(connections.length, 1);
    assert.equal(frames.length, 2);

    clock += 6000;
    await request('desktop:playback', [playing, meta]);
    await waitForTimers();
    assert.equal(frames[2].frame.args.activity.timestamps.end, clock + 19000);
    clock += 6000;
    const next = { ...track, url: 'https://soundcloud.com/label/next', title: 'Next track' };
    await request('desktop:playback', [next, { ...meta, url: next.url }]);
    await waitForTimers();
    assert.equal(frames[3].frame.args.activity.details, 'Next track');
    assert.equal(frames[3].connection, frames[2].connection);
    assert.equal(connections.length, 2);
    assert.deepEqual(closed, [connections[0]]);

    for (const [gap, title] of [[{ isPlaying: false }, 'After pause'], [{ duration: '0:00' }, 'After zero duration']]) {
        clock += 6000;
        const fresh = { ...playing, title, url: 'https://soundcloud.com/label/' + title.toLowerCase().replaceAll(' ', '-') };
        const metadata = { ...meta, url: fresh.url };
        const before = frames.length;
        await request('desktop:playback', [{ ...fresh, ...gap }, metadata]);
        assert.equal(frames.length, before + 1);
        assert.deepEqual(frames[before].frame.args, { pid: process.pid });
        await waitForTimers();
        clock += 300;
        await request('desktop:playback', [fresh, metadata]);
        await waitForTimers();
        assert.equal(frames.length, before + 2);
        assert.equal(frames[before + 1].frame.args.activity.details, title);
        assert.equal(frames[before + 1].frame.args.activity.timestamps.end, clock + 19000);
        assert.ok(frames.slice(before).every(({ connection }) => connection === connections[1]));
        assert.equal(connections.length, 2);
        assert.deepEqual(closed, [connections[0]]);
    }

    const before = frames.length;
    await request('desktop:playback', [{ ...next, isPlaying: false }, { ...meta, url: next.url }]);
    await waitForTimers();
    assert.equal(frames.length, before + 1);
    assert.deepEqual(closed, [connections[0]]);
    await request('desktop:playback', [null, null], user + 1);
    await waitForTimers();
    assert.equal(frames.length, before + 1);
    assert.deepEqual(closed, connections);
});

async function assertSilentCloseReleasesTimers(t, unanswered) {
    const rpc = require.resolve('@xhayper/discord-rpc', { paths: [desktop] });
    const original = require.cache[rpc];
    const library = require(rpc);
    const presenceFile = require.resolve(join(legacyDirectory, 'services/presenceService.js'));
    const originalPresence = require.cache[presenceFile];
    const activeTimeouts = () => process.getActiveResourcesInfo().filter((type) => type === 'Timeout').length;
    const sentActivity = Promise.withResolvers();
    const clearedActivity = Promise.withResolvers();
    class LocalSocket extends EventEmitter {
        readyState = 'open';
        incoming = [];
        read() { return this.incoming.shift() ?? null; }
        write(packet) {
            const opcode = packet.readUInt32LE(0);
            let message;
            let action;
            if (opcode === library.IPC.IPC_OPCODE.HANDSHAKE) {
                message = { cmd: 'DISPATCH', evt: 'READY', data: { user: { id: '1', username: 'fixture' } } };
            } else {
                assert.equal(opcode, library.IPC.IPC_OPCODE.FRAME);
                const frame = JSON.parse(packet.subarray(8).toString('utf8'));
                assert.equal(frame.cmd, 'SET_ACTIVITY');
                action = frame.args.activity ? 'set' : 'clear';
                if (action === 'set') sentActivity.resolve();
                if (action === unanswered) return;
                message = { cmd: frame.cmd, nonce: frame.nonce, data: null };
            }
            const body = Buffer.from(JSON.stringify(message));
            const reply = Buffer.alloc(8 + body.length);
            reply.writeUInt32LE(library.IPC.IPC_OPCODE.FRAME);
            reply.writeUInt32LE(body.length, 4);
            body.copy(reply, 8);
            queueMicrotask(() => {
                this.incoming.push(reply);
                this.emit('readable');
                if (action === 'clear') clearedActivity.resolve();
            });
        }
        disconnect() {
            this.readyState = 'closed';
            this.emit('close');
        }
        destroy() { this.disconnect(); }
    }
    const socket = new LocalSocket();
    let client;
    let disconnected = 0;
    class LocalIpc extends library.IPC.IPCTransport {
        async getSocket() { return socket; }
    }
    class FixtureDiscord extends library.Client {
        constructor(options) {
            super({ ...options, transport: { type: LocalIpc } });
            client = this;
            this.on('disconnected', () => { disconnected++; });
        }
    }
    require.cache[rpc] = { id: rpc, filename: rpc, loaded: true, exports: { ...library, Client: FixtureDiscord } };
    delete require.cache[presenceFile];
    const { PresenceService } = require(presenceFile);
    const presence = new PresenceService({ get: (key, fallback) => key === 'discordRichPresence' ? true : fallback }, { translate: (key) => key });
    t.after(async () => {
        try {
            await presence.dispose();
        } finally {
            if (client?.nonceMap.size) client.transport.emit('close', 'fixture cleanup');
            clearInterval(client?.transport.heartbeatTimer);
            clearTimeout(client?.transport.timeoutTimer);
            if (original) require.cache[rpc] = original;
            else delete require.cache[rpc];
            if (originalPresence) require.cache[presenceFile] = originalPresence;
            else delete require.cache[presenceFile];
        }
    });
    const warnings = t.mock.method(console, 'warn', () => undefined);
    const baseline = activeTimeouts();
    const playing = presence.updatePresence(track, meta);
    await (unanswered === 'set' ? sentActivity.promise : playing);
    const clearing = presence.updatePresence({ ...track, isPlaying: false }, meta);
    if (!unanswered) await clearing;
    if (unanswered === 'set') await clearedActivity.promise;
    const pending = unanswered ? 1 : 0;
    assert.equal(client.transport.isOpen, true);
    assert.equal(client.nonceMap.size, pending);
    assert.equal(activeTimeouts(), baseline + 2 + pending);

    socket.disconnect();
    assert.equal(disconnected, 0);
    assert.equal(presence.isConnected(), false);
    await presence.dispose();
    await Promise.all([playing, clearing]);
    assert.equal(client.nonceMap.size, 0);
    assert.equal(activeTimeouts(), baseline);
    assert.equal(disconnected, pending);
    assert.equal(warnings.mock.callCount(), unanswered === 'clear' ? 1 : 0);
}

test('выход после тихого обрыва IPC на паузе освобождает таймеры Discord SDK', async (t) => {
    await assertSilentCloseReleasesTimers(t);
});

test('тихий обрыв IPC до ответа на очистку освобождает таймер запроса Discord SDK', async (t) => {
    await assertSilentCloseReleasesTimers(t, 'clear');
});

test('тихий обрыв IPC при зависшей отправке освобождает таймер запроса Discord SDK', async (t) => {
    await assertSilentCloseReleasesTimers(t, 'set');
});

test('простой отмечается старым AwayTracker, диагностика и резервные копии получают только локальные данные', async (t) => {
    const { request, dispatch, directory } = fixture(t, { qa: true });
    const at = Date.now() - 300000;
    assert.equal(await request('desktop:idle', [900000, true]), true);
    await request('soundcloud:wave-signals:add', [user, [{
        at, id: 501, artist: 22, title: 'fixture-secret-title', dur: 90000, pos: 70000,
        heard: 70000, end: 'done', source: 'wave:similar', why: 'similar',
        liked: false, likedNow: false, disliked: false, hiddenArtist: false,
    }]], user, false);
    const init = await request('history:init');
    assert.equal(init.signedIn, true);
    const file = fs.readdirSync(join(directory, 'wave')).find((name) => name.startsWith('signals-'));
    assert.equal(JSON.parse(fs.readFileSync(join(directory, 'wave', file), 'utf8')).away, true);
    const backup = await request('desktop:backup', [], 0);
    assert.equal(backup.ok, true, JSON.stringify(backup));
    const [item] = await request('desktop:backups', [], 0);
    const preview = await request('desktop:backups', [item.id], 0);
    assert.equal(preview.plays, 1);
    assert.deepEqual(await request('desktop:backups', ['../anything'], 0), { ok: false, reason: 'not-backup' });
    assert.equal((await request('desktop:restore', [item.id, preview.hash, false], 0)).reason, 'confirmation-required');
    assert.equal((await request('desktop:restore', [item.id, 'a'.repeat(64), true], 0)).reason, 'changed');
    const restored = await request('desktop:restore', [item.id, preview.hash, true], 0);
    assert.equal(restored.ok, true);
    assert.match(restored.path, /^Restored[\\/]/);
    assert.notEqual(join(directory, restored.path), join(directory, 'wave'));
    const injected = { event: 'runtime.error', time: '2026-12-14T09:00:00.000Z',
        title: 'fixture-secret-title', url: webhookUrl, reason: 'fixture-secret-key' };
    fs.appendFileSync(join(directory, 'diagnostics', 'current.log'), JSON.stringify(injected) + '\n');
    const report = await request('desktop:diagnostics', [], 0);
    assert.ok(report.events.some((event) => event.event === 'backup.saved'));
    assert.ok(report.events.some((event) => event.event === 'runtime.error'));
    for (const privateValue of ['fixture-secret-title', 'fixture-secret-key', 'private-fixture-token'])
        assert.equal(JSON.stringify(report).includes(privateValue), false);
    const sample = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9lTsQAAAAASUVORK5CYII=';
    const picture = await request('history:recap-save', [sample, 2026, 49]);
    assert.equal(picture.ok, true);
    assert.ok(fs.existsSync(join(directory, picture.path)));
    assert.equal((await dispatch('history:recap-save', [sample, 2026, 49], user, false)).error, 'forbidden-channel');
});

test('автоматическая копия требует явного включения и не запускается в QA', async (t) => {
    const directory = scratchDirectory(t);
    const wave = join(directory, 'wave');
    fs.mkdirSync(wave);
    const integrations = createIntegrations({ directory, load, qa: false });
    const { LibraryService } = load('services/libraryService.js');
    const { DiagnosticJournal } = load('services/diagnosticJournal.js');
    const diagnostics = new DiagnosticJournal(join(directory, 'diagnostics'), {});
    const library = new LibraryService(wave, () => undefined, join(legacyDirectory, 'services/libraryWorker.js'));
    const input = { directory, legacyDirectory, library, diagnostics, integrations };
    const maintenance = createMaintenance({ ...input, qa: false });
    const isolated = createMaintenance({ ...input, qa: true });
    try {
        assert.equal(maintenance.tick(), undefined);
        integrations.set('backupAutoEnabled', true);
        assert.equal(isolated.tick(), undefined);
        assert.equal((await maintenance.tick()).ok, true);
        assert.equal(maintenance.tick(), undefined);
        assert.ok(integrations.setting('backupLastAt') > 0);
        assert.equal((await maintenance.backups()).length, 1);
    } finally {
        await isolated.close();
        await maintenance.close();
        await integrations.close();
        await library.close();
        diagnostics.close();
    }
});

test('ротация оставляет пять подтверждённых автокопий и сохраняет ручные, чужие и подменённые', async (t) => {
    const directory = scratchDirectory(t);
    const wave = join(directory, 'wave');
    fs.mkdirSync(wave);
    const integrations = createIntegrations({ directory, load, qa: false });
    const { LibraryService } = load('services/libraryService.js');
    const { DiagnosticJournal } = load('services/diagnosticJournal.js');
    const diagnostics = new DiagnosticJournal(join(directory, 'diagnostics'), {});
    const library = new LibraryService(wave, () => undefined, join(legacyDirectory, 'services/libraryWorker.js'));
    const maintenance = createMaintenance({ directory, legacyDirectory, library, diagnostics, integrations, qa: false });
    const home = join(directory, 'Backups');
    async function save(auto) {
        const result = await maintenance.save(auto);
        assert.equal(result.ok, true, JSON.stringify(result));
        return join(directory, result.path);
    }
    try {
        const manual = await save(false);
        const replaced = await save(true);
        const original = join(directory, 'retained-original.scbackup');
        fs.renameSync(replaced, original);
        fs.copyFileSync(original, replaced, fs.constants.COPYFILE_EXCL);
        const foreign = join(home, 'backup-2020-01-01T00-00-00-000Z-01234567-89ab-cdef-0123-456789abcdef');
        fs.cpSync(resolve(replaced, '..'), foreign, { recursive: true, errorOnExist: true, force: false });
        const notes = await save(true);
        fs.writeFileSync(join(resolve(notes, '..'), 'личная.txt'), 'Оставить');

        const automatic = [];
        for (let count = 0; count < 7; count++) automatic.push(await save(true));
        for (const archive of [manual, replaced, join(foreign, 'music.scbackup'), notes]) assert.ok(fs.existsSync(archive));
        assert.deepEqual(fs.readFileSync(replaced), fs.readFileSync(original));
        assert.equal(fs.readFileSync(join(resolve(notes, '..'), 'личная.txt'), 'utf8'), 'Оставить');
        assert.deepEqual(automatic.map((archive) => fs.existsSync(archive)), [false, false, true, true, true, true, true]);
        const ledger = join(home, 'AutoBackupsV1.json');
        assert.equal(JSON.parse(fs.readFileSync(ledger, 'utf8')).entries.length, 5);
        fs.writeFileSync(ledger, '{damaged');
        const before = fs.readdirSync(home);
        assert.ok(fs.existsSync(await save(true)));
        assert.ok(before.every((name) => fs.existsSync(join(home, name))));
    } finally {
        await maintenance.close();
        await integrations.close();
        await library.close();
        diagnostics.close();
    }
});

test('отчёты Волны входят в диагностику в прежнем обезличенном формате', async (t) => {
    const { request, dispatch } = fixture(t);
    const bad = { title: 'Нельзя сохранить название', token: 'fixture-secret' };
    assert.equal((await dispatch('soundcloud:wave-empty', [user + 1, { seen: 1 }], user, false)).error, 'invalid-user');
    assert.equal(await request('soundcloud:wave-empty', [user, { ...bad, seen: 50000, artistTracks: -3 }], user, false), null);
    assert.equal(await request('soundcloud:wave-filtered', [user, { ...bad, seen: 200000, accepted: 4 }], user, false), null);
    assert.equal(await request('soundcloud:wave-crossfade', [user, { ...bad, stage: 'done', prepMs: 200, leftMs: 777777 }], user, false), null);
    assert.equal(await request('soundcloud:wave-crossfade', [user, { ...bad, stage: 'fixture-secret' }], user, false), null);
    const report = await request('desktop:diagnostics');
    const events = report.events.filter((row) => row.event.startsWith('wave.'));
    assert.deepEqual(events.map((row) => row.event), ['wave.empty', 'wave.filtered', 'wave.crossfade']);
    assert.equal(events[0].waveSeen, 10000);
    assert.equal(events[0].waveArtistTracks, 0);
    assert.equal(events[1].waveSeen, 100000);
    assert.equal(events[1].waveAccepted, 4);
    assert.equal(events[2].leftMs, 600000);
    assert.equal(events[2].stage, 'done');
    assert.equal(JSON.stringify(events).includes('fixture-secret'), false);
    assert.equal(JSON.stringify(events).includes('Нельзя сохранить название'), false);
});

test('выход сбрасывает хвост журналов, пока автокопия ещё ждёт ответа', { timeout: 5000 }, async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let tick;
    const { directory, request, service } = fixture(t, { qa: false, maintenanceFactory(options) {
        const requestLibrary = options.library.request.bind(options.library);
        options.library.request = (method, ...args) => {
            if (method !== 'backupSave') return requestLibrary(method, ...args);
            entered.resolve();
            return release.promise;
        };
        const maintenance = createMaintenance(options);
        tick = maintenance.tick;
        return maintenance;
    } });
    await request('desktop:set', ['backupAutoEnabled', true]);
    const automatic = tick();
    let closing;
    try {
        await entered.promise;
        const at = Date.now() - 15000;
        await request('soundcloud:wave-journal:add', [user, [801]], user, false);
        await request('soundcloud:wave-signals:add', [user, [{
            id: 802, at, artist: 22, title: 'Последняя запись', dur: 50000, pos: 10000, heard: 10000,
            end: 'stop', source: 'wave:similar', why: 'similar',
            liked: false, likedNow: false, disliked: false, hiddenArtist: false,
        }]], user, false);
        const wave = join(directory, 'wave');
        assert.deepEqual(fs.readdirSync(wave), []);
        let closed = false;
        closing = service.close().then(() => { closed = true; });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(closed, false);
        assert.deepEqual(JSON.parse(fs.readFileSync(join(wave, 'journal-' + user + '.json'), 'utf8')), [801]);
        const name = fs.readdirSync(wave).find((file) => file.startsWith('signals-'));
        assert.ok(name);
        assert.equal(JSON.parse(fs.readFileSync(join(wave, name), 'utf8')).id, 802);
    } finally {
        release.resolve({ ok: false, reason: 'io-error' });
        await automatic;
        await closing;
    }
});

test('постановка сборки находит npm-пакеты с экспортом только подмодулей и сохраняет лицензии', (t) => {
    const dest = scratchDirectory(t);
    const counts = stage({ legacy: legacyDirectory, dest, worker: resolve(__dirname, '../worker'), desktop });
    assert.ok(counts.packages > 2);
    assert.equal(typeof require(join(dest, 'services/presenceService.js')).PresenceService, 'function');
    assert.ok(fs.readdirSync(join(dest, 'node_modules', 'discord-api-types')).some((name) => /^license/i.test(name)));
});
