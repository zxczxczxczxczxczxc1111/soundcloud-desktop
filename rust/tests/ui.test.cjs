const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const requireDesktop = createRequire(path.join(__dirname, "../../package.json"));
const { JSDOM } = requireDesktop("jsdom");

const source = name => fs.readFileSync(path.join(__dirname, "../src/ui", name), "utf8");
const html = source("index.html");
const css = source("style.css");
const script = source("ui.js");

function track(id, extra = {}) {
    return { id, title: "Трек " + id, artist: "Группа", cover: "", duration: 90, peaks: [], ...extra };
}

function fixture(initial = {}, language) {
    const dom = new JSDOM("<body><form><input id='search'></form></body>", {
        runScripts: "outside-only", pretendToBeVisual: true, url: "https://fixture.invalid/",
    });
    const { window } = dom;
    let now = 0;
    let rafSeq = 0;
    const frames = new Map();
    Object.defineProperty(window.performance, "now", { value: () => now });
    window.requestAnimationFrame = fn => { frames.set(++rafSeq, fn); return rafSeq; };
    window.cancelAnimationFrame = id => frames.delete(id);
    const locale = language ? 'const SC_PLAYER_LANG = ' + JSON.stringify(language) + ';\n' : '';
    vm.runInContext(locale + script, dom.getInternalVMContext());
    const calls = [];
    let listener = null;
    let state = {
        id: 1, trackRevision: 1, playing: false, starting: false, visible: true,
        tracks: [track(1), track(2)], order: [1, 2], time: 23, duration: 90,
        volume: .5, muted: false, liked: [], repeat: "off", shuffle: false, error: "",
        can: Object.fromEntries(["toggle", "prev", "next", "seek", "volume", "mute", "like", "shuffle",
            "repeat", "queue", "edit", "reset"].map(name => [name, true])),
        ...initial,
    };
    const deck = {
        getState: () => state,
        matchesQueue: id => state.order.includes(id),
        subscribe(fn) {
            listener = fn;
            return () => { listener = null; };
        },
    };
    for (const method of ["toggle", "prev", "next", "seek", "setVolume", "toggleMute", "like", "toggleShuffle",
        "cycleRepeat", "select", "move", "resetOrder"]) {
        deck[method] = (...args) => { calls.push([method, ...args]); return true; };
    }
    const player = window.mountPlayer(deck, html, css);
    const host = window.document.getElementById("volna-player");
    const { shadowRoot: root } = host;
    return {
        window, player, host, root, calls, frames,
        update(fields) {
            state = { ...state, ...fields };
            listener?.(state);
        },
        button(name) { return root.querySelector('button[data-action="' + name + '"]'); },
        tick(ms) {
            now += ms;
            const queued = [...frames.values()];
            frames.clear();
            for (const fn of queued) fn(now);
        },
        close() { player.destroy(); window.close(); },
    };
}

function pointer(window, type, target, pointerId = 1) {
    const event = new window.MouseEvent(type, { bubbles: true, button: 0 });
    Object.defineProperties(event, { pointerId: { value: pointerId }, isPrimary: { value: true } });
    target.dispatchEvent(event);
}

for (const language of ["ru", "en"]) test(`гостевое меню очереди (${language}) не спорит с меню Волны`, () => {
    const probe = fixture({ tracks: [track(1, { path: "/artist/first" }), track(2, { path: "/artist/same" }),
        track(3, { path: "/artist/same" }), track(4, { path: "/artist/last" })], order: [1, 2, 3, 4], shuffle: true }, language);
    const { window, root, calls } = probe;
    const menu = () => root.querySelector(".queue-context");
    const right = (target, point = {}) => {
        const event = new window.MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true, button: 2, ...point });
        target.dispatchEvent(event);
        return event;
    };
    const row = id => root.querySelector(`.queue-row[data-id="${id}"] .row-title`);
    try {
        probe.button("expand").click();
        probe.button("fullscreen").click();
        assert.equal(right(row(1)).defaultPrevented, false);
        assert.equal(right(root.querySelector(".queue-head")).defaultPrevented, false);
        assert.equal(right(root.querySelector(".cover-art")).defaultPrevented, false);
        const handled = e => e.preventDefault();
        window.document.addEventListener("contextmenu", handled);
        right(row(3));
        assert.equal(menu(), null);
        window.document.removeEventListener("contextmenu", handled);

        assert.equal(right(row(3), { clientX: 10000, clientY: 10000 }).defaultPrevented, true);
        assert(Number.parseInt(menu().style.left) < window.innerWidth);
        assert(Number.parseInt(menu().style.top) < window.innerHeight);
        const items = [...menu().querySelectorAll('[role="menuitem"]')];
        assert.deepEqual(items.map(item => item.textContent), language === "ru" ? ["Слушать следующим", "В конец очереди"] : ["Play next", "Add to queue"]);
        items[0].click();
        assert.deepEqual(calls, [["move", 3, 1]]);
        assert.equal(menu(), null);
        assert.equal(root.activeElement, row(3));

        right(row(3));
        assert.equal(root.activeElement.textContent, items[0].textContent);
        root.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
        assert.equal(root.activeElement.textContent, items[1].textContent);
        root.activeElement.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        assert.equal(root.activeElement, row(3));
        assert(root.querySelector(".cover-layout"));

        right(row(3));
        menu().querySelectorAll("button")[1].click();
        assert.deepEqual(calls, [["move", 3, 1], ["move", 3, 3]]);
        right(row(3));
        root.querySelector(".queue-list").dispatchEvent(new window.Event("scroll"));
        assert.equal(menu(), null);
        right(row(3));
        probe.update({ id: 2, trackRevision: 2 });
        assert.equal(menu(), null);
        probe.update({ visible: false });
        assert.equal(right(row(3)).defaultPrevented, false);
    } finally { probe.close(); }
});

