'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const buildPanels = require('../tools/panels.cjs');

const desktop = path.join(__dirname, '../..');
const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const script = buildPanels({
    legacy: process.env.VOLNA_LEGACY_DIR || path.join(desktop, 'tsc'),
    source: path.join(desktop, 'src'),
});

for (const [language, expected, qa, profile] of [
    ['ru', /Неделя \d+, 13 декабря 2026/, false],
    ['en', /Week \d+, December 13, 2026/, true],
    ['ru', /Неделя \d+, 13 декабря 2026/, false, { username: 'Пробный профиль', permalink: 'fixture' }],
]) {
    test('сводка показывает одну дату и ' + (profile ? 'подписана профилем' : 'рисует знак без имени') + ', ' + language, async () => {
        const dom = new JSDOM('<body></body>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://fixture.invalid/' });
        const { window } = dom;
        const controls = [];
        const texts = [];
        const strokes = [];
        const scope = new WeakMap();
        const attach = window.Element.prototype.attachShadow;
        window.Element.prototype.attachShadow = function (options) {
            const root = attach.call(this, options);
            scope.set(this, root);
            return root;
        };
        const RealDate = window.Date;
        const monday = new RealDate(2026, 11, 14, 12).getTime();
        const sunday = new RealDate(2026, 11, 13).getTime();
        window.Date = class FixedDate extends RealDate {
            constructor(...args) { super(...(args.length ? args : [monday])); }
            static now() { return monday; }
        };
        window.HTMLCanvasElement.prototype.getContext = () => new Proxy({
            fillText(text) { texts.push(text); },
            measureText(text) { return { width: String(text).length * 9 }; },
            stroke() { strokes.push(true); },
            createLinearGradient() { return { addColorStop() {} }; },
        }, { get: (target, key) => key in target ? target[key] : () => {} });
        let deliver;
        const overview = {
            total: 1, from: sunday, to: monday, heard: 35000, counted: 1, artistCount: 1, fresh: 1,
            firstAt: sunday, artists: [], tracks: [], genres: [], heat: Array(168).fill(0),
            wave: { from: sunday, binHours: 24, bins: [0, 1] },
        };
        window.chrome = { webview: {
            addEventListener(_type, listener) { deliver = listener; },
            postMessage(raw) {
                const message = JSON.parse(raw);
                controls.push(message);
                if (message.type !== 'request') return;
                const result = {
                    'history:init': { signedIn: true, recap: true, recapPending: true },
                    'history:overview': overview,
                    'history:day': { rows: [], before: null, after: null },
                    'history:taste': { artists: [], tags: [], removed: { artists: [], tags: [] } },
                    'history:recap-seen': true,
                }[message.channel];
                queueMicrotask(() => deliver({ data: JSON.stringify({
                    type: 'reply', id: message.id, ok: true, value: result, session: message.session,
                }) }));
            },
        } };
        try {
            vm.runInContext(script, dom.getInternalVMContext());
            deliver({ data: JSON.stringify({ type: 'open', kind: 'history', user: 7, session: 8, settings: { siteLanguage: language }, qa, profile }) });
            await new Promise(resolve => setImmediate(resolve));
            const root = scope.get(window.document.getElementById('volna-client-panel'));
            assert.ok(root.querySelector('.rc-body canvas'));
            assert.ok(texts.some(text => expected.test(text)));
            assert.equal(texts.includes('S'), false);
            if (profile) {
                assert.ok(texts.includes(profile.username));
                assert.ok(texts.includes('soundcloud.com/' + profile.permalink));
            } else assert.ok(strokes.length);
            assert.equal(root.querySelector('[data-rc="copy"]').disabled, qa);
            assert.equal(root.querySelector('[data-rc="save"]').disabled, qa);
            assert.ok(controls.some(message => message.channel === 'history:recap-seen' && message.session === 8));
            assert.ok(!controls.some(message => message.channel === 'history:people'));
        } finally { window.close(); }
    });
}
