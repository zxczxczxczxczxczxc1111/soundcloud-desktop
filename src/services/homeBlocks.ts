// Блоки главной, которые скрываются в F1. Значение настройки true значит «показан»
export const HOME_BLOCK_KEYS = [
    'homeWave',
    'homeMore',
    'homeRecent',
    'homeMixed',
    'homeStations',
    'homeTrending',
    'homeMade',
    'homeCurated',
    'homeAlbums',
    'homeLiked',
    'homeBuzzing',
    'homeVoiceNotes',
    'homeNewMusic',
    'homeOther',
    'homeNewTracks',
    'homeFollow',
    'homeLikes',
    'homeHistory',
    'homeMobile',
] as const;
export type HomeBlockKey = (typeof HOME_BLOCK_KEYS)[number];
type HomeBlockVisibility = (key: HomeBlockKey) => boolean;

export const HOME_SDUI_SELECTOR = '.l-main > .l-content .homeSduiEmbed';

// Полки слева метит скрипт страницы по заголовку, блоки справа узнаются по классу.
// По умолчанию главная это волна и лайки справа: волна с подборками заменяет полки сайта
const HOME_BLOCK_TARGETS: Record<HomeBlockKey, { shown: boolean; selectors: string[] }> = {
    homeWave: { shown: true, selectors: ['#sc-wave'] },
    homeMore: { shown: false, selectors: ['[data-sc-shelf="more"]'] },
    homeRecent: { shown: false, selectors: ['[data-sc-shelf="recent"]'] },
    homeMixed: { shown: false, selectors: ['[data-sc-shelf="mixed"]'] },
    homeStations: { shown: false, selectors: ['[data-sc-shelf="stations"]'] },
    homeTrending: { shown: false, selectors: ['[data-sc-shelf="trending"]'] },
    homeMade: { shown: false, selectors: ['[data-sc-shelf="made"]'] },
    homeCurated: { shown: false, selectors: ['[data-sc-shelf="curated"]'] },
    homeAlbums: { shown: false, selectors: ['[data-sc-shelf="albums"]'] },
    homeLiked: { shown: false, selectors: ['[data-sc-shelf="liked"]'] },
    homeBuzzing: { shown: false, selectors: ['[data-sc-shelf="buzzing"]'] },
    homeVoiceNotes: { shown: false, selectors: ['[data-sc-shelf="voicenotes"]'] },
    homeNewMusic: { shown: false, selectors: ['[data-sc-shelf="newmusic"]'] },
    homeOther: { shown: false, selectors: ['[data-sc-shelf="other"]'] },
    homeNewTracks: { shown: false, selectors: ['.l-sidebar-right .artistShortcutsModule'] },
    homeFollow: { shown: false, selectors: ['.l-sidebar-right .whoToFollowModule'] },
    homeLikes: { shown: true, selectors: ['.l-sidebar-right .likesModule'] },
    homeHistory: { shown: false, selectors: ['.l-sidebar-right .historyModule'] },
    homeMobile: { shown: false, selectors: ['.l-sidebar-right .mobileApps', '.l-sidebar-right .l-footer'] },
};

export const homeBlockDefaults = Object.fromEntries(
    HOME_BLOCK_KEYS.map((key) => [key, HOME_BLOCK_TARGETS[key].shown]),
) as Record<HomeBlockKey, boolean>;
const homeShelfKeys = HOME_BLOCK_KEYS.filter((key) => HOME_BLOCK_TARGETS[key].selectors.some((selector) => selector.startsWith('[data-sc-shelf=')));
const isShownByDefault: HomeBlockVisibility = (key) => homeBlockDefaults[key];

export function isHomeBlockKey(key: unknown): key is HomeBlockKey {
    return typeof key === 'string' && (HOME_BLOCK_KEYS as readonly string[]).includes(key);
}

// Правая колонка такая же в ленте, поэтому правила действуют только под меткой главной.
// Все полки сайта выключены: заготовка загрузки полок ведёт в пустоту и тоже прячется
export function homeBlocksCss(isShown: HomeBlockVisibility): string {
    const hidden = HOME_BLOCK_KEYS.filter((key) => !isShown(key)).flatMap((key) => HOME_BLOCK_TARGETS[key].selectors.map((selector) => 'html[data-sc-home] ' + selector));
    if (homeShelfKeys.every((key) => !isShown(key))) hidden.push('html[data-sc-home] ' + HOME_SDUI_SELECTOR, 'html[data-sc-home] .modular-home-mixed-selection>.loading');
    return hidden.length ? hidden.join(',') + '{display:none!important}' : '';
}

function homeFrameCss(isShown: HomeBlockVisibility): string {
    const hidden = homeShelfKeys.filter((key) => !isShown(key)).flatMap((key) => HOME_BLOCK_TARGETS[key].selectors);
    return hidden.length ? hidden.join(',') + '{display:none!important}' : '';
}