test("меню размечает все виды и двигает конкретный экземпляр одинакового трека", () => {
    const path = "/artist/first";
    const duplicate = "/artist/same";
    const probe = fixture({ tracks: [track(1, { path }), track(2, { path: duplicate }), track(3, { path: duplicate }),
        track(4, { path: "/artist/last" })], order: [1, 2, 3, 4], shuffle: true });
    const { window, root, calls } = probe;
    const right = node => node.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, composed: true, cancelable: true }));
    const choose = (node, action, detail = { action }) => node.dispatchEvent(new window.CustomEvent("volna-player-queue-move", { bubbles: true, cancelable: true, detail }));
    try {
        assert.equal(root.querySelector(".deck-open").dataset.volnaTrackPath, path);
        probe.button("queue").click();
        assert.equal(root.querySelector(".queue-drawer .queue-row[data-id='3']").dataset.volnaTrackPath, duplicate);
        probe.button("expand").click();
        assert.equal(root.querySelector(".wave-art").dataset.volnaTrackPath, path);
        assert.equal(root.querySelector(".now-artist").dataset.volnaTrackPath, path);
        assert.equal(root.querySelector(".queue-wave .queue-row[data-id='3']").dataset.volnaTrackPath, duplicate);
        probe.button("fullscreen").click();
        assert.equal(root.querySelector(".cover-art").dataset.volnaTrackPath, path);
        assert.equal(root.querySelector(".now-title").getAttribute("aria-haspopup"), "menu");
        assert.equal(root.querySelector('.queue-head').hasAttribute('data-volna-track-path'), false);
        const row = root.querySelector(".queue-cover .queue-row[data-id='3'] .row-title");
        right(row);
        assert.equal(choose(row, "queue-next"), false);
        right(row);
        assert.equal(choose(row, "queue-last"), false);
        assert.deepEqual(calls, [["move", 3, 1], ["move", 3, 3]]);
        right(row);
        probe.update({ id: 2, trackRevision: 2 });
        assert.equal(choose(row, "queue-last"), true);
        assert.equal(calls.length, 2);
        probe.update({ can: { queue: true, toggle: true, edit: false } });
        const next = root.querySelector(".queue-cover .queue-row[data-id='3'] .row-title");
        const last = root.querySelector(".queue-cover .queue-row[data-id='4'] .row-title");
        right(next);
        assert.equal(choose(next, "queue-next"), false);
        right(last);
        assert.equal(choose(last, "queue-last"), false);
        const past = root.querySelector(".queue-cover .queue-row[data-id='1'] .row-title");
        right(past);
        const replay = { action: "queue-next" };
        assert.equal(choose(past, "queue-next", replay), false);
        assert.equal(replay.add(), true);
        probe.update({ id: 3, trackRevision: 3 });
        assert.equal(replay.add(), false);
        assert.equal(calls.length, 2);
    } finally { probe.close(); }
});

