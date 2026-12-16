/**
 * @vitest-environment jsdom
 * @vitest-environment-options { "url": "https://soundcloud.com/discover" }
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { localDay, waveScript, type WaveTrack, type WaveWindow } from './wave';
import type { PlaybackSnapshot } from './playbackStore';
import type { PlaySignal } from '../types';
import { glowPalette } from './wave/glow';

// Поддельный сайт: плеер, API и модель трека через тот же webpackJsonp, что у SoundCloud
interface FakeItem { sound: { id: number; currentTime?(): number; getMediaDuration?(): number }; explicit?: boolean; sourceInfo?: { type: string } }
// Позиция играющего трека, мс: тест двигает её сам
let position = 0;
type Extra = (name: string, path: Record<string, unknown>, query: Record<string, unknown>) => unknown;
function fakeSite(related: (seed: number) => WaveTrack[], extra: Extra = () => undefined) {
    let items: FakeItem[] = [];
    let index = -1;
    let playing = false;
    const states: Record<string, boolean> = { fallbackEnabled: true };
    class Item {
        constructor(_attributes: object, options: object) {
            Object.assign(this, options);
        }
        release(): void {}
    }
    class Sound {
        id: number;
        attributes: WaveTrack;
        constructor(json: WaveTrack) {
            this.id = json.id;
            this.attributes = json;
        }
        isSnippetized(): boolean { return false; }
        isBlocked(): boolean { return false; }
        isPlayable(): boolean { return true; }
        seek(value: number): void { position = value; }
        getMediaDuration(): number { return 200000; }
        currentTime(): number { return position; }
    }
    const queue = {
        model: Item,
        get length() { return items.length; },
        slice: (start?: number, end?: number) => items.slice(start, end),
        add: (list: FakeItem[]) => { items = items.concat(list); },
        reset: (list: FakeItem[]) => { items = list; },
    };
    const player = {
        getQueue: () => queue,
        getQueueState: () => ({ currentIndex: index }),
        getCurrentQueueItem: () => items[index] ?? null,
        getCurrentSound: () => items[index]?.sound ?? null,
        replaceQueue: vi.fn((list: FakeItem[], start: number) => { items = list; index = start; }),
        playCurrent: vi.fn(() => { playing = true; }),
        pauseCurrent: vi.fn(() => { playing = false; }),
        isPlaying: () => playing,
        setCurrentItem: (item: FakeItem) => { index = items.indexOf(item); },
        getState: (name: string) => states[name],
        toggleState: vi.fn((name: string, value: boolean) => { states[name] = value; }),
    };
    const seeds: WaveTrack[] = [1, 2, 3].map((id) => ({ id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id }));
    const api = {
        callEndpointByUrl: vi.fn(),
        callEndpoint: vi.fn(async (name: string, path: { track_id?: number }, query: Record<string, unknown>) => {
            const body = await extra(name, path, query);
            if (body !== undefined) return { body };
            switch (name) {
                case 'me': return { body: { id: 77 } };
                case 'playHistoryTracks': return { body: { collection: seeds.map((track) => ({ track })) } };
                case 'soundLikesIds': return { body: { collection: [] } };
                case 'relatedSounds': return { body: { collection: related(path.track_id ?? 0) } };
                default: return { body: { collection: [] } };
            }
        }),
    };
    const modules = { 1: { exports: player }, 2: { exports: api }, 3: { exports: Sound } };
    const jsonp: unknown[] = [];
    Object.defineProperty(jsonp, 'push', {
        value: (chunk: [unknown, Record<string, (m: object, e: object, r: object) => void>, string[][]]) => {
            for (const [id] of chunk[2]) chunk[1][id]({}, {}, { c: modules });
            return 0;
        },
    });
    Object.assign(window, { webpackJsonp: jsonp });
    return { player, api, states, modules, setItems: (list: FakeItem[], at: number) => { items = list; index = at; } };
}

beforeEach(() => {
    vi.useFakeTimers();
    position = 0;
    history.replaceState(null, '', '/discover');
    localStorage.clear();
    sessionStorage.clear();
    document.body.innerHTML = '<div class="l-content"><div class="modular-home-mixed-selection"></div></div>';
    // В jsdom нет раскладки: блок считается видимым, пока он в документе
    Object.defineProperty(HTMLElement.prototype, 'offsetParent', { configurable: true, get(this: HTMLElement) { return this.parentElement; } });
    // И прокрутки к элементу в jsdom нет
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => undefined });
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('сеть в тесте закрыта'))));
});
afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    delete (window as unknown as Record<string, unknown>).webpackJsonp;
    delete (window as unknown as Record<string, unknown>).soundcloudAPI;
    Reflect.deleteProperty(HTMLElement.prototype, 'offsetParent');
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
});

const relatedTracks = (seed: number): WaveTrack[] =>
    Array.from({ length: 8 }, (_, i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i, policy: i === 7 ? 'SNIP' : 'ALLOW' }));

it('находит модули сайта и в новом формате webpackChunk', async () => {
    const site = fakeSite(relatedTracks);
    const host = window as unknown as Record<string, unknown>;
    delete host.webpackJsonp;
    const chunks: unknown[] = [];
    Object.defineProperty(chunks, 'push', { value: (chunk: [unknown, object, (require: object) => void]) => { chunk[2]({ c: site.modules }); return 0; } });
    host.webpackChunk_soundcloud = chunks;
    try {
        window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
        document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')?.click(); await vi.advanceTimersByTimeAsync(100);
        expect(site.player.replaceQueue).toHaveBeenCalled();
    } finally {
        delete host.webpackChunk_soundcloud;
    }
});
it('сайт без модулей: через минуту страница сообщает, чего нет, поиск редеет, находка снимает отметку', async () => {
    const site = fakeSite(relatedTracks);
    let pushes = 0;
    let ready = false;
    const jsonp: unknown[] = [];
    Object.defineProperty(jsonp, 'push', {
        value: (chunk: [unknown, Record<string, (m: object, e: object, r: object) => void>, string[][]]) => {
            pushes++;
            if (ready) for (const [id] of chunk[2]) chunk[1][id]({}, {}, { c: site.modules });
            return 0;
        },
    });
    Object.assign(window, { webpackJsonp: jsonp });
    const reportSite = vi.fn();
    Object.assign(window, { soundcloudAPI: { reportSite } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(reportSite).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(reportSite).toHaveBeenCalledTimes(1);
    expect(reportSite).toHaveBeenLastCalledWith({ player: false, api: false, sound: false, translation: true });
    // Раньше после 20 попыток поиск шёл раз в 10 с навсегда: за час ещё 360 пробных модулей в сайте
    const before = pushes;
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(pushes - before).toBeLessThan(15);
    ready = true;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(reportSite).toHaveBeenLastCalledWith({ player: true, api: true, sound: true, translation: true });
});
it('перевод сайта на русский не встал: страница сообщает и об этом', async () => {
    fakeSite(relatedTracks);
    const reportSite = vi.fn();
    Object.assign(window, { soundcloudAPI: { reportSite }, __scSiteTranslation: { language: 'ru', missing: new Set(), state: { lingua: false } } });
    try {
        window.eval(waveScript());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(reportSite).toHaveBeenCalledWith({ player: true, api: true, sound: true, translation: false });
    } finally {
        delete (window as unknown as Record<string, unknown>).__scSiteTranslation;
    }
});
it('волна догоняет новую главную и встаёт в основной колонке над встроенными полками', async () => {
    fakeSite(relatedTracks);
    document.body.innerHTML = '<div class="l-main"><div class="l-content"></div></div>' +
        '<aside class="l-sidebar-right"><iframe src="/n/embeds/right-hand-rail/home"></iframe></aside>';
    const column = document.querySelector('.l-content')!;
    const embed = '<div class="homeSduiEmbed"><div class="webiEmbeddedModule"><div class="webiEmbeddedModuleContainer">' +
        '<div style="height:1600px"><iframe class="webiEmbeddedModuleIframe" src="/n/embeds/home-sdui?embedded=module"></iframe></div></div></div></div>';

    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(document.getElementById('sc-wave')).toBeNull();
    column.innerHTML = embed;
    await vi.advanceTimersByTimeAsync(100);
    const wave = document.getElementById('sc-wave');
    expect(wave?.parentElement).toBe(column);
    expect(wave?.nextElementSibling).toBe(column.querySelector('.homeSduiEmbed'));

    history.pushState(null, '', '/feed');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.advanceTimersByTimeAsync(100);
    expect(document.getElementById('sc-wave')).toBeNull();

    history.pushState(null, '', '/discover');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await vi.advanceTimersByTimeAsync(100);
    expect(column.firstElementChild).toBe(wave);
    expect(document.querySelectorAll('#sc-wave')).toHaveLength(1);

    column.innerHTML = '<div class="modular-home-mixed-selection latestUpload artistConnect"></div>' +
        '<div class="modular-home-mixed-selection" data-test-id="home"></div>';
    await vi.advanceTimersByTimeAsync(100);
    expect(wave?.nextElementSibling).toBe(column.querySelector('[data-test-id="home"]'));
});

it('подбирает треки до запуска, запускает волну и гасит автоплей сайта', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(section.nextElementSibling?.className).toBe('modular-home-mixed-selection');
    expect(section.querySelectorAll('.scw-tile[data-track]')).toHaveLength(5);
    expect(section.querySelector('.scw-track')?.textContent).toMatch(/Seed \d/);
    expect(section.textContent).not.toContain('Rel 1-7');

    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.replaceQueue).toHaveBeenCalledTimes(1);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    expect(queued).toHaveLength(10);
    expect(queued.every((item) => item.sound.id % 1000 !== 7)).toBe(true);
    expect(site.states.fallbackEnabled).toBe(false);
    expect(site.player.playCurrent).toHaveBeenCalled();
    expect(section.querySelector('.scw-track')?.textContent).toMatch(/^Rel /);
    expect(section.querySelector('.scw-up-h')?.textContent).toBe('Next up');
});

it('заканчивается, когда пользователь включил другое, и возвращает автоплей', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    site.setItems([{ sound: { id: 5 } }], 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(site.states.fallbackEnabled).toBe(true);
    expect(document.querySelector('#sc-wave .scw-up-h')?.textContent).toBe('Up first');
});

it('догружает хвост своей очереди, когда впереди остаётся мало треков', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    site.setItems(queued, 7);
    await vi.advanceTimersByTimeAsync(1100);
    const queue = site.player.getQueue();
    expect(queue.length).toBeGreaterThan(10);
    const ids = queue.slice().map((item) => item.sound.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(site.states.fallbackEnabled).toBe(false);
});

it('пауза кнопкой сайта или медиаклавишей переключает кнопку блока', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector('#sc-wave .scw-play')?.getAttribute('aria-label')).toBe('Pause');
    site.player.pauseCurrent();
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector('#sc-wave .scw-play')?.getAttribute('aria-label')).toBe('Play wave');
    site.player.playCurrent();
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector('#sc-wave .scw-play')?.getAttribute('aria-label')).toBe('Pause');
});

it('без модулей сайта говорит, что волна не работает, и не падает', async () => {
    Object.assign(window, { webpackJsonp: [] });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(21000);
    expect(document.querySelector('#sc-wave .scw-track')?.textContent).toBe('The SoundCloud player is not ready yet');
    expect(document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')?.disabled).toBe(true);
});

it('часы в блоке открывают историю, даже когда волна не работает', async () => {
    const openHistory = vi.fn();
    Object.assign(window, { webpackJsonp: [], soundcloudAPI: { openHistory } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(21000);
    const history = document.querySelector<HTMLButtonElement>('#sc-wave [data-act="history"]')!;
    expect(history.getAttribute('aria-label')).toBe('History, Ctrl+H');
    history.click();
    expect(openHistory).toHaveBeenCalledOnce();
});

// Мост в main: отметки «Не нравится» и скрытых артистов
function fakeExclusions(tracks: object[] = [], artists: object[] = []) {
    const bridge = { load: vi.fn(async () => ({ tracks, artists })), set: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveExclusions: bridge } });
    return bridge;
}
const song: WaveTrack = {
    id: 555, kind: 'track', title: 'Song', duration: 200000, user_id: 900,
    user: { id: 900, username: 'Art', permalink_url: 'https://soundcloud.com/art' }, permalink_url: 'https://soundcloud.com/art/song',
};
const artistTracks = Array.from({ length: 6 }, (_, i): WaveTrack => ({ id: 9001 + i, kind: 'track', title: 'Own ' + i, duration: 200000, user_id: 900 }));
const siteExtra: Extra = (name, path, query) => {
    if (name === 'resolve') return query.url === 'https://soundcloud.com/art/song' ? song : query.url === 'https://soundcloud.com/art' ? { kind: 'user', id: 900, username: 'Art', permalink_url: 'https://soundcloud.com/art' } : null;
    if (name === 'userToptracks' && path.id === 900) return { collection: artistTracks };
    return undefined;
};
function listRow(): HTMLElement {
    const row = document.createElement('li');
    row.className = 'soundList__item';
    row.innerHTML = '<div class="sound"><div class="soundTitle"><a class="soundTitle__username" href="/art">Art</a><a class="soundTitle__title" href="/art/song">Song</a></div></div>';
    document.body.append(row);
    return row;
}
function rightClick(node: Element): MouseEvent {
    const event = new MouseEvent('contextmenu', { bubbles: true, composed: true, cancelable: true, clientX: 20, clientY: 20 });
    node.dispatchEvent(event);
    return event;
}
const menuActs = (): string[] => [...document.querySelectorAll<HTMLElement>('.scw-menu [data-menu]')].map((item) => item.dataset.menu ?? '');
const choose = (act: string): void => document.querySelector<HTMLElement>('.scw-menu [data-menu="' + act + '"]')!.click();

it('плеер открывает настоящее меню трека из Shadow DOM и передаёт перестановку строке', async () => {
    fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const native = listRow();
    const host = document.createElement('div');
    host.id = 'volna-player';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<div class="queue-row"><button class="row-title" data-action="select" data-volna-track-path="/art/song">Song</button>' +
        '<button data-action="move-earlier">Move</button></div><input type="range">';
    document.body.append(host);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(native.querySelector('.soundTitle__title')!);
    const nativeMenu = menuActs();
    expect(nativeMenu).toHaveLength(12);
    const title = root.querySelector('button')!;
    expect(rightClick(title).defaultPrevented).toBe(true);
    expect(menuActs()).toEqual(nativeMenu);
    expect(document.querySelector<HTMLElement>('.scw-menu')?.style.zIndex).toBe('2147482002');
    expect(document.querySelector<HTMLElement>('.scw-menu')?.style.boxSizing).toBe('border-box');
    const received = vi.fn((event: Event) => event.preventDefault());
    title.addEventListener('volna-player-queue-move', received);
    choose('queue-next');
    expect(received).toHaveBeenCalledOnce();
    expect((received.mock.calls[0][0] as CustomEvent).detail.action).toBe('queue-next');
    expect(root.activeElement).toBe(title);
    expect(rightClick(root.querySelector('[data-action="move-earlier"]')!).defaultPrevented).toBe(false);
    expect(rightClick(root.querySelector('input')!).defaultPrevented).toBe(false);
    rightClick(title);
    document.querySelector('.scw-menu')!.dispatchEvent(new Event('scroll'));
    expect(menuActs()).toEqual(nativeMenu);
    root.querySelector('.queue-row')!.dispatchEvent(new Event('scroll'));
    expect(menuActs()).toEqual([]);
    rightClick(title);
    title.dataset.volnaTrackPath = '/art/changed';
    await Promise.resolve();
    expect(menuActs()).toEqual([]);
    title.dataset.volnaTrackPath = '/art/song?token=fixture';
    expect(rightClick(title).defaultPrevented).toBe(false);
    title.dataset.volnaTrackPath = '/art/song';
    rightClick(title);
    choose('versions');
    await vi.advanceTimersByTimeAsync(100);
    const dialog = document.querySelector<HTMLElement>('.scw-dialog-back')!;
    expect(dialog).not.toBeNull();
    expect(window.getComputedStyle(dialog).zIndex).toBe('2147482001');
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.scw-dialog-back')).toBeNull();
    expect(root.activeElement).toBe(title);
});

it('ПКМ по треку в списке: меню и волна от этого трека, крестик возвращает обычную', async () => {
    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const input = document.createElement('input');
    document.body.append(input);
    expect(rightClick(input).defaultPrevented).toBe(false);

    const event = rightClick(row.querySelector('.soundTitle__title')!);
    expect(event.defaultPrevented).toBe(true);
    expect(menuActs()).toEqual(['wave-track', 'wave-artist', 'artist-all', 'queue-next', 'queue-last', 'pick', 'more', 'later', 'dislike', 'versions', 'hide-family', 'hide-artist']);
    choose('wave-track');
    expect(document.querySelector('.scw-menu')).toBeNull();
    // Трек из списка сайта волне ещё не знаком: плашка без названия, сразу, до ответа сайта
    expect(document.querySelector('.scw-toast.on')?.textContent).toBe('Building a wave…');
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued[0].sound.id).toBe(555);
    // Похожие на трек, дальше похожие на них: волна едет от выбранного трека
    expect(queued.slice(1).every((item) => String(item.sound.id).startsWith('555'))).toBe(true);
    expect(queued.slice(1).some((item) => Math.floor(item.sound.id / 1000) === 555)).toBe(true);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Wave from Song');
    expect(section.querySelector('.scw-why')?.textContent).toBe('Your wave starts here');

    section.querySelector<HTMLElement>('[data-act="clear-seed"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Similar to what you play and like');
});

it('меню мышью без фокуса на пункте, стрелки и Shift+F10 ведут по пунктам', async () => {
    fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const title = row.querySelector('.soundTitle__title')!;
    rightClick(title);
    const menu = document.querySelector<HTMLElement>('.scw-menu')!;
    // Фокус на пункте после ПКМ сайт обводит синей рамкой
    expect(document.activeElement).toBe(menu);
    expect(menu.style.transformOrigin).toMatch(/px top$/);
    const key = (name: string): void => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    key('ArrowUp');
    expect((document.activeElement as HTMLElement).dataset.menu).toBe('hide-artist');
    key('ArrowDown');
    expect((document.activeElement as HTMLElement).dataset.menu).toBe('wave-track');
    key('Escape');
    expect(document.querySelector('.scw-menu')).toBeNull();

    // После меню мышью фокус никуда не возвращается: сайт обвёл бы рамкой
    expect(document.activeElement).not.toBe(title);

    // Клавиша меню или Shift+F10: координат нет, фокус сразу на первом пункте
    (title as HTMLElement).focus();
    title.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect((document.activeElement as HTMLElement).dataset.menu).toBe('wave-track');
    // Escape и выбор пункта возвращают фокус туда, откуда меню открыто
    key('Escape');
    expect(document.activeElement).toBe(title);
    title.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    key('ArrowDown');
    (document.activeElement as HTMLElement).click();
    expect(document.querySelector('.scw-menu')).toBeNull();
    expect(document.activeElement).toBe(title);
});

it('В7: переключатели листаются стрелками, Home и End, в порядке Tab только выбранный', async () => {
    fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    const press = (name: string): void => void document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    const focused = (): HTMLElement => document.activeElement as HTMLElement;
    const similar = section.querySelector<HTMLElement>('[data-mode="similar"]')!;
    expect([similar.tabIndex, section.querySelector<HTMLElement>('[data-mode="fresh"]')!.tabIndex]).toEqual([0, -1]);
    similar.focus();
    press('ArrowRight');
    expect(focused().dataset.mode).toBe('fresh');
    expect(focused().getAttribute('aria-checked')).toBe('true');
    expect(focused().tabIndex).toBe(0);
    press('ArrowRight');
    expect(focused().dataset.mode).toBe('similar');
    expect(focused().getAttribute('aria-checked')).toBe('true');

    section.querySelector<HTMLElement>('[data-preset="all"]')!.focus();
    press('End');
    expect(focused().dataset.preset).toBe('energetic');
    expect(focused().getAttribute('aria-checked')).toBe('true');
    press('ArrowLeft');
    expect(focused().dataset.preset).toBe('calm');
    press('Home');
    expect(focused().dataset.preset).toBe('all');
    expect(section.querySelectorAll('[data-preset][tabindex="0"]')).toHaveLength(1);
});

it('волна по треку, который уже играет: он доигрывает, волна встаёт за ним', async () => {
    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    site.setItems([{ sound: { id: 555 } }], 0);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.replaceQueue).not.toHaveBeenCalled();
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids[0]).toBe(555);
    expect(ids.length).toBeGreaterThan(1);
    expect(site.player.getCurrentSound()?.id).toBe(555);
    await vi.advanceTimersByTimeAsync(5000);
    expect(site.states.fallbackEnabled).toBe(false);
});

it('ПКМ по артисту: волна от его треков, его треки в подборке', async () => {
    // Свои 6 треков тасуются с 21 похожим: без закреплённой случайности в первые 10 они не попадают в ~4% прогонов
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__username')!);
    expect(menuActs()).toEqual(['wave-artist', 'artist-all', 'pin', 'later-artist', 'hide-artist']);
    choose('wave-artist');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('userToptracks', { id: 900 }, { limit: 20 });
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.some((item) => item.sound.id > 9000 && item.sound.id < 9010)).toBe(true);
    expect(queued.some((item) => item.sound.id > 9000000)).toBe(true);
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('Wave from artist Art');
});

it('Ф1: «Все треки артиста»: загрузки по страницам и его версии у других, без похожих; скрытый артист звучит, автоплей в конце не включается', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const track = (id: number, title: string, user: number, username: string): WaveTrack => ({ id, kind: 'track', title, duration: 200000, user_id: user, user: { id: user, username } });
    const first = [9201, 9202, 9203].map((id, i) => track(id, 'Tune ' + i, 900, 'Art'));
    const found = [
        track(9301, 'Art - Tune 0 (Kin Remix)', 950, 'Kin'),
        track(9302, 'Kin - Night (Art Remix)', 950, 'Kin'),
        // Слово в названии, но не он, и просто чужое
        track(9303, 'Artistic Moves', 960, 'Artistic'),
        track(9304, 'Kin - Day', 950, 'Kin'),
    ];
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'userTracks' && path.id === 900)
            return query.offset === '50' ? { collection: [track(9211, 'Late Tune', 900, 'Art')] } : { collection: first, next_href: 'https://api-v2.soundcloud.com/users/900/tracks?offset=50&limit=50&client_id=x' };
        if (name === 'searchCategory' && query.q === 'Art') return { collection: found };
        return siteExtra(name, path, query);
    });
    fakeExclusions([], [{ id: 900, title: 'Art', artist: '', url: 'https://soundcloud.com/art' }]);
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__username')!);
    expect(menuActs()).toEqual(['wave-artist', 'artist-all', 'pin', 'later-artist', 'show-artist']);
    choose('artist-all');
    expect(document.querySelector('.scw-toast.on')?.textContent).toBe('Collecting the artist’s tracks…');
    await vi.advanceTimersByTimeAsync(500);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('userTracks', { id: 900 }, { offset: '50', limit: '50' });
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id).sort()).toEqual([9201, 9202, 9203, 9211, 9301, 9302]);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelector('.scw-hint')?.textContent).toBe('All tracks by Art');
    expect(section.querySelector('.scw-why')?.textContent).toBe('By Art');
    site.setItems(queued, queued.length - 1);
    await vi.advanceTimersByTimeAsync(1100);
    // Каталог кончился: дальше не похожее и не автоплей сайта
    expect(site.player.getQueue().length).toBe(6);
    expect(site.states.fallbackEnabled).toBe(false);
});

// В5: закрепления главной
const pinExtra: Extra = (name, path, query) => {
    if (name === 'resolve' && query.url === 'https://soundcloud.com/art/sets/mix')
        return { kind: 'playlist', title: 'Mix', permalink_url: 'https://soundcloud.com/art/sets/mix', tracks: artistTracks };
    return siteExtra(name, path, query);
};
function pageLink(href: string, text: string): HTMLAnchorElement {
    const link = document.createElement('a');
    link.setAttribute('href', href);
    link.textContent = text;
    document.body.append(link);
    return link;
}
const pinTitles = (): string[] => [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-pins [data-act="pin-play"]')].map((node) => node.textContent ?? '');

it('В5: плейлист и артист закрепляются из меню, стоят в быстром ряду до «Моей музыки», играют, подсвечены и открепляются', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks, pinExtra);
    const exclusions = fakeExclusions();
    Object.assign(window, { soundcloudAPI: { waveExclusions: exclusions, waveLibrary: libraryBridge() } });
    const mix = pageLink('/art/sets/mix', 'Mix');
    const artist = pageLink('/art', 'Art');
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelector('.scw-pins')).toBeNull();

    rightClick(mix);
    expect(menuActs()).toEqual(['wave-playlist', 'pin']);
    choose('pin');
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Pinned to home: Mix');
    rightClick(artist);
    choose('pin');
    await vi.advanceTimersByTimeAsync(100);
    expect(pinTitles()).toEqual(['Mix', 'Art']);
    rightClick(mix);
    expect(menuActs()).toEqual(['wave-playlist', 'unpin']);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    // Порядок главной: волна, пять следующих, быстрый ряд (настроения и закрепления), «Моя музыка»
    const order = [...section.children].map((node) => node.className.split(' ')[0]);
    expect(order.indexOf('scw-quick')).toBe(order.indexOf('scw-tiles') + 1);
    expect(order.indexOf('scw-quick')).toBeLessThan(order.indexOf('scw-lib'));
    expect(section.querySelector('.scw-quick > .scw-moods + .scw-pins')?.getAttribute('aria-label')).toBe('Pinned');
    expect(section.querySelector('[data-act="pin-remove"][data-pin="0"]')?.getAttribute('aria-label')).toBe('Unpin: Mix');

    section.querySelector<HTMLButtonElement>('[data-act="pin-play"][data-pin="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    // Треки плейлиста это зёрна: в очереди похожие на них
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued.some((id) => id > 9000000)).toBe(true);
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Wave from playlist Mix');
    expect([...section.querySelectorAll('.scw-pin')].map((node) => node.classList.contains('on'))).toEqual([true, false]);
    expect(section.querySelector('[data-act="pin-play"][data-pin="0"]')?.getAttribute('aria-pressed')).toBe('true');
    // Нажатие на играющее закрепление ставит паузу, как большая кнопка
    section.querySelector<HTMLButtonElement>('[data-act="pin-play"][data-pin="0"]')!.click();
    expect(site.player.pauseCurrent).toHaveBeenCalled();

    // Закрепления переживают перезагрузку страницы
    window.dispatchEvent(new Event('pagehide'));
    document.getElementById('sc-wave')?.remove();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(pinTitles()).toEqual(['Mix', 'Art']);
    const remove = document.querySelector<HTMLButtonElement>('#sc-wave [data-act="pin-remove"][data-pin="0"]')!;
    remove.focus();
    remove.click();
    expect(pinTitles()).toEqual(['Art']);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Unpinned: Mix');
    // Фокус остаётся в ряду, на крестике следующего закрепления
    expect((document.activeElement as HTMLElement).dataset.act).toBe('pin-remove');
    expect(JSON.parse(localStorage.getItem('scDesktopWavePins') ?? '[]')).toEqual([{ kind: 'artist', url: 'https://soundcloud.com/art', title: 'Art' }]);
});

it('В5: жанр закрепляется со ссылки /tags и с карточки полки, закреплённый жанр включает волну по нему', async () => {
    fakeSite(relatedTracks, siteExtra);
    const snapshot = {
        day: localDay(Date.now()), v: 6,
        cards: [{ kind: 'group', title: 'Techno and Industrial', sub: 'A, B', ids: [5101, 5102], seeds: [], keys: ['techno'], art: [] }],
    };
    Object.assign(window, { soundcloudAPI: { waveExclusions: fakeExclusions(), waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    // Мусор в хранилище не ломает чтение: чужой вид, ссылка не на плейлист, повтор
    localStorage.setItem('scDesktopWavePins', JSON.stringify([
        { kind: 'track', url: 'https://soundcloud.com/art/song', title: 'Song' }, { kind: 'playlist', url: 'https://soundcloud.com/art', title: 'Bad' },
        { kind: 'genre', url: '', title: 'Phonk' }, { kind: 'genre', url: '', title: 'phonk' },
    ]));
    const tag = pageLink('/tags/deep%20house', 'deep house');
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(pinTitles()).toEqual(['phonk']);

    rightClick(tag);
    expect(menuActs()).toEqual(['wave-genre', 'pin']);
    choose('pin');
    await vi.advanceTimersByTimeAsync(100);
    rightClick(section.querySelector('.scw-card[data-card="0"] .scw-t1')!);
    expect(menuActs()).toEqual(['wave-genre', 'pin']);
    choose('pin');
    await vi.advanceTimersByTimeAsync(100);
    expect(pinTitles()).toEqual(['phonk', 'deep house', 'techno / industrial']);

    section.querySelector<HTMLButtonElement>('[data-act="pin-play"][data-pin="1"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(section.querySelector('.scw-genre.set')?.textContent).toContain('deep house');
    expect(JSON.parse(localStorage.getItem('scDesktopWave') ?? '{}').genre).toBe('deep house');
});

// Замкнутый круг, как у «Steel Lullaby»: похожие это четыре трека того же артиста, похожие на них снова они же
const closedCircle = (seed: number): WaveTrack[] =>
    seed >= 555 && seed < 560 ? [556, 557, 558, 559].filter((id) => id !== seed).map((id): WaveTrack => ({ id, kind: 'track', user_id: 900, duration: 200000, title: 'Circle ' + id })) : [];
const stationExtra: Extra = (name, path, query) => {
    if (name === 'resolve' && String(query.url).startsWith('https://soundcloud.com/discover/sets/track-stations:'))
        return { kind: 'system-playlist', tracks: Array.from({ length: 30 }, (_, i) => ({ id: 7000 + i })) };
    if (name === 'trackBatch')
        return String(query.ids).split(',').map((id): WaveTrack => ({ id: Number(id), kind: 'track', user_id: 3000 + (Number(id) % 20), duration: 200000, title: 'Station ' + id }));
    return siteExtra(name, path, query);
};

it('волна по треку из замкнутого круга похожих идёт дальше по станции трека', async () => {
    const site = fakeSite(closedCircle, stationExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('resolve', {}, { url: 'https://soundcloud.com/discover/sets/track-stations:555' });
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued[0].sound.id).toBe(555);
    expect(queued).toHaveLength(11);
    expect(queued.filter((item) => item.sound.id >= 7000).length).toBeGreaterThan(0);
});

it('зёрна (28.10.2026): лайков вдвое больше истории, и кириллица лайков не тонет в латинской истории', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const history = Array.from({ length: 12 }, (_, i) => ({ track: { id: 7001 + i, kind: 'track', user_id: 700 + i, duration: 180000, title: 'Techno ' + i } }));
    const liked = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 8001 + i, kind: 'track', user_id: 800 + i, duration: 180000, title: 'Песня ' + i, user: { id: 800 + i, username: 'Артист ' + i } }));
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'playHistoryTracks') return { collection: history };
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const seeds = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(seeds.length).toBeGreaterThanOrEqual(3);
    expect(seeds.slice(0, 3).filter((id) => id > 8000).length).toBeGreaterThanOrEqual(2);
});

it('П9 (28.10.2026): поправка источника берётся по паре «источник волны|причина»', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'mixedSelections') return { collection: [{ urn: 'soundcloud:selections:your-moods', items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:your-moods:77:1', title: 'Your Mix 1', tracks: Array.from({ length: 20 }, (_, i) => ({ id: 8801 + i, kind: 'track' })) }] } }] };
        if (name === 'trackBatch' && typeof query.ids === 'string') return { collection: query.ids.split(',').map(Number).filter((id) => id >= 8800).map((id) => ({ id, kind: 'track', title: 'Mix ' + id, duration: 200000, user_id: id, user: { id, username: 'U' + id } })) };
        return undefined;
    });
    // Похожее в этой волне рано пропускают, подборку SoundCloud дослушивают; та же причина на полке пару не трогает
    const sources = [['wave:similar|similar', 0, 300], ['wave:similar|scMix', 300, 0], ['wave:group|similar', 300, 0]];
    Object.assign(window, { soundcloudAPI: { waveTaste: { load: vi.fn(async () => ({ artists: [], tags: [], tracks: [], sources })) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids.slice(0, 3).every((id) => id >= 8801 && id <= 8820)).toBe(true);
});

it('П9: трек со станции уходит в журнал своим источником station, а не как обычное похожее', async () => {
    const site = fakeSite(closedCircle, stationExtra);
    fakeExclusions();
    const signals = { add: vi.fn() };
    Object.assign((window as unknown as { soundcloudAPI: object }).soundcloudAPI, { waveSignals: signals });
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    const at = queued.findIndex((item) => item.sound.id >= 7000);
    const circle = queued.findIndex((item) => item.sound.id > 555 && item.sound.id < 560);
    for (const index of [at, circle]) {
        position = 0;
        site.setItems(queued, index);
        await playFor(40000);
    }
    site.setItems(queued, 0);
    await vi.advanceTimersByTimeAsync(7000);
    const sent = signals.add.mock.calls.flatMap(([userId, list]) => (userId === 77 ? (list as Array<{ id: number; origin?: string }>) : []));
    expect(sent.find((signal) => signal.id === queued[at].sound.id)?.origin).toBe('station');
    expect(sent.find((signal) => signal.id === queued[circle].sound.id)?.origin).toBe('similar');
});

// Случай «кровью» 24.09.2026: артиста пропустили в обычной волне, потом волна от его трека играла один этот трек
it('пропуск артиста в прошлой волне не мешает новой волне от его трека', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // У каждого зерна среди похожих есть трек артиста 900, как у песни из списка
    const withArtist = (seed: number): WaveTrack[] => [...relatedTracks(seed), { id: seed * 1000 + 900, kind: 'track', user_id: 900, duration: 200000, title: 'Art ' + seed }];
    const site = fakeSite(withArtist, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    const at = queued.findIndex((item) => item.sound.id % 1000 === 900);
    expect(at).toBeGreaterThan(0);
    // Трек артиста 900 заиграл и пропущен кнопкой сайта на первых секундах
    site.setItems(queued, at);
    await vi.advanceTimersByTimeAsync(1100);
    site.setItems(queued, at + 1);
    await vi.advanceTimersByTimeAsync(1100);

    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    const seeded = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(seeded[0].sound.id).toBe(555);
    expect(seeded.length).toBeGreaterThan(1);
    expect(document.querySelectorAll('#sc-wave .scw-tile[data-track]').length).toBeGreaterThan(0);
    // Пропуск убирает артиста только из той волны, где он был: в новой его треки снова возможны
    expect(seeded.some((item) => item.sound.id === 555900)).toBe(true);
});

it('A07: ранний пропуск кнопкой убирает версию, а не весь сборный канал', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // Сборный канал 900 выложил по пять разных песен рядом с каждым зерном
    const withChannel = (seed: number): WaveTrack[] => [
        ...relatedTracks(seed),
        ...Array.from({ length: 5 }, (_, i) => ({ id: seed * 1000 + 900 + i, kind: 'track', user_id: 900, duration: 200000, title: 'Channel Song ' + seed + '-' + i })),
    ];
    const site = fakeSite(withChannel);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    const at = queued.findIndex((item) => item.sound.id % 1000 >= 900);
    expect(at).toBeGreaterThanOrEqual(0);
    site.setItems(queued, at);
    await vi.advanceTimersByTimeAsync(1100);
    // «Дальше» в нижнем плеере на первых секундах песни канала
    const next = document.createElement('button');
    next.className = 'playControls skipControl__next';
    document.body.append(next);
    next.click();
    site.setItems(queued, at + 1);
    await vi.advanceTimersByTimeAsync(1100);
    // Ближе к концу очереди волна догружает хвост из пула. Аккаунт канала после пропуска опущен до конца волны (В2.2),
    // но другие его песни в пуле остались и приходят, когда кончается остальное
    let added: number[] = [];
    for (let i = 0; i < 8 && !added.some((id) => id % 1000 >= 900); i++) {
        const items = site.player.getQueue().slice();
        site.setItems(items, items.length - 2);
        await vi.advanceTimersByTimeAsync(1100);
        added = site.player.getQueue().slice(queued.length).map((item) => item.sound.id);
    }
    expect(added.length).toBeGreaterThan(0);
    expect(added.some((id) => id % 1000 >= 900)).toBe(true);
    expect(added).not.toContain(queued[at].sound.id);
    next.remove();
});

function nextButton(): HTMLButtonElement {
    const next = document.createElement('button');
    next.className = 'playControls skipControl__next';
    document.body.append(next);
    return next;
}
// Ранний пропуск: «Дальше» в нижнем плеере и следующий трек текущей очереди
async function skipNow(site: ReturnType<typeof fakeSite>, next: HTMLButtonElement): Promise<void> {
    next.click();
    const index = site.player.getQueueState().currentIndex;
    site.setItems(site.player.getQueue().slice() as FakeItem[], index + 1);
    await vi.advanceTimersByTimeAsync(1100);
}

it('В2.2: ранний пропуск топит аккаунт до конца волны, очередь впереди берётся заново', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const withChannel = (seed: number): WaveTrack[] => [
        ...relatedTracks(seed),
        ...Array.from({ length: 3 }, (_, i) => ({ id: seed * 1000 + 900 + i, kind: 'track', user_id: 900, duration: 200000, title: 'Channel Song ' + seed + '-' + i })),
    ];
    const site = fakeSite(withChannel);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    const at = queued.findIndex((item) => item.sound.id % 1000 >= 900);
    expect(at).toBeGreaterThanOrEqual(0);
    site.setItems(queued, at);
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    await skipNow(site, next);
    // Впереди новые элементы очереди: песни канала 900 после всех остальных
    const ahead = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    expect(ahead.length).toBeGreaterThan(0);
    const firstChannel = ahead.findIndex((id) => id % 1000 >= 900);
    const lastOther = ahead.map((id) => id % 1000 < 900).lastIndexOf(true);
    if (firstChannel >= 0) expect(firstChannel).toBeGreaterThan(lastOther);
    expect(new Set(ahead).size).toBe(ahead.length);
    next.remove();
});

// Пропуск на позиции at мс: пересобрана ли очередь впереди (новые элементы вместо прежних)
async function skipAt(at: number): Promise<boolean> {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    site.setItems(queued, 0);
    position = at;
    await vi.advanceTimersByTimeAsync(1100);
    const before = site.player.getQueue().slice(2);
    const next = nextButton();
    await skipNow(site, next);
    next.remove();
    position = 0;
    const after = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1);
    return after.some((item) => !before.includes(item));
}
it('пропуск после 30 секунд до 80% трека (28.10.2026) поправляет сессию и пересобирает очередь впереди, как поздний пропуск профиля', async () => {
    expect(await skipAt(60000)).toBe(true);
    expect(await skipAt(150000)).toBe(true);
});
it('пропуск с 80% трека это его конец, сессию не трогает', async () => {
    expect(await skipAt(170000)).toBe(false);
});
it('поздний пропуск (28.10.2026) зерно не топит: найденное от того же зерна остаётся в начале очереди', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    // Похожие у зерна N имеют номера N000-N007: зерно трека видно по номеру
    const seedOf = (item: FakeItem): number => Math.floor(item.sound.id / 1000);
    const at = queued.findIndex((item) => seedOf(item) > 0);
    expect(at).toBeGreaterThanOrEqual(0);
    site.setItems(queued, at);
    position = 60000;
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    await skipNow(site, next);
    position = 0;
    next.remove();
    // Минус зерна опустил бы всё найденное от него в конец; поздний пропуск трогает только аккаунт и теги трека
    const ahead = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1, site.player.getQueueState().currentIndex + 5);
    expect(ahead).toHaveLength(4);
    expect(ahead.some((item) => seedOf(item) === seedOf(queued[at]))).toBe(true);
});

it('смена курса (28.10.2026): второй ранний пропуск и третий во время идущего подбора пересобирают очередь сразу, не дожидаясь новых зёрен', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const history = [1, 2, 3, 4, 5, 6].map((id) => ({ track: { id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id } }));
    // После запуска похожие отвечают через 5 секунд: подбор новых зёрен идёт всё время пропусков
    let slow = false;
    const site = fakeSite(relatedTracks, (name, path) => {
        if (name === 'playHistoryTracks') return { collection: history };
        if (name === 'relatedSounds' && slow) return new Promise((resolve) => setTimeout(() => resolve({ collection: relatedTracks(Number(path.track_id)) }), 5000));
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    slow = true;
    const next = nextButton();
    const rebuilt: boolean[] = [];
    for (let i = 0; i < 3; i++) {
        const before = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 2);
        // Шестая секунда: ранний пропуск, но не быстрый, развилка не открывается
        position = 6000;
        await vi.advanceTimersByTimeAsync(1100);
        await skipNow(site, next);
        position = 0;
        const after = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1);
        rebuilt.push(after.some((item) => !before.includes(item)));
    }
    next.remove();
    expect(document.querySelectorAll('#sc-wave .scw-tile[data-fork]')).toHaveLength(0);
    expect(rebuilt).toEqual([true, true, true]);
});

it('версия в резерве настроения (28.10.2026) лучшей версией не заменяется: в волне играет одна', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ preset: 'sad' }));
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const tune = (id: number, title: string, user: number): WaveTrack => ({ id, kind: 'track', title, user_id: user, user: { id: user, username: 'Up ' + user }, duration: 200000, genre: 'Techno' });
    // Sped up у первого зерна не подходит грустному пресету и ждёт в добивке; оригинал приходит позже, из похожих на лайкнутый
    const mixed = (seed: number): WaveTrack[] => [
        ...Array.from({ length: 8 }, (_, i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i, genre: i < 6 ? 'Emo' : 'Techno' })),
        ...(seed === 1 ? [tune(1500, 'Singer - Tune (Sped Up)', 501)] : seed >= 1000 ? [tune(seed * 1000 + 500, 'Singer - Tune', 502)] : []),
    ];
    const site = fakeSite(mixed);
    const controls = document.createElement('div');
    controls.className = 'playControls';
    const siteLike = document.createElement('button');
    siteLike.className = 'playbackSoundBadge__like';
    siteLike.addEventListener('click', () => siteLike.classList.toggle('sc-button-selected'));
    controls.append(siteLike);
    document.body.append(controls);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    siteLike.click();
    await vi.advanceTimersByTimeAsync(1100);
    // Очередь доходит до добивки
    for (let i = 0; i < 8; i++) {
        const items = site.player.getQueue().slice();
        site.setItems(items, items.length - 2);
        await vi.advanceTimersByTimeAsync(1100);
    }
    const titles = site.player.getQueue().slice().map((item) => (item.sound as unknown as { attributes: WaveTrack }).attributes.title ?? '');
    expect(titles.filter((title) => title.startsWith('Singer - Tune'))).toEqual(['Singer - Tune (Sped Up)']);
});

it('счётчики похожего артиста любимого (28.10.2026): отказ прошлого поколения в новое не идёт', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const history = [1, 2, 3, 4].map((id) => ({ track: { id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id, user: { id: 100 + id, username: 'Fav ' + id } } }));
    // Первый запрос похожих артистов отвечает отказом через 3 секунды, остальные пусто
    let asked = 0;
    fakeSite(relatedTracks, (name) => {
        if (name === 'playHistoryTracks') return { collection: history };
        if (name === 'userRelatedArtists' && asked++ === 0) return new Promise((_, reject) => setTimeout(() => reject(new Error('нет ответа')), 3000));
        return undefined;
    });
    const report = vi.fn();
    // Четыре любимых: новое поколение спрашивает про трёх других и до зависшего запроса не доходит
    Object.assign(window, { soundcloudAPI: { waveTaste: { load: vi.fn(async () => ({ artists: [[101, 5], [102, 5], [103, 5], [104, 5]], tags: [], tracks: [] })) }, reportWaveFiltered: report } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(500);
    // Смена режима, пока запрос прошлого поколения висит
    document.querySelector<HTMLButtonElement>('#sc-wave [data-mode="fresh"]')!.click();
    await vi.advanceTimersByTimeAsync(4000);
    window.dispatchEvent(new Event('pagehide'));
    expect(asked).toBeGreaterThan(1);
    const stats = report.mock.calls.map(([value]) => value as Record<string, number>);
    expect(stats).toHaveLength(2);
    expect(stats[1].neighborAsked).toBe(1);
    expect(stats[1].neighborFailed).toBe(0);
});

it('В2.14: три ранних пропуска подряд берут новые зёрна, найденное от зёрен с пропусками уходит из очереди впереди', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const history = [1, 2, 3, 4, 5, 6].map((id) => ({ track: { id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id } }));
    const site = fakeSite(relatedTracks, (name) => (name === 'playHistoryTracks' ? { collection: history } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    const skipped: number[] = [];
    for (let i = 0; i < 3; i++) {
        skipped.push(site.player.getCurrentSound()!.id);
        await skipNow(site, next);
    }
    await vi.advanceTimersByTimeAsync(2000);
    const related = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(new Set(related).size).toBeGreaterThan(3);
    const failed = new Set(skipped.map((id) => Math.floor(id / 1000)));
    const ahead = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    expect(ahead.length).toBeGreaterThan(0);
    expect(ahead.some((id) => failed.has(Math.floor(id / 1000)))).toBe(false);
    next.remove();
});

it('два ранних пропуска подряд (28.10.2026) уже берут новые зёрна и убирают найденное от пропущенных', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const history = [1, 2, 3, 4, 5, 6].map((id) => ({ track: { id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id } }));
    const site = fakeSite(relatedTracks, (name) => (name === 'playHistoryTracks' ? { collection: history } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    const skipped: number[] = [];
    for (let i = 0; i < 2; i++) {
        skipped.push(site.player.getCurrentSound()!.id);
        await skipNow(site, next);
    }
    await vi.advanceTimersByTimeAsync(2000);
    const related = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(new Set(related).size).toBeGreaterThan(3);
    const failed = new Set(skipped.map((id) => Math.floor(id / 1000)));
    const ahead = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    expect(ahead.length).toBeGreaterThan(0);
    expect(ahead.some((id) => failed.has(Math.floor(id / 1000)))).toBe(false);
    next.remove();
});

it('П7: два ранних пропуска с общим признаком прижимают его до конца волны, плашка его называет, «Отменить» снимает', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // У каждого зерна первые четыре похожих с русским названием, остальные латиницей
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => (i < 4 ? { ...track, title: 'Песня ' + track.id } : track)));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    const cyr = (id: number): boolean => id % 1000 < 4;
    expect(cyr(site.player.getCurrentSound()!.id)).toBe(true);
    await skipNow(site, next);
    expect(document.querySelector('.scw-toast')).toBeNull();
    expect(cyr(site.player.getCurrentSound()!.id)).toBe(true);
    await skipNow(site, next);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Less Russian-language music in this waveUndo');
    // Впереди сначала латиница: кириллица прижата
    const ahead = (): number[] => site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    const first = ahead().slice(0, 3);
    expect(first.length).toBe(3);
    expect(first.some(cyr)).toBe(false);
    next.remove();
});

it('П8: три быстрых пропуска открывают «Куда дальше?» с разными направлениями, выбор играет трек, крестик и две минуты закрывают', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // Любимые аккаунты у первых двух зёрен, спокойный жанр у части треков, подборка SoundCloud, незнакомые у третьего зерна
    const named = (track: WaveTrack): WaveTrack => ({ ...track, user: { id: track.user_id, username: 'Artist ' + track.user_id } });
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => named(i >= 4 ? { ...track, genre: 'Ambient' } : track)), (name, _path, query) => {
        if (name === 'mixedSelections') return { collection: [{ urn: 'soundcloud:selections:your-moods', items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:your-moods:77:1', title: 'Your Mix 1', tracks: Array.from({ length: 20 }, (_, i) => ({ id: 8801 + i, kind: 'track' })) }] } }] };
        if (name === 'trackBatch' && typeof query.ids === 'string') return { collection: query.ids.split(',').map(Number).filter((id) => id >= 8800).map((id) => ({ id, kind: 'track', title: 'Mix ' + id, duration: 200000, user_id: id, user: { id, username: 'U' + id }, genre: id % 2 ? 'Ambient' : '' })) };
        return undefined;
    });
    // Любимые с весом 20: после насыщения частей (28.10.2026) вес 2 даёт аккаунту только 1, и подборка уходит в очередь раньше.
    // Любимые у всех трёх зёрен и у части подборки: два ранних пропуска убирают найденное от пропущенных зёрен
    const favorites = [10, 11, 12, 13, 14, 15, 16, 20, 21, 22, 23, 24, 25, 26, 30, 31, 32, 33, 34, 35, 36, 8801, 8803, 8805].map((id) => [id, 20]);
    Object.assign(window, { soundcloudAPI: { waveTaste: { load: vi.fn(async () => ({ artists: favorites, tags: [], tracks: [] })) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const next = nextButton();
    for (let i = 0; i < 3; i++) await skipNow(site, next);
    const options = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-fork]')];
    expect(document.querySelector('#sc-wave .scw-fork-h')?.textContent).toBe('Where to next?');
    expect(options().length).toBeGreaterThanOrEqual(4);
    expect(options().length).toBeLessThanOrEqual(5);
    const labels = options().map((tile) => tile.querySelector('.scw-t3')?.textContent);
    expect(labels).toContain('Calmer');
    expect(labels).toContain('From SoundCloud’s Your Mix 1');
    expect(labels.some((label) => label?.startsWith('You love'))).toBe(true);
    // Блок на экране: плашка не нужна
    expect(document.querySelector('.scw-toast.on')).toBeNull();
    const queued = site.player.getQueue().slice().map((item) => item.sound.id);
    const chosen = Number(options()[1].dataset.fork);
    expect(queued).not.toContain(chosen);
    options()[1].click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(site.player.getCurrentSound()!.id).toBe(chosen);
    expect(options()).toHaveLength(0);
    // Выбор не считается пропуском: ещё два быстрых пропуска развилку не открывают
    for (let i = 0; i < 2; i++) await skipNow(site, next);
    expect(options()).toHaveLength(0);
    await skipNow(site, next);
    expect(options().length).toBeGreaterThanOrEqual(4);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="fork-close"]')!.click();
    expect(options()).toHaveLength(0);
    // Блок волны не на экране (другая страница сайта): плашка зовёт на главную
    const section = document.getElementById('sc-wave')!;
    Object.defineProperty(section, 'offsetParent', { configurable: true, get: () => null });
    for (let i = 0; i < 3; i++) await skipNow(site, next);
    expect(options().length).toBeGreaterThanOrEqual(4);
    expect(document.querySelector('.scw-toast.on')?.textContent).toBe('Looking for something else? Options are on the home page');
    await vi.advanceTimersByTimeAsync(121000);
    expect(options()).toHaveLength(0);
    next.remove();
});

it('В2.9: лайк трека волны сразу ставит похожие на него первыми впереди', async () => {
    const site = fakeSite(relatedTracks);
    document.body.insertAdjacentHTML('beforeend', '<div class="playControls"><button class="playbackSoundBadge__like"></button></div>');
    const siteLike = document.querySelector<HTMLButtonElement>('.playbackSoundBadge__like')!;
    siteLike.addEventListener('click', () => siteLike.classList.toggle('sc-button-selected'));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const playing = site.player.getCurrentSound()!.id;
    siteLike.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('relatedSounds', { track_id: playing }, { limit: 50 });
    const index = site.player.getQueueState().currentIndex;
    const front = site.player.getQueue().slice(index + 1, index + 3).map((item) => Math.floor(item.sound.id / 1000));
    expect(front).toEqual([playing, playing]);
});

it('В2.4 и В2.10: «Похожее» не повторяет слышанное в клиенте за 3 дня, трек с минусом во вкусе зерном не становится', async () => {
    const site = fakeSite(relatedTracks);
    const heard = vi.fn(async () => [1001, 2001, 3001]);
    const load = vi.fn(async () => ({ version: 6, artists: [], tags: [], tracks: [[1, -0.5]] }));
    Object.assign(window, { soundcloudAPI: { waveLibrary: { heard }, waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(heard).toHaveBeenCalledWith(77);
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.some((id) => [1001, 2001, 3001].includes(id))).toBe(false);
    const related = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(related).not.toContain(1);
});

it('В2.13: жанр без зёрен по полю жанра берёт зёрна по меткам', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ genre: 'phonk' }));
    const history = [1, 2, 3].map((id) => ({ track: { id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id, genre: 'Other', tag_list: 'phonk drift' } }));
    const site = fakeSite((seed) => relatedTracks(seed).map((track) => ({ ...track, genre: 'Phonk' })), (name) => (name === 'playHistoryTracks' ? { collection: history } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const related = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(related.length).toBeGreaterThan(0);
    expect(related.every((id) => [1, 2, 3].includes(id))).toBe(true);
});

it('В3: ряд пресетов под шапкой, выбранный подсвечен и запоминается, подсказка называет настроение', async () => {
    fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    const chips = (): HTMLElement[] => [...section.querySelectorAll<HTMLElement>('.scw-moods [data-preset]')];
    expect(chips().map((chip) => chip.textContent)).toEqual(['All', 'Happy', 'Sad', 'Aggressive', 'Calm', 'Energetic']);
    expect(chips().filter((chip) => chip.getAttribute('aria-checked') === 'true').map((chip) => chip.dataset.preset)).toEqual(['all']);
    section.querySelector<HTMLElement>('[data-preset="sad"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(chips().filter((chip) => chip.getAttribute('aria-checked') === 'true').map((chip) => chip.dataset.preset)).toEqual(['sad']);
    expect(JSON.parse(localStorage.getItem('scDesktopWave') ?? '{}').preset).toBe('sad');
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Similar to what you play and like, mood: sad');
    section.querySelector<HTMLElement>('[data-preset="all"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.parse(localStorage.getItem('scDesktopWave') ?? '{}').preset).toBeNull();
});

it('В3: пресет берёт подходящее настроению, ищет по меткам настроения, остальное идёт добивкой с честной строкой', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ preset: 'sad' }));
    const mixed = (seed: number): WaveTrack[] => Array.from({ length: 8 }, (_, i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i, genre: i < 3 ? 'Emo' : 'Techno' }));
    const site = fakeSite(mixed);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const calls = site.api.callEndpoint.mock.calls;
    expect(calls.filter(([name]) => name === 'searchCategory').map(([, , query]) => (query as Record<string, string>)['filter.genre_or_tag'])).toEqual(expect.arrayContaining(['sad', 'sad rap', 'melancholic']));
    expect(calls).toContainEqual(['recentTracks', { tag: 'sad' }, { limit: 50 }]);
    const genres = site.player.getQueue().slice().map((item) => (item.sound as unknown as { attributes: WaveTrack }).attributes.genre);
    // Сначала всё грустное, техно только добивкой после него
    const firstTechno = genres.indexOf('Techno');
    expect(firstTechno).toBeGreaterThan(0);
    expect(genres.slice(0, firstTechno).every((genre) => genre === 'Emo')).toBe(true);
    expect(genres.slice(firstTechno).every((genre) => genre === 'Techno')).toBe(true);
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('Similar to what you play and like, mood: sad. Few matches in your taste, adding the closest ones');
});

it('П12: в пресете треки без жанра и меток узнают настроение по плейлистам с ними, ответ хранится и второй раз не спрашивается', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ preset: 'sad' }));
    const mixed = (seed: number): WaveTrack[] => Array.from({ length: 8 }, (_, i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i, genre: i < 3 ? 'Emo' : i < 5 ? '' : 'Techno' }));
    const extra: Extra = (name, path) => {
        if (name !== 'playlistsWithoutAlbumsForTrack') return undefined;
        const id = (path as { trackId: number }).trackId;
        return { collection: id % 1000 === 3 ? [{ title: 'sad songs' }, { title: 'грустное на ночь' }, { title: 'Mix' }] : [] };
    };
    let site = fakeSite(mixed, extra);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    // Фоновые запросы идут через диспетчер с паузами
    await vi.advanceTimersByTimeAsync(15000);
    const asked = (): number[] => site.api.callEndpoint.mock.calls.filter(([name]) => name === 'playlistsWithoutAlbumsForTrack').map(([, path]) => (path as { trackId: number }).trackId);
    const first = asked();
    // Спрашиваются только треки без жанра и меток, не больше десяти за проход, до двадцати плейлистов
    expect(first.length).toBeGreaterThan(0);
    expect(first.every((id) => id % 1000 === 3 || id % 1000 === 4)).toBe(true);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('playlistsWithoutAlbumsForTrack', { trackId: first[0] }, { limit: 20 });
    const saved = new Map((JSON.parse(localStorage.getItem('scDesktopWavePlaylistMoods') ?? '[]') as number[][]).map((row) => [row[0], row]));
    const sad = saved.get(first.find((id) => id % 1000 === 3) ?? 0);
    expect(sad?.[2]).toBeCloseTo(0.64, 2);
    expect(saved.get(first.find((id) => id % 1000 === 4) ?? 0)).toEqual([expect.any(Number), 0, 0, 0, 0, 0]);
    // Грустный по плейлистам трек ушёл из добивки в подходящее и стоит в очереди раньше техно
    const queued = site.player.getQueue().slice().map((item) => item.sound.id);
    const listed = queued.findIndex((id) => id % 1000 === 3);
    const techno = queued.findIndex((id) => id % 1000 >= 5);
    if (listed >= 0 && techno >= 0) expect(listed).toBeLessThan(techno);

    window.dispatchEvent(new Event('pagehide'));
    site = fakeSite(mixed, extra);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(asked().filter((id) => first.includes(id))).toEqual([]);
});

it('В3: ранний пропуск в пресете опускает аккаунт и теги именно в этом пресете, сигнал пишет пресет', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ preset: 'sad' }));
    const sad = (seed: number): WaveTrack[] => Array.from({ length: 8 }, (_, i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i, genre: 'Emo' }));
    const site = fakeSite(sad);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const skippedArtist = (site.player.getCurrentSound() as unknown as { attributes: WaveTrack }).attributes.user_id;
    const next = nextButton();
    await skipNow(site, next);
    await vi.advanceTimersByTimeAsync(6000);
    const marks = JSON.parse(localStorage.getItem('scDesktopWaveMoods') ?? '{}') as Record<string, { a: Record<string, number>; t: Record<string, number> }>;
    expect(marks.sad.a[String(skippedArtist)]).toBe(1);
    expect(marks.sad.t.emo).toBeCloseTo(1);
    expect(marks.calm).toBeUndefined();
    const signals = bridge.waveSignals.add.mock.calls.flatMap(([, list]) => list) as PlaySignal[];
    expect(signals.find((signal) => signal.end === 'skip')).toEqual(expect.objectContaining({ preset: 'sad', endedBy: 'user' }));
    next.remove();
});

it('В3: у волны от трека ряда пресетов нет, пресет её не фильтрует', async () => {
    localStorage.setItem('scDesktopWave', JSON.stringify({ preset: 'sad' }));
    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    // Предпросмотр обычной волны при загрузке идёт с пресетом; дальше считается только волна от трека
    site.api.callEndpoint.mockClear();
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('#sc-wave .scw-moods')).toBeNull();
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    // Похожие без жанра и меток настроения всё равно играют, без добивки
    expect(queued.length).toBeGreaterThan(3);
    // Текстовый поиск версий зерна идёт как обычно, поиска по меткам настроения нет
    expect(site.api.callEndpoint.mock.calls.some(([, , query]) => 'filter.genre_or_tag' in (query as object))).toBe(false);
    expect(site.api.callEndpoint.mock.calls.some(([name]) => name === 'recentTracks')).toBe(false);
});

it('В7: «Не нравится» в блоке волны ставит следующий трек, плашка с «Отменить» снимает отметку', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeExclusions();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const first = site.player.getCurrentSound()!.id;
    const labels = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-meta .scw-like')].map((node) => node.dataset.act);
    expect(labels).toEqual(['later', 'dislike', 'more', 'like']);
    document.querySelector<HTMLElement>('#sc-wave [data-act="dislike"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenCalledWith(77, 'track', expect.objectContaining({ id: first }), true);
    expect(site.player.getCurrentSound()!.id).not.toBe(first);
    const toast = document.querySelector<HTMLElement>('.scw-toast')!;
    expect(toast.classList.contains('on')).toBe(true);
    expect(toast.textContent).toBe('This track won’t play in My WaveUndo');
    toast.querySelector<HTMLButtonElement>('.scw-undo')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenLastCalledWith(77, 'track', expect.objectContaining({ id: first }), false);
    expect(toast.textContent).toBe('This track can play in My Wave again');
    expect(toast.querySelector('.scw-undo')).toBeNull();
});

it('В7: горячие клавиши волны: «Не сейчас», «Больше такого», «Встряхнуть» и лайк кнопкой сайта', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeExclusions();
    document.body.insertAdjacentHTML('beforeend', '<div class="playControls"><button class="playbackSoundBadge__like"></button></div>');
    const siteLike = document.querySelector<HTMLButtonElement>('.playbackSoundBadge__like')!;
    siteLike.addEventListener('click', () => siteLike.classList.toggle('sc-button-selected'));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const key = (window as unknown as { __scWaveKey(action: string): boolean }).__scWaveKey;
    expect(key('later')).toBe(false);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const first = site.player.getCurrentSound()!.id;
    expect(key('more')).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenLastCalledWith(77, 'more', expect.objectContaining({ id: first }), true);
    expect(key('like')).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(siteLike.classList.contains('sc-button-selected')).toBe(true);
    expect(document.querySelector('.scw-toast')?.textContent).toMatch(/^Liked: /);
    expect(key('later')).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenLastCalledWith(77, 'later-track', expect.objectContaining({ id: first }), true);
    expect(site.player.getCurrentSound()!.id).not.toBe(first);
    expect(key('shake')).toBe(true);
    expect(key('nothing')).toBe(false);
});

it('волна от трека скрытого артиста подбирает похожих, сам артист в неё не попадает', async () => {
    const site = fakeSite((seed) => [...relatedTracks(seed), { id: seed * 1000 + 900, kind: 'track', user_id: 900, duration: 200000, title: 'Art ' + seed }], siteExtra);
    fakeExclusions([], [{ id: 900, title: 'Art', url: 'https://soundcloud.com/art' }]);
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued[0].sound.id).toBe(555);
    expect(queued.length).toBeGreaterThan(1);
    expect(queued.slice(1).some((item) => Math.floor(item.sound.id / 1000) === 555)).toBe(true);
    expect(queued.slice(1).some((item) => item.sound.id % 1000 === 900)).toBe(false);
});

it('трек без похожих и без станции: волна идёт по другим трекам его артиста', async () => {
    const site = fakeSite((seed) => (seed === 555 ? [] : relatedTracks(seed)), siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued[0].sound.id).toBe(555);
    expect(queued.slice(1).every((item) => item.sound.id > 9000 && item.sound.id < 9010)).toBe(true);
    expect(queued.length).toBe(7);
    expect(document.querySelector('#sc-wave .scw-tile .scw-t3')?.textContent).toBe('By Art');
});

it('трек без жанра, все похожие отсеяны: волна идёт по самым частым тегам похожих', async () => {
    // Похожие на песню это уже слышанные треки истории с жанром Phonk, других треков у артиста нет
    const heardPhonk = (seed: number): WaveTrack[] =>
        seed === 555 ? [1, 2, 3].map((id): WaveTrack => ({ id, kind: 'track', user_id: 100 + id, duration: 180000, title: 'Seed ' + id, genre: 'Phonk', tag_list: 'drift "dark phonk"' })) : relatedTracks(seed);
    const phonk = Array.from({ length: 6 }, (_, i): WaveTrack => ({ id: 8800 + i, kind: 'track', user_id: 880 + i, duration: 200000, title: 'Phonk ' + i, genre: 'Phonk' }));
    const site = fakeSite(heardPhonk, (name, path, query) => {
        if (name === 'userToptracks') return { collection: [] };
        if (name === 'recentTracks') return path.tag === 'phonk' ? { collection: phonk } : { collection: [] };
        return siteExtra(name, path, query);
    });
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued[0].sound.id).toBe(555);
    expect(queued.slice(1).map((item) => item.sound.id).sort()).toEqual(phonk.map((track) => track.id));
    expect(site.api.callEndpoint).toHaveBeenCalledWith('recentTracks', { tag: 'phonk' }, { limit: 50 });
    expect(document.querySelector('#sc-wave .scw-tile .scw-t3')?.textContent).toBe('In the vibe of Song: phonk');
});

it('волна от трека, к которому нечего подобрать, не играет его одного и говорит об этом', async () => {
    const site = fakeSite((seed) => (seed === 555 ? [] : relatedTracks(seed)), (name, path, query) => (name === 'userToptracks' ? { collection: [] } : siteExtra(name, path, query)));
    fakeExclusions();
    const report = vi.fn();
    Object.assign((window as unknown as { soundcloudAPI: object }).soundcloudAPI, { reportWaveEmpty: report });
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.replaceQueue).not.toHaveBeenCalled();
    expect(document.querySelector('.scw-toast')?.textContent).toBe('No similar tracks found');
    expect(report).toHaveBeenCalledWith({ seen: 0, artistTracks: 0, moodTags: 0 });
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('Similar to what you play and like');
});

it('ссылка из Discord: трек открывается и сразу играет, мусор и неготовый сайт не ломают', async () => {
    type Host = { __scOpenTrack: (path: string) => Promise<string> };
    Object.assign(window, { webpackJsonp: [] });
    window.eval(waveScript());
    // Модули сайта ещё не найдены: main спросит позже
    expect(await (window as unknown as Host).__scOpenTrack('/art/song')).toBe('not-ready');
    window.dispatchEvent(new Event('pagehide'));

    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const open = (window as unknown as Host).__scOpenTrack;
    expect(await open('/../evil')).toBe('unavailable');
    expect(site.player.replaceQueue).not.toHaveBeenCalled();
    expect(await open('/art/song')).toBe('played');
    expect(site.api.callEndpoint).toHaveBeenCalledWith('resolve', {}, { url: 'https://soundcloud.com/art/song' });
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id)).toEqual([555]);
    expect(queued[0].sourceInfo?.type).toBe('single');
    expect(site.player.playCurrent).toHaveBeenCalled();
});

it('ссылка из Discord на трек, который уже играет: открывается его страница, очередь и волна остаются', async () => {
    type Host = { __scOpenTrack: (path: string) => Promise<string> };
    const site = fakeSite((seed) => relatedTracks(seed).map((track) => ({ ...track, permalink_url: 'https://soundcloud.com/art/rel-' + track.id })));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const playing = site.player.getCurrentSound()!;
    const opened: (string | null)[] = [];
    const onLink = (event: MouseEvent): void => {
        if (!(event.target instanceof HTMLAnchorElement)) return;
        opened.push(event.target.getAttribute('href'));
        event.preventDefault();
    };
    document.addEventListener('click', onLink);
    try {
        expect(await (window as unknown as Host).__scOpenTrack('/art/rel-' + playing.id)).toBe('played');
    } finally {
        document.removeEventListener('click', onLink);
    }
    expect(opened).toEqual(['/art/rel-' + playing.id]);
    expect(site.player.replaceQueue).toHaveBeenCalledTimes(1);
    expect(site.api.callEndpoint).not.toHaveBeenCalledWith('resolve', expect.anything(), expect.anything());
    await vi.advanceTimersByTimeAsync(5000);
    expect(site.player.getCurrentSound()!.id).toBe(playing.id);
    expect(site.states.fallbackEnabled).toBe(false);
    expect(document.querySelector('#sc-wave .scw-up-h')?.textContent).toBe('Next up');
});

it('исчерпанная подборка перед последним треком возвращает автоплей сайта', async () => {
    const few = (seed: number): WaveTrack[] => [0, 1].map((i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Few ' + seed + '-' + i }));
    const site = fakeSite(few);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    expect(queued).toHaveLength(6);
    expect(site.states.fallbackEnabled).toBe(false);
    site.setItems(queued, 4);
    await vi.advanceTimersByTimeAsync(1100);
    expect(site.states.fallbackEnabled).toBe(false);
    site.setItems(queued, 5);
    await vi.advanceTimersByTimeAsync(1100);
    // После последнего трека волны играет автоплей SoundCloud, а не тишина
    expect(site.states.fallbackEnabled).toBe(true);
});

it('«Не нравится» уводит трек из очереди, играющий сменяется следующим, отметка уходит в main', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeExclusions();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const tile = section.querySelector<HTMLElement>('.scw-tile[data-track]')!;
    const disliked = Number(tile.dataset.track);
    rightClick(tile);
    choose('dislike');
    await vi.advanceTimersByTimeAsync(100);
    // Артист трека уходит и с «Не нравится»: по нему модель вкуса учится минусом
    expect(bridge.set).toHaveBeenCalledWith(77, 'track', expect.objectContaining({ id: disliked, artistId: expect.any(Number) }), true);
    expect(site.player.getQueue().slice().some((item) => item.sound.id === disliked)).toBe(false);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('This track won’t play in My WaveUndo');

    const playing = site.player.getCurrentSound()!.id;
    rightClick(section.querySelector('.scw-track')!);
    choose('dislike');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getCurrentSound()!.id).not.toBe(playing);
    const index = site.player.getQueueState().currentIndex;
    expect(site.player.getQueue().slice(index).some((item) => item.sound.id === playing)).toBe(false);
});

it('профиль вкуса из main доходит до подборки: трек с сильным минусом не встаёт в очередь', async () => {
    const site = fakeSite(relatedTracks);
    const load = vi.fn(async () => ({ artists: [[10, 2]], tags: [], tracks: [[1001, -2], [2001, -2], [3001, -2]] }));
    Object.assign(window, { soundcloudAPI: { waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(load).toHaveBeenCalledWith(77);
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.some((id) => id % 1000 === 1)).toBe(false);
});

it('П6: обычная волна не берёт кириллицу от артиста, которого вкус не знает; знакомого берёт', async () => {
    // У каждого зерна первые три похожих с русским названием; аккаунт 10 (похожий на первое зерно) вкусу знаком
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => (i < 3 ? { ...track, title: 'Песня ' + track.id } : track)));
    const load = vi.fn(async () => ({ artists: [[10, 2]], tags: [], tracks: [] }));
    Object.assign(window, { soundcloudAPI: { waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids.length).toBeGreaterThan(3);
    expect(ids.filter((id) => id % 1000 < 3)).toEqual(ids.includes(1000) ? [1000] : []);
});

it('версии одной песни (28.10.2026): пришедшая первой slowed уступает оригиналу', async () => {
    // У каждого зерна slowed первой и оригинал второй: семья одна на всё поколение
    const site = fakeSite((seed) => relatedTracks(seed).slice(0, 3).map((track, i) => {
        if (i === 0) return { ...track, title: 'Artist Q - Song X (Slowed)', duration: 230000 };
        if (i === 1) return { ...track, title: 'Artist Q - Song X' };
        return track;
    }));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const titles = site.player.getQueue().slice().map((item) => (item.sound as { attributes?: WaveTrack }).attributes?.title ?? '');
    expect(titles).toContain('Artist Q - Song X');
    expect(titles).not.toContain('Artist Q - Song X (Slowed)');
});

it('П6 (28.10.2026): вкус знает кириллицу, и она проходит у незнакомых артистов тоже', async () => {
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => (i < 3 ? { ...track, title: 'Песня ' + track.id } : track)));
    const load = vi.fn(async () => ({ artists: [[10, 2]], tags: [], tracks: [], langs: [['cyr', 5], ['lat', 3]] }));
    Object.assign(window, { soundcloudAPI: { waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const ids = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(ids.filter((id) => id % 1000 < 3 && id !== 1000).length).toBeGreaterThan(0);
});

it('отсев поколения уходит в диагностику, когда волна кончилась: сколько отсёк фильтр кириллицы', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => (i < 3 ? { ...track, title: 'Песня ' + track.id } : track)));
    const report = vi.fn();
    Object.assign(window, { soundcloudAPI: { waveTaste: { load: vi.fn(async () => ({ artists: [[10, 2]], tags: [], tracks: [] })) }, reportWaveFiltered: report } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(report).not.toHaveBeenCalled();
    // Человек включил своё: волна закончилась, поколение сброшено
    site.setItems([{ sound: { id: 5, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } }], 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(report).toHaveBeenCalledOnce();
    const first = report.mock.calls[0][0] as Record<string, number>;
    expect(first.seen).toBeGreaterThan(0);
    expect(first.cyrillic).toBeGreaterThan(0);
    expect(first.accepted).toBeGreaterThan(0);
    expect(first.seen).toBeGreaterThanOrEqual(first.accepted + first.cyrillic + first.excluded + first.copies + first.family);
});

it('отсев недособранного поколения уходит в диагностику и при уходе со страницы', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fakeSite(relatedTracks);
    const report = vi.fn();
    Object.assign(window, { soundcloudAPI: { waveTaste: { load: vi.fn(async () => ({ artists: [[10, 2]], tags: [], tracks: [] })) }, reportWaveFiltered: report } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(report).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));
    expect(report).toHaveBeenCalledOnce();
    expect((report.mock.calls[0][0] as Record<string, number>).seen).toBeGreaterThan(0);
});

it('«Не сейчас» у играющего трека ставит следующий, «Больше такого» уходит в main с артистом и метками', async () => {
    const site = fakeSite((seed) => relatedTracks(seed).map((track) => ({ ...track, genre: 'Techno', tag_list: 'berlin' })));
    const bridge = fakeExclusions();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);

    const playing = site.player.getCurrentSound()!;
    section.querySelector<HTMLButtonElement>('[data-act="later"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenCalledWith(77, 'later-track', expect.objectContaining({ id: playing.id }), true);
    expect(site.player.getCurrentSound()!.id).not.toBe(playing.id);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('This track won’t play in My Wave for a weekUndo');

    const next = site.player.getCurrentSound()!.id;
    section.querySelector<HTMLButtonElement>('[data-act="more"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenLastCalledWith(77, 'more', expect.objectContaining({ id: next, artistId: next % 1000 + Math.floor(next / 1000) * 10, genre: 'Techno', tags: 'berlin' }), true);
    expect(section.querySelector('[data-act="more"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(site.player.getCurrentSound()!.id).toBe(next);
});

it('лайк в блоке или в плеере сайта зажигает сердце, а не соседние кнопки', async () => {
    fakeSite(relatedTracks);
    document.body.insertAdjacentHTML('beforeend', '<div class="playControls"><button class="playbackSoundBadge__like"></button></div>');
    const siteLike = document.querySelector<HTMLButtonElement>('.playbackSoundBadge__like')!;
    siteLike.addEventListener('click', () => siteLike.classList.toggle('sc-button-selected'));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    // Подсказка при наведении у всех трёх кнопок ряда, у сердца её не было
    expect(['like', 'later', 'more'].map((act) => section.querySelector<HTMLElement>('[data-act="' + act + '"]')?.title)).toEqual(['Like, Ctrl+L', 'Not now, Ctrl+D', 'More like this, Ctrl+M']);

    section.querySelector<HTMLButtonElement>('[data-act="like"]')!.click();
    await vi.advanceTimersByTimeAsync(500);
    expect(siteLike.classList.contains('sc-button-selected')).toBe(true);
    expect(section.querySelector('[data-act="like"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(section.querySelector('[data-act="later"]')?.getAttribute('aria-pressed')).not.toBe('true');
    expect(section.querySelector('[data-act="more"]')?.getAttribute('aria-pressed')).toBe('false');

    siteLike.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(section.querySelector('[data-act="like"]')?.getAttribute('aria-pressed')).toBe('false');
    expect(section.querySelector('[data-act="later"]')?.getAttribute('aria-pressed')).not.toBe('true');
});

it('отмеченное раньше не попадает в подборку, F1 заставляет перечитать отметки', async () => {
    const few = (seed: number): WaveTrack[] => [0, 1].map((i) => ({ id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Few ' + seed + '-' + i }));
    fakeSite(few);
    const bridge = fakeExclusions([{ id: 1000 }, { id: 2000 }, { id: 3000 }], [{ id: 11 }]);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const ids = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-track]')].map((tile) => Number(tile.dataset.track));
    expect(ids.sort()).toEqual([2001, 3001]);
    (window as unknown as { __scWaveExclusionsChanged: () => void }).__scWaveExclusionsChanged();
    await vi.advanceTimersByTimeAsync(10);
    expect(bridge.load).toHaveBeenCalledTimes(2);
});

it('несколько жанров через запятую: подбор по каждому', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLElement>('[data-act="genre"]')!.click();
    const input = section.querySelector<HTMLInputElement>('[data-role="genre-input"]')!;
    input.value = 'Techno, dark techno';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    section.querySelector<HTMLInputElement>('[data-role="genre-input"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    const tags = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'recentTracks').map(([, path]) => (path as { tag?: string }).tag);
    expect(tags).toEqual(expect.arrayContaining(['techno', 'dark techno']));
    expect(section.querySelector('.scw-genre .scw-label')?.textContent).toBe('techno / dark techno');
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Similar to what you play and like, in techno / dark techno');
});

it('В2.7: жанр по-русски подписан как введён, а на сайт уходит по-английски', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLElement>('[data-act="genre"]')!.click();
    const input = section.querySelector<HTMLInputElement>('[data-role="genre-input"]')!;
    input.value = 'рэп, фонк';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // Список подсказок перерисовывается вместе с полем: Enter идёт в новое
    section.querySelector<HTMLInputElement>('[data-role="genre-input"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    const tags = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'recentTracks').map(([, path]) => (path as { tag?: string }).tag);
    expect(tags).toEqual(expect.arrayContaining(['rap', 'phonk']));
    expect(tags).not.toContain('рэп');
    expect(section.querySelector('.scw-genre .scw-label')?.textContent).toBe('рэп / фонк');
});

it('написания одного жанра в выпадающем списке одной строкой', async () => {
    fakeSite(relatedTracks);
    localStorage.setItem('scDesktopWave', JSON.stringify({ recentGenres: ['witch house', 'witchhouse', 'wtchhs', 'techno'] }));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLElement>('[data-act="genre"]')!.click();
    const options = [...section.querySelectorAll<HTMLElement>('.scw-pop [data-genre]')].map((node) => node.dataset.genre);
    expect(options).toEqual(['', 'witch house', 'techno']);
});

it('на русском сайте пишет по-русски и помнит режим', async () => {
    fakeSite(relatedTracks);
    Object.assign(window, { __scSiteTranslation: { language: 'ru' } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelector('.scw-title')?.textContent).toBe('Моя волна');
    section.querySelector<HTMLButtonElement>('[data-mode="fresh"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.parse(localStorage.getItem('scDesktopWave') ?? '{}').mode).toBe('fresh');
    expect(section.querySelector('[data-mode="fresh"]')?.getAttribute('aria-checked')).toBe('true');
    delete (window as unknown as Record<string, unknown>).__scSiteTranslation;
});

// Мост в main: журнал сигналов и сведения о треке для Discord
function fakeBridge() {
    const bridge = { waveSignals: { add: vi.fn() }, sendTrackMeta: vi.fn() };
    Object.assign(window, { soundcloudAPI: bridge });
    return bridge;
}
async function playFor(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += 1000) {
        position += 1000;
        await vi.advanceTimersByTimeAsync(1000);
    }
}

it('журнал сигналов: где ушёл, сколько прозвучало, откуда трек; дослушанный отмечен', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(40000);
    // Перемотка вперёд не считается прослушанным
    position += 60000;
    await vi.advanceTimersByTimeAsync(1000);
    const queued = site.player.replaceQueue.mock.calls[0][0] as FakeItem[];
    position = 0;
    site.setItems(queued, 1);
    await vi.advanceTimersByTimeAsync(1000);
    // Трек не из волны: тип очереди сайта, дослушан до конца
    site.setItems([{ sound: { id: 5, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } }], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    const signals = bridge.waveSignals.add.mock.calls.flatMap(([userId, list]) => (userId === 77 ? list : []));
    expect(signals[0]).toEqual(expect.objectContaining({
        id: queued[0].sound.id, end: 'skip', source: 'wave:similar', why: 'similar', dur: 200000, liked: false, disliked: false,
        v: 4, tz: -new Date().getTimezoneOffset(), title: expect.stringMatching(/^Rel /), path: '',
        // Трек сменил не человек: кнопок и клавиш за 4 секунды до смены не было. Кнопка «играть» блока трек не выбирает
        endedBy: 'auto', picked: false,
        // Разбор выдачи: первое место поколения, найден от одного из трёх зёрен истории, режим «Похожее», отметок не было
        gen: expect.any(Number), slot: 1, origin: 'similar', seed: expect.any(Number), mode: 'similar', laterNow: false, moreNow: false,
    }));
    expect([1, 2, 3]).toContain(signals[0].seed);
    expect(signals[0].heard).toBeGreaterThanOrEqual(39000);
    expect(signals[0].heard).toBeLessThanOrEqual(41000);
    expect(signals[0].pos).toBeGreaterThanOrEqual(100000);
    // Перемотка на 60 секунд в участки не попала
    expect(signals[0].spans).toHaveLength(1);
    expect(signals[0].spans[0][1] - signals[0].spans[0][0]).toBe(signals[0].heard);
    // Второй трек сменили, не дав ему прозвучать секунду: сигнала нет
    expect(signals.some((signal: { id: number }) => signal.id === queued[1].sound.id)).toBe(false);

    position = 0;
    await playFor(190000);
    site.setItems([{ sound: { id: 6 } }], 0);
    await vi.advanceTimersByTimeAsync(7000);
    const later = bridge.waveSignals.add.mock.calls.flatMap(([, list]) => list);
    const siteTrack = later.find((signal: { id: number }) => signal.id === 5);
    expect(siteTrack).toEqual(expect.objectContaining({ end: 'done', source: 'site:playlist', why: '' }));
    // У трека сайта разбора выдачи нет
    expect(siteTrack).not.toHaveProperty('gen');
    expect(siteTrack).not.toHaveProperty('origin');
});

it('журнал v4: оценка вкуса, «Не сейчас» во время трека, трек волны после её конца не пишется историей сайта', async () => {
    const site = fakeSite(relatedTracks);
    const waveSignals = { add: vi.fn() };
    // Артист 10 (первый похожий первого зерна) знаком вкусу, остальные нет
    const waveTaste = { load: vi.fn(async () => ({ version: 5, artists: [[10, 2]], tags: [], tracks: [] })) };
    const waveExclusions = { load: vi.fn(async () => ({ tracks: [], artists: [] })), set: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveSignals, waveTaste, waveExclusions, sendTrackMeta: vi.fn() } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(5000);
    const first = site.player.getCurrentSound()!.id;
    section.querySelector<HTMLButtonElement>('[data-act="later"]')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(3000);
    // Волна кончилась: пользователь включил своё, очередь больше не наша
    const ourItem = site.player.getQueue().slice().find((item) => item.sound.id !== first && item.sound.id !== site.player.getCurrentSound()!.id)!;
    position = 0;
    site.setItems([{ sound: { id: 5, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } }], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(5000);
    // Кнопкой «назад» вернулся к треку волны
    position = 0;
    site.setItems([ourItem], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(3000);
    site.setItems([{ sound: { id: 6 } }], 0);
    await vi.advanceTimersByTimeAsync(7000);
    const signals = waveSignals.add.mock.calls.flatMap(([, list]) => list) as PlaySignal[];
    const wave = signals.filter((signal) => signal.source.startsWith('wave:'));
    expect(signals.find((signal) => signal.id === first)).toEqual(expect.objectContaining({ laterNow: true, moreNow: false }));
    // Профиль вкуса был: у каждого трека волны оценка, версия модели и знакомость артиста, знаком только артист 10
    for (const signal of wave) {
        expect(typeof signal.score).toBe('number');
        expect(signal.tv).toBe(5);
        expect(signal.known).toBe(signal.artist === 10);
    }
    expect(signals.find((signal) => signal.id === ourItem.sound.id)).toEqual(expect.objectContaining({ source: 'wave:similar', origin: 'similar', mode: 'similar', slot: expect.any(Number) }));
    expect(signals.find((signal) => signal.id === 5)?.source).toBe('site:playlist');
});

it('A21: повтор одного места не растит покрытие, смену кнопкой плеера отличает от смены самим сайтом', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const item = (id: number): FakeItem => ({ sound: { id, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } });
    site.player.playCurrent();
    position = 0;
    site.setItems([item(5)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(20000);
    // Перемотка вперёд и дважды один и тот же кусок
    position = 100000;
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(10000);
    position = 100000;
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(10000);
    // «Дальше» в нижнем плеере: так же жмут медиаклавиши и горячие клавиши клиента
    const next = document.createElement('button');
    next.className = 'playControls skipControl__next';
    document.body.append(next);
    next.click();
    position = 0;
    site.setItems([item(6)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(5000);
    await vi.advanceTimersByTimeAsync(5000);
    // Сайт сам перешёл дальше (ошибка воспроизведения): действий человека не было
    position = 0;
    site.setItems([item(7)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    const signals = bridge.waveSignals.add.mock.calls.flatMap(([, list]) => list) as Array<{ id: number; heard: number; spans: Array<[number, number]>; endedBy: string; picked: boolean; end: string }>;
    const five = signals.find((signal) => signal.id === 5);
    expect(five).toEqual(expect.objectContaining({ v: 4, end: 'skip', endedBy: 'user', picked: false, spans: [[0, 20000], [100000, 110000]] }));
    expect(five?.heard).toBe(40000);
    expect(signals.find((signal) => signal.id === 6)).toEqual(expect.objectContaining({ end: 'skip', endedBy: 'auto', heard: 5000 }));
    next.remove();
});

it('В1.1: круг повтора помечен; смена кнопкой раньше секунды пишется пропуском с порога, смена сайтом нет', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const item = (id: number): FakeItem => ({ sound: { id, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } });
    site.player.playCurrent();
    position = 0;
    site.setItems([item(5)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    // До конца и сразу сначала: трек на повторе
    await playFor(198000);
    position = 0;
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(20000);
    const next = document.createElement('button');
    next.className = 'playControls skipControl__next';
    document.body.append(next);
    next.click();
    position = 0;
    site.setItems([item(6)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    // Трек 6 сменён кнопкой, не прозвучав и секунды
    next.click();
    site.setItems([item(7)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    // Трек 7 без звука сменил сам сайт, когда кнопок давно не было
    await vi.advanceTimersByTimeAsync(5000);
    site.setItems([item(8)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    const signals = bridge.waveSignals.add.mock.calls.flatMap(([, list]) => list) as PlaySignal[];
    const five = signals.filter((signal) => signal.id === 5);
    expect(five).toEqual([
        expect.objectContaining({ end: 'done' }),
        expect.objectContaining({ end: 'skip', endedBy: 'user', looped: true }),
    ]);
    expect(five[0]).not.toHaveProperty('looped');
    expect(signals.filter((signal) => signal.id === 6)).toEqual([expect.objectContaining({ end: 'skip', endedBy: 'user', heard: 0 })]);
    expect(signals.some((signal) => signal.id === 7)).toBe(false);
    next.remove();
});

it('трек не загрузился сразу после клика и сайт сам ушёл дальше: это не пропуск человеком', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const item = (id: number): FakeItem => ({ sound: { id, currentTime: () => position, getMediaDuration: () => 200000 }, sourceInfo: { type: 'playlist' } });
    site.player.playCurrent();
    position = 0;
    site.setItems([item(5)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(40000);
    const next = document.createElement('button');
    next.className = 'playControls skipControl__next';
    document.body.append(next);
    next.click();
    position = 0;
    site.setItems([item(6)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    // Трек 6 не заиграл, через полторы секунды после клика сайт сам поставил следующий
    await vi.advanceTimersByTimeAsync(500);
    site.setItems([item(7)], 0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(6000);
    const signals = bridge.waveSignals.add.mock.calls.flatMap(([, list]) => list) as PlaySignal[];
    expect(signals.filter((signal) => signal.id === 5)).toEqual([expect.objectContaining({ end: 'skip', endedBy: 'user' })]);
    expect(signals.some((signal) => signal.id === 6)).toBe(false);
    next.remove();
});

it('выход из приложения: main забирает текущее прослушивание, закрытие страницы его не дублирует', async () => {
    const site = fakeSite(relatedTracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    await playFor(30000);
    const take = (window as unknown as { __scWaveTakeSignals: () => { userId: number; signals: Array<{ id: number; end: string; heard: number }> } }).__scWaveTakeSignals;
    const out = take();
    expect(out.userId).toBe(77);
    expect(out.signals).toEqual([expect.objectContaining({ id: site.player.getCurrentSound()?.id, end: 'stop' })]);
    expect(out.signals[0].heard).toBeGreaterThanOrEqual(29000);
    window.dispatchEvent(new Event('pagehide'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(bridge.waveSignals.add).not.toHaveBeenCalled();
});

it('сведения о треке для Discord: жанр, счётчики и подпись волны', async () => {
    const tracks = (seed: number): WaveTrack[] => relatedTracks(seed).map((track) => ({ ...track, genre: 'Techno', playback_count: 1500, likes_count: 3 } as WaveTrack));
    fakeSite(tracks);
    const bridge = fakeBridge();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(bridge.sendTrackMeta).toHaveBeenLastCalledWith(expect.objectContaining({ genre: 'Techno', plays: 1500, likes: 3, wave: 'My Wave · Similar' }));
    const calls = bridge.sendTrackMeta.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    // Без изменений повторно не шлётся
    expect(bridge.sendTrackMeta.mock.calls.length).toBe(calls);
});

it('«Встряхнуть»: впереди другие треки, играющий не прерывается', async () => {
    const site = fakeSite(relatedTracks);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const current = site.player.getCurrentSound()?.id;
    const ahead = (): number[] => site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    const before = ahead();
    const shake = section.querySelector<HTMLButtonElement>('[data-act="shake"]')!;
    expect(shake.getAttribute('aria-label')).toBe('Shake up');
    shake.click();
    await vi.advanceTimersByTimeAsync(1100);
    const after = ahead();
    expect(site.player.getCurrentSound()?.id).toBe(current);
    expect(after.length).toBeGreaterThan(0);
    expect(after.filter((id) => before.includes(id))).toEqual([]);
    expect(site.player.replaceQueue).toHaveBeenCalledTimes(1);
});

it('«Встряхнуть» не возвращает перезалив показанного или сыгранного трека', async () => {
    // Четыре мелодии каждое зерно приносит перезаливом с другого аккаунта (та же версия, та же длина),
    // остальные похожие у зёрен разные. Другая версия (slowed, ремикс) вернуться может: это отдельная запись (A02)
    // В стартовую очередь идут 10 из 16 найденных вперемешку: без закреплённой случайности ни одной мелодии там нет
    // в ~0,8% прогонов (3 из 500), и тест падал на проверке, что сценарий случился (CI на dad640c)
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const versions = (seed: number): WaveTrack[] => Array.from({ length: 8 }, (_, i) => i < 4
        ? { id: seed * 1000 + i, kind: 'track', user_id: 300 + seed * 10 + i, duration: 200000, title: 'Band - Tune ' + i }
        : { id: seed * 1000 + i, kind: 'track', user_id: seed * 10 + i, duration: 200000, title: 'Rel ' + seed + '-' + i });
    const site = fakeSite(versions);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const tune = (item: FakeItem): string => (item.sound as unknown as { attributes: WaveTrack }).attributes.title ?? '';
    // Играющий и вся очередь впереди: всё это пользователь уже видел
    const heard = site.player.getQueue().slice().map(tune);
    section.querySelector<HTMLButtonElement>('[data-act="shake"]')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const after = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map(tune);
    expect(after.length).toBeGreaterThan(0);
    expect(heard.some((title) => title.includes('Tune'))).toBe(true);
    expect(after.filter((title) => title.includes('Tune') && heard.includes(title))).toEqual([]);
});

it('ожидание рисует заготовки плиток; обложка берёт цвет из кэша плавности и проявляется поверх', async () => {
    const withArt = (seed: number): WaveTrack[] => relatedTracks(seed).map((track) => ({
        ...track, permalink_url: 'https://soundcloud.com/a/t' + track.id, artwork_url: 'https://i1.sndcdn.com/artworks-' + track.id + '-large.jpg',
    }));
    fakeSite(withArt);
    const learned: string[] = [];
    const scope = window as unknown as Record<string, unknown>;
    const originalImage = scope.Image;
    // Картинка «загружается» сразу, цвет знает кэш плавности сайта
    scope.Image = class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        set src(_value: string) { queueMicrotask(() => this.onload?.()); }
    };
    Object.assign(window, { __scmCoverColor: (key: string) => (key.startsWith('/a/t') ? '#123456' : undefined), __scmLearnCover: (key: string) => learned.push(key) });
    try {
        window.eval(waveScript());
        const waiting = document.querySelector<HTMLElement>('#sc-wave .scw-tiles');
        expect(waiting?.classList.contains('wait')).toBe(true);
        expect(waiting?.querySelectorAll('.scw-tile')).toHaveLength(5);
        expect(waiting?.style.getPropertyValue('--scw-wait-delay')).toBe('150ms');
        await vi.advanceTimersByTimeAsync(100);
        const tiles = document.querySelector('#sc-wave .scw-tiles');
        expect(tiles?.classList.contains('wait')).toBe(false);
        const arts = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-track] .scw-art')];
        expect(arts).toHaveLength(5);
        expect(arts.every((art) => art.style.backgroundColor === 'rgb(18, 52, 86)')).toBe(true);
        expect(arts.every((art) => art.querySelector('.scw-img.on')?.getAttribute('style')?.includes('-t300x300.jpg'))).toBe(true);
        expect(learned).toEqual(expect.arrayContaining(arts.map((art) => '/a/t' + art.closest<HTMLElement>('.scw-tile')?.dataset.track)));
    } finally {
        scope.Image = originalImage;
        delete scope.__scmCoverColor;
        delete scope.__scmLearnCover;
    }
});

it('В6: смена трека переходом: прошлая обложка под новой, цвета обложки на секции, поздняя палитра, «Меньше анимаций» выключает', async () => {
    const withArt = (seed: number): WaveTrack[] => relatedTracks(seed).map((track) => ({
        ...track, permalink_url: 'https://soundcloud.com/a/t' + track.id, artwork_url: 'https://i1.sndcdn.com/artworks-' + track.id + '-large.jpg',
    }));
    const site = fakeSite(withArt);
    const scope = window as unknown as Record<string, unknown>;
    const originalImage = scope.Image;
    // Обложка одного цвета: красная, синяя, зелёная, жёлтая по порядку, в котором обложки треков считаются;
    // задержанные обложки грузятся по команде
    const order: Array<[number, number, number]> = [[200, 40, 40], [40, 60, 200], [40, 180, 60], [220, 180, 40]];
    const tones = new Map<number, [number, number, number]>();
    const held: Array<() => void> = [];
    let hold = false;
    scope.Image = class {
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        crossOrigin = '';
        private url = '';
        get src(): string { return this.url; }
        set src(value: string) {
            this.url = value;
            const load = (): void => this.onload?.();
            if (hold) held.push(load);
            else queueMicrotask(load);
        }
    };
    const toneOf = (src: string): [number, number, number] => {
        const id = Number(/artworks-(\d+)-/.exec(src)?.[1]);
        if (!tones.has(id)) tones.set(id, order[tones.size] ?? [128, 128, 128]);
        return tones.get(id) ?? [128, 128, 128];
    };
    const imageOf = (tone: [number, number, number]): Uint8ClampedArray => new Uint8ClampedArray(Array.from({ length: 24 * 24 }, () => [...tone, 255]).flat());
    let drawn = '';
    const context = { imageSmoothingQuality: 'low', drawImage: (image: { src: string }) => { drawn = image.src; }, getImageData: () => ({ data: imageOf(toneOf(drawn)) }) };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => context) as unknown as HTMLCanvasElement['getContext']);
    Object.assign(window, { __scmCoverColor: () => undefined, __scmLearnCover: () => undefined });
    const section = (): HTMLElement => document.getElementById('sc-wave')!;
    const body = (): HTMLElement => section().querySelector<HTMLElement>('.scw-body')!;
    const light = (): string => section().style.getPropertyValue('--scw-c1');
    const next = async (index: number): Promise<number> => {
        site.setItems(site.player.getQueue().slice(), index);
        await vi.advanceTimersByTimeAsync(1100);
        return site.player.getQueue().slice()[index].sound.id;
    };
    try {
        window.eval(waveScript());
        await vi.advanceTimersByTimeAsync(100);
        section().querySelector<HTMLButtonElement>('.scw-play')!.click();
        await vi.advanceTimersByTimeAsync(1100);
        const first = site.player.getQueue().slice()[0].sound.id;
        // Первый трек после простоя встаёт без перехода, подложка и свет сразу цветов обложки
        expect(section().querySelector('.scw-swap')).toBeNull();
        expect(body().classList.contains('lit')).toBe(true);
        expect(light()).toBe(glowPalette(imageOf([200, 40, 40]))[0]);
        expect(section().style.getPropertyValue('--scw-c3')).toBe(glowPalette(imageOf([200, 40, 40]))[2]);

        const second = await next(1);
        expect(section().querySelector('.scw-top .scw-swap .scw-track')?.textContent).toBe('Rel ' + Math.floor(second / 1000) + '-' + (second % 1000));
        const layers = [...section().querySelectorAll<HTMLElement>('.scw-cover.scw-cross .scw-img')];
        expect(layers.map((layer) => layer.style.backgroundImage)).toEqual(['url("https://i1.sndcdn.com/artworks-' + first + '-t500x500.jpg")', 'url("https://i1.sndcdn.com/artworks-' + second + '-t500x500.jpg")']);
        expect(layers.every((layer) => layer.classList.contains('on'))).toBe(true);
        expect(light()).toBe(glowPalette(imageOf([40, 60, 200]))[0]);

        // Палитра новой обложки ещё считается: свет не гаснет и стоит прошлых цветов, готовая встаёт без пересборки блока
        hold = true;
        await next(2);
        expect(body().classList.contains('lit')).toBe(true);
        expect(section().querySelector('.scw-glow')?.classList.contains('off')).toBe(false);
        expect(light()).toBe(glowPalette(imageOf([40, 60, 200]))[0]);
        const kept = body();
        hold = false;
        for (const load of held.splice(0)) load();
        expect(body()).toBe(kept);
        expect(light()).toBe(glowPalette(imageOf([40, 180, 60]))[0]);

        // «Меньше анимаций»: трек и цвет меняются сразу, без переходов
        document.documentElement.classList.add('scm-reduce');
        await next(3);
        await vi.advanceTimersByTimeAsync(10);
        expect(section().querySelector('.scw-swap, .scw-cross')).toBeNull();
        expect(section().querySelectorAll('.scw-cover .scw-img')).toHaveLength(1);
        expect(light()).toBe(glowPalette(imageOf([220, 180, 40]))[0]);
    } finally {
        document.documentElement.classList.remove('scm-reduce');
        scope.Image = originalImage;
        getContext.mockRestore();
        delete scope.__scmCoverColor;
        delete scope.__scmLearnCover;
    }
});

it('Ф3: свет блока: три пятна плывут, пока трек волны играет; на паузе замирают, пересобранный блок продолжает с той же фазы; до запуска света нет', async () => {
    const site = fakeSite(relatedTracks);
    const section = (): HTMLElement => document.getElementById('sc-wave')!;
    const glow = (): HTMLElement => section().querySelector<HTMLElement>('.scw-glow')!;
    const phase = (): number => -parseFloat(glow().style.getPropertyValue('--scw-glow-t'));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(glow().classList.contains('off')).toBe(true);
    expect(section().querySelector('.scw-body')?.classList.contains('lit')).toBe(false);
    section().querySelector<HTMLButtonElement>('.scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    expect(glow().querySelectorAll('i')).toHaveLength(3);
    expect(glow().classList.contains('off')).toBe(false);
    expect(glow().classList.contains('idle')).toBe(false);
    expect(section().querySelector('.scw-body')?.classList.contains('lit')).toBe(true);
    // Трек без обложки: оранжевая палитра SoundCloud
    expect(section().style.getPropertyValue('--scw-c1')).toBe('#ff5500');
    // Десять секунд игры, потом пауза: блок пересобран, движение продолжается с набежавшей фазы и замирает
    await vi.advanceTimersByTimeAsync(10000);
    site.player.pauseCurrent();
    await vi.advanceTimersByTimeAsync(1100);
    expect(glow().classList.contains('idle')).toBe(true);
    const paused = phase();
    expect(paused).toBeGreaterThan(9.5);
    expect(paused).toBeLessThan(13);
    // Пауза в фазу не входит
    await vi.advanceTimersByTimeAsync(5000);
    site.player.playCurrent();
    await vi.advanceTimersByTimeAsync(1100);
    expect(glow().classList.contains('idle')).toBe(false);
    expect(phase() - paused).toBeLessThan(1.5);
});

it('в скрытом окне Волна ставит отрисовку на паузу, а при показе сразу обновляет форму и продолжает движение света', async () => {
    const site = fakeSite(relatedTracks);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const setHidden = (value: boolean): void => {
        hidden.mockReturnValue(value);
        document.dispatchEvent(new Event('visibilitychange'));
    };
    const schedule = vi.spyOn(window, 'setInterval');
    const cancel = vi.spyOn(window, 'clearInterval');
    const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame');
    vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(120);
    vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(30);
    const draw = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        scale: vi.fn(), fillRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    const glow = (): HTMLElement => document.querySelector<HTMLElement>('#sc-wave .scw-glow')!;
    const phase = (): number => -parseFloat(glow().style.getPropertyValue('--scw-glow-t'));
    const motion = (): string => getComputedStyle(glow().querySelector('i')!).animationPlayState;
    const time = (): string | null | undefined => document.querySelector('#sc-wave .scw-time')?.textContent;

    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1300);
    const before = phase();
    expect(before).toBeGreaterThan(0);
    const visualTimers = schedule.mock.calls.flatMap(([, delay], index) => delay === 250 ? [[schedule.mock.results[index].value]] : []);
    expect(visualTimers.length).toBeGreaterThan(0);

    window.dispatchEvent(new Event('resize'));
    setHidden(true);
    expect(cancel.mock.calls).toEqual(expect.arrayContaining(visualTimers));
    expect(cancelFrame).toHaveBeenCalledOnce();
    draw.mockClear();
    await vi.advanceTimersByTimeAsync(500);
    expect(draw).not.toHaveBeenCalled();
    expect(motion()).toBe('paused');

    const queue = site.player.getQueue().slice();
    const title = (): string | null | undefined => document.querySelector('#sc-wave .scw-track')?.textContent;
    const first = title();
    site.setItems(queue, 1);
    position = 12_000;
    await vi.advanceTimersByTimeAsync(2400);
    // Секундная проверка отработала: смена трека пересобрала блок с замершей фазой.
    expect(title()).toMatch(/^Rel /);
    expect(title()).not.toBe(first);
    expect(motion()).toBe('paused');
    expect(phase()).toBeGreaterThanOrEqual(before);
    expect(phase() - before).toBeLessThan(0.75);
    const frozen = phase();
    expect(time()).not.toContain('0:12');

    setHidden(false);
    setHidden(true);
    setHidden(false);
    setHidden(false);
    await vi.advanceTimersByTimeAsync(20);
    expect(time()).toContain('0:12');
    expect(motion()).not.toBe('paused');
    draw.mockClear();
    await vi.advanceTimersByTimeAsync(260);
    expect(draw).toHaveBeenCalledTimes(1);

    site.player.pauseCurrent();
    await vi.advanceTimersByTimeAsync(500);
    expect(motion()).toBe('paused');
    expect(phase()).toBeGreaterThan(frozen);
    expect(phase() - frozen).toBeLessThan(0.75);
});

it('подключение и повторная установка Волны в скрытом окне не оставляют фоновых таймеров', async () => {
    fakeSite(relatedTracks);
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const schedule = vi.spyOn(window, 'setInterval');
    const cancel = vi.spyOn(window, 'clearInterval');
    const host = window as unknown as WaveWindow;

    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const first = document.getElementById('sc-wave');
    expect(first).not.toBeNull();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(first?.isConnected).toBe(false);
    expect(schedule.mock.calls.map(([, delay]) => delay)).toEqual([1000, 1000]);

    schedule.mockClear();
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event('visibilitychange'));
    const visualTimers = schedule.mock.results.map(({ value }) => [value]);
    expect(visualTimers.length).toBeGreaterThan(0);
    host.__disposeWave?.();
    expect(cancel.mock.calls).toEqual(expect.arrayContaining(visualTimers));
    schedule.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(schedule).not.toHaveBeenCalled();
    expect(document.getElementById('sc-wave')).toBeNull();
});

// Треки по id для trackBatch: из списка, остальные заготовкой
const batchOf =(list: WaveTrack[]) => (query: Record<string, unknown>): WaveTrack[] =>
    String(query.ids).split(',').map((id) => list.find((track) => track.id === Number(id)) ?? { id: Number(id), kind: 'track', user_id: 700, duration: 200000, title: 'Seed ' + id });

it('ошибка подборок видна, повтор восстанавливает полку без перезагрузки страницы', async () => {
    fakeSite(relatedTracks);
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [{ kind: 'group', title: 'Techno', sub: '', ids: [51], seeds: [], keys: ['techno'], art: [] }] };
    const load = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ snapshot, recent: [] });
    Object.assign(window, { soundcloudAPI: { waveShelf: { load, save: vi.fn(async () => true) } } });
    window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.scw-shelf-error')?.textContent).toContain('Could not load mixes');
    document.querySelector<HTMLButtonElement>('[data-act="shelf-retry"]')!.click(); await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.scw-shelf-error')).toBeNull();
    expect(document.querySelector('.scw-card .scw-t1')?.textContent).toBe('Techno');
});

it('полка после сбоя повторяет всё реже, при скрытой странице не собирается, при показе пробует сразу', async () => {
    fakeSite(relatedTracks);
    const load = vi.fn(async () => { throw new Error('Offline'); });
    Object.assign(window, { soundcloudAPI: { waveShelf: { load, save: vi.fn(async () => true) } } });
    try {
        window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
        expect(load).toHaveBeenCalledTimes(1);
        // Раньше повтор шёл каждые 30 секунд, за 10 минут 20 попыток. Теперь через 30 с, 2 мин, 5 мин, 15 мин
        await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
        expect(load).toHaveBeenCalledTimes(4);
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(load).toHaveBeenCalledTimes(4);
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(100);
        expect(load).toHaveBeenCalledTimes(5);
    } finally {
        Reflect.deleteProperty(document, 'visibilityState');
    }
});

it('полка показывает все жанры одной сеткой, неполный ряд не прячется', async () => {
    fakeSite(relatedTracks);
    const art = ['https://i1.sndcdn.com/artworks-0-t300x300.jpg'];
    const group = (i: number) => ({ kind: 'group', title: 'Genre ' + i, sub: '', ids: [5200 + i], seeds: [], keys: ['g' + i], art });
    const snapshot = {
        day: localDay(Date.now()), v: 6,
        cards: [
            { kind: 'daily', title: '', sub: '', ids: [5101], seeds: [], keys: [], art },
            { kind: 'forgotten', title: '', sub: '', ids: [5102], seeds: [], keys: [], art },
            ...[0, 1, 2, 3, 4].map(group),
        ],
    };
    const shelf = { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const cards = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-shelf > .scw-card[data-card]')];
    expect(cards).toHaveLength(7);
    expect(cards.map((card) => card.querySelector('.scw-t1')?.textContent).slice(2)).toEqual(['Genre 0', 'Genre 1', 'Genre 2', 'Genre 3', 'Genre 4']);
    expect(document.querySelector('[class*="scw-over"]')).toBeNull();
    expect(document.getElementById('sc-wave-style')?.textContent ?? '').not.toContain('scw-over');
    expect(shelf.save).not.toHaveBeenCalled();
});

it('полка из снимка дня: находки играют первыми по порядку, карточка отмечена, режим скрыт', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    const art = [0, 1, 2, 3].map((i) => 'https://i1.sndcdn.com/artworks-' + i + '-t300x300.jpg');
    const snapshot = {
        day: localDay(Date.now()), v: 6,
        cards: [
            { kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art },
            { kind: 'group', title: 'Techno and Industrial', sub: 'A, B', ids: [5101, 5102], seeds: [], keys: ['techno'], art: art.slice(0, 1) },
        ],
    };
    const shelf = { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(shelf.load).toHaveBeenCalledWith(77);
    expect(section.querySelector('.scw-shelf-h')?.textContent).toBe('Mixes');
    const cards = section.querySelectorAll<HTMLButtonElement>('.scw-card[data-card]');
    expect(cards).toHaveLength(2);
    expect(cards[0].querySelector('.scw-t1')?.textContent).toBe('Scout');
    expect(cards[0].querySelector('.scw-t2')?.textContent).toBe('12 tracks');
    expect(cards[0].querySelector('.scw-art')?.classList.contains('scw-tone-personal')).toBe(true);
    expect(cards[1].querySelector('.scw-art')?.classList.contains('scw-tone-genre')).toBe(true);
    expect(cards[1].querySelector('.scw-face b')?.textContent).toBe('Techno and Industrial');
    // На лице только название, без значков
    expect(section.querySelectorAll('.scw-face svg')).toHaveLength(0);
    expect(cards[0].querySelector('.scw-stamp')).toBeNull();
    expect(cards[0].querySelectorAll('.scw-quad > span')).toHaveLength(4);
    expect(cards[1].querySelector('.scw-t2')?.textContent).toBe('A, B');
    expect(section.querySelector('.scw-seg')).not.toBeNull();
    // Чтение с экрана называет, какую подборку включит кнопка
    expect(section.querySelector('[data-act="shelf-play"][data-card="1"]')?.getAttribute('aria-label')).toBe('Play mix: Techno and Industrial');

    section.querySelector<HTMLButtonElement>('[data-act="shelf-play"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id)).toEqual(finds.slice(0, 10).map((track) => track.id));
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Scout: new to you, 20 seconds from the best part');
    expect(section.querySelector('.scw-why')?.textContent).toBe('Scout: not played by you yet');
    expect(section.querySelector('[data-act="shelf-play"][data-card="0"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(section.querySelector('.scw-seg')).toBeNull();
    expect(shelf.save).not.toHaveBeenCalled();

    // Вкус: свои лайки через один с похожими на них
    section.querySelector<HTMLButtonElement>('[data-act="shelf-play"][data-card="1"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const mixed = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect([mixed[0], mixed[2]].sort()).toEqual([5101, 5102]);
    expect(mixed[1]).toBeGreaterThan(5000000);
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Your taste: Techno and Industrial');
    expect(section.querySelector('[data-act="shelf-play"][data-card="1"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(section.querySelector('[data-act="shelf-play"][data-card="0"]')?.getAttribute('aria-pressed')).toBe('false');
});

it('раскрытая подборка: треки списком, трек из списка играет первым, дальше подборка по порядку, Esc сворачивает', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({
        id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i, user: { id: 600 + i, username: 'Artist ' + i },
    }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [{ kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] }] };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const rows = section.querySelectorAll<HTMLElement>('.scw-mix .scw-row[data-track]');
    expect(rows).toHaveLength(12);
    expect(rows[0].querySelector('.scw-row-t b')?.textContent).toBe('Find 0');
    expect(rows[0].querySelector('.scw-row-t span')?.textContent).toBe('Artist 0');
    expect(rows[0].querySelector('.scw-row-d')?.textContent).toBe('3:20');
    expect(section.querySelector('[data-act="shelf-open"][data-card="0"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(site.player.replaceQueue).not.toHaveBeenCalled();

    rows[3].click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued.slice(0, 4)).toEqual([5004, 5005, 5006, 5007]);
    expect(section.querySelector('.scw-row[aria-current="true"]')?.getAttribute('data-track')).toBe('5004');
    // Трек уже в очереди этой подборки: переход к нему без новой очереди
    const calls = site.player.replaceQueue.mock.calls.length;
    section.querySelector<HTMLElement>('.scw-row[data-track="5006"]')!.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(site.player.replaceQueue.mock.calls.length).toBe(calls);
    expect(site.player.getCurrentSound()?.id).toBe(5006);

    section.querySelector('.scw-mix')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(section.querySelector('.scw-mix')).toBeNull();
    expect(document.activeElement?.getAttribute('data-act')).toBe('shelf-open');
});

it('раскрытая подборка забирает прокрутку и фокус, свёрнутая карточкой, крестиком или Esc отдаёт их карточке', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i }));
    fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    const snapshot = {
        day: localDay(Date.now()), v: 6,
        cards: [
            { kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] },
            { kind: 'group', title: 'Techno', sub: 'A, B', ids: finds.slice(0, 6).map((track) => track.id), seeds: [], keys: ['techno'], art: [] },
        ],
    };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    const scrolled: string[] = [];
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value(this: HTMLElement) { scrolled.push(this.className.split(' ')[0]); } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    const card = (): HTMLButtonElement => section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="1"]')!;
    const focused = (): string | undefined => (document.activeElement as HTMLElement | null)?.dataset.act;

    card().focus();
    card().click();
    // Список сразу в виду, фокус на его первой кнопке; догруженный и выросший список докручивается, фокус остаётся
    expect(focused()).toBe('mix-play');
    expect(scrolled).toEqual(['scw-mix']);
    await vi.advanceTimersByTimeAsync(100);
    expect(section.querySelectorAll('.scw-mix .scw-row[data-track]')).toHaveLength(6);
    expect(focused()).toBe('mix-play');
    expect(scrolled.slice(-1)).toEqual(['scw-mix']);

    section.querySelector<HTMLButtonElement>('[data-act="mix-close"]')!.click();
    expect(section.querySelector('.scw-mix')).toBeNull();
    expect(document.activeElement).toBe(card());
    expect(scrolled.slice(-1)).toEqual(['scw-card']);
    // Повторное нажатие на карточку сворачивает так же
    card().click();
    expect(focused()).toBe('mix-play');
    card().click();
    expect(section.querySelector('.scw-mix')).toBeNull();
    expect(document.activeElement).toBe(card());
    expect(scrolled.slice(-2)).toEqual(['scw-mix', 'scw-card']);

    card().click();
    section.querySelector('.scw-mix')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(card());
    expect(scrolled.slice(-1)).toEqual(['scw-card']);
});

it('ссылки в строках и шапке: название на трек, автор на профиль, без запуска; обложка и пустое место играют; приватный без ссылок', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({
        id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i, user: { id: 600 + i, username: 'Artist ' + i },
        permalink_url: i === 1 ? 'https://soundcloud.com/artist-1/find-1/s-SeCrEt' : 'https://soundcloud.com/artist-' + i + '/find-' + i,
    }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [{ kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] }] };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const row = (id: number): HTMLElement => section.querySelector<HTMLElement>('.scw-mix .scw-row[data-track="' + id + '"]')!;
    const hrefs = (root: Element): (string | null)[] => [...root.querySelectorAll('a.scw-link')].map((link) => link.getAttribute('href'));
    expect(hrefs(row(5001))).toEqual(['/artist-0/find-0', '/artist-0']);
    expect(hrefs(row(5002))).toEqual([]);
    expect(row(5002).querySelector('.scw-row-t b')?.textContent).toBe('Find 1');
    expect(row(5001).querySelector('button.scw-row-play')?.getAttribute('aria-label')).toBe('Play: Find 0');

    // Переход идёт через роутер сайта: ловим ссылку, которую страница кликает вне секции
    const opened: (string | null)[] = [];
    const onLink = (event: MouseEvent): void => {
        if (!(event.target instanceof HTMLAnchorElement) || section.contains(event.target)) return;
        opened.push(event.target.getAttribute('href'));
        event.preventDefault();
    };
    document.addEventListener('click', onLink);
    try {
        row(5003).querySelector<HTMLAnchorElement>('.scw-row-t b a')!.click();
        row(5003).querySelector<HTMLAnchorElement>('.scw-row-t span a')!.click();
    } finally {
        document.removeEventListener('click', onLink);
    }
    await vi.advanceTimersByTimeAsync(100);
    expect(opened).toEqual(['/artist-2/find-2', '/artist-2']);
    expect(site.player.replaceQueue).not.toHaveBeenCalled();

    row(5005).querySelector<HTMLButtonElement>('.scw-row-play')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getCurrentSound()?.id).toBe(5005);
    row(5008).querySelector<HTMLElement>('.scw-row-e')!.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(site.player.getCurrentSound()?.id).toBe(5008);
    expect(hrefs(section.querySelector('.scw-body')!)).toEqual(['/artist-7/find-7', '/artist-7']);

    // Фокус на ссылке автора переживает пересборку секции
    row(5010).querySelector<HTMLAnchorElement>('.scw-row-t span a')!.focus();
    row(5009).querySelector<HTMLElement>('.scw-row-e')!.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(document.activeElement?.getAttribute('href')).toBe('/artist-9');
});

it('повторный запуск карточки играет её целиком: отданное сайту в прошлых подборках не отсекает её список', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i }));
    const other = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 6001 + i, kind: 'track', user_id: 650 + i, duration: 200000, title: 'Other ' + i }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf([...finds, ...other])(query) : undefined));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [
        { kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] },
        { kind: 'forgotten', title: '', sub: '', ids: other.map((track) => track.id), seeds: [], keys: [], art: [] },
    ] };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    // Разведка перематывает трек к яркому месту, и он становится слышанным: здесь она выключается сразу
    const play = async (card: number): Promise<number[]> => {
        document.querySelector<HTMLButtonElement>('#sc-wave [data-act="shelf-play"][data-card="' + card + '"]')!.click();
        await vi.advanceTimersByTimeAsync(300);
        document.querySelector<HTMLButtonElement>('#sc-wave [data-act="scout-exit"]')?.click();
        await vi.advanceTimersByTimeAsync(1700);
        return queuedIds(site);
    };
    expect((await play(0)).slice(0, 3)).toEqual([5001, 5002, 5003]);
    // «Давно не слушал» без выбранного трека идёт по порядку карточки (П11)
    expect((await play(1)).slice(0, 10)).toEqual(other.slice(0, 10).map((track) => track.id));
    expect((await play(0)).slice(0, 10)).toEqual(finds.slice(0, 10).map((track) => track.id));
});

it('Ф4: разведка: трек с яркого места 20 секунд и дальше сам, Enter и лайк оставляют, стрелка вправо дальше, выход возвращает обычную игру', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i, waveform_url: 'https://wave.sndcdn.com/f' + i + '.json' }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    // Тихо до середины, громко со 100-й секунды. Тихо, но не тишина: тишину в начале перемотало бы тихое начало (Ф2)
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ samples: [...Array(900).fill(30), ...Array(900).fill(140)] }) })));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [{ kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] }] };
    const signals: PlaySignal[] = [];
    Object.assign(window, { soundcloudAPI: {
        waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) },
        waveSignals: { add: (_user: number, list: PlaySignal[]) => signals.push(...list) },
    } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="shelf-play"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    const current = (): number => site.player.getCurrentSound()?.id ?? 0;
    const panel = (): HTMLElement | null => document.querySelector<HTMLElement>('#sc-wave .scw-scout');
    // Трек играет: позиция идёт вместе со временем
    const playFor = async (ms: number): Promise<void> => {
        for (let spent = 0; spent < ms; spent += 250) {
            position += 250;
            await vi.advanceTimersByTimeAsync(250);
        }
    };
    expect(current()).toBe(5001);
    // Громко со 100-й секунды: трек перемотан чуть раньше подъёма, панель считает треки
    expect(position).toBe(98333);
    expect(panel()?.querySelector('.scw-scout-text')?.textContent).toBe('Scout 1 of 12');
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('Scout: new to you, 20 seconds from the best part');
    await playFor(20500);
    expect(current()).toBe(5002);
    // Переход разведки сделан не человеком: в журнале смена сайтом, а не пропуск
    await vi.advanceTimersByTimeAsync(6000);
    const first = signals.find((signal) => signal.id === 5001);
    expect(first?.endedBy).toBe('auto');

    // Enter оставляет: трек дослушивается, полоса прячется, кнопка подсвечена
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    const keep = panel()?.querySelector<HTMLButtonElement>('[data-act="scout-keep"]');
    expect(keep?.getAttribute('aria-pressed')).toBe('true');
    expect(keep?.textContent).toBe('Kept');
    expect(panel()?.querySelector<HTMLElement>('.scw-scout-bar')?.hidden).toBe(true);
    await playFor(25000);
    expect(current()).toBe(5002);

    // Стрелка вправо: следующий сразу
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    await vi.advanceTimersByTimeAsync(300);
    expect(current()).toBe(5003);
    expect(panel()?.querySelector('.scw-scout-text')?.textContent).toBe('Scout 3 of 12');

    // Выход: панели нет, трек играет дальше без перехода
    panel()!.querySelector<HTMLButtonElement>('[data-act="scout-exit"]')!.click();
    await vi.advanceTimersByTimeAsync(300);
    expect(panel()).toBeNull();
    await playFor(25000);
    expect(current()).toBe(5003);
});

it('П11: «Давно не слушал» продолжает с первого несыгранного за сутки, всё сыграно: круг заново', async () => {
    const other = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 6001 + i, kind: 'track', user_id: 650 + i, duration: 200000, title: 'Other ' + i }));
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i }));
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf([...finds, ...other])(query) : undefined));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [
        { kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] },
        { kind: 'forgotten', title: '', sub: '', ids: other.map((track) => track.id), seeds: [], keys: [], art: [] },
    ] };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const play = async (card: number): Promise<number[]> => {
        document.querySelector<HTMLButtonElement>('#sc-wave [data-act="shelf-play"][data-card="' + card + '"]')!.click();
        await vi.advanceTimersByTimeAsync(2000);
        return queuedIds(site);
    };
    // Слушает два трека по нескольку секунд, сайт сам переходит к следующему
    const listen = async (): Promise<void> => {
        for (let i = 1; i <= 3; i++) {
            position = i * 1000;
            await vi.advanceTimersByTimeAsync(1000);
        }
        position = 0;
        site.setItems(site.player.getQueue().slice() as FakeItem[], site.player.getQueueState().currentIndex + 1);
        await vi.advanceTimersByTimeAsync(5000);
    };
    expect((await play(1))[0]).toBe(6001);
    await listen();
    await listen();
    await play(0);
    expect((await play(1)).slice(0, 3)).toEqual([6003, 6004, 6005]);
    expect(JSON.parse(localStorage.getItem('scDesktopWaveForgottenPlayed') ?? '{}')).toMatchObject({ day: localDay(Date.now()), ids: [6001, 6002] });
    // Всё сыграно: круг заново с начала карточки
    localStorage.setItem('scDesktopWaveForgottenPlayed', JSON.stringify({ day: localDay(Date.now()), ids: other.map((track) => track.id) }));
    await play(0);
    expect((await play(1)).slice(0, 2)).toEqual([6001, 6002]);
    // Вчерашнее не действует
    localStorage.setItem('scDesktopWaveForgottenPlayed', JSON.stringify({ day: '2000-01-01', ids: [6001] }));
    await play(0);
    expect((await play(1))[0]).toBe(6001);
});

it('«Назад» после перехода по ссылке: раскрытая подборка на месте, список на прежней прокрутке', async () => {
    const finds = Array.from({ length: 12 }, (_, i): WaveTrack => ({ id: 5001 + i, kind: 'track', user_id: 600 + i, duration: 200000, title: 'Find ' + i }));
    fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(finds)(query) : undefined));
    const snapshot = { day: localDay(Date.now()), v: 6, cards: [{ kind: 'daily', title: '', sub: '', ids: finds.map((track) => track.id), seeds: [1], keys: [], art: [] }] };
    Object.assign(window, { soundcloudAPI: { waveShelf: { load: vi.fn(async () => ({ snapshot, recent: [] })), save: vi.fn(async () => true) } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const list = section.querySelector<HTMLElement>('.scw-mix-rows')!;
    list.scrollTop = 120;
    list.dispatchEvent(new Event('scroll'));
    // Сайт уводит главную со страницы; отсоединённый список прокрутку не помнит
    const parent = section.parentElement!;
    const next = section.nextElementSibling;
    section.remove();
    list.scrollTop = 0;
    await vi.advanceTimersByTimeAsync(100);
    parent.insertBefore(document.createElement('div'), next);
    await vi.advanceTimersByTimeAsync(100);
    const back = document.getElementById('sc-wave')!;
    expect(back.isConnected).toBe(true);
    expect(back.querySelector('.scw-mix')).not.toBeNull();
    expect(back.querySelector<HTMLElement>('.scw-mix-rows')?.scrollTop).toBe(120);
});

it('снимок дня старого формата пересобирается из лайков: находки, давно не слушал, два вкуса, и сохраняется', async () => {
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i,
        ...(i < 15 ? { user_id: 500 + (i % 5), genre: 'Techno', tag_list: 'industrial' } : { user_id: 510 + (i % 5), genre: 'Lo-Fi', tag_list: 'chill' }),
        user: { id: i < 15 ? 500 + (i % 5) : 510 + (i % 5), username: (i < 15 ? 'Tech' : 'Lo') + (i % 5) },
    }));
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const stale = { day: localDay(Date.now()), v: 1, cards: [{ kind: 'group', title: 'Old', sub: '', ids: [51], seeds: [], keys: ['old'], art: [] }] };
    const shelf = { load: vi.fn(async () => ({ snapshot: stale, recent: [2001] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(shelf.save).toHaveBeenCalledOnce();
    const [userId, saved] = shelf.save.mock.calls[0] as unknown as [number, { day: string; v: number; cards: Array<{ kind: string; title: string; ids: number[] }> }];
    expect(userId).toBe(77);
    expect(saved.day).toBe(localDay(Date.now()));
    expect(saved.v).toBe(6);
    expect(saved.cards.map((card) => card.kind)).toEqual(['daily', 'forgotten', 'group', 'group']);
    expect(saved.cards[0].ids).toHaveLength(30);
    expect(saved.cards[0].ids.every((id) => id > 2000000)).toBe(true);
    expect(saved.cards[1].ids).not.toContain(2001);
    expect(saved.cards.slice(2).map((card) => card.title).sort()).toEqual(['Lo-Fi and Chill', 'Techno and Industrial']);
    expect(document.querySelectorAll('#sc-wave .scw-card[data-card]')).toHaveLength(4);
});

it('«Давно не слушал» не берёт лайки последних 30 дней, даже если в клиенте они не играли и во вкусе весят больше всех', async () => {
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 10), user: { id: 500 + (i % 10), username: 'Tech' + (i % 10) }, genre: 'Techno', tag_list: '',
    }));
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const fresh = [2001, 2002, 2003];
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [], fresh })), save: vi.fn(async () => true) };
    const waveTaste = { load: vi.fn(async () => ({ artists: [[500, 1]], tags: [], tracks: fresh.map((id) => [id, 2]) })) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf, waveTaste } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; ids: number[] }> }];
    const forgotten = saved.cards.find((card) => card.kind === 'forgotten')?.ids ?? [];
    expect(forgotten).toHaveLength(27);
    expect(forgotten.some((id) => fresh.includes(id))).toBe(false);
});

it('Ф5: плейлист момента: карточка по отрезку суток из лайков без игравшего за сутки, по три на артиста, хранится до смены отрезка, играет по порядку', async () => {
    const liked = Array.from({ length: 40 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 10), user: { id: 500 + (i % 10), username: 'Tech' + (i % 10) }, genre: 'Techno', tag_list: '',
    }));
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [], today: [2001, 2002] })), save: vi.fn(async () => true) };
    const waveTaste = { load: vi.fn(async () => ({ artists: [[500, 1]], tags: [], tracks: [] })) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf, waveTaste } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(200);
    const card = document.querySelector<HTMLElement>('#sc-wave .scw-card[data-card="-20"]');
    const date = new Date();
    const day = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][date.getDay()];
    const title = ['Night before ' + day, day + ' morning', day + ' afternoon', day + ' evening'][Math.floor(date.getHours() / 6)];
    expect(card?.querySelector('.scw-t1')?.textContent).toBe(title);
    expect(card?.querySelector('.scw-t2')?.textContent).toBe('Techno');
    const saved = JSON.parse(localStorage.getItem('scDesktopWaveMoment') ?? 'null') as { user: number; card: { ids: number[] } };
    expect(saved.user).toBe(77);
    // Игравшее за сутки не берётся, у артиста не больше трёх треков: десять артистов дают тридцать
    expect(saved.card.ids).toHaveLength(30);
    expect(saved.card.ids).not.toContain(2001);
    expect(saved.card.ids).not.toContain(2002);
    card!.querySelector<HTMLButtonElement>('[data-act="shelf-play"]')!.click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(queuedIds(site).slice(0, 10)).toEqual(saved.card.ids.slice(0, 10));
    expect(document.querySelector('#sc-wave .scw-why')?.textContent).toBe('Your taste: ' + title);
});

it('П11: «Давно не слушал» по счётчикам из main: пропускаемый лайк уходит, любимое без лайка приходит', async () => {
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 10), user: { id: 500 + (i % 10), username: 'Tech' + (i % 10) }, genre: 'Techno', tag_list: '',
    }));
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const entry = (id: number, done: number, early: number, loops: number) => ({ id, artist: 900, title: 'Loved ' + id, artistName: 'Fav', genre: 'Techno', tags: '', path: '/fav/' + id, artwork: '', dur: 200000, done, early, loops });
    const love = [entry(2005, 0, 3, 0), entry(9001, 6, 0, 2), entry(9002, 2, 0, 0)];
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [], love })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; ids: number[] }> }];
    const forgotten = saved.cards.find((card) => card.kind === 'forgotten')?.ids ?? [];
    expect(forgotten).toContain(9001);
    expect(forgotten).not.toContain(9002);
    expect(forgotten).not.toContain(2005);
    expect(forgotten).toHaveLength(30);
});

it('П13: «Лайкнули твои артисты» из подборок «<артист>\'s Picks»: по кругу без своего, подпись по артистам, играет по порядку', async () => {
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 10), user: { id: 500 + (i % 10), username: 'Tech' + (i % 10) }, genre: 'Techno', tag_list: '',
    }));
    const picks = [...Array.from({ length: 10 }, (_, i) => 8801 + i), ...Array.from({ length: 6 }, (_, i) => 8821 + i)].map((id): WaveTrack => ({
        id, kind: 'track', title: 'Pick ' + id, duration: 200000, user_id: id, user: { id, username: 'U' + id },
    }));
    const mix = (owner: number, title: string, ids: number[]) => ({
        urn: 'soundcloud:selections:liked-by-' + owner,
        items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:liked-by:' + owner, title, tracks: ids.map((id) => ({ id, kind: 'track' })) }] },
    });
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'mixedSelections') return { collection: [
            // Свой лайк 2001 в подборке не повторяется
            mix(525, "Liked By kat's Picks", [2001, ...picks.slice(0, 10).map((track) => track.id)]),
            mix(526, "hardx's Picks", picks.slice(10).map((track) => track.id)),
        ] };
        if (name === 'trackBatch') return batchOf([...liked, ...picks])(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; sub: string; ids: number[]; by: string[] }> }];
    expect(saved.cards.map((card) => card.kind).slice(0, 3)).toEqual(['daily', 'liked', 'forgotten']);
    const card = saved.cards[1];
    // По кругу: трек от одного артиста, трек от другого
    expect(card.ids.slice(0, 4)).toEqual([8821, 8801, 8822, 8802]);
    expect(card.ids).toHaveLength(16);
    expect(card.ids).not.toContain(2001);
    expect(card.by.slice(0, 2)).toEqual(['hardx', 'kat']);
    expect(card.sub).toBe('kat, hardx');
    const section = document.getElementById('sc-wave')!;
    const node = section.querySelector('.scw-card[data-card="1"]')!;
    expect(node.querySelector('.scw-t1')?.textContent).toBe('Liked by your artists');
    expect(node.querySelector('.scw-t2')?.textContent).toBe('kat, hardx');
    expect(node.querySelector('.scw-art')?.classList.contains('scw-tone-personal')).toBe(true);

    section.querySelector<HTMLButtonElement>('[data-act="shelf-play"][data-card="1"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id)).toEqual(card.ids.slice(0, 10));
    expect(section.querySelector('.scw-hint')?.textContent).toBe('What the artists you listen to like');
    expect(section.querySelector('.scw-why')?.textContent).toBe('Liked by hardx');
    expect(section.querySelector('.scw-tile[data-track="8801"] .scw-t3')?.textContent).toBe('Liked by kat');
});

it('П14: соседи по вкусу находятся фоном по нишевым лайкам, их свежие лайки встают в находки каждым третьим', async () => {
    // Четыре нишевых лайка (5 тыс. прослушиваний), остальные популярные: лайкнувших спрашивают только у нишевых
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 10), user: { id: 500 + (i % 10), username: 'Tech' + (i % 10) },
        genre: 'Techno', tag_list: '', playback_count: i < 4 ? 5000 : 500000,
    }));
    const theirs = [7001, 7002, 7003, 7004].map((id): WaveTrack => ({ id, kind: 'track', duration: 200000, title: 'Theirs ' + id, user_id: id - 6000, user: { id: id - 6000, username: 'N' + id } }));
    const likers: Record<number, number[]> = { 2001: [901, 902, 77], 2002: [901, 902, 903], 2003: [901, 902], 2004: [901] };
    const ago = (days: number): string => new Date(Date.now() - days * 86400000).toISOString();
    const likes: Record<number, Array<[number, number]>> = { 901: [[7001, 1], [7002, 2], [7003, 90]], 902: [[7001, 1], [7004, 5], [2005, 1]] };
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf([...liked, ...theirs])(query);
        if (name === 'trackCategory' && path.category === 'likers') return { collection: (likers[Number(path.id)] ?? []).map((id) => ({ id, kind: 'user' })) };
        if (name === 'userTrackLikes' && likes[Number(path.id)]) return { collection: likes[Number(path.id)].map(([id, days]) => ({ created_at: ago(days), kind: 'like', track: { id } })) };
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    // Первая сборка без соседей: обход только начался
    const [, first] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; ids: number[]; neighbors?: number[] }> }];
    expect(first.cards[0].neighbors).toEqual([]);
    await vi.advanceTimersByTimeAsync(60000);
    const asked = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'trackCategory').map(([, path]) => (path as { id: number }).id).sort();
    expect(asked).toEqual([2001, 2002, 2003, 2004]);
    // Сосед лайкнул от трёх нишевых: 901 и 902, но не 903 и не сам пользователь
    expect(site.api.callEndpoint.mock.calls.filter(([name]) => name === 'userTrackLikes').map(([, path]) => (path as { id: number }).id)).toEqual(expect.arrayContaining([901, 902]));
    expect(site.api.callEndpoint.mock.calls.some(([name, path]) => name === 'userTrackLikes' && [903, 77].includes((path as { id: number }).id))).toBe(false);
    expect(JSON.parse(localStorage.getItem('scDesktopWaveNeighbors') ?? '{}')).toMatchObject({ user: 77, finds: [{ id: 7001, count: 2 }, { id: 7002, count: 1 }, { id: 7004, count: 1 }, { id: 2005, count: 1 }] });
    // Первый готовый обход пересобрал полку: лайк двух соседей третьим, лайк старше 60 дней и свой лайк не идут
    expect(shelf.save).toHaveBeenCalledTimes(2);
    const [, saved] = shelf.save.mock.calls[1] as unknown as [number, { cards: Array<{ kind: string; ids: number[]; neighbors?: number[] }> }];
    const daily = saved.cards[0];
    expect(daily.kind).toBe('daily');
    expect(daily.ids).toHaveLength(30);
    expect([daily.ids[2], daily.ids[5], daily.ids[8]]).toEqual([7001, 7002, 7004]);
    expect(daily.neighbors?.slice().sort()).toEqual([7001, 7002, 7004]);
    expect(daily.ids).not.toContain(7003);
    expect(daily.ids).not.toContain(2005);

    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-play"][data-card="0"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(section.querySelector('.scw-tile[data-track="7001"] .scw-t3')?.textContent).toBe('Liked by listeners with your taste');
    expect(section.querySelector('.scw-why')?.textContent).toBe('Scout: not played by you yet');
});

it('полка без модели вкуса (main не ответил) не хранится до полуночи и через 10 минут собирается заново', async () => {
    const liked = Array.from({ length: 30 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 5), user: { id: 500 + (i % 5), username: 'Tech' + (i % 5) }, genre: 'Techno', tag_list: 'industrial',
    }));
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [] })), save: vi.fn(async () => true) };
    const profile = { artists: [[500, 1]], tags: [], tracks: [] };
    const waveTaste = { load: vi.fn(async (): Promise<unknown> => null) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf, waveTaste } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelectorAll('#sc-wave .scw-card[data-card]').length).toBeGreaterThan(0);
    expect(shelf.save).not.toHaveBeenCalled();
    waveTaste.load.mockImplementation(async () => profile);
    await vi.advanceTimersByTimeAsync(10 * 60000);
    // Страница сайта меняется постоянно: следующая перестройка DOM зовёт сборку снова
    document.body.append(document.createElement('div'));
    await vi.advanceTimersByTimeAsync(500);
    expect(shelf.save).toHaveBeenCalledOnce();
});

it('треки плейлистов идут в жанры полки своей долей напрямую, а не через тысячу весов вкуса', async () => {
    const liked = Array.from({ length: 16 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 8), user: { id: 500 + (i % 8), username: 'Tech' + (i % 8) }, genre: 'Techno', tag_list: '',
    }));
    const playlists = Array.from({ length: 10 }, (_, i) => ({ id: 3001 + i, artist: 700 + i, title: 'Jazz ' + i, artistName: 'Cat' + i, genre: 'Jazz', tags: '', path: '', artwork: '', dur: 200000, share: 0.3 }));
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [], playlists })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; title: string; ids: number[] }> }];
    expect(saved.cards.find((card) => card.kind === 'group' && card.title === 'Jazz')?.ids).toHaveLength(10);
});

it('свежее с каналов (28.10.2026): премьеры канала подмешиваются в жанровую карточку своего жанра, чужой жанр мимо', async () => {
    const liked = Array.from({ length: 16 }, (_, i): WaveTrack => ({
        id: 2001 + i, kind: 'track', duration: 200000, title: 'Like ' + i, user_id: 500 + (i % 8), user: { id: 500 + (i % 8), username: 'Tech' + (i % 8) }, genre: 'Techno', tag_list: '',
    }));
    const fresh: WaveTrack[] = [
        { id: 4001, kind: 'track', duration: 300000, title: 'A - Premiere', user_id: 800, user: { id: 800, username: 'Oslated' }, genre: 'Techno', tag_list: '' },
        { id: 4002, kind: 'track', duration: 300000, title: 'B - Premiere', user_id: 800, user: { id: 800, username: 'Oslated' }, genre: 'Techno', tag_list: '' },
        { id: 4003, kind: 'track', duration: 300000, title: 'C - Ballad', user_id: 801, user: { id: 801, username: 'Crooner' }, genre: 'Jazz', tag_list: '' },
    ];
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf([...liked, ...fresh])(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [] })), save: vi.fn(async () => true) };
    const radar = {
        view: vi.fn(async () => ({ edition: null, editions: [] })), found: vi.fn(async () => []), rebuild: vi.fn(async () => null),
        state: vi.fn(async () => null), channels: vi.fn(async () => [{ id: 4001, base: 0.6 }, { id: 4002, base: 0.5 }, { id: 4003, base: 0.4 }, { id: 'x' }]),
    };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf, radar } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(radar.channels).toHaveBeenCalledWith(77);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; title: string; ids: number[] }> }];
    const techno = saved.cards.find((card) => card.kind === 'group' && card.title.startsWith('Techno'))!;
    expect(techno.ids).toEqual(expect.arrayContaining([4001, 4002]));
    expect(saved.cards.flatMap((card) => card.ids)).not.toContain(4003);
});

it('жанр полки: не больше 5 треков одного артиста, в подписи артисты, характерные именно для этого жанра', async () => {
    const make = (id: number, artist: number, name: string, genre: string, tags: string): WaveTrack => ({ id, kind: 'track', duration: 200000, title: 'Like ' + id, user_id: artist, user: { id: artist, username: name }, genre, tag_list: tags });
    const liked = [
        ...Array.from({ length: 15 }, (_, i) => make(2001 + i, 500 + (i % 5), 'Tech' + (i % 5), 'Techno', 'industrial')),
        ...Array.from({ length: 15 }, (_, i) => make(2101 + i, 510 + (i % 5), 'Lo' + (i % 5), 'Lo-Fi', 'chill')),
        // Любимый артист: 8 треков техно и 20 лоу-фая
        ...Array.from({ length: 8 }, (_, i) => make(2201 + i, 900, 'Star', 'Techno', 'industrial')),
        ...Array.from({ length: 20 }, (_, i) => make(2301 + i, 900, 'Star', 'Lo-Fi', 'chill')),
    ];
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return { collection: liked.map((track) => track.id) };
        if (name === 'trackBatch') return batchOf(liked)(query);
        return undefined;
    });
    const shelf = { load: vi.fn(async () => ({ snapshot: null, recent: [] })), save: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveShelf: shelf } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const [, saved] = shelf.save.mock.calls[0] as unknown as [number, { cards: Array<{ kind: string; title: string; sub: string; ids: number[] }> }];
    const card = (title: string) => saved.cards.find((entry) => entry.kind === 'group' && entry.title.startsWith(title))!;
    const stars = (ids: number[]): number => ids.filter((id) => id > 2200).length;
    expect(stars(card('Techno').ids)).toBe(5);
    expect(stars(card('Lo-Fi').ids)).toBe(5);
    expect(card('Techno').sub.split(', ')).not.toContain('Star');
    expect(card('Lo-Fi').sub.split(', ')[0]).toBe('Star');
});

it('набор через меню: трек в подборку, кнопка в шапке включает волну по набору и очищает его', async () => {
    const site = fakeSite(relatedTracks, siteExtra);
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('pick');
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Picks: 1 track');
    expect(document.querySelector('#sc-wave [data-act="pick-start"]')?.textContent).toBe('1 track');
    // В7: перезагрузка страницы, набор на месте
    window.dispatchEvent(new Event('pagehide'));
    document.getElementById('sc-wave')?.remove();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelector('[data-act="pick-start"]')?.textContent).toBe('1 track');
    rightClick(row.querySelector('.soundTitle__title')!);
    expect(menuActs()).toContain('unpick');
    document.querySelector<HTMLElement>('.scw-menu')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    section.querySelector<HTMLElement>('[data-act="pick-start"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.length).toBeGreaterThan(1);
    expect(queued.some((item) => item.sound.id === 555)).toBe(false);
    expect(queued.some((item) => Math.floor(item.sound.id / 1000) === 555)).toBe(true);
    expect(section.querySelector('.scw-hint')?.textContent).toBe('Wave from picks: Song');
    expect(section.querySelector('[data-act="pick-start"]')).toBeNull();
    expect(sessionStorage.getItem('scDesktopWavePicks')).toBeNull();
});

it('подключает плеер, появившийся после первых двадцати попыток', async () => {
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(21000);
    expect(document.querySelector('#sc-wave')?.textContent).toContain('is not ready yet');
    const site = fakeSite(relatedTracks);
    window.dispatchEvent(new Event('online'));
    document.body.append(document.createElement('div'));
    await vi.advanceTimersByTimeAsync(10000);
    expect(site.api.callEndpoint).toHaveBeenCalled();
    expect(document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')?.disabled).toBe(false);
    expect(document.querySelector('#sc-wave [data-act="retry"]')).toBeNull();
});

it('повторяет загрузку профиля после временной ошибки сети', async () => {
    let offline = true;
    const site = fakeSite(relatedTracks, (name) => {
        if (offline && ['playHistoryTracks', 'soundLikesIds'].includes(name)) throw new Error('Temporary network failure');
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const initialCalls = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'playHistoryTracks').length;
    expect(initialCalls).toBe(1);
    offline = false;
    window.dispatchEvent(new Event('online'));
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="shake"]')!.click();
    await vi.advanceTimersByTimeAsync(10000);
    expect(site.api.callEndpoint.mock.calls.filter(([name]) => name === 'playHistoryTracks')).toHaveLength(initialCalls + 1);
    expect(site.api.callEndpoint.mock.calls.some(([name]) => name === 'relatedSounds')).toBe(true);
    expect(document.querySelectorAll('#sc-wave .scw-tile[data-track]')).toHaveLength(5);
});

it('ответы старого режима не отбирают треки у нового', async () => {
    const pending: Array<() => void> = [];
    fakeSite(relatedTracks, (name, path) => {
        if (name === 'relatedSounds') return new Promise((resolve) => {
            pending.push(() => resolve({ collection: relatedTracks(Number(path.track_id)) }));
        });
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toHaveLength(3);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-mode="fresh"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(pending).toHaveLength(6);
    for (const complete of pending.slice(0, 3)) complete();
    await vi.advanceTimersByTimeAsync(100);
    for (const complete of pending.slice(3, 6)) complete();
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelectorAll('#sc-wave .scw-tile[data-track]')).toHaveLength(5);
    expect(document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')?.disabled).toBe(false);
});

it('из истории играет последний выбранный трек независимо от порядка ответов', async () => {
    const pending = new Map<string, (track: WaveTrack) => void>();
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'resolve') return new Promise((resolve) => { pending.set(String(query.url), resolve); });
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const open = (window as unknown as { __scOpenTrack(path: string, go: boolean): Promise<string> }).__scOpenTrack;
    const first = open('/artist/first', false);
    const second = open('/artist/second', false);
    pending.get('https://soundcloud.com/artist/second')!({ id: 92, kind: 'track', title: 'Second' });
    await second;
    expect(site.player.getCurrentSound()?.id).toBe(92);
    pending.get('https://soundcloud.com/artist/first')!({ id: 91, kind: 'track', title: 'First' });
    await first;
    expect(site.player.getCurrentSound()?.id).toBe(92);
});

it('ошибка включения из истории возвращает failed', async () => {
    const site = fakeSite(relatedTracks, (name) => {
        if (name === 'resolve') throw new Error('HTTP 503');
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const open = (window as unknown as { __scOpenTrack(path: string, go: boolean): Promise<string> }).__scOpenTrack;
    expect(await open('/artist/unavailable', false)).toBe('failed');
    expect(site.player.playCurrent).not.toHaveBeenCalled();
    expect(site.player.getCurrentSound()).toBeNull();
});

it('распознанная ссылка помнится 10 минут, потом спрашивается снова', async () => {
    const site = fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'resolve') return { id: query.url === 'https://soundcloud.com/artist/first' ? 91 : 92, kind: 'track', title: 'Track' };
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const open = (window as unknown as { __scOpenTrack(path: string, go: boolean): Promise<string> }).__scOpenTrack;
    const asked = (): number => site.api.callEndpoint.mock.calls.filter(([name, , query]) => name === 'resolve' && (query as { url?: string }).url === 'https://soundcloud.com/artist/first').length;
    // Между открытиями первой ссылки играет вторая, иначе «уже играет» обходит распознавание
    await open('/artist/first', false);
    await open('/artist/second', false);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await open('/artist/first', false);
    expect(asked()).toBe(1);
    await open('/artist/second', false);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await open('/artist/first', false);
    expect(asked()).toBe(2);
});

function savedLibrary(snapshot: PlaybackSnapshot | null = null) {
    const library = {
        loadSession: vi.fn(async () => snapshot), saveSession: vi.fn(async () => true),
        loadCatalog: vi.fn(async () => null), saveCatalog: vi.fn(async () => true),
        listMixes: vi.fn(async () => []), saveMix: vi.fn(), removeMix: vi.fn(async () => true),
    };
    Object.assign(window, { soundcloudAPI: { library } });
    return library;
}
it('восстанавливает источник волны, очередь, позицию и паузу', async () => {
    const tracks = relatedTracks(31).slice(0, 3);
    const saved: PlaybackSnapshot = { version: 1, at: Date.now(), items: tracks.map((track) => ({ track, wave: true, explicit: false })),
        index: 1, position: 43000, paused: true, active: true, mode: 'fresh', genre: null, seed: null, fallback: true };
    const site = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? tracks : undefined);
    const library = savedLibrary(saved);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getCurrentSound()?.id).toBe(tracks[1].id);
    expect(site.player.replaceQueue).toHaveBeenCalledWith(expect.any(Array), 1, { pause: true });
    expect(position).toBe(43000); expect(site.player.isPlaying()).toBe(false);
    expect(document.querySelector('#sc-wave')?.textContent).toContain(tracks[1].title);
    expect(site.states.fallbackEnabled).toBe(false);
    await (window as WaveWindow).__scSaveSession?.();
    expect(library.saveSession).toHaveBeenLastCalledWith(77, expect.objectContaining({ paused: true, active: true, mode: 'fresh', position: 43000 }));
});
// Случай владельца 26.09.2026: закрыл клиент во время громкой музыки, открыл через 5 минут, и она сразу заиграла
it('сессия, закрытая во время игры, после запуска клиента встаёт на паузу; после подъёма упавшей страницы играет дальше', async () => {
    const tracks = relatedTracks(31).slice(0, 3);
    const saved: PlaybackSnapshot = { version: 1, at: Date.now(), items: tracks.map((track) => ({ track, wave: true, explicit: false })),
        index: 1, position: 43000, paused: false, active: true, mode: 'fresh', genre: null, seed: null, fallback: true };
    const started = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? tracks : undefined);
    savedLibrary(saved);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    expect(started.player.getCurrentSound()?.id).toBe(tracks[1].id);
    expect(position).toBe(43000);
    expect(started.player.isPlaying()).toBe(false);
    expect(started.player.playCurrent).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('pagehide'));

    // Музыка в этом запуске уже звучала, страница упала и поднялась: продолжает играть
    const reloaded = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? tracks : undefined);
    savedLibrary(saved);
    window.eval(waveScript(true));
    await vi.advanceTimersByTimeAsync(100);
    expect(reloaded.player.getCurrentSound()?.id).toBe(tracks[1].id);
    expect(reloaded.player.isPlaying()).toBe(true);
});
it('сессия пишется по изменению: на паузе ни одной записи, при игре место раз в 30 секунд, смена трека сразу', async () => {
    const tracks = relatedTracks(31).slice(0, 3);
    const saved: PlaybackSnapshot = { version: 1, at: Date.now(), items: tracks.map((track) => ({ track, wave: true, explicit: false })),
        index: 0, position: 1000, paused: true, active: true, mode: 'similar', genre: null, seed: null, fallback: true };
    const site = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? tracks : undefined);
    const library = savedLibrary(saved);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    library.saveSession.mockClear();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(library.saveSession).not.toHaveBeenCalled();

    site.player.playCurrent();
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.saveSession).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 1000);
    expect(library.saveSession).toHaveBeenCalledTimes(3);

    site.player.setCurrentItem(site.player.getQueue().slice()[1]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.saveSession).toHaveBeenCalledTimes(4);
    expect(library.saveSession).toHaveBeenLastCalledWith(77, expect.objectContaining({ index: 1, paused: false }));
    // Состав очереди тот же: уходит только место, без треков. Первая запись полная, страховочная: с прошлой полной прошло 10 минут паузы
    expect((library.saveSession.mock.calls as unknown as [number, { progress?: boolean }][]).map(([, payload]) => payload.progress === true)).toEqual([false, true, true, true]);

    // Другой состав очереди снова пишет снимок целиком
    site.player.getQueue().reset(site.player.getQueue().slice().slice(0, 2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.saveSession).toHaveBeenLastCalledWith(77, expect.objectContaining({ items: expect.any(Array) }));
});
it('добавляет трек следующим и в конец без остановки текущего', async () => {
    const site = fakeSite(relatedTracks, siteExtra);
    window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click(); await vi.advanceTimersByTimeAsync(100);
    const current = site.player.getCurrentSound()?.id;
    const row = listRow(); rightClick(row.querySelector('.soundTitle__title')!); choose('queue-next');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getQueue().slice()[1].sound.id).toBe(song.id);
    expect(site.player.getCurrentSound()?.id).toBe(current); expect(site.player.isPlaying()).toBe(true);
    rightClick(row.querySelector('.soundTitle__title')!); choose('queue-last'); await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getQueue().slice(-1)[0]?.sound.id).toBe(song.id);
});
it('В2.2: после перезапуска клиента ранний пропуск пересобирает и восстановленную очередь', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const song = (id: number, user: number): WaveTrack => ({ id, kind: 'track', user_id: user, duration: 200000, title: 'Saved ' + id });
    const tracks = [song(1, 900), song(2, 901), song(3, 900), song(4, 902), song(5, 903)];
    const saved: PlaybackSnapshot = {
        version: 1, at: Date.now(),
        items: tracks.map((track, i) => ({ track, wave: true, explicit: false, reason: i === 0 ? { kind: 'tasteTag', genre: 'phonk' } : { kind: 'similar', seed: 'Seed' } })),
        index: 0, position: 1000, paused: true, active: true, mode: 'similar', genre: null, seed: null, fallback: true,
    };
    const site = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? tracks : undefined);
    const library = savedLibrary(saved);
    const add = vi.fn();
    Object.assign(window, { soundcloudAPI: { library, waveSignals: { add } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    site.player.playCurrent();
    await vi.advanceTimersByTimeAsync(1000);
    const next = nextButton();
    await skipNow(site, next);
    // Без пересборки впереди стоял бы трек 3 того же аккаунта, что пропущенный трек 1
    const ahead = site.player.getQueue().slice(site.player.getQueueState().currentIndex + 1).map((item) => item.sound.id);
    expect(ahead.length).toBeGreaterThan(0);
    expect(ahead[0]).not.toBe(3);
    // Исходная причина трека из сессии неизвестна: причина по вкусу в разрез по исходной не идёт
    await vi.advanceTimersByTimeAsync(6000);
    const skippedSignal = (add.mock.calls.flatMap(([, list]) => list) as PlaySignal[]).find((signal) => signal.id === 1);
    expect(skippedSignal).toEqual(expect.objectContaining({ end: 'skip', endedBy: 'user', why: 'tasteTag' }));
    expect(skippedSignal).not.toHaveProperty('origin');
    next.remove();
});

it('повторяет восстановление сессии после ошибки API без перезаписи сохранённой очереди', async () => {
    const tracks = relatedTracks(31).slice(0, 3);
    const saved: PlaybackSnapshot = { version: 1, at: Date.now(), items: tracks.map((track) => ({ track, wave: true, explicit: false })),
        index: 1, position: 43000, paused: true, active: true, mode: 'similar', genre: null, seed: null, fallback: true };
    let requests = 0;
    const site = fakeSite(relatedTracks, (name) => {
        if (name === 'trackBatch') { if (++requests === 1) throw new Error('HTTP 503'); return tracks; }
        return undefined;
    });
    const library = savedLibrary(saved); window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
    expect(library.saveSession).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6000);
    expect(site.player.getCurrentSound()?.id).toBe(tracks[1].id);
    expect(position).toBe(43000); expect(site.player.isPlaying()).toBe(false);
});
it('позднее возвращение сайтом того же трека не отменяет восстановление волны', async () => {
    const tracks = relatedTracks(31).slice(0, 3);
    const saved: PlaybackSnapshot = { version: 1, at: Date.now(), items: tracks.map((track) => ({ track, wave: true, explicit: false })),
        index: 1, position: 43000, paused: true, active: true, mode: 'similar', genre: null, seed: null, fallback: true };
    let complete: ((tracks: WaveTrack[]) => void) | undefined;
    const site = fakeSite(relatedTracks, (name) => name === 'trackBatch' ? new Promise<WaveTrack[]>((resolve) => { complete = resolve; }) : undefined);
    savedLibrary(saved); window.eval(waveScript()); await vi.advanceTimersByTimeAsync(100);
    site.setItems([{ sound: { id: tracks[1].id } }], 0);
    expect(complete).toBeDefined(); complete!(tracks);
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getQueue().length).toBe(3); expect(position).toBe(43000);
    expect(document.querySelector('#sc-wave')?.textContent).toContain(tracks[1].title);
});
it('не прерывает первую подборку ожиданием следующих страниц лайков, затем охватывает их', async () => {
    const likes = Array.from({ length: 250 }, (_, i) => ({ id: 20000 + i, title: 'Like ' + i, user_id: 30000 + i, duration: 200000 }));
    let continuePage: ((body: unknown) => void) | undefined;
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') return query.cursor ? new Promise((resolve) => { continuePage = resolve; }) : { collection: likes.slice(0, 200).map((t) => t.id), next_href: 'https://api-v2.soundcloud.com/me/likes/ids?cursor=next' };
        if (name === 'trackBatch') return likes.filter((track) => String(query.ids).split(',').includes(String(track.id)));
        return undefined;
    });
    const library = savedLibrary(); window.eval(waveScript()); await vi.advanceTimersByTimeAsync(1000);
    expect(document.querySelectorAll('#sc-wave .scw-tile[data-track]')).toHaveLength(5);
    expect(continuePage).toBeDefined(); continuePage!({ collection: likes.slice(200).map((t) => t.id) });
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.saveCatalog).toHaveBeenCalledWith(77, expect.arrayContaining([expect.objectContaining({ id: 20249 })]));
    // Повторная догрузка (возврат сети) с теми же лайками: каталог не читается с диска и не переписывается
    expect(library.loadCatalog).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(1000);
    expect(library.loadCatalog).toHaveBeenCalledTimes(1);
    expect(library.saveCatalog).toHaveBeenCalledTimes(1);
});

it('зёрна обычной волны от разных артистов: любимый артист в истории не даёт два-три зерна из трёх', async () => {
    const history = [
        ...Array.from({ length: 10 }, (_, i): WaveTrack => ({ id: 40001 + i, kind: 'track', title: 'Fav ' + i, user_id: 900, duration: 200000 })),
        { id: 40101, kind: 'track', title: 'A', user_id: 901, duration: 200000 }, { id: 40102, kind: 'track', title: 'B', user_id: 902, duration: 200000 },
    ];
    const site = fakeSite(relatedTracks, (name) => (name === 'playHistoryTracks' ? { collection: history.map((track) => ({ track })) } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const seeds = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').slice(0, 3).map(([, path]) => Number((path as { track_id?: unknown }).track_id));
    const artists = seeds.map((id) => history.find((track) => track.id === id)?.user_id);
    expect(seeds).toHaveLength(3);
    expect(new Set(artists).size).toBe(3);
});

it('П2: обычная волна начинает с дослушанного за час и похожего артиста его автора, первым ставит уверенное', async () => {
    // Пять плиток идут по вкусу со случайностью: при равной оценке порядок как нашлось
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const now = Date.now();
    const recent = vi.fn(async () => [{ id: 4242, at: now - 60000, artist: 4200, title: 'Fresh', artistName: 'Fresh Art', genre: '', tags: '', path: '/fresh-art/fresh', dur: 200000 }]);
    const site = fakeSite(relatedTracks, (name, path) => {
        if (name === 'userRelatedArtists' && path.id === 4200) return { collection: [{ id: 4300, username: 'Neighbor', track_count: 5 }, { id: 4400, username: 'Empty', track_count: 0 }] };
        if (name === 'userToptracks' && path.id === 4300) return { collection: [{ id: 4301, kind: 'track', title: 'Top', duration: 200000, user_id: 4300, user: { id: 4300, username: 'Neighbor' } }] };
        return undefined;
    });
    Object.assign(window, { soundcloudAPI: { waveLibrary: { ...libraryBridge(), recent } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    expect(recent).toHaveBeenCalledWith(77);
    const seeds = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'relatedSounds').map(([, path]) => (path as { track_id: number }).track_id);
    expect(seeds.slice(0, 2)).toEqual([4242, 4301]);
    // Сам дослушанный трек не повторяется, первым идёт трек похожего артиста с причиной
    const tiles = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-track]')].map((tile) => Number(tile.dataset.track));
    expect(tiles).not.toContain(4242);
    expect(tiles[0]).toBe(4301);
    expect(document.querySelector('#sc-wave .scw-tile[data-track="4301"] .scw-t3')?.textContent).toBe('Sounds like Fresh Art');
    expect(tiles.some((id) => Math.floor(id / 1000) === 4242)).toBe(true);
});

it('П2 (28.10.2026): трек с пометкой версии на первые места как уверенный не ставится, даже от похожего артиста', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const now = Date.now();
    const recent = vi.fn(async () => [{ id: 4242, at: now - 60000, artist: 4200, title: 'Fresh', artistName: 'Fresh Art', genre: '', tags: '', path: '/fresh-art/fresh', dur: 200000 }]);
    fakeSite(relatedTracks, (name, path) => {
        if (name === 'userRelatedArtists' && path.id === 4200) return { collection: [{ id: 4300, username: 'Neighbor', track_count: 5 }] };
        if (name === 'userToptracks' && path.id === 4300) return { collection: [{ id: 4301, kind: 'track', title: 'Top (Slowed + Reverb)', duration: 200000, user_id: 4300, user: { id: 4300, username: 'Neighbor' } }] };
        return undefined;
    });
    // Похожий на дослушанный трек любимого аккаунта: уверенный кандидат помимо slowed. Похожий артист любим так же:
    // без проверки пометки он, найденный раньше, встал бы первым
    const load = vi.fn(async () => ({ artists: [[42421, 30], [4300, 30]], tags: [], tracks: [] }));
    Object.assign(window, { soundcloudAPI: { waveLibrary: { ...libraryBridge(), recent }, waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const tiles = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-track]')].map((tile) => Number(tile.dataset.track));
    expect(tiles[0]).toBe(4242001);
});

it('П2 (28.10.2026): без вкуса первые места берутся хотя бы без пометок версии', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite((seed) => relatedTracks(seed).map((track, i) => (i === 0 ? { ...track, title: 'Rel ' + track.id + ' (Slowed)' } : track)));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const titles = site.player.getQueue().slice(0, 3).map((item) => (item.sound as { attributes?: WaveTrack }).attributes?.title ?? '');
    expect(titles).toHaveLength(3);
    expect(titles.some((title) => title.includes('(Slowed)'))).toBe(false);
});

it('П2 (28.10.2026): перезалив чужого канала на первые места не идёт, даже если канал знаком вкусу', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite((seed) => [
        { id: seed * 1000, kind: 'track', title: 'Stranger - Hit ' + seed, duration: 200000, user_id: 900, user: { id: 900, username: 'Reup Channel' } },
        { id: seed * 1000 + 1, kind: 'track', title: 'Own Song ' + seed, duration: 200000, user_id: 800, user: { id: 800, username: 'Loved' } },
        ...relatedTracks(seed).slice(2),
    ]);
    // Канал перезаливов стоит в вкусе так же высоко, как любимый исполнитель
    const load = vi.fn(async () => ({ artists: [[900, 30], [800, 30]], tags: [], tracks: [] }));
    Object.assign(window, { soundcloudAPI: { waveTaste: { load } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    document.querySelector<HTMLButtonElement>('#sc-wave .scw-play')!.click();
    await vi.advanceTimersByTimeAsync(1100);
    const first = site.player.getQueue().slice(0, 3).map((item) => item.sound.id);
    expect(first).toHaveLength(3);
    expect(first.some((id) => id % 1000 === 0)).toBe(false);
});

it('версии в волне от трека (28.10.2026): «Другая версия» не открывает семью зерна для похожих', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const user = (id: number, username: string) => ({ user_id: id, user: { id, username } });
    // Похожих нет: поиск версий приносит sped up, затем станция трека приносит slowed зерна у любимого аккаунта
    const slowed: WaveTrack = { id: 6002, kind: 'track', title: 'Song (Slowed)', duration: 230000, ...user(901, 'Art') };
    const site = fakeSite(() => [], (name, path, query) => {
        if (name === 'searchCategory' && typeof query.q === 'string') return { collection: [{ id: 7001, kind: 'track', title: 'Song (Sped Up)', duration: 170000, ...user(900, 'Art') }] };
        if (name === 'resolve' && String(query.url).startsWith('https://soundcloud.com/discover/sets/track-stations:'))
            return { kind: 'system-playlist', tracks: [{ id: 6002 }, ...Array.from({ length: 12 }, (_, i) => ({ id: 8000 + i }))] };
        if (name === 'trackBatch')
            return String(query.ids).split(',').map((id): WaveTrack => (Number(id) === 6002 ? slowed : { id: Number(id), kind: 'track', duration: 200000, title: 'Station ' + id, ...user(3000 + (Number(id) % 20), 'Station Art ' + id) }));
        return siteExtra(name, path, query);
    });
    const load = vi.fn(async () => ({ artists: [[901, 30]], tags: [], tracks: [] }));
    fakeExclusions();
    Object.assign((window as unknown as { soundcloudAPI: Record<string, unknown> }).soundcloudAPI, { waveTaste: { load } });
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(500);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued[0]).toBe(555);
    // Произведение зерна возвращается только версией из поиска, не похожим
    expect(queued).toContain(7001);
    expect(queued).not.toContain(6002);
});

it('счётчики похожего артиста любимого (28.10.2026) не растут от похожих артистов в волне от артиста', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'userTracks' && path.id === 900) return { collection: [{ id: 9101, kind: 'track', title: 'Brand New', duration: 200000, user_id: 900 }, artistTracks[0]] };
        if (name === 'userRelatedArtists' && path.id === 900) return { collection: [{ id: 950, username: 'Kin', track_count: 3 }] };
        if (name === 'userToptracks' && path.id === 950) return { collection: [1, 2, 3, 4].map((i) => ({ id: 9500 + i, kind: 'track', title: 'Kin ' + i, duration: 200000, user_id: 950, user: { id: 950, username: 'Kin' } })) };
        return siteExtra(name, path, query);
    });
    const report = vi.fn();
    fakeExclusions();
    Object.assign((window as unknown as { soundcloudAPI: Record<string, unknown> }).soundcloudAPI, { reportWaveFiltered: report });
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__username')!);
    choose('wave-artist');
    await vi.advanceTimersByTimeAsync(500);
    window.dispatchEvent(new Event('pagehide'));
    expect(report).toHaveBeenCalled();
    const stats = report.mock.calls[report.mock.calls.length - 1][0] as Record<string, number>;
    expect(stats.seen).toBeGreaterThan(0);
    expect([stats.neighborAsked, stats.neighborFound, stats.neighborAccepted]).toEqual([0, 0, 0]);
});

it('П3: волна от артиста: его лучшее и неслышанное впереди, три к одному, потом похожие артисты', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'userTracks' && path.id === 900) return { collection: [{ id: 9101, kind: 'track', title: 'Brand New', duration: 200000, user_id: 900 }, artistTracks[0]] };
        if (name === 'userRelatedArtists' && path.id === 900) return { collection: [{ id: 950, username: 'Kin', track_count: 3 }] };
        if (name === 'userToptracks' && path.id === 950) return { collection: [1, 2, 3, 4].map((i) => ({ id: 9500 + i, kind: 'track', title: 'Kin ' + i, duration: 200000, user_id: 950, user: { id: 950, username: 'Kin' } })) };
        return siteExtra(name, path, query);
    });
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__username')!);
    choose('wave-artist');
    await vi.advanceTimersByTimeAsync(500);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('userRelatedArtists', { id: 900 }, { limit: 20 });
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    const own = (id: number): boolean => (id > 9000 && id < 9010) || id === 9101;
    expect(queued.slice(0, 3).every(own)).toBe(true);
    expect(own(queued[3])).toBe(false);
    // Неслышанная свежая загрузка встаёт третьей: два из топа, одно новое
    expect(queued[2]).toBe(9101);
    // У похожего артиста берутся три лучших, с причиной «похож на»
    const all = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(all.some((id) => id > 9500 && id < 9504)).toBe(true);
    expect(all).not.toContain(9504);
});

it('П4: подборки SoundCloud раз в сутки идут в найденное со своей причиной, повторный запуск берёт их из памяти', async () => {
    const mixTrack = (id: number): WaveTrack => ({ id, kind: 'track', title: 'Mix ' + id, duration: 200000, user_id: id, user: { id, username: 'U' + id } });
    const extra: Extra = (name, _path, query) => {
        if (name === 'mixedSelections') return { collection: [
            { urn: 'soundcloud:selections:your-moods', items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:your-moods:77:1', title: 'Your Mix 1', tracks: [{ id: 8801, kind: 'track' }, { id: 8802, kind: 'track' }] }] } },
            { urn: 'soundcloud:selections:liked-by-77', items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:liked-by:525', title: "kat's Picks", tracks: [{ id: 8803, kind: 'track' }] }] } },
            { urn: 'soundcloud:selections:trending', items: { collection: [{ kind: 'system-playlist', urn: 'soundcloud:system-playlists:trending-by-genre:hip-hop', title: 'Hip Hop', tracks: [{ id: 8899, kind: 'track' }] }] } },
        ] };
        if (name === 'trackBatch' && typeof query.ids === 'string') return { collection: query.ids.split(',').map(Number).filter((id) => id >= 8800).map(mixTrack) };
        return undefined;
    };
    let site = fakeSite(() => [], extra);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const why = (id: number): string | null | undefined => document.querySelector('#sc-wave .scw-tile[data-track="' + id + '"] .scw-t3')?.textContent;
    expect(why(8801)).toBe('From SoundCloud’s Your Mix 1');
    expect(why(8803)).toBe("From SoundCloud’s kat's Picks");
    // Тренды по жанру не персональная подборка
    expect(document.querySelector('#sc-wave .scw-tile[data-track="8899"]')).toBeNull();
    expect(site.api.callEndpoint.mock.calls.filter(([name]) => name === 'mixedSelections')).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem('scDesktopWaveScMixes') ?? '{}')).toMatchObject({ user: 77, list: [{ kind: 'mix', ids: [8801, 8802] }, { kind: 'liked', owner: 525, ids: [8803] }] });

    window.dispatchEvent(new Event('pagehide'));
    site = fakeSite(() => [], extra);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    expect(site.api.callEndpoint.mock.calls.filter(([name]) => name === 'mixedSelections')).toHaveLength(0);
    expect(why(8802)).toBe('From SoundCloud’s Your Mix 1');
});

it('обновление профиля раз в 30 минут не откатывает лайки к первой странице, снятый лайк уходит в конце листания', async () => {
    const likes = Array.from({ length: 250 }, (_, i) => ({ id: 20000 + i, title: 'Like ' + i, user_id: 30000 + i, duration: 200000 }));
    let unliked = false;
    let release: (() => void) | undefined;
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') {
            const ids = likes.map((track) => track.id).filter((id) => !(unliked && id === 20100));
            if (!query.cursor) return { collection: ids.slice(0, 200), next_href: 'https://api-v2.soundcloud.com/me/likes/ids?cursor=next' };
            if (!unliked) return { collection: ids.slice(200) };
            return new Promise((resolve) => { release = () => resolve({ collection: ids.slice(200) }); });
        }
        if (name === 'trackBatch') return likes.filter((track) => String(query.ids).split(',').includes(String(track.id)));
        return undefined;
    });
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge() } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const count = (): string | undefined => libChip('likes').querySelector('.scw-lib-n')?.textContent ?? undefined;
    const toggleList = async (): Promise<void> => {
        document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
        await vi.advanceTimersByTimeAsync(2000);
    };
    await toggleList();
    expect(count()).toBe('250');
    // Через полчаса профиль обновляется, вторая страница лайков пока не пришла
    unliked = true;
    await vi.advanceTimersByTimeAsync(31 * 60000);
    await toggleList();
    await toggleList();
    // Список перерисован уже с новым профилем: без переноса тут было бы 200
    await toggleList();
    expect(release).toBeDefined();
    expect(count()).toBe('250');
    release!();
    await vi.advanceTimersByTimeAsync(1000);
    await toggleList();
    expect(count()).toBe('249');
});

it('«Моя музыка»: число лайков в выборе появляется, когда список дочитан, а не растёт страницами', async () => {
    const likes = Array.from({ length: 250 }, (_, i) => libTrack(20000 + i));
    let release: (() => void) | undefined;
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'soundLikesIds') {
            const ids = likes.map((track) => track.id);
            if (!query.cursor) return { collection: ids.slice(0, 200), next_href: 'https://api-v2.soundcloud.com/me/likes/ids?cursor=next' };
            return new Promise((resolve) => { release = () => resolve({ collection: ids.slice(200) }); });
        }
        if (name === 'trackBatch') return likes.filter((track) => String(query.ids).split(',').includes(String(track.id)));
        return undefined;
    });
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge() } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const count = (): string | undefined => libChip('likes').querySelector('.scw-lib-n')?.textContent ?? undefined;
    expect(count()).toBeUndefined();
    expect(release).toBeDefined();
    release!();
    await vi.advanceTimersByTimeAsync(2000);
    expect(count()).toBe('250');
});

it('P3: фоном обходит лайки с датами, подписки и плейлисты в хранилище; 429 оставляет лайки неполными без повторов', async () => {
    const calls: unknown[][] = [];
    let run = 0;
    const recommend = {
        syncState: vi.fn(async () => []),
        syncStart: vi.fn(async (_user: number, source: string) => { calls.push(['start', source]); return { run: ++run, cursor: null }; }),
        syncPage: vi.fn(async (_user: number, source: string, _run: number, items: unknown, cursor: unknown) => { calls.push(['page', source, items, cursor]); return true; }),
        syncFinish: vi.fn(async (_user: number, source: string, _run: number, status: string, error: string) => { calls.push(['finish', source, status, error]); return {}; }),
        recordUploads: vi.fn(async () => 1),
    };
    Object.assign(window, { soundcloudAPI: { recommend } });
    let likePages = 0;
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'userTrackLikes') {
            likePages++;
            if (query.offset === 'p2') return Promise.reject({ status: 429, headers: {} });
            return { collection: [{ created_at: '2026-09-20T10:00:00Z', track: { id: 41, title: 'Liked' } }], next_href: 'https://api-v2.soundcloud.com/users/77/track_likes?offset=p2&limit=200&client_id=secret' };
        }
        if (name === 'myFollowingsIds') return { collection: [5, 6] };
        if (name === 'userPlaylistsWithoutAlbums') return { collection: [{ id: 8, created_at: '2026-01-01T00:00:00Z' }] };
        if (name === 'playlistLikesIds') return { collection: [9] };
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    // Обход ждёт, пока страница и волна разгрузятся
    expect(recommend.syncStart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls).toEqual([
        ['start', 'followings'], ['page', 'followings', [{ key: 'sc:user:5', added: 0 }, { key: 'sc:user:6', added: 0 }], null], ['finish', 'followings', 'complete', ''],
        ['start', 'likes'], ['page', 'likes', [{ key: 'sc:track:41', added: Date.parse('2026-09-20T10:00:00Z') }], { offset: 'p2', limit: '200' }], ['finish', 'likes', 'partial', 'rate 429'],
        ['start', 'playlists'], ['page', 'playlists', [{ key: 'sc:playlist:8', added: Date.parse('2026-01-01T00:00:00Z') }], null], ['finish', 'playlists', 'complete', ''],
        ['start', 'playlist-likes'], ['page', 'playlist-likes', [{ key: 'sc:playlist:9', added: 0 }], null], ['finish', 'playlist-likes', 'complete', ''],
    ]);
    expect(recommend.recordUploads).toHaveBeenCalledWith(77, [{ id: 41, title: 'Liked' }]);
    await vi.advanceTimersByTimeAsync(120000);
    expect(likePages).toBe(2);
});

it('Э6: треки своих и сохранённых плейлистов обходятся источником playlist:<id>, заготовки добираются, в хранилище полные треки по порядку', async () => {
    const calls: unknown[][] = [];
    let run = 0;
    const fresh = Date.now();
    const done = (source: string) => ({ source, status: 'complete', completed: fresh, updated: fresh });
    const recommend = {
        syncState: vi.fn(async () => ['followings', 'likes', 'playlists', 'playlist-likes'].map(done)),
        libraryMembers: vi.fn(async (_user: number, source: string) => (source === 'playlists' ? [{ key: 'sc:playlist:8' }] : [{ key: 'sc:playlist:9' }, { key: 'sc:playlist:8' }])),
        syncStart: vi.fn(async (_user: number, source: string) => { calls.push(['start', source]); return { run: ++run, cursor: null }; }),
        syncPage: vi.fn(async (_user: number, source: string, _run: number, items: unknown, cursor: unknown) => { calls.push(['page', source, items, cursor]); return true; }),
        syncFinish: vi.fn(async (_user: number, source: string, _run: number, status: string, error: string) => { calls.push(['finish', source, status, error]); return {}; }),
        recordUploads: vi.fn(async () => 1),
    };
    Object.assign(window, { soundcloudAPI: { recommend } });
    const batches: string[] = [];
    fakeSite(relatedTracks, (name, path, query) => {
        const id = Number((path as { id?: unknown }).id);
        if (name === 'playlist' && id === 8) return { id: 8, tracks: [{ id: 101, kind: 'track', title: 'A' }, { id: 102, kind: 'track', policy: 'ALLOW' }, { id: 103, kind: 'track' }] };
        if (name === 'playlist' && id === 9) return Promise.reject({ status: 404, headers: {} });
        if (name === 'trackBatch') {
            batches.push(String(query.ids));
            return [{ id: 102, kind: 'track', title: 'B' }];
        }
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(60000);
    const own = calls.filter((call) => String(call[1]).startsWith('playlist:'));
    expect(own).toEqual([
        ['start', 'playlist:8'], ['page', 'playlist:8', [{ key: 'sc:track:101', added: 0 }, { key: 'sc:track:102', added: 0 }], null], ['finish', 'playlist:8', 'complete', ''],
        ['start', 'playlist:9'], ['finish', 'playlist:9', 'failed', 'missing 404'],
    ]);
    expect(batches).toContain('102,103');
    expect(recommend.recordUploads).toHaveBeenCalledWith(77, [{ id: 101, kind: 'track', title: 'A' }, { id: 102, kind: 'track', title: 'B' }]);
    // Списки плейлистов пройдены недавно: заново не обходятся
    expect(calls.some((call) => call[1] === 'playlists' || call[1] === 'likes')).toBe(false);
});

it('В7: удалённый плейлист (404) обход проверяет раз в неделю, обычный сбой через 10 минут', async () => {
    const calls: string[] = [];
    const now = Date.now();
    const state = (source: string, status: string, error: string, ago: number) => ({ source, status, error, completed: 0, updated: now - ago });
    const recommend = {
        syncState: vi.fn(async () => [
            ...['followings', 'likes', 'playlists', 'playlist-likes'].map((source) => ({ source, status: 'complete', completed: now, updated: now })),
            state('playlist:8', 'failed', 'timeout', 20 * 60000), state('playlist:9', 'failed', 'missing 404', 20 * 60000), state('playlist:10', 'failed', 'missing 404', 8 * 86400000),
        ]),
        libraryMembers: vi.fn(async (_user: number, source: string) => (source === 'playlists' ? [{ key: 'sc:playlist:8' }] : [{ key: 'sc:playlist:9' }, { key: 'sc:playlist:10' }])),
        syncStart: vi.fn(async (_user: number, source: string) => { calls.push(source); return { run: 1, cursor: null }; }),
        syncPage: vi.fn(async () => true),
        syncFinish: vi.fn(async () => ({})),
        recordUploads: vi.fn(async () => 1),
    };
    Object.assign(window, { soundcloudAPI: { recommend } });
    fakeSite(relatedTracks, (name, path) => (name === 'playlist' ? { id: Number(path.id), tracks: [] } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(60000);
    expect(calls).toEqual(['playlist:8', 'playlist:10']);
});

it('P3: текстовый поиск находит другие версии зерна у любых аккаунтов, версия идёт со своей причиной', async () => {
    const site = fakeSite(() => [], (name, _path, query) => {
        if (name !== 'searchCategory' || typeof query.q !== 'string' || !query.q.startsWith('Seed ')) return undefined;
        const n = Number(query.q.slice(5));
        return { collection: [
            { id: 7000 + n * 10, kind: 'track', title: 'Seed ' + n + ' (Slowed)', user_id: 100 + n, duration: 200000 },
            { id: 7001 + n * 10, kind: 'track', title: 'Other ' + n, user_id: 900 + n, duration: 200000 },
            { id: n, kind: 'track', title: 'Seed ' + n, user_id: 100 + n, duration: 180000 },
        ] };
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const searches = site.api.callEndpoint.mock.calls.filter((args) => args[0] === 'searchCategory');
    expect(searches.length).toBeGreaterThan(0);
    for (const args of searches) expect(args[2]).toEqual({ q: expect.stringMatching(/^Seed \d$/), limit: 50 });
    const why = [...document.querySelectorAll('#sc-wave .scw-t3')].map((node) => node.textContent);
    expect(why.some((text) => /^Another version of Seed \d$/.test(text ?? ''))).toBe(true);
    // Чужое с тем же словом в названии не версия и не песня того же исполнителя: в подборку не идёт
    expect(why.some((text) => /^Similar to Seed \d$/.test(text ?? ''))).toBe(false);
    const ids = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-tile[data-track]')].map((tile) => Number(tile.dataset.track));
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.every((id) => id >= 7000 && id % 10 === 0)).toBe(true);
});

it('П1: волна от трека не уезжает по названию: из поиска только версии и песни того же исполнителя, одно произведение раз', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const user = (id: number, username: string) => ({ user_id: id, user: { id, username } });
    const related = (seed: number): WaveTrack[] => (seed === 555 ? [
        { id: 6001, kind: 'track', title: 'Near', duration: 200000, ...user(61, 'Near Art') },
        { id: 6002, kind: 'track', title: 'Near Art - Near (Slowed)', duration: 230000, ...user(62, 'Fan') },
        { id: 6003, kind: 'track', title: 'Near Art - Near (Sped Up)', duration: 170000, ...user(63, 'Fan Two') },
        { id: 6004, kind: 'track', title: 'Calm', duration: 200000, ...user(64, 'Calm Art') },
    ] : []);
    const site = fakeSite(related, (name, path, query) => {
        if (name === 'searchCategory' && typeof query.q === 'string') return { collection: [
            { id: 7001, kind: 'track', title: 'Song (Slowed)', duration: 240000, ...user(900, 'Art') },
            { id: 7002, kind: 'track', title: 'Mozart - Song (Dub Remix)', duration: 200000, ...user(701, 'Dub') },
            { id: 7003, kind: 'track', title: 'Song of Ego (Interlude)', duration: 200000, ...user(702, 'Ego') },
            { id: 7004, kind: 'track', title: 'Blood', duration: 200000, ...user(900, 'Art') },
        ] };
        return siteExtra(name, path, query);
    });
    fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('wave-track');
    await vi.advanceTimersByTimeAsync(500);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued[0]).toBe(555);
    // Чужие «Song» из поиска не играют и зёрнами не становятся
    expect(queued).not.toContain(7002);
    expect(queued).not.toContain(7003);
    const asked = site.api.callEndpoint.mock.calls.filter((args) => args[0] === 'relatedSounds').map((args) => (args[1] as { track_id: number }).track_id);
    expect(asked).not.toContain(7002);
    expect(asked).not.toContain(7003);
    // Версия зерна и песня того же исполнителя остаются, каждая со своей причиной
    expect(queued).toContain(7001);
    expect(queued).toContain(7004);
    // «Near» и две её переделки это одно произведение: в подборке одна из трёх
    expect(queued.filter((id) => id >= 6001 && id <= 6003)).toHaveLength(1);
    expect(queued).toContain(6004);
});

type RadarCollect = (budgetMs: number, staleBefore: number, urgentBefore?: number) => Promise<unknown>;
const radarBridge = (plan: object[]) => ({
    syncState: vi.fn(async () => []),
    syncStart: vi.fn(async () => null),
    syncPage: vi.fn(async () => true),
    syncFinish: vi.fn(async () => ({})),
    recordUploads: vi.fn(async (_user: number, tracks: object[]) => tracks.length),
    radarPlan: vi.fn(async () => plan),
    catalogChecked: vi.fn(async () => true),
});

it('P6: сбор радара обходит несвежие источники фоном, листает каталог до старых загрузок, отказ отмечает отказом', async () => {
    const now = Date.now();
    const recommend = radarBridge([
        { key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: 0, status: '', weight: 1 },
        { key: 'user:6', kind: 'user', id: 6, q: '', label: 'Fresh', checked: now, status: 'ok', weight: 1 },
        { key: 'user:7', kind: 'user', id: 7, q: '', label: 'Seven', checked: 0, status: '', weight: 0.4 },
        { key: 'search:artistname', kind: 'search', id: 0, q: 'Artist Name', label: 'Artist Name', checked: 0, status: '', weight: 0.8 },
    ]);
    Object.assign(window, { soundcloudAPI: { recommend } });
    const iso = (at: number): string => new Date(at).toISOString();
    const site = fakeSite(relatedTracks, (name, path, query) => {
        const id = (path as { id?: number }).id;
        if (name === 'userTracks' && id === 5 && !query.offset) return {
            collection: [
                { id: 51, kind: 'track', title: 'New', user: { id: 5, username: 'Five' }, created_at: iso(now - 86400000) },
                { id: 52, kind: 'track', title: 'Older', user: { id: 5, username: 'Five' }, created_at: iso(now - 10 * 86400000) },
            ],
            next_href: 'https://api-v2.soundcloud.com/users/5/tracks?offset=2&limit=50&client_id=secret',
        };
        if (name === 'userTracks' && id === 5) return { collection: [{ id: 53, kind: 'track', title: 'Old', user: { id: 5, username: 'Five' }, created_at: iso(now - 60 * 86400000) }], next_href: 'https://api-v2.soundcloud.com/x?offset=3' };
        if (name === 'userTracks' && id === 7) return Promise.reject({ status: 404, headers: {} });
        // Поиск по имени находит и трек участника, и чужой трек, где имя просто есть в названии: пишется только первый
        if (name === 'searchCategory' && query['filter.created_at'] === 'last_week') return { collection: [
            { id: 61, kind: 'track', title: 'Artist Name - Fresh Find', user: { id: 9, username: 'Label' } },
            { id: 62, kind: 'track', title: 'Sweet Artist Name Vibes', user: { id: 10, username: 'Stranger' } },
            { id: 63, kind: 'track', title: 'Own Upload', user: { id: 11, username: 'Artist Name' } },
        ] };
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    const pending = collect(60000, now - 3600000);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await pending).toEqual({ user: 77, checked: 3, remaining: 0, stopped: '' });
    const userTracks = site.api.callEndpoint.mock.calls.filter(([name]) => name === 'userTracks').map(([, path, query]) => [path, query]);
    expect(userTracks).toEqual([[{ id: 5 }, { limit: 50 }], [{ id: 5 }, { offset: '2', limit: '50' }], [{ id: 7 }, { limit: 50 }]]);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('searchCategory', { category: 'tracks' }, { q: 'Artist Name', limit: 50, 'filter.created_at': 'last_week' });
    expect(recommend.recordUploads.mock.calls.map(([, tracks]) => tracks.map((track) => (track as { id: number }).id))).toEqual([[51, 52, 53], [61, 63]]);
    expect(recommend.catalogChecked.mock.calls).toEqual([
        [77, 'user:5', 'Five', 'ok', '', 3], [77, 'search:artistname', 'Artist Name', 'ok', '', 2], [77, 'user:7', 'Seven', 'gone', 'missing', 0],
    ]);
});

it('сбор (28.10.2026): аккаунты исполнителя ищутся по точному имени, с треками и не меньше десятой доли подписчиков лучшего, отказ отмечается', async () => {
    const now = Date.now();
    const recommend = {
        ...radarBridge([
            { key: 'artist:alpha', kind: 'artist', id: 0, q: 'Alpha', label: 'Alpha', checked: 0, status: '', weight: 3 },
            { key: 'artist:beta', kind: 'artist', id: 0, q: 'Beta', label: 'Beta', checked: 0, status: '', weight: 2 },
            // Каталог проверен позже поиска аккаунтов, но идёт первым: выпуск держит он
            { key: 'user:5', kind: 'user', id: 5, q: '', label: 'Five', checked: now - 30 * 3600000, status: 'ok', weight: 0.1 },
        ]),
        artistResolved: vi.fn(async () => true),
    };
    Object.assign(window, { soundcloudAPI: { recommend } });
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'userTracks') return { collection: [] };
        if (name !== 'searchCategory' || (path as { category?: string }).category !== 'users') return undefined;
        if (query.q === 'Beta') return Promise.reject({ status: 429, headers: {} });
        return { collection: [
            { id: 1, username: 'Alpha', track_count: 40, followers_count: 50000 },
            { id: 2, username: 'ALPHA', track_count: 3, followers_count: 6000 },
            { id: 3, username: 'Alpha', track_count: 0, followers_count: 90000 },
            { id: 4, username: 'Alpha', track_count: 5, followers_count: 30 },
            { id: 5, username: 'Alpha Beats', track_count: 9, followers_count: 70000 },
        ] };
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    const pending = collect(60000, now - 3600000);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await pending).toEqual({ user: 77, checked: 3, remaining: 0, stopped: '' });
    const order = site.api.callEndpoint.mock.calls.filter(([name, path]) => name === 'userTracks' || (path as { category?: string }).category === 'users').map(([name]) => name);
    expect(order).toEqual(['userTracks', 'searchCategory', 'searchCategory']);
    expect(site.api.callEndpoint).toHaveBeenCalledWith('searchCategory', { category: 'users' }, { q: 'Alpha', limit: 20 });
    expect(recommend.artistResolved.mock.calls).toEqual([
        [77, 'artist:alpha', 'Alpha', [{ id: 1, name: 'Alpha' }, { id: 2, name: 'ALPHA' }], 'ok', ''],
        [77, 'artist:beta', 'Beta', [], 'failed', expect.any(String)],
    ]);
    expect(recommend.catalogChecked.mock.calls).toEqual([[77, 'user:5', 'Five', 'ok', '', 0]]);
});

it('сбор: без моста artistResolved поиск аккаунтов в план не берётся и не числится оставшимся', async () => {
    const now = Date.now();
    const recommend = radarBridge([{ key: 'artist:alpha', kind: 'artist', id: 0, q: 'Alpha', label: 'Alpha', checked: 0, status: '', weight: 3 }]);
    Object.assign(window, { soundcloudAPI: { recommend } });
    const site = fakeSite(relatedTracks, () => undefined);
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    const pending = collect(60000, now - 3600000);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await pending).toEqual({ user: 77, checked: 0, remaining: 0, stopped: '' });
    expect(site.api.callEndpoint.mock.calls.filter(([, path]) => (path as { category?: string }).category === 'users')).toEqual([]);
});

it('сбор перед выпуском (28.10.2026): сначала несвежее больше суток по давности, затем перепроверка по весу', async () => {
    const now = Date.now();
    const recommend = radarBridge([
        { key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: now - 5 * 3600000, status: 'ok', weight: 0.4 },
        { key: 'user:6', kind: 'user', id: 6, q: '', label: '', checked: now - 4 * 3600000, status: 'ok', weight: 2 },
        { key: 'user:7', kind: 'user', id: 7, q: '', label: '', checked: now - 30 * 3600000, status: 'ok', weight: 0.1 },
        { key: 'user:8', kind: 'user', id: 8, q: '', label: '', checked: now - 3600000, status: 'ok', weight: 5 },
        { key: 'user:9', kind: 'user', id: 9, q: '', label: '', checked: now - 40 * 3600000, status: 'ok', weight: 0.2 },
    ]);
    Object.assign(window, { soundcloudAPI: { recommend } });
    const site = fakeSite(relatedTracks, (name) => (name === 'userTracks' ? { collection: [] } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    const pending = collect(60000, now - 3 * 3600000, now - 24 * 3600000);
    await vi.advanceTimersByTimeAsync(20000);
    expect(await pending).toMatchObject({ checked: 4, remaining: 0 });
    // Проверенный час назад не перепроверяется
    expect(site.api.callEndpoint.mock.calls.filter(([name]) => name === 'userTracks').map(([, path]) => (path as { id: number }).id)).toEqual([9, 7, 6, 5]);
});

it('P6: сбор радара сначала догоняет обход подписок, даже если волна ещё не загружала профиль', async () => {
    const order: string[] = [];
    let run = 0;
    const recommend = {
        ...radarBridge([{ key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: 0, status: '', weight: 1 }]),
        syncStart: vi.fn(async (_user: number, source: string) => { order.push('start:' + source); return { run: ++run, cursor: null }; }),
        radarPlan: vi.fn(async () => { order.push('plan'); return [{ key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: 0, status: '', weight: 1 }]; }),
    };
    Object.assign(window, { soundcloudAPI: { recommend } });
    fakeSite(relatedTracks, (name) => (name === 'myFollowingsIds' ? { collection: [5, 6] } : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    const pending = collect(60000, Date.now());
    await vi.advanceTimersByTimeAsync(15000);
    await pending;
    expect(order.indexOf('start:followings')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('start:followings')).toBeLessThan(order.indexOf('plan'));
});

it('P6: сбор радара не пишет чужому аккаунту и останавливается при потере входа', async () => {
    const recommend = radarBridge([
        { key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: 0, status: '', weight: 1 },
        { key: 'user:8', kind: 'user', id: 8, q: '', label: '', checked: 0, status: '', weight: 0.5 },
    ]);
    Object.assign(window, { soundcloudAPI: { recommend } });
    let me = 77;
    fakeSite(relatedTracks, (name) => {
        if (name === 'me') return { id: me };
        if (name === 'userTracks') return Promise.reject({ status: 401, headers: {} });
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const collect = (window as unknown as { __scRadarCollect: RadarCollect }).__scRadarCollect;
    me = 78;
    let pending = collect(60000, Date.now());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ user: 77, checked: 0, remaining: 2, stopped: 'account-changed' });
    expect(recommend.catalogChecked).not.toHaveBeenCalled();
    me = 77;
    pending = collect(60000, Date.now());
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ user: 77, checked: 0, remaining: 2, stopped: 'auth' });
    expect(recommend.catalogChecked.mock.calls).toEqual([[77, 'user:5', '', 'failed', 'auth', 0]]);
});

// Выпуск радара как его отдаёт worker: позиции с причиной и отметкой «Уже слышал», новые загрузки отдельно
const radarCutoff = Date.UTC(2026, 8, 25, 6);
const radarItem = (id: number, extra: object = {}): object => ({
    key: 'sc:track:' + id, id, title: 'Fresh ' + id, artist: 'A', kind: 'release', at: radarCutoff - 1000, heard: false,
    score: 0.5, base: 0.5, bonus: 0, penalty: 0, direction: 'a', reason: { kind: 'taste' }, ...extra,
});
const radarEditionOf = (period: string, revision: number, cutoff: number): object => ({
    period, revision, created: cutoff, cutoff, status: 'partial', algorithm: 1, taste: 1,
    coverage: { accounts: 10, checked: 8, failed: 0, searches: 2, searchesDone: 2 },
    items: [
        radarItem(8001, { reason: { kind: 'artist', name: 'Alpha' } }),
        radarItem(8002, { heard: true, reason: { kind: 'follow', name: 'Beta' } }),
        radarItem(8003, { reason: { kind: 'tag', tag: 'techno' } }),
    ],
    uploads: [radarItem(8101, { kind: 'upload' })],
});
const radarTracks: WaveTrack[] = [8001, 8002, 8003, 8101, 8201].map((id) => ({
    id, kind: 'track', title: 'Fresh ' + id, duration: 200000, user_id: id, user: { id, username: 'Maker ' + id }, genre: id === 8003 ? 'Techno' : '',
}));
const radarEditions = [
    { period: '2026-09-25', revision: 1, created: radarCutoff, cutoff: radarCutoff, status: 'partial', manual: false, items: 3, uploads: 1 },
    { period: '2026-09-18', revision: 1, created: radarCutoff - 7 * 86400000, cutoff: radarCutoff - 7 * 86400000, status: 'complete', manual: false, items: 3, uploads: 1 },
];
const radarDay = (at: number): string => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'long' }).format(at);
const radarStamp = (at: number): string => new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short' }).format(at);

it('P7: радар первым на полке, список с «Already heard», волна по порядку выпуска с причиной, пересборка и архив', async () => {
    let revision = 1;
    const radar = {
        view: vi.fn(async (_user: number, period?: string) => period === '2026-09-18'
            ? { edition: radarEditionOf('2026-09-18', 1, radarCutoff - 7 * 86400000), editions: radarEditions }
            : { edition: radarEditionOf('2026-09-25', revision, radarCutoff), editions: radarEditions }),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => {
            revision = 2;
            return { published: true, waiting: false, edition: { revision: 2 } };
        }),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(radarTracks)(query) : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(radar.view).toHaveBeenCalledWith(77, undefined, undefined);
    const cards = section.querySelectorAll<HTMLElement>('.scw-card[data-card]');
    expect([...cards].map((card) => card.dataset.card)).toEqual(['-10', '-11']);
    expect(cards[0].querySelector('.scw-t1')?.textContent).toBe('Release Radar');
    // Дата выпуска на обложке, подпись начинается с числа треков; лицо обложки повторяет название и скрыто от чтения
    expect(cards[0].querySelector('.scw-t2')?.textContent).toBe('3 tracks · incomplete');
    expect(cards[0].querySelector('.scw-stamp')?.textContent).toBe(radarStamp(radarCutoff));
    expect(cards[0].querySelector('.scw-art')?.classList.contains('scw-tone-release')).toBe(true);
    expect(cards[0].querySelector('.scw-face')?.getAttribute('aria-hidden')).toBe('true');
    expect(cards[0].querySelector('.scw-face b')?.textContent).toBe('Release Radar');
    expect(cards[1].querySelector('.scw-t2')?.textContent).toBe('1 track');
    expect(cards[1].querySelector('.scw-stamp')?.textContent).toBe(radarStamp(radarCutoff));

    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const rows = section.querySelectorAll<HTMLElement>('.scw-mix .scw-row[data-track]');
    expect([...rows].map((row) => row.dataset.track)).toEqual(['8001', '8002', '8003']);
    expect([...rows].map((row) => [...row.querySelectorAll('.scw-badge')].map((badge) => badge.textContent))).toEqual([[], ['Already heard'], []]);
    expect(section.querySelector('.scw-mix-title span')?.textContent).toBe('3 tracks · Sources checked: 10 of 12');
    expect([...section.querySelectorAll<HTMLOptionElement>('[data-role="radar-archive"] option')].map((option) => option.value)).toEqual(['2026-09-25|1', '2026-09-18|1']);
    expect(site.player.replaceQueue).not.toHaveBeenCalled();
    // Меню строки радара работает и до запуска выпуска: трек берётся из загруженных треков радара
    expect(rightClick(rows[0]).defaultPrevented).toBe(true);
    expect(menuActs()).toContain('pick');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

    section.querySelector<HTMLButtonElement>('[data-act="mix-play"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued.slice(0, 3)).toEqual([8001, 8002, 8003]);
    expect(section.querySelector('.scw-why')?.textContent).toBe('New from Alpha');
    expect(section.querySelector('[data-act="shelf-play"][data-card="-10"]')?.getAttribute('aria-pressed')).toBe('true');

    // Причина тегом: слово как у самого трека
    section.querySelector<HTMLElement>('.scw-row[data-track="8003"]')!.click();
    await vi.advanceTimersByTimeAsync(200);
    expect(section.querySelector('.scw-why')?.textContent).toBe('Fresh techno');

    section.querySelector<HTMLButtonElement>('[data-act="radar-rebuild"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(radar.rebuild).toHaveBeenCalledWith(77);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Rebuilt, the previous edition is in the archive');
    expect(section.querySelector('.scw-mix-title span')?.textContent).toBe('3 tracks · Sources checked: 10 of 12 · rebuild 2');
    // Играет прежняя ревизия: карточка новой не отмечена играющей
    expect(section.querySelector('[data-act="shelf-play"][data-card="-10"]')?.getAttribute('aria-pressed')).toBe('false');

    const select = section.querySelector<HTMLSelectElement>('[data-role="radar-archive"]')!;
    select.value = '2026-09-18|1';
    select.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(100);
    expect(radar.view).toHaveBeenLastCalledWith(77, '2026-09-18', 1);
    expect(section.querySelector('.scw-mix-title b')?.textContent).toBe('Release Radar, ' + radarDay(radarCutoff - 7 * 86400000));
    // Архивный выпуск не пересобирается
    expect(section.querySelector('[data-act="radar-rebuild"]')).toBeNull();
});

it('пересборка (28.10.2026): сначала перепроверка источников, потом сборка; отказ сбора пересборку не срывает', async () => {
    const order: string[] = [];
    const recommend = radarBridge([{ key: 'user:5', kind: 'user', id: 5, q: '', label: '', checked: Date.now() - 5 * 3600000, status: 'ok', weight: 1 }]);
    const radar = {
        view: vi.fn(async () => ({ edition: radarEditionOf('2026-09-25', 1, radarCutoff), editions: radarEditions })),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => {
            order.push('rebuild');
            return { published: true, waiting: false, edition: { revision: 2 } };
        }),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar, recommend } });
    fakeSite(relatedTracks, (name, _path, query) => {
        if (name === 'userTracks') {
            order.push('userTracks');
            return { collection: [] };
        }
        return name === 'trackBatch' ? batchOf(radarTracks)(query) : undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    section.querySelector<HTMLButtonElement>('[data-act="radar-rebuild"]')!.click();
    await vi.advanceTimersByTimeAsync(40000);
    expect(order).toEqual(['userTracks', 'rebuild']);
    recommend.radarPlan.mockRejectedValueOnce(new Error('worker'));
    section.querySelector<HTMLButtonElement>('[data-act="radar-rebuild"]')!.click();
    await vi.advanceTimersByTimeAsync(40000);
    expect(order).toEqual(['userTracks', 'rebuild', 'rebuild']);
});

it('П10: фанатские работы выпуска отдельной карточкой «Remixes & edits» со своей подсказкой и волной', async () => {
    const edition = {
        ...radarEditionOf('2026-09-25', 1, radarCutoff), algorithm: 6,
        uploads: [radarItem(8101, { kind: 'upload' }), radarItem(8201, { kind: 'upload', fan: true })],
    };
    const radar = {
        view: vi.fn(async () => ({ edition, editions: radarEditions.slice(0, 1) })),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => ({ published: false, waiting: true, edition: null })),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(radarTracks)(query) : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    const cards = [...section.querySelectorAll<HTMLElement>('.scw-card[data-card]')];
    expect(cards.map((card) => card.dataset.card)).toEqual(['-10', '-11', '-12']);
    expect(cards.map((card) => card.querySelector('.scw-t1')?.textContent)).toEqual(['Release Radar', 'New uploads', 'Remixes & edits']);
    expect(cards.slice(1).map((card) => card.querySelector('.scw-t2')?.textContent)).toEqual(['1 track', '1 track']);
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-12"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect([...section.querySelectorAll<HTMLElement>('.scw-mix .scw-row[data-track]')].map((row) => row.dataset.track)).toEqual(['8201']);
    expect(section.querySelector('.scw-mix-title b')?.textContent).toBe('Remixes & edits');
    expect(section.querySelector('.scw-mix .scw-hint')?.textContent).toContain('channels you don’t follow');
    section.querySelector<HTMLButtonElement>('[data-act="mix-play"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued[0]).toBe(8201);
    // «Новые загрузки» без фанатской работы
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-11"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect([...section.querySelectorAll<HTMLElement>('.scw-mix .scw-row[data-track]')].map((row) => row.dataset.track)).toEqual(['8101']);
});

it('группы радара: строка на исполнителя, метка EP из альбомов аккаунта, раскрытие в порядке альбома, трек группы и «Слушать все»', async () => {
    const edition = {
        period: '2026-09-25', revision: 1, created: radarCutoff, cutoff: radarCutoff, status: 'complete', algorithm: 3, taste: 1,
        coverage: { accounts: 10, checked: 10, failed: 0, searches: 2, searchesDone: 2 },
        items: [radarItem(8001, { group: [8001, 8004, 8006], reason: { kind: 'artist', name: 'Alpha' } }), radarItem(8002, { group: [8002, 8007] }), radarItem(8003)],
        uploads: [],
    };
    const radar = {
        view: vi.fn(async () => ({ edition, editions: radarEditions.slice(0, 1) })),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => ({ published: false, waiting: true, edition: null })),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    // 8004 и 8006 того же аккаунта, что 8001; альбом аккаунта ставит свой порядок
    const tracks: WaveTrack[] = [...radarTracks, ...[8004, 8006, 8007].map((id): WaveTrack => ({
        id, kind: 'track', title: 'Fresh ' + id, duration: 200000, user_id: id === 8007 ? 8002 : 8001, user: { id: id === 8007 ? 8002 : 8001, username: 'Maker' },
    }))];
    const albums: Array<[number, unknown]> = [];
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'trackBatch') return batchOf(tracks)(query);
        if (name === 'userAlbums') {
            albums.push([Number((path as { id?: unknown }).id), query]);
            return { collection: [{ set_type: 'ep', title: 'Fresh EP', track_count: 4, tracks: [{ id: 8006 }, { id: 8001 }, { id: 9999 }, { id: 8004 }] }] };
        }
        return undefined;
    });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const rows = [...section.querySelectorAll<HTMLElement>('.scw-mix-rows > .scw-row[data-track]')];
    expect(rows.map((row) => row.dataset.track)).toEqual(['8001', '8002', '8003']);
    // Альбомы спрашиваются только у группы от трёх записей
    expect(albums).toEqual([[8001, { limit: 50 }]]);
    const badge = (id: number): HTMLButtonElement | null => section.querySelector<HTMLButtonElement>('.scw-row[data-track="' + id + '"] [data-act="radar-group"]');
    expect(badge(8001)?.textContent).toBe('EP · 4');
    expect(badge(8002)?.textContent).toBe('+1 track');
    expect(badge(8003)).toBeNull();

    // Метка раскрывает группу и трек не включает
    badge(8001)!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.replaceQueue).not.toHaveBeenCalled();
    const box = section.querySelector<HTMLElement>('.scw-group-box')!;
    expect(box.querySelector('.scw-group-head b')?.textContent).toBe('Fresh EP');
    expect(box.querySelector('[data-act="radar-group-all"]')?.textContent).toBe('Play all 3');
    expect([...box.querySelectorAll<HTMLElement>('.scw-row[data-track]')].map((row) => row.dataset.track)).toEqual(['8006', '8001', '8004']);
    expect(badge(8001)?.getAttribute('aria-expanded')).toBe('true');

    // «Слушать» у выпуска играет по одному треку исполнителя; трек группы играет первым, дальше со следующего исполнителя
    box.querySelector<HTMLElement>('.scw-row[data-track="8006"] .scw-row-e')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = (site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[]).map((item) => item.sound.id);
    expect(queued.slice(0, 4)).toEqual([8006, 8002, 8003, 8001]);

    // «Слушать все 3» во время игры: следующими встают только те, которых нет впереди
    section.querySelector<HTMLButtonElement>('[data-act="radar-group-all"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const after = site.player.getQueue().slice().map((item) => item.sound.id);
    expect(after.slice(0, 2)).toEqual([8006, 8004]);
    expect(after.filter((id) => id === 8001)).toHaveLength(1);
    expect(site.player.getCurrentSound()?.id).toBe(8006);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Up next: 1 track');
});

it('выпуск до групп (алгоритм 2): страница склеивает строки одного исполнителя по загруженным трекам', async () => {
    const legacy = { ...(radarEditionOf('2026-09-25', 1, radarCutoff) as Record<string, unknown>), items: [radarItem(8001), radarItem(8002), radarItem(8004), radarItem(8003)] };
    const radar = {
        view: vi.fn(async () => ({ edition: legacy, editions: radarEditions.slice(0, 1) })),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => ({ published: false, waiting: true, edition: null })),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    const tracks: WaveTrack[] = [...radarTracks, { id: 8004, kind: 'track', title: 'Other', duration: 200000, user_id: 8001, user: { id: 8001, username: 'Maker 8001' }, created_at: '2026-09-20T10:00:00Z' }];
    const site = fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(tracks)(query) : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect([...section.querySelectorAll<HTMLElement>('.scw-mix-rows > .scw-row[data-track]')].map((row) => row.dataset.track)).toEqual(['8001', '8002', '8003']);
    expect(section.querySelector('.scw-row[data-track="8001"] [data-act="radar-group"]')?.textContent).toBe('+1 track');
    // Ничего не играет: «Слушать все» сразу включает группу по дате публикации
    section.querySelector<HTMLButtonElement>('.scw-row[data-track="8001"] [data-act="radar-group"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect([...section.querySelectorAll<HTMLElement>('.scw-group-box .scw-row[data-track]')].map((row) => row.dataset.track)).toEqual(['8001', '8004']);
    section.querySelector<HTMLButtonElement>('[data-act="radar-group-all"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getCurrentSound()?.id).toBe(8001);
    expect(site.player.isPlaying()).toBe(true);
    expect(site.player.getQueue().slice().map((item) => item.sound.id).slice(0, 2)).toEqual([8001, 8004]);
});

it('P7: «Все найденные» с фильтрами вида и «Уже слышал», метки «После выпуска» и «Новая загрузка»', async () => {
    const radar = {
        view: vi.fn(async () => ({ edition: radarEditionOf('2026-09-25', 1, radarCutoff), editions: radarEditions.slice(0, 1) })),
        found: vi.fn(async () => [radarItem(8001), radarItem(8002, { heard: true }), radarItem(8201, { kind: 'upload', after: true })]),
        rebuild: vi.fn(async () => ({ published: false, waiting: true, edition: null })),
        state: vi.fn(async () => ({ phase: 'published', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(radarTracks)(query) : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    const shown = (): string[] => [...section.querySelectorAll<HTMLElement>('.scw-mix .scw-row[data-track]')].map((row) => row.dataset.track ?? '');
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    // Одного выпуска в архиве мало для выбора
    expect(section.querySelector('[data-role="radar-archive"]')).toBeNull();

    section.querySelector<HTMLButtonElement>('[data-act="radar-found"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(radar.found).toHaveBeenCalledWith(77, '2026-09-25', 1);
    expect(section.querySelector('[data-act="radar-found"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(shown()).toEqual(['8001', '8002', '8201']);
    expect([...section.querySelectorAll('.scw-row[data-track="8201"] .scw-badge')].map((badge) => badge.textContent)).toEqual(['After release', 'New upload']);

    section.querySelector<HTMLButtonElement>('[data-act="radar-kind"][data-kind="upload"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(shown()).toEqual(['8201']);
    section.querySelector<HTMLButtonElement>('[data-act="radar-kind"][data-kind="all"]')!.click();
    section.querySelector<HTMLButtonElement>('[data-act="radar-heard"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(shown()).toEqual(['8001', '8201']);
    section.querySelector<HTMLButtonElement>('[data-act="radar-kind"][data-kind="release"]')!.click();
    section.querySelector<HTMLButtonElement>('[data-act="radar-heard"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(shown()).toEqual(['8001', '8002']);

    // Обратно к выпуску; пересборка без готового каталога честно говорит, что выпуск позже
    section.querySelector<HTMLButtonElement>('[data-act="radar-found"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(shown()).toEqual(['8001', '8002', '8003']);
    section.querySelector<HTMLButtonElement>('[data-act="radar-rebuild"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Still collecting, the radar will be ready later');
});

it('P7: радар без выпуска: заготовка, состояние сбора, «Собрать сейчас» закрыто на время сбора; публикация перечитывает выпуск', async () => {
    let release: (value: unknown) => void = () => undefined;
    let published = false;
    const radar = {
        view: vi.fn(() => published
            ? Promise.resolve({ edition: radarEditionOf('2026-09-25', 1, radarCutoff), editions: radarEditions.slice(0, 1) })
            : new Promise((resolve) => { release = resolve; })),
        found: vi.fn(async () => []),
        rebuild: vi.fn(async () => ({ published: false, waiting: true, edition: null })),
        state: vi.fn(async () => ({ phase: 'collecting', period: '2026-09-25', error: '', updated: 1 })),
    };
    Object.assign(window, { soundcloudAPI: { radar } });
    fakeSite(relatedTracks, (name, _path, query) => (name === 'trackBatch' ? batchOf(radarTracks)(query) : undefined));
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    const section = document.getElementById('sc-wave')!;
    expect(section.querySelectorAll('.scw-card.scw-wait')).toHaveLength(1);
    release({ edition: null, editions: [] });
    await vi.advanceTimersByTimeAsync(100);
    const card = section.querySelector<HTMLElement>('.scw-card[data-card="-10"]')!;
    expect(card.querySelector('.scw-t2')?.textContent).toBe('Building the radar');
    expect(card.querySelector('[data-act="shelf-play"]')).toBeNull();
    section.querySelector<HTMLButtonElement>('[data-act="shelf-open"][data-card="-10"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const build = section.querySelector<HTMLButtonElement>('[data-act="radar-rebuild"]')!;
    expect(build.textContent).toBe('Build now');
    expect(build.disabled).toBe(true);

    published = true;
    (window as unknown as { __scRadarChanged(state: object): void }).__scRadarChanged({ phase: 'published', period: '2026-09-25', error: '', updated: 2 });
    await vi.advanceTimersByTimeAsync(100);
    expect(section.querySelector('.scw-card[data-card="-10"] .scw-t2')?.textContent).toBe('3 tracks · incomplete');
    expect(section.querySelectorAll('.scw-mix .scw-row[data-track]')).toHaveLength(3);
});

it('P7: «Версии этого трека»: та же запись и другие версии с разных аккаунтов, играет точный id, решение уходит в хранилище', async () => {
    const copy: WaveTrack = { id: 556, kind: 'track', title: 'Art - Song', duration: 200000, user_id: 901, user: { id: 901, username: 'Mirror' }, permalink_url: 'https://soundcloud.com/mirror/song' };
    const slowed: WaveTrack = { id: 557, kind: 'track', title: 'Art - Song (Slowed)', duration: 260000, user_id: 902, user: { id: 902, username: 'Slow' }, permalink_url: 'https://soundcloud.com/slow/song-slowed' };
    const other: WaveTrack = { id: 558, kind: 'track', title: 'Other', duration: 200000, user_id: 903, user: { id: 903, username: 'Else' } };
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'searchCategory' && query.q === 'Song') return { collection: [song, copy, slowed, other] };
        if (name === 'resolve' && query.url === 'https://soundcloud.com/slow/song-slowed') return slowed;
        return siteExtra(name, path, query);
    });
    let links: object[] = [];
    const recommend = {
        ...radarBridge([]),
        recordingLinks: vi.fn(async () => links),
        setRecordingLink: vi.fn(async (_user: number, a: string, b: string, same: boolean) => {
            links = [{ a, b, same, source: 'user', at: 1 }];
            return true;
        }),
    };
    const exclusions = { load: vi.fn(async () => ({})), set: vi.fn(async () => true) };
    Object.assign(window, { soundcloudAPI: { waveExclusions: exclusions, recommend } });
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('versions');
    await vi.advanceTimersByTimeAsync(100);
    const dialog = document.querySelector<HTMLElement>('.scw-dialog')!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.querySelector('#scw-versions-title')?.textContent).toBe('Versions: Song');
    expect([...dialog.querySelectorAll('.scw-dialog-h')].map((node) => node.textContent)).toEqual(['Same recording', 'Other versions']);
    const lists = dialog.querySelectorAll('.scw-vlist');
    const ids = (list: Element): string[] => [...list.querySelectorAll<HTMLElement>('[data-act="version-play"]')].map((node) => node.dataset.track ?? '');
    expect(ids(lists[0])).toEqual(['555', '556']);
    expect(ids(lists[1])).toEqual(['557']);
    expect([...lists[0].querySelectorAll('.scw-badge')].map((node) => node.textContent)).toEqual(['this track', 'likely a copy']);

    // Играет ровно выбранная загрузка, окно остаётся открытым
    dialog.querySelector<HTMLButtonElement>('[data-act="version-play"][data-track="557"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id)).toEqual([557]);
    expect(document.querySelector('.scw-dialog')).not.toBeNull();

    dialog.querySelector<HTMLButtonElement>('[data-act="version-link"][data-track="556"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    expect(recommend.setRecordingLink).toHaveBeenCalledWith(77, 'sc:track:555', 'sc:track:556', true);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Marked as the same recording');
    expect([...document.querySelectorAll('.scw-dialog .scw-vlist')[0].querySelectorAll('.scw-badge')].map((node) => node.textContent)).toEqual(['this track', 'confirmed']);
    expect(document.querySelector('.scw-dialog [data-act="version-unlink"][data-track="556"]')?.textContent).toBe('Mark as different');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('.scw-dialog')).toBeNull();
});

it('A20: очередь сайта, ручное добавление и «Версии этого трека» не режутся запретами подбора', async () => {
    const slowed: WaveTrack = { id: 557, kind: 'track', title: 'Art - Song (Slowed)', duration: 260000, user_id: 902, user: { id: 902, username: 'Slow' }, permalink_url: 'https://soundcloud.com/slow/song-slowed' };
    const site = fakeSite(relatedTracks, (name, path, query) => {
        if (name === 'searchCategory' && query.q === 'Song') return { collection: [song, slowed] };
        if (name === 'resolve' && query.url === 'https://soundcloud.com/slow/song-slowed') return slowed;
        return siteExtra(name, path, query);
    });
    // Slowed под «Не нравится», её аккаунт скрыт
    const exclusions = fakeExclusions([{ id: 557, title: 'Art - Song (Slowed)' }], [{ id: 902, title: 'Slow' }]);
    // Плейлист играет сайт, волна не запущена
    const playlist: FakeItem[] = [{ sound: { id: 555 } }, { sound: { id: 557 } }];
    site.setItems(playlist, 0);
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);

    rightClick(row.querySelector('.soundTitle__title')!);
    choose('dislike');
    await vi.advanceTimersByTimeAsync(100);
    expect(exclusions.set).toHaveBeenCalled();
    expect(site.player.getQueue().slice().map((item) => item.sound.id)).toEqual([555, 557]);

    // Ручное «Слушать следующим» ставит трек, даже если он под «Не нравится»
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('queue-next');
    await vi.advanceTimersByTimeAsync(100);
    expect(site.player.getQueue().slice().map((item) => item.sound.id)).toEqual([555, 555, 557]);

    rightClick(row.querySelector('.soundTitle__title')!);
    choose('versions');
    await vi.advanceTimersByTimeAsync(100);
    const dialog = document.querySelector<HTMLElement>('.scw-dialog')!;
    const lists = dialog.querySelectorAll('.scw-vlist');
    const ids = (list: Element): string[] => [...list.querySelectorAll<HTMLElement>('[data-act="version-play"]')].map((node) => node.dataset.track ?? '');
    expect(ids(lists[0])).toEqual(['555']);
    expect(ids(lists[1])).toEqual(['557']);
    dialog.querySelector<HTMLButtonElement>('[data-act="version-play"][data-track="557"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    const queued = site.player.replaceQueue.mock.calls[site.player.replaceQueue.mock.calls.length - 1][0] as FakeItem[];
    expect(queued.map((item) => item.sound.id)).toEqual([557]);
});

it('P7: «Скрыть другие версии» пишет семью с загрузчиком, меню меняется на «Показывать другие версии» и снимает отметку', async () => {
    fakeSite(relatedTracks, siteExtra);
    const bridge = fakeExclusions();
    const row = listRow();
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(100);
    rightClick(row.querySelector('.soundTitle__title')!);
    choose('hide-family');
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenCalledWith(77, 'family', { id: 555, title: 'Song', artist: 'Art', url: 'https://soundcloud.com/art/song', artistId: 900 }, true);
    expect(document.querySelector('.scw-toast')?.textContent).toBe('Other versions of this song won’t play in My Wave or the radar');
    rightClick(row.querySelector('.soundTitle__title')!);
    expect(menuActs()).toContain('show-family');
    choose('show-family');
    await vi.advanceTimersByTimeAsync(100);
    expect(bridge.set).toHaveBeenLastCalledWith(77, 'family', { id: 555 }, false);
    rightClick(row.querySelector('.soundTitle__title')!);
    expect(menuActs()).toContain('hide-family');
});

// «Моя музыка» (Э7): 12 лайков новыми первыми (303 это микс на 40 минут), свой плейлист 8 с общим с лайками 302
// и заготовками, сохранённый плейлист 9; мост настроек и слышанного в клиенте
const libTrack = (id: number, extra: Partial<WaveTrack> = {}): WaveTrack => ({
    id, kind: 'track', title: 'L' + id, duration: 200000, user_id: 500 + id, user: { id: 500 + id, username: 'U' + id }, permalink_url: 'https://soundcloud.com/u' + id + '/l' + id, ...extra,
});
const libLikes = Array.from({ length: 12 }, (_, i) => libTrack(301 + i, i === 2 ? { duration: 40 * 60000 } : {}));
const libAll = [...libLikes, libTrack(351), libTrack(352), libTrack(361), libTrack(362)];
function libraryExtra(history: Array<{ id: number; at: number }> = []): Extra {
    return (name, path, query) => {
        const id = Number((path as { id?: unknown }).id);
        if (name === 'soundLikesIds') return { collection: libLikes.map((track) => track.id) };
        if (name === 'trackBatch') return libAll.filter((track) => String(query.ids).split(',').includes(String(track.id)));
        if (name === 'playHistoryTracks') return { collection: history.map((entry) => ({ played_at: entry.at, track: libTrack(entry.id) })) };
        if (name === 'userPlaylistsWithoutAlbums') return { collection: [{ id: 8, title: 'Mine', track_count: 3 }] };
        if (name === 'playlistLikesIds') return { collection: [9] };
        if (name === 'playlist' && id === 8) return { id: 8, title: 'Mine', tracks: [libTrack(302), { id: 351, kind: 'track' }, { id: 352, kind: 'track' }] };
        if (name === 'playlist' && id === 9) return { id: 9, title: 'Saved', track_count: 2, tracks: [libTrack(361), libTrack(362)] };
        return undefined;
    };
}
function libraryBridge(setting: object | null = null, heard: number[] = []) {
    return { load: vi.fn(async () => setting), save: vi.fn(async () => true), heard: vi.fn(async () => heard) };
}
// Мост сессии и каталога: сохранённый снимок читается из loadSession, записанный виден в saveSession
function sessionStore() {
    return {
        loadSession: vi.fn(async (): Promise<PlaybackSnapshot | null> => null), saveSession: vi.fn<(user: number, snapshot: unknown) => Promise<boolean>>(async () => true),
        loadCatalog: vi.fn(async () => null), saveCatalog: vi.fn(async () => true), listMixes: vi.fn(async () => []), saveMix: vi.fn(), removeMix: vi.fn(async () => true),
    };
}
const queuedIds = (site: ReturnType<typeof fakeSite>): number[] => site.player.getQueue().slice().map((item) => item.sound.id);
// Источники за кнопкой «Источники»: закрытый выбор она открывает
const libChip = (key: string): HTMLButtonElement => {
    if (!document.querySelector('#sc-wave [data-act="lib-source"]')) document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-sources"]')!.click();
    return document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-source"][data-source="' + key + '"]')!;
};
const libMode = (mode: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-mode"][data-lmode="' + mode + '"]')!;

it('Э7: раздел над подборками, выбор источников и режим в настройках, «По порядку» играет лайки от новых, плейлист по порядку и миксы', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    const bridge = libraryBridge();
    Object.assign(window, { soundcloudAPI: { waveLibrary: bridge } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const box = (): Element => document.querySelector('#sc-wave .scw-lib')!;
    expect(box().previousElementSibling?.textContent).toBe('My music');
    // Блок одной строкой: источники раскрываются кнопкой, без галочек, выбранное отмечено нажатым
    expect(box().querySelector('[data-act="lib-source"]')).toBeNull();
    const sources = box().querySelector<HTMLButtonElement>('[data-act="lib-sources"]')!;
    expect(sources.getAttribute('aria-expanded')).toBe('false');
    sources.click();
    expect(box().querySelector('[data-act="lib-sources"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(box().querySelector('.scw-lib-pick input')).toBeNull();
    expect([...box().querySelectorAll<HTMLElement>('[data-act="lib-source"]')].map((node) => [node.dataset.source, node.textContent, node.getAttribute('aria-pressed')])).toEqual([
        ['likes', 'Likes12', 'true'], ['playlist:8', 'Mine3', 'false'], ['playlist:9', 'Saved2', 'false'],
    ]);
    expect(libMode('shuffle').getAttribute('aria-checked')).toBe('true');
    // Подсказка режима при наведении, без обрезки текста
    libMode('smart').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(400);
    expect(document.querySelector('.scw-tip.on')?.textContent).toBe('Like Shuffle, plus a similar track you don’t have yet after every three of yours');
    libChip('playlist:8').click();
    expect(bridge.save).toHaveBeenLastCalledWith({ mode: 'shuffle', pick: { 77: ['likes', 'playlist:8'] } });
    libMode('order').click();
    expect(bridge.save).toHaveBeenLastCalledWith({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } });
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 10)).toEqual([301, 302, 303, 304, 305, 306, 307, 308, 309, 310]);
    // Дальше по очереди оставшиеся лайки, трек плейлиста без повтора 302, потом похожие от пула
    site.setItems(site.player.getQueue().slice(), 7);
    await vi.advanceTimersByTimeAsync(1100);
    const ids = queuedIds(site);
    expect(ids.slice(10, 14)).toEqual([311, 312, 351, 352]);
    expect(ids.slice(14).every((id) => id > 1000)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('My music: Likes and Mine');
    site.setItems(site.player.getQueue().slice(), 12);
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector('#sc-wave .scw-why')?.textContent).toBe('From playlist Mine');
    expect(document.querySelector('#sc-wave [data-act="lib-play"]')?.getAttribute('aria-label')).toBe('Pause');
});

it('В7: смена режима, пока собирается план, и сразу «Слушать» играет новый режим без ложного «SoundCloud не ответил»', async () => {
    const base = libraryExtra();
    const site = fakeSite(relatedTracks, (name, path, query) =>
        name === 'playlist' && Number(path.id) === 8 ? new Promise((resolve) => setTimeout(() => resolve(base(name, path, query)), 3000)) : base(name, path, query));
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'shuffle', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    // Список открыт: план под «Перемешать» собирается, плейлист отвечает три секунды
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
    await vi.advanceTimersByTimeAsync(100);
    libMode('order').click();
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(8000);
    expect(document.querySelector('.scw-toast')?.textContent).not.toBe('Didn’t work: SoundCloud didn’t respond');
    expect(queuedIds(site).slice(0, 4)).toEqual([301, 302, 303, 304]);
});

it('В7: сохранённые плейлисты грузятся не больше четырёх разом, порядок списка как у сайта', async () => {
    const base = libraryExtra();
    const saved = Array.from({ length: 10 }, (_, i) => 20 + i);
    let open = 0;
    let most = 0;
    fakeSite(relatedTracks, (name, path, query) => {
        const id = Number(path.id);
        if (name === 'playlistLikesIds') return { collection: saved };
        if (name !== 'playlist' || !saved.includes(id)) return base(name, path, query);
        open++;
        most = Math.max(most, open);
        // Дальние отвечают раньше ближних: порядок списка не должен от этого зависеть
        return new Promise((resolve) => setTimeout(() => { open--; resolve({ id, title: 'S' + id, track_count: 1 }); }, 1000 - (id - 20) * 50));
    });
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge() } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    libChip('likes');
    await vi.advanceTimersByTimeAsync(5000);
    expect(most).toBe(4);
    const names = [...document.querySelectorAll<HTMLElement>('#sc-wave [data-act="lib-source"] .scw-lib-name')].map((node) => node.textContent);
    expect(names).toEqual(['Likes', 'Mine', ...saved.map((id) => 'S' + id)]);
});

it('В7: новый плейлист виден в «Источниках» без перезапуска: список старше минуты перечитывается фоном', async () => {
    const base = libraryExtra();
    let own = [{ id: 8, title: 'Mine', track_count: 3 }];
    const calls: string[] = [];
    fakeSite(relatedTracks, (name, path, query) => {
        calls.push(name + ':' + String(path.id ?? ''));
        return name === 'userPlaylistsWithoutAlbums' ? { collection: own } : base(name, path, query);
    });
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge() } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const names = (): Array<string | null> => [...document.querySelectorAll<HTMLElement>('#sc-wave [data-act="lib-source"]')].map((node) => node.textContent);
    const sources = (): void => document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-sources"]')!.click();
    sources();
    await vi.advanceTimersByTimeAsync(500);
    expect(names()).toEqual(['Likes12', 'Mine3', 'Saved2']);
    sources();
    own = [{ id: 8, title: 'Mine', track_count: 4 }, { id: 10, title: 'Fresh', track_count: 1 }];
    // Меньше минуты: список не перечитывается
    sources();
    await vi.advanceTimersByTimeAsync(500);
    expect(names()).toEqual(['Likes12', 'Mine3', 'Saved2']);
    sources();
    await vi.advanceTimersByTimeAsync(61000);
    calls.length = 0;
    sources();
    // Старый список сразу, новый после ответа сайта; сохранённый плейлист моложе 10 минут второй раз не спрашивается
    expect(names()).toEqual(['Likes12', 'Mine3', 'Saved2']);
    await vi.advanceTimersByTimeAsync(500);
    expect(names()).toEqual(['Likes12', 'Mine4', 'Fresh1', 'Saved2']);
    expect(calls).not.toContain('playlist:9');
});

it('В7: статус «Моей музыки» одним правилом: всё доступное и отдельно недоступное с подсказкой, без «N из M»', async () => {
    const base = libraryExtra();
    const extra = [libTrack(371, { policy: 'SNIP' }), libTrack(372, { policy: 'SNIP' }), libTrack(373, { policy: 'BLOCK' })];
    const site = fakeSite(relatedTracks, (name, path, query) => name === 'playlist' && Number(path.id) === 9
        ? { id: 9, title: 'Saved', track_count: 5, tracks: [libTrack(361), libTrack(362), ...extra] }
        : base(name, path, query));
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['playlist:9'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const status = (): HTMLElement => document.querySelector<HTMLElement>('#sc-wave .scw-lib .scw-mix-title > span')!;
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
    await vi.advanceTimersByTimeAsync(500);
    expect(status().textContent).toBe('2 tracks, 3 unavailable');
    expect(status().querySelector<HTMLElement>('.scw-lib-off')?.dataset.tip).toBe('Go+ previews and tracks blocked in your country: SoundCloud won’t play them in full');
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    site.setItems(site.player.getQueue().slice(), 1);
    await vi.advanceTimersByTimeAsync(1100);
    // Сыгранное не вычитается
    expect(status().textContent).toBe('Playing, 2 tracks, 3 unavailable');
});

it('Э7: в перемешивании слышанное за 3 дня (клиент и история сайта) в конце, «Не нравится» нет, артист не подряд', async () => {
    const now = Date.now();
    const site = fakeSite(relatedTracks, libraryExtra([{ id: 302, at: now - 3600000 }, { id: 311, at: now - 5 * 86400000 }]));
    const bridge = libraryBridge({ mode: 'shuffle', pick: { 77: ['likes', 'playlist:8'] } }, [301]);
    Object.assign(window, { soundcloudAPI: { waveLibrary: bridge, waveExclusions: { load: vi.fn(async () => ({ tracks: [{ id: 304, title: 'L304', artist: 'U304', url: '' }] })), set: vi.fn() } } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(bridge.heard).toHaveBeenCalledWith(77);
    site.setItems(site.player.getQueue().slice(), 7);
    await vi.advanceTimersByTimeAsync(1100);
    // 301 слышан в клиенте, 302 на сайте час назад: оба в конце; 304 «Не нравится»; 311 слышан пять дней назад и играет
    const allowed = [303, 305, 306, 307, 308, 309, 310, 311, 312, 351, 352];
    const own = queuedIds(site).slice(0, allowed.length);
    expect([...own].sort((a, b) => a - b)).toEqual(allowed);
    expect(queuedIds(site).slice(allowed.length, allowed.length + 2).sort((a, b) => a - b)).toEqual([301, 302]);
    expect(queuedIds(site)).not.toContain(304);
    const artists = own.map((id) => 500 + id);
    for (let i = 1; i < artists.length; i++) expect(artists[i]).not.toBe(artists[i - 1]);
});

it('Э7: если правило трёх дней выбило всё выбранное, перемешивание играет его целиком', async () => {
    fakeSite(relatedTracks, libraryExtra());
    const bridge = libraryBridge({ mode: 'shuffle', pick: { 77: ['likes', 'playlist:8'] } }, libAll.map((track) => track.id));
    Object.assign(window, { soundcloudAPI: { waveLibrary: bridge } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(document.querySelector('#sc-wave .scw-lib .scw-mix-title span')?.textContent).toBe('14 tracks');
    expect(document.querySelectorAll('#sc-wave .scw-lib .scw-row')).toHaveLength(14);
});

it('Э7: «Умное перемешивание» ставит после каждых трёх своих похожий трек, которого нет в лайках', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'smart', pick: { 77: ['likes'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    const ids = queuedIds(site).slice(0, 10);
    const liked = new Set(libLikes.map((track) => track.id));
    expect(ids.map((id) => liked.has(id))).toEqual([true, true, true, false, true, true, true, false, true, true]);
    site.setItems(site.player.getQueue().slice(), 3);
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector('#sc-wave .scw-why')?.textContent).toMatch(/^Similar to L3\d\d$/);
});

it('Э7: сессия хранит выбор, режим и оставшиеся номера без треков; после перезапуска пул собирается заново и идёт с того же места', async () => {
    fakeSite(relatedTracks, libraryExtra());
    const store = sessionStore();
    Object.assign(window, { soundcloudAPI: { library: store, waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    await (window as WaveWindow).__scSaveSession?.();
    const saved = store.saveSession.mock.calls[store.saveSession.mock.calls.length - 1][1] as PlaybackSnapshot;
    expect(saved.seed).toMatchObject({ kind: 'library', tracks: [], own: [], order: 'fixed', library: { pick: ['likes', 'playlist:8'], mode: 'order', left: [311, 312, 351, 352] } });
    window.dispatchEvent(new Event('pagehide'));

    // Перезапуск: в очереди два трека, впереди в сессии 351 и 311
    const restored: PlaybackSnapshot = {
        version: 1, at: Date.now(), index: 0, position: 1000, paused: true, active: true, mode: 'similar', genre: null, fallback: true,
        items: [libTrack(301), libTrack(302)].map((track) => ({ track, wave: true, explicit: false, reason: { kind: 'library', name: '' } })),
        seed: { kind: 'library', title: 'Likes, Mine', tracks: [], own: [], order: 'fixed', mode: 'similar', library: { pick: ['likes', 'playlist:8'], mode: 'order', left: [351, 311] } },
    };
    const again = fakeSite(relatedTracks, libraryExtra());
    store.loadSession.mockResolvedValue(restored);
    Object.assign(window, { soundcloudAPI: { library: store, waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(3000);
    expect(queuedIds(again).slice(0, 4)).toEqual([301, 302, 351, 311]);
    expect(again.player.isPlaying()).toBe(false);
});

it('Э7: смена режима во время игры пересобирает очередь после текущего трека из несыгранного', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    const store = sessionStore();
    Object.assign(window, { soundcloudAPI: { library: store, waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    site.setItems(site.player.getQueue().slice(), 1);
    await vi.advanceTimersByTimeAsync(1100);
    libMode('shuffle').click();
    await vi.advanceTimersByTimeAsync(2000);
    const ids = queuedIds(site);
    expect(ids.slice(0, 2)).toEqual([301, 302]);
    const pool = new Set([...libLikes.map((track) => track.id), 351, 352]);
    expect(ids.slice(2, 12).every((id) => pool.has(id) && id !== 301 && id !== 302)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    await (window as WaveWindow).__scSaveSession?.();
    const saved = store.saveSession.mock.calls[store.saveSession.mock.calls.length - 1][1] as PlaybackSnapshot;
    expect(saved.seed?.library?.mode).toBe('shuffle');
    expect(saved.seed?.library?.left).toHaveLength(2);
});

it('Э7: список пула со ссылками и меню по ПКМ до запуска, трек из списка играет первым, дальше план с него по кругу', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    const rows = [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-lib .scw-row')];
    expect(rows.map((row) => Number(row.dataset.track))).toEqual([301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312, 351, 352]);
    expect(rows[12].querySelector('a.scw-link')?.getAttribute('href')).toBe('/u351/l351');
    expect(document.querySelector('#sc-wave .scw-lib .scw-mix-title span')?.textContent).toBe('14 tracks');
    rightClick(rows[12].querySelector('b')!);
    expect(menuActs()).toContain('wave-track');
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    rows[12].click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 5)).toEqual([351, 352, 301, 302, 303]);
});

it('Э8: «Назад» после ссылки из «Моей музыки» возвращает прокрутку списка и страницы; заход на главную без «Назад» начинается сверху', async () => {
    fakeSite(relatedTracks, libraryExtra());
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes'] } }) } });
    const scrolled: number[] = [];
    let pageAt = 900;
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(((_x: number, y: number) => { scrolled.push(y); pageAt = y; }) as typeof window.scrollTo);
    const pageY = Object.getOwnPropertyDescriptor(window, 'scrollY');
    Object.defineProperty(window, 'scrollY', { configurable: true, get: () => pageAt });
    const onLink = (event: MouseEvent): void => {
        if (event.target instanceof HTMLAnchorElement && !event.target.closest('#sc-wave')) event.preventDefault();
    };
    document.addEventListener('click', onLink);
    try {
        window.eval(waveScript());
        await vi.advanceTimersByTimeAsync(2000);
        document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
        await vi.advanceTimersByTimeAsync(2000);
        const leave = async (pop: boolean): Promise<HTMLElement> => {
            const list = document.querySelector<HTMLElement>('#sc-wave .scw-lib-rows')!;
            list.scrollTop = 150;
            list.dispatchEvent(new Event('scroll'));
            pageAt = 900;
            list.querySelector<HTMLAnchorElement>('a.scw-link')!.click();
            if (pop) window.dispatchEvent(new PopStateEvent('popstate'));
            // Сайт уводит главную и возвращает её наверху: отсоединённый список прокрутку тоже не помнит
            pageAt = 0;
            const section = document.getElementById('sc-wave')!;
            section.remove();
            list.scrollTop = 0;
            await vi.advanceTimersByTimeAsync(400);
            return document.querySelector<HTMLElement>('#sc-wave .scw-lib-rows')!;
        };
        expect((await leave(true)).scrollTop).toBe(150);
        expect(scrolled).toContain(900);
        await vi.advanceTimersByTimeAsync(6000);
        scrolled.length = 0;
        expect((await leave(false)).scrollTop).toBe(150);
        expect(scrolled).toEqual([]);
    } finally {
        document.removeEventListener('click', onLink);
        if (pageY) Object.defineProperty(window, 'scrollY', pageY);
        else Reflect.deleteProperty(window, 'scrollY');
        scrollTo.mockRestore();
    }
});

it('Э8: сыгранное волной раньше не выпадает из «Моей музыки» при новом запуске', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes', 'playlist:8'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 3)).toEqual([301, 302, 303]);
    // Волна уже отдала сайту 301-310; запуск с трека из списка всё равно проходит пул целиком
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-list"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLElement>('#sc-wave .scw-lib .scw-row[data-track="351"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 5)).toEqual([351, 352, 301, 302, 303]);
});

// Случай владельца 26.09.2026: играли лайки, выбор сменили на альбом, а играющее не менялось без нового запуска.
// Теперь выбор меняет играющее на ходу: трек доигрывает, поставленное вручную остаётся, впереди новый выбор
it('«Моя музыка»: смена выбора во время игры меняет только то, что впереди; играющий и поставленный вручную трек остаются', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    const store = sessionStore();
    Object.assign(window, { soundcloudAPI: { library: store, waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    const play = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!;
    const title = (): string => document.querySelector('#sc-wave .scw-lib .scw-mix-title b')?.textContent ?? '';
    const here = (): string[] => [...document.querySelectorAll<HTMLElement>('#sc-wave .scw-lib-here')].map((node) => node.closest<HTMLElement>('[data-source]')?.dataset.source ?? '');
    play().click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 3)).toEqual([301, 302, 303]);
    // Играет 302, следующим вручную поставлен чужой трек
    const queue = site.player.getQueue().slice();
    site.setItems([...queue.slice(0, 2), { sound: { id: 999 }, explicit: true }, ...queue.slice(2)], 1);
    await vi.advanceTimersByTimeAsync(1100);
    libChip('playlist:8').click();
    expect(here()).toEqual(['likes']);
    // Пересборка не сразу: несколько щелчков подряд дают одну
    expect(queuedIds(site).slice(0, 4)).toEqual([301, 302, 999, 303]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 13)).toEqual([301, 302, 999, 303, 304, 305, 306, 307, 308, 309, 310, 311, 312]);
    expect(site.player.getCurrentSound()?.id).toBe(302);
    expect(site.player.isPlaying()).toBe(true);
    expect(title()).toBe('Likes and Mine');
    expect(play().getAttribute('aria-label')).toBe('Pause');
    // Сняли источник играющего трека: 302 доигрывает, впереди только Mine без уже сыгранного 302
    libChip('likes').click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 5)).toEqual([301, 302, 999, 351, 352]);
    expect(title()).toBe('Mine');
    expect(here()).toEqual(['playlist:8']);
    expect(document.querySelector('#sc-wave .scw-hint')?.textContent).toBe('My music: Mine');
    // Сняли всё: очередь не трогается, пока не выбран новый источник
    libChip('playlist:8').click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 5)).toEqual([301, 302, 999, 351, 352]);
    expect(title()).toBe('Mine');
    libChip('playlist:9').click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 5)).toEqual([301, 302, 999, 361, 362]);
    expect(site.player.getCurrentSound()?.id).toBe(302);
    await (window as WaveWindow).__scSaveSession?.();
    const saved = store.saveSession.mock.calls[store.saveSession.mock.calls.length - 1][1] as PlaybackSnapshot;
    expect(saved.seed).toMatchObject({ kind: 'library', title: 'Saved', library: { pick: ['playlist:9'], mode: 'order' } });
});

it('«Моя музыка»: режим после смены выбора перемешивает уже новый выбор', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    Object.assign(window, { soundcloudAPI: { waveLibrary: libraryBridge({ mode: 'order', pick: { 77: ['likes'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(2000);
    document.querySelector<HTMLButtonElement>('#sc-wave [data-act="lib-play"]')!.click();
    await vi.advanceTimersByTimeAsync(2000);
    libChip('playlist:9').click();
    libChip('likes').click();
    await vi.advanceTimersByTimeAsync(2000);
    expect(queuedIds(site).slice(0, 3)).toEqual([301, 361, 362]);
    libMode('shuffle').click();
    await vi.advanceTimersByTimeAsync(2000);
    const ids = queuedIds(site);
    expect(ids[0]).toBe(301);
    expect([...ids.slice(1, 3)].sort((a, b) => a - b)).toEqual([361, 362]);
});

it('«Моя музыка»: смена режима сразу после перезапуска пересобирает очередь, даже если настройка разошлась с сессией', async () => {
    const site = fakeSite(relatedTracks, libraryExtra());
    const store = sessionStore();
    // В сессии «По порядку», в настройке «Перемешать»: раньше плана для такой сессии не было, и смена режима молчала
    store.loadSession.mockResolvedValue({
        version: 1, at: Date.now(), index: 0, position: 1000, paused: true, active: true, mode: 'similar', genre: null, fallback: true,
        items: [libTrack(301), libTrack(302), libTrack(303)].map((track) => ({ track, wave: true, explicit: false, reason: { kind: 'library', name: '' } })),
        seed: { kind: 'library', title: 'Likes', tracks: [], own: [], order: 'fixed', mode: 'similar', library: { pick: ['likes'], mode: 'order', left: [304, 305, 306] } },
    });
    Object.assign(window, { soundcloudAPI: { library: store, waveLibrary: libraryBridge({ mode: 'shuffle', pick: { 77: ['likes'] } }) } });
    window.eval(waveScript());
    await vi.advanceTimersByTimeAsync(3000);
    expect(queuedIds(site).slice(0, 3)).toEqual([301, 302, 303]);
    // Сессия встала на паузе: статус не говорит «Играет»; число это весь выбор, а не хвост сессии
    expect(document.querySelector('#sc-wave .scw-lib .scw-mix-title span')?.textContent).toBe('Paused, 12 tracks');
    libMode('order').click();
    await vi.advanceTimersByTimeAsync(2000);
    // Играет 301: впереди весь несыгранный пул по порядку, а не прежний хвост сессии
    expect(queuedIds(site).slice(0, 11)).toEqual([301, 302, 303, 304, 305, 306, 307, 308, 309, 310, 311]);
    expect(site.player.isPlaying()).toBe(false);
});