interface HomeWindow extends Window {
    __disposeHomePage?: () => void;
    __scHomeFrameCss?: (css: string) => void;
    __scSiteTranslation?: { language?: string };
}

// Скрипт страницы: метка главной на html, метки полок по серверному заголовку и перевод серверных подписей полок
export function installHomePage(sduiSelector?: string, frameCss = ''): void {
    const host = window as HomeWindow;
    host.__disposeHomePage?.();
    const translate = host.__scSiteTranslation?.language === 'ru';
    const root = document.documentElement;
    const who = (name: string | undefined): string => (!name ? '' : ' ' + (name.toLowerCase() === 'you' ? 'тебя' : name));
    // [полка, заголовок с сервера, перевод, распознавание после перевода]
    const shelves: Array<[string, RegExp, (tail?: string) => string, RegExp]> = [
        ['more', /^More of what you like$/i, () => 'Больше того, что тебе нравится', /^Больше того, что тебе нравится$/i],
        ['recent', /^Recently played$/i, () => 'Недавно играло', /^Недавно играло$/i],
        ['mixed', /^Mixed for(?: (.+))?$/i, (tail) => 'Миксы для' + who(tail), /^Миксы для(?: .+)?$/i],
        ['stations', /^Discover with Stations$/i, () => 'Станции', /^Станции$/i],
        ['trending', /^Trending by genre$/i, () => 'В тренде по жанрам', /^В тренде по жанрам$/i],
        ['made', /^Made for(?: (.+))?$/i, (tail) => 'Для' + who(tail), /^Для(?: .+)?$/i],
        ['curated', /^Curated by SoundCloud$/i, () => 'Подборки SoundCloud', /^Подборки SoundCloud$/i],
        ['albums', /^Albums for(?: (.+))?$/i, (tail) => 'Альбомы для' + who(tail), /^Альбомы для(?: .+)?$/i],
        ['liked', /^Liked by(?: (people you follow))?$/i, (tail) => tail ? 'Лайкнули те, за кем ты следишь' : 'Лайкнули', /^Лайкнули(?: те, за кем ты следишь)?$/i],
        ['buzzing', /^Artists to watch out for$/i, () => 'Артисты, за которыми стоит следить', /^Артисты, за которыми стоит следить$/i],
        ['voicenotes', /^(?:Exclusive )?Voice Notes$/i, () => 'Голосовые от артистов', /^Голосовые от артистов$/i],
        ['newmusic', /^New Music From(?: (.+))?$/i, (tail) => 'Новая музыка от' + (tail ? ' ' + tail : ''), /^Новая музыка от(?: .+)?$/i],
    ];
    const captions: Record<string, string> = {
        'Artist station': 'Станция артиста',
        'Track station': 'Станция трека',
        Trending: 'В тренде',
        'New releases based on your taste. Updated every day': 'Новинки под твой вкус. Обновляется каждый день',
        'The best of SoundCloud just for you. Updated every Monday': 'Лучшее на SoundCloud для тебя. Обновляется по понедельникам',
    };
    const frameTitles = new Map([
        ['Your Discoveries', 'Твои открытия'],
        ['Your Favorites', 'Твоё избранное'],
    ]);
    const headings: Array<[RegExp, (match: RegExpMatchArray) => string]> = [
        [/^(.+)'s Picks$/, (match) => 'Выбор ' + match[1]],
        [/^Related tracks: (.+)$/, (match) => 'Похожие на: ' + match[1]],
        [/^Your Mix (\d+)$/, (match) => 'Твой микс ' + match[1]],
    ];
    const clean = (text: string | null): string => (text ?? '').replace(/\s+/g, ' ').trim();
    // Меняются только текстовые узлы: в заголовке бывают ссылки и значки сайта
    const rewrite = (element: Element, change: (text: string) => string | null): void => {
        const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
            const node = walker.currentNode;
            const text = clean(node.nodeValue);
            const next = text ? change(text) : null;
            if (next !== null && next !== text && node.nodeValue) node.nodeValue = node.nodeValue.replace(text, next);
        }
    };
    const translateTitle = (text: string): string | null => {
        for (const [, pattern, russian] of shelves) {
            const match = pattern.exec(text);
            if (match) return russian(match[1]);
        }
        return null;
    };
    const translateHeading = (text: string): string | null => {
        for (const [pattern, russian] of headings) {
            const match = pattern.exec(text);
            if (match) return russian(match);
        }
        return null;
    };
    const translateCaption = (text: string): string | null => Object.prototype.hasOwnProperty.call(captions, text) ? captions[text] : null;

    function updateFrameShelves(doc: Document): void {
        // SDUI ставит секции прямо в колонку домашнего региона. Заголовок и подпись лежат в шапке секции.
        for (const section of doc.querySelectorAll('div[role="region"][tabindex="-1"] > div > section')) {
            const title = section.querySelector(':scope > div > div > h2');
            const text = clean(title?.textContent ?? null);
            const key = shelves.find(([, english, , russian]) => english.test(text) || russian.test(text))?.[0] ?? 'other';
            if (section.getAttribute('data-sc-shelf') !== key) section.setAttribute('data-sc-shelf', key);
            if (!translate) continue;
            if (title) rewrite(title, (value) => translateTitle(value) ?? frameTitles.get(value) ?? null);
            const caption = section.querySelector(':scope > div > div > p');
            if (caption) rewrite(caption, translateCaption);
        }
    }

    let watchedFrame: HTMLIFrameElement | null = null;
    let frameObserver: MutationObserver | undefined;
    let frameStyle: HTMLStyleElement | undefined;
    function updateFrameDocument(): void {
        const doc = watchedFrame?.contentDocument;
        if (frameStyle?.ownerDocument === doc && frameStyle?.isConnected) return;
        frameObserver?.disconnect();
        frameStyle?.remove();
        frameObserver = undefined;
        frameStyle = undefined;
        if (!doc?.head || doc.location.origin !== location.origin || doc.location.pathname !== '/n/embeds/home-sdui') return;
        frameStyle = doc.createElement('style');
        frameStyle.id = 'sc-home-embed-blocks';
        frameStyle.textContent = frameCss;
        doc.head.append(frameStyle);
        updateFrameShelves(doc);
        frameObserver = new MutationObserver(() => updateFrameShelves(doc));
        frameObserver.observe(doc, { childList: true, subtree: true, characterData: true });
    }

    function watchFrame(next: HTMLIFrameElement | null): void {
        if (next === watchedFrame) return;
        watchedFrame?.removeEventListener('load', updateFrameDocument);
        watchedFrame = next;
        watchedFrame?.addEventListener('load', updateFrameDocument);
        updateFrameDocument();
    }

    function update(): void {
        const home = location.pathname === '/discover' || location.pathname === '/';
        if (root.hasAttribute('data-sc-home') !== home) root.toggleAttribute('data-sc-home', home);
        watchFrame(home && sduiSelector ? document.querySelector<HTMLIFrameElement>(sduiSelector + ' iframe.webiEmbeddedModuleIframe') : null);
        if (!home) return;
        for (const item of document.querySelectorAll('li.mixedModularHome__item:not([data-sc-shelf])')) {
            const title = clean(item.querySelector('.mixedSelectionModule__titleText')?.textContent ?? null);
            const shelf = title && shelves.find(([, pattern]) => pattern.test(title));
            // Новые полки сайта управляются общим переключателем, независимо от их заголовка.
            if (title) item.setAttribute('data-sc-shelf', shelf ? shelf[0] : 'other');
        }
        if (!translate) return;
        for (const title of document.querySelectorAll('li.mixedModularHome__item .mixedSelectionModule__titleText')) rewrite(title, translateTitle);
        for (const caption of document.querySelectorAll('li.mixedModularHome__item .playableTile__usernameHeading'))
            rewrite(caption, translateCaption);
        for (const heading of document.querySelectorAll('li.mixedModularHome__item .playableTile__heading')) rewrite(heading, translateHeading);
    }

    let frame = 0;
    const schedule = (): void => {
        // Кадр анимации идёт до отрисовки, поэтому скрытая полка не мелькает
        if (!frame) frame = requestAnimationFrame(() => {
            frame = 0;
            try {
                update();
            } catch (error) {
                console.error('Главная: не удалось разметить блоки', error);
            }
        });
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true, attributeFilter: ['data-sc-home'] });
    window.addEventListener('popstate', schedule);
    const dispose = (): void => {
        observer.disconnect();
        watchFrame(null);
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        window.removeEventListener('popstate', schedule);
        window.removeEventListener('pagehide', dispose);
        root.removeAttribute('data-sc-home');
        delete host.__scHomeFrameCss;
        delete host.__disposeHomePage;
    };
    host.__disposeHomePage = dispose;
    host.__scHomeFrameCss = (css) => {
        if (frameCss === css) return;
        frameCss = css;
        if (frameStyle) frameStyle.textContent = css;
    };
    window.addEventListener('pagehide', dispose, { once: true });
    update();
}

export function homePageScript(isShown: HomeBlockVisibility = isShownByDefault): string {
    return '(' + installHomePage.toString() + ')(' + JSON.stringify(HOME_SDUI_SELECTOR) + ',' + JSON.stringify(homeFrameCss(isShown)) + ');';
}

export function homeFrameSettingsScript(isShown: HomeBlockVisibility): string {
    return 'window.__scHomeFrameCss?.(' + JSON.stringify(homeFrameCss(isShown)) + ');';
}