test("создаёт Shadow DOM и держит место после добавленного сайтом контейнера", async () => {
    const probe = fixture();
    try {
        const { window, host, root } = probe;
        const app = window.document.createElement("main");
        app.id = "app";
        window.document.body.append(app);
        await Promise.resolve();
        assert.equal(window.document.body.lastElementChild, host);
        assert.ok(root.querySelector(".scroll-space"));
        assert.equal(window.document.querySelector(".deck-bar"), null);
        assert.equal(host.hidden, false);
        probe.update({ visible: false });
        assert.equal(host.hidden, true);
        probe.update({ visible: true });
        assert.equal(host.hidden, false);
        probe.player.destroy();
        assert.equal(window.document.getElementById("volna-player"), null);
        assert.equal(window.document.body.lastElementChild, app);
    } finally { probe.close(); }
});

test("не перехватывает сочетания формы и оставляет только три вида своего плеера", () => {
    const probe = fixture();
    try {
        const search = probe.window.document.getElementById("search");
        search.focus();
        for (const key of ["2", "3", " ", "Escape", "q", "m"]) {
            const event = new probe.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
            search.dispatchEvent(event);
            assert.equal(event.defaultPrevented, false);
        }
        assert.deepEqual(probe.calls, []);
        probe.button("expand").click();
        assert.equal(probe.host.dataset.mode, "2");
        probe.root.querySelector(".wave-art").click();
        assert.equal(probe.host.dataset.mode, "3");
        probe.button("collapse").click();
        assert.equal(probe.host.dataset.mode, "2");
        assert.equal(probe.button("site"), null);
        assert.deepEqual(probe.calls, []);
    } finally { probe.close(); }
});

test("все виды показывают смену shuffle на smart без смены трека", () => {
    const probe = fixture({ libraryMode: "shuffle", shuffle: true }, "en");
    try {
        for (const action of ["expand", "fullscreen", "collapse"]) {
            assert.equal(probe.button("site"), null);
            assert.equal(probe.button("shuffle").dataset.glyph, "shuffle");
            probe.update({ libraryMode: "smart" });
            assert.equal(probe.button("shuffle").dataset.glyph, "smartShuffle");
            assert.equal(probe.button("shuffle").getAttribute("aria-pressed"), "true");
            assert.match(probe.button("shuffle").title, /^Smart shuffle/);
            probe.update({ libraryMode: "order", shuffle: false });
            assert.equal(probe.button("shuffle").getAttribute("aria-pressed"), "false");
            probe.update({ libraryMode: "shuffle", shuffle: true });
            probe.button(action).click();
        }
    } finally { probe.close(); }
});

test("английский перевод подписывает все виды и сохраняет исходные названия музыки", () => {
    const probe = fixture({ id: 0, order: [], tracks: [], duration: 0 }, "en");
    try {
        const { root } = probe;
        assert.equal(root.getElementById("scene").lang, "en");
        assert.equal(root.getElementById("scene").getAttribute("aria-label"), "Player");
        assert.equal(root.querySelector(".now-title").textContent, "Choose a track");
        assert.equal(probe.button("site"), null);
        assert.doesNotMatch(source("ui.js"), /toggleSite|website player|\bF8\b/i);
        assert.equal(root.querySelector(".seek-input").getAttribute("aria-label"), "Track position");
        probe.update({ id: 1, duration: 90, order: [1, 2], tracks: [track(1), track(2)], error: "Сайт не принял действие" });
        assert.equal(root.querySelector(".now-title").textContent, "Трек 1");
        assert.equal(root.querySelector(".player-error").textContent, "SoundCloud declined this action");
        assert.equal(root.querySelector(".seek-input").getAttribute("aria-valuetext"), "0:23 of 1:30");
        probe.button("expand").click();
        assert.equal(root.querySelector(".wave-art").getAttribute("aria-label"), "Open cover in full screen");
        assert.equal(root.querySelector(".queue-head h2").textContent, "Queue");
        assert.equal(root.querySelector(".queue-list").getAttribute("aria-label"), "Track order");
        root.querySelector(".wave-art").click();
        assert.equal(probe.button("collapse").title, "Exit full screen");
        assert.equal(probe.button("collapse").textContent, "Minimize");
        probe.update({ starting: true });
        assert.equal(probe.button("toggle").getAttribute("aria-label"), "Cancel playback start");
    } finally { probe.close(); }
});

function simulatedScroll(window) {
    const scroll = window.document.documentElement;
    Object.defineProperty(window.document, "scrollingElement", { value: scroll });
    scroll.scrollTo = ({ top, left }) => {
        scroll.scrollTop = top;
        scroll.scrollLeft = left;
    };
    return scroll;
}

