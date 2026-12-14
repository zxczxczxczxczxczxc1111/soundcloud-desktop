'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const buildSite = require('../tools/site.cjs');

const desktop = path.resolve(__dirname, '../..');
const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const site = buildSite({
    legacy: process.env.VOLNA_LEGACY_TSC || path.join(desktop, 'tsc'),
    source: path.join(desktop, 'src'),
}).split('var scSiteReadUser;')[0];

function fixture(t, language) {
    const dom = new JSDOM(`<!doctype html><main class="l-content">
        <div class="modular-home-mixed-selection"><ul><li class="mixedModularHome__item">
            <h2 class="mixedSelectionModule__titleText"><a href="/discover">Recently played</a></h2>
        </li></ul></div></main>`, {
        url: 'https://soundcloud.com/discover', pretendToBeVisual: true, runScripts: 'outside-only',
    });
    t.after(() => dom.window.close());
    const { window } = dom;
    Object.defineProperty(window, 'navigation', { value: new window.EventTarget() });
    window.fetch = () => Promise.reject(new Error('Fixture is offline'));
    window.HTMLCanvasElement.prototype.getContext = () => null;
    window.eval(`(() => {
        const VOLNA_QA = true;
        ${site}
        if (${JSON.stringify(language)} === 'ru') scLegacySite.translate(scLegacySite.dictionary);
        scLegacySite.homePage();
        scLegacySite.wave({ edges: false, crossfade: 0 }, ${JSON.stringify(language)}, 11);
    })()`);
    const frames = () => new Promise(resolve => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    const go = route => {
        window.history.pushState(null, '', route);
        window.navigation.dispatchEvent(new window.Event('currententrychange'));
        return frames();
    };
    return { window, document: window.document, go, frames };
}

test('real home and Wave follow same-document navigation without site DOM changes', async t => {
    const { document, go } = fixture(t, 'en');
    const home = () => document.documentElement.hasAttribute('data-sc-home');
    const wave = () => document.getElementById('sc-wave');
    assert(home());
    const mounted = wave();
    assert(mounted);

    await go('/artist/track');
    assert(!home());
    assert.equal(wave(), null);
    await go('/discover');
    assert(home());
    assert.equal(wave(), mounted, 'returning home retains the mounted Wave and its queue state');
});

test('legacy shelves classify a reused row after React replaces its heading', async t => {
    const { document, frames } = fixture(t, 'ru');
    const shelf = document.querySelector('.mixedModularHome__item');
    const link = shelf.querySelector('a');
    assert.equal(shelf.dataset.scShelf, 'recent');
    assert.equal(link.textContent, 'Недавно играло');
    link.firstChild.nodeValue = 'Trending by genre';
    await frames();
    assert.equal(shelf.dataset.scShelf, 'trending');
    assert.equal(link.textContent, 'В тренде по жанрам');
    assert.equal(link.getAttribute('href'), '/discover');
});
