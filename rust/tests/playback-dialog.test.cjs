'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');

const desktop = path.resolve(__dirname, '../..');
const { JSDOM } = createRequire(path.join(desktop, 'package.json'))('jsdom');
const tsc = process.env.VOLNA_LEGACY_TSC || path.join(desktop, 'tsc');
const { installPlaybackPage } = require(path.join(tsc, 'services/playbackPage.js'));

function fixture(t) {
    const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    const make = (name, id) => ({ sound: { id, attributes: { id, title: name }, currentTime: () => 137000 } });
    const current = make('current', 1), a = make('A', 2), b = make('B', 3), c = make('C', 4);
    let items = [current, a, b, a, c];
    let mutations = 0, selected = 0;
    const live = {
        slice: () => items.slice(),
        reset(next) { mutations++; items = next; },
    };
    const player = {
        getQueue: () => live,
        getQueueState: () => ({ currentIndex: 0 }),
        getCurrentQueueItem: () => current,
        getCurrentSound: () => current.sound,
        getState: () => false,
        isPlaying: () => true,
        setCurrentItem() { selected++; },
    };
    window.host = {
        language: 'en', player: () => player, user: async () => 0,
        state: () => '', changed() {}, withQueueUpdate: action => action(),
    };
    const deck = window.eval(`(${installPlaybackPage})(window.host)`);
    deck.toggle();
    const modal = window.document.querySelector('#sc-desktop-queue');
    const row = at => modal.querySelector(`.scq-list [data-index="${at}"]`);
    const event = (node, type) => node.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true }));
    return {
        deck, modal, row, event,
        names: () => Array.from(items, item => item.sound.attributes.title),
        overwrite(next) { items = next.map(name => ({ current, A: a, B: b, C: c })[name]); },
        replaceOccurrences() {
            const replacement = { ...a };
            items = items.map(item => item === a ? replacement : item);
        },
        replaceSound() { a.sound = { ...a.sound }; },
        get mutations() { return mutations; },
        get selected() { return selected; },
        assertPlayback() {
            assert.equal(player.getCurrentQueueItem(), current);
            assert.equal(player.getCurrentSound().currentTime(), 137000);
            assert.equal(player.isPlaying(), true);
            assert.equal(selected, 0);
        },
    };
}

for (const [action, expected] of [
    ['up', ['current', 'A', 'A', 'B', 'C']],
    ['down', ['current', 'A', 'B', 'C', 'A']],
    ['remove', ['current', 'A', 'B', 'C']],
]) {
    test(`queue ${action} acts on the selected second occurrence of the very same model`, t => {
        const f = fixture(t);
        const button = f.row(3).querySelector(`[data-queue-action="${action}"]`);
        button.focus();
        button.click();
        assert.deepEqual(f.names(), expected);
        const focusedIndex = f.modal.ownerDocument.activeElement.closest('[data-index]')?.dataset.index;
        assert.equal(focusedIndex, action === 'up' ? '2' : action === 'down' ? '4' : '3');
        assert.equal(f.mutations, 1);
        f.assertPlayback();
    });
}

test('drag from and onto a repeated model uses the exact rendered slots', t => {
    const f = fixture(t);
    f.event(f.row(3), 'dragstart');
    f.event(f.row(2), 'drop');
    assert.deepEqual(f.names(), ['current', 'A', 'A', 'B', 'C']);
    f.event(f.row(3), 'dragstart');
    f.event(f.row(2), 'drop');
    assert.deepEqual(f.names(), ['current', 'A', 'B', 'A', 'C']);
    assert.equal(f.mutations, 2);
    f.assertPlayback();
});

test('context menu can move the selected repeat without moving or duplicating the first one', t => {
    const f = fixture(t);
    assert.equal(f.event(f.row(3), 'contextmenu'), false);
    const menu = f.modal.querySelector('[role="menu"]');
    assert(menu);
    f.deck.tick();
    assert.equal(f.modal.querySelector('[role="menu"]'), menu);
    menu.querySelectorAll('button')[1].click();
    assert.deepEqual(f.names(), ['current', 'A', 'B', 'C', 'A']);
    assert.equal(f.mutations, 1);
    const keys = [...f.modal.querySelectorAll('.scq-list [data-queue-key]')].map(row => row.dataset.queueKey);
    assert.equal(new Set(keys).size, 5);
    f.assertPlayback();
});

test('changed queue snapshot revokes row buttons, drag and menu even when their slot is unchanged', t => {
    const f = fixture(t);
    const staleRemove = f.row(3).querySelector('[data-queue-action="remove"]');
    f.event(f.row(3), 'contextmenu');
    const staleMenu = f.modal.querySelector('[role="menu"] button');
    assert(staleMenu);
    f.event(f.row(3), 'dragstart');
    f.overwrite(['current', 'B', 'A', 'A', 'C']);
    staleRemove.click();
    f.event(f.row(2), 'drop');
    staleMenu.click();
    assert.deepEqual(f.names(), ['current', 'B', 'A', 'A', 'C']);
    assert.equal(f.mutations, 0);
    f.assertPlayback();
});

test('playing a repeated model by object is ambiguous and leaves the active track alone', t => {
    const f = fixture(t);
    const play = f.row(3).querySelector('[data-queue-action="play"]');
    assert.equal(play.getAttribute('aria-disabled'), 'true');
    play.click();
    assert.equal(f.mutations, 0);
    f.assertPlayback();
});

test('a same-id model replacement invalidates the old row and refreshes the open dialog', t => {
    const f = fixture(t);
    f.deck.tick();
    const old = f.row(3);
    f.replaceOccurrences();
    old.querySelector('[data-queue-action="remove"]').click();
    assert.equal(f.mutations, 0);
    f.deck.tick();
    assert.notEqual(f.row(3), old);
    f.row(3).querySelector('[data-queue-action="remove"]').click();
    assert.deepEqual(f.names(), ['current', 'A', 'B', 'C']);
    assert.equal(f.mutations, 1);
    f.assertPlayback();
});

test('changing the sound inside the same repeated queue model revokes the old row', t => {
    const f = fixture(t);
    const old = f.row(3);
    f.replaceSound();
    old.querySelector('[data-queue-action="down"]').click();
    assert.equal(f.mutations, 0);
    f.deck.tick();
    assert.notEqual(f.row(3), old);
    f.row(3).querySelector('[data-queue-action="down"]').click();
    assert.deepEqual(f.names(), ['current', 'A', 'B', 'C', 'A']);
    f.assertPlayback();
});