test("обложка блокирует прокрутку только пока плеер виден и возвращает позицию страницы", () => {
    const probe = fixture();
    try {
        const { document } = probe.window;
        const scroll = simulatedScroll(probe.window);
        const locked = () => probe.host.hasAttribute("data-volna-scroll-lock");
        scroll.scrollTo({ top: 320, left: 28 });
        probe.button("expand").click();
        assert.equal(locked(), false);
        probe.root.querySelector(".wave-art").click();
        assert.equal(locked(), true);
        assert.match(document.head.textContent, /html:has/);
        scroll.scrollTo({ top: 500, left: 40 });
        probe.button("collapse").click();
        assert.equal(locked(), false);
        assert.deepEqual([scroll.scrollTop, scroll.scrollLeft], [320, 28]);
        assert.doesNotMatch(document.head.textContent, /data-volna-scroll-lock/);
        probe.root.querySelector(".wave-art").click();
        probe.update({ visible: false });
        assert.equal(locked(), false);
        assert.equal(probe.host.hidden, true);
        probe.update({ visible: true });
        assert.equal(locked(), true);
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new probe.window.Event("visibilitychange"));
        assert.equal(locked(), false);
        assert.equal(probe.host.hidden, true);
        Object.defineProperty(document, "hidden", { configurable: true, value: false });
        document.dispatchEvent(new probe.window.Event("visibilitychange"));
        assert.equal(locked(), true);
        probe.player.destroy();
        assert.equal(locked(), false);
        assert.doesNotMatch(document.head.textContent, /data-volna-scroll-lock/);
    } finally { probe.close(); }
});

test("после возврата в окно Escape сворачивает обложку, фокус формы сохраняется", () => {
    const probe = fixture();
    try {
        const { document, KeyboardEvent } = probe.window;
        const scroll = simulatedScroll(probe.window);
        scroll.scrollTop = 320;
        probe.button("fullscreen").click();
        probe.update({ visible: false });
        document.body.tabIndex = -1;
        document.body.focus();
        assert.equal(document.activeElement, document.body);
        probe.update({ visible: true });
        assert.equal(probe.root.activeElement, probe.button("collapse"));
        assert.equal(scroll.scrollTop, 320);

        probe.root.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(probe.host.dataset.mode, "1");
        assert.equal(probe.host.hasAttribute("data-volna-scroll-lock"), false);

        probe.button("fullscreen").click();
        probe.update({ visible: false });
        const search = document.getElementById("search");
        search.focus();
        probe.update({ visible: true });
        assert.equal(document.activeElement, search);
        const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        search.dispatchEvent(escape);
        assert.equal(escape.defaultPrevented, false);
        assert.equal(probe.host.dataset.mode, "3");
    } finally { probe.close(); }
});

test("страница сохраняет свою позицию после смены адреса или записи истории под обложкой", () => {
    const probe = fixture();
    try {
        const { history } = probe.window;
        const scroll = simulatedScroll(probe.window);
        const navigation = { currentEntry: { key: "первая" } };
        Object.defineProperty(probe.window, "navigation", { value: navigation });
        scroll.scrollTop = 320;
        probe.button("fullscreen").click();
        history.pushState({}, "", "/other");
        scroll.scrollTop = 15;
        probe.button("collapse").click();
        assert.equal(scroll.scrollTop, 15);
        assert.equal(probe.host.hasAttribute("data-volna-scroll-lock"), false);

        probe.button("fullscreen").click();
        history.pushState({}, "", "/other");
        navigation.currentEntry = { key: "вторая" };
        scroll.scrollTop = 44;
        probe.button("collapse").click();
        assert.equal(scroll.scrollTop, 44);
    } finally { probe.close(); }
});

test("замена body или удаление host снимают блокировку и не возвращают старую обложку", async () => {
    const replacing = fixture();
    const removing = fixture();
    try {
        const { document } = replacing.window;
        const scroll = simulatedScroll(replacing.window);
        scroll.scrollTop = 320;
        replacing.button("fullscreen").click();
        const nextBody = document.createElement("body");
        document.body.replaceWith(nextBody);
        scroll.scrollTop = 88;
        await Promise.resolve();
        assert.equal(scroll.scrollTop, 88);
        assert.equal(replacing.host.isConnected, false);
        assert.equal(document.body, nextBody);
        assert.doesNotMatch(document.head.textContent, /data-volna-scroll-lock/);

        simulatedScroll(removing.window);
        removing.button("fullscreen").click();
        removing.host.remove();
        await Promise.resolve();
        assert.equal(removing.host.isConnected, false);
        assert.doesNotMatch(removing.window.document.head.textContent, /data-volna-scroll-lock/);
    } finally {
        replacing.close();
        removing.close();
    }
});

test("отключает недоступное управление, не подставляет чужой адрес и не принимает синтетический лайк", () => {
    const probe = fixture({
        tracks: [track(1, { cover: "https://i1.sndcdn.com/artworks-example-large.jpg?private=1" })],
    });
    try {
        assert.equal(probe.root.querySelector(".deck-art img"), null);
        probe.button("like").click();
        assert.deepEqual(probe.calls, []);
        probe.update({ tracks: [track(1, { cover: "https://i1.sndcdn.com/artworks-example-large.jpg" })] });
        assert.equal(probe.root.querySelector(".deck-art img")?.src, "https://i1.sndcdn.com/artworks-example-large.jpg");
        probe.update({ can: { toggle: false, like: false, queue: false }, id: 0, tracks: [], duration: 0 });
        assert.equal(probe.button("toggle").disabled, true);
        assert.equal(probe.button("queue").disabled, true);
        assert.equal(probe.root.querySelector(".now-title").textContent, "Выбери трек");
        assert.equal(probe.root.querySelector(".total").textContent, "-:--");
    } finally { probe.close(); }
});

test("разбивает большую очередь на части, а режим редактирования оставляет только будущие позиции", () => {
    const queue = Array.from({ length: 68 }, (_, index) => track(index + 1, { disabled: index === 4 }));
    const probe = fixture({ id: 3, tracks: queue, order: queue.map(item => item.id) });
    try {
        probe.button("queue").click();
        const rows = () => [...probe.root.querySelectorAll(".queue-row")];
        assert.equal(rows().length, 24);
        assert.equal(rows()[0].dataset.id, "1");
        assert.equal(probe.root.querySelector('.queue-row[data-id="5"] button').disabled, true);
        probe.button("page-next").click();
        assert.equal(rows()[0].dataset.id, "25");
        probe.button("page-next").click();
        assert.equal(rows().length, 20);
        assert.equal(rows().at(-1).dataset.id, "68");
        probe.button("queue-edit").click();
        assert.equal(rows()[0].dataset.id, "4");
        assert.equal(rows()[0].querySelector('[data-action="move-earlier"]').disabled, true);
        assert.equal(rows()[0].querySelector('[data-action="move-later"]').disabled, true);
        assert.equal(rows()[1].draggable, false);
        assert.equal(rows()[1].querySelector('[data-action="move-later"]').disabled, true);
        rows()[2].querySelector('[data-action="move-later"]').click();
        assert.deepEqual(probe.calls, [["move", 6, 6]]);
    } finally { probe.close(); }
});

test("после смены трека с тем же запасным id старый жест не перематывает новый трек", () => {
    const probe = fixture({ id: -1, order: [], tracks: [track(-1)] });
    try {
        const { window, root } = probe;
        const slider = root.querySelector(".seek-input");
        pointer(window, "pointerdown", slider);
        slider.value = "52";
        slider.dispatchEvent(new window.Event("input", { bubbles: true }));
        probe.update({ trackRevision: 2, time: 0 });
        slider.value = "58";
        slider.dispatchEvent(new window.Event("input", { bubbles: true }));
        slider.dispatchEvent(new window.Event("change", { bubbles: true }));
        pointer(window, "pointerup", window);
        assert.deepEqual(probe.calls, []);
        assert.equal(slider.value, "0");
        pointer(window, "pointerdown", slider);
        slider.value = "39";
        slider.dispatchEvent(new window.Event("input", { bubbles: true }));
        pointer(window, "pointerup", window);
        assert.deepEqual(probe.calls, [["seek", 39, -1, 2]]);
    } finally { probe.close(); }
});

test("останавливает расчёт прогресса без свежих отметок, на паузе и при скрытии", () => {
    const probe = fixture({ time: 20.8, playing: true, tracks: [track(1, { peaks: [.3, .7] })] });
    try {
        probe.button("expand").click();
        assert.equal(probe.root.querySelector(".wave-seek .level").dataset.wave, "true");
        assert.equal(probe.frames.size, 1);
        probe.tick(320);
        assert.equal(probe.root.querySelector(".elapsed").textContent, "0:21");
        probe.tick(250);
        assert.equal(probe.frames.size, 0);
        probe.update({ playing: false, starting: true, time: 21 });
        assert.equal(probe.button("toggle").title, "Отменить запуск");
        assert.equal(probe.frames.size, 0);
        probe.update({ playing: true, starting: false, time: 21.3 });
        assert.equal(probe.frames.size, 1);
        probe.update({ visible: false });
        assert.equal(probe.frames.size, 0);
    } finally { probe.close(); }
});
