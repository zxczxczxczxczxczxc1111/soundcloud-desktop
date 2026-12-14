let scPanelSession;
let scPanelFontsInstalled = false;
// Сохраняем исходный метод до загрузки сценариев сайта.
const scPanelShadow = Function.prototype.call.bind(Element.prototype.attachShadow);

function scPanelNode(tag, className = '', text = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
}

function scPanelButton(text, className) {
    const button = scPanelNode('button', className, text);
    button.type = 'button';
    return button;
}

function scPanelCloseButton(label) {
    const button = scPanelButton('', 'icon-btn');
    button.setAttribute('aria-label', label);
    button.title = label;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const icon = document.createElementNS(svg.namespaceURI, 'path');
    icon.setAttribute('d', 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z');
    svg.append(icon);
    button.append(svg);
    return button;
}

function scPanelFonts() {
    if (scPanelFontsInstalled || typeof FontFace !== 'function' || !document.fonts) return;
    scPanelFontsInstalled = true;
    const ranges = ['U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116',
        'U+0000-024F, U+0300-0304, U+2000-206F, U+20AC, U+2190-2199, U+2212, U+FFFD'];
    scPanelSpec.fonts.forEach((base64, index) => {
        const font = new FontFace('Volna Panels Onest', 'url(data:font/woff2;base64,' + base64 + ')',
            { weight: '100 900', display: 'swap', unicodeRange: ranges[index] });
        document.fonts.add(font);
        font.load().catch(() => document.fonts.delete(font));
    });
}

function scPanelStyle(root, kind) {
    const css = scPanelSpec.css[kind] + '\n' + scPanelSpec.css.panel;
    if ('adoptedStyleSheets' in root && typeof CSSStyleSheet === 'function' &&
        typeof CSSStyleSheet.prototype.replaceSync === 'function') {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        root.adoptedStyleSheets = [sheet];
    } else {
        const style = scPanelNode('style', '', css);
        root.append(style);
    }
}

function scPanelLoginVisible() {
    const auth = '.auth-modal, dialog[open]:has(input[type="password"]), [role="dialog"]:has(input[type="password"]), form:has(input[type="password"])';
    return [...document.querySelectorAll(auth)].some(item =>
        !item.closest('[hidden], [aria-hidden="true"]') && item.getClientRects().length > 0 &&
        getComputedStyle(item).visibility !== 'hidden');
}

async function scPanelUser(fresh = false) {
    const value = scPanelTransport ? scPanelTransport.user() : await scUser(fresh);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

function scPanelAllowed() {
    return scPanelTransport ? scPanelTransport.allowed() : typeof scAllowed !== 'function' || scAllowed();
}

function scPanelAccountLink() {
    return document.querySelector('.header__userNavUsernameButton[href], .header__userNav a[data-menu-name="profile"][href]')
        ?.getAttribute('href') || '';
}

function scOpenPanel(kind) {
    if (kind !== 'settings' && kind !== 'history') return false;
    if (scPanelSession?.kind === kind) {
        scPanelSession.close();
        return true;
    }
    if (!document.body || !scPanelAllowed() || scPanelLoginVisible()) return false;
    scPanelSession?.close();
    const previousFocus = document.activeElement;
    const mountedBody = document.body;
    const openedAt = window.location.href;
    const host = scPanelNode('div');
    host.id = 'volna-client-panel';
    const root = scPanelShadow(host, { mode: 'closed' });
    const dialog = scPanelNode('dialog', 'sc-panel-shell sc-panel-' + kind);
    const page = scPanelNode('div', 'sc-panel-page');
    page.lang = scSettings().siteLanguage;
    const region = scPanelNode('div', 'sc-panel-body visible');
    dialog.setAttribute('aria-labelledby', 'volna-panel-title');
    if (scSettings().reduceMotion) page.classList.add('reduce-motion');
    page.append(region);
    dialog.append(page);
    root.append(dialog);
    scPanelStyle(root, kind);
    scPanelFonts();
    const controller = new AbortController();
    let closed = false;
    let checked = false;
    let checkingUser = false;
    let owner = null;
    let accountLink = '';
    const samePage = () => document.body === mountedBody && window.location.href === openedAt && scPanelAllowed();
    const observer = new MutationObserver(records => {
        if (!host.isConnected || !samePage()) {
            close();
        } else if (!checked && records.some(record => !host.contains(record.target))) {
            checked = true;
            queueMicrotask(() => {
                checked = false;
                if (!closed) verifyPage();
            });
        }
    });
    const session = {
        kind, root, dialog, page, body: region, close, signal: controller.signal,
        active: () => !closed && host.isConnected && samePage(),
        bindUser(user) {
            if (!session.active()) return false;
            if (owner === null) {
                owner = user;
                accountLink = scPanelAccountLink();
            } else if (owner !== user || accountLink !== scPanelAccountLink()) {
                close();
                return false;
            }
            return true;
        },
        on(target, event, listener) {
            target.addEventListener(event, listener, { signal: controller.signal });
        },
    };

    function close(silent = false) {
        if (closed) return;
        closed = true;
        controller.abort();
        observer.disconnect();
        window.clearInterval(guard);
        unsubscribeUser?.();
        const focusWasHere = document.activeElement === host;
        if (dialog.open && typeof dialog.close === 'function') dialog.close();
        host.remove();
        if (scPanelSession === session) scPanelSession = undefined;
        if (silent !== true) scPanelTransport?.close(true);
        if (focusWasHere && previousFocus?.isConnected && samePage() && !scPanelLoginVisible()) {
            previousFocus.focus({ preventScroll: true });
        }
    }

    function verifyPage() {
        if (!session.active() || scPanelLoginVisible() || (owner !== null && scPanelAccountLink() !== accountLink)) {
            close();
        }
    }

    async function verifyAccount() {
        verifyPage();
        if (closed || document.hidden || owner === null || checkingUser) return;
        checkingUser = true;
        try {
            const user = await scPanelUser();
            if (!closed && user !== owner) close();
        } catch {
            close();
        } finally {
            checkingUser = false;
        }
    }

    const subscribeUser = scPanelTransport?.subscribeUser || (typeof scSubscribeUser === 'function' && scSubscribeUser);
    const unsubscribeUser = subscribeUser ? subscribeUser(user => {
        if (owner !== null && user !== owner) close();
    }) : undefined;
    const guard = window.setInterval(unsubscribeUser ? verifyPage : verifyAccount, 1000);
    scPanelSession = session;
    mountedBody.append(host);
    observer.observe(mountedBody, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'aria-hidden', 'href'] });
    observer.observe(document.documentElement, { childList: true });
    session.on(window, 'popstate', verifyPage);
    session.on(window, 'hashchange', verifyPage);
    if (window.navigation) session.on(window.navigation, 'currententrychange', verifyPage);
    session.on(document, 'visibilitychange', verifyAccount);
    session.on(dialog, 'cancel', event => { event.preventDefault(); close(); });
    session.on(dialog, 'click', event => { if (event.target === dialog) close(); });
    session.on(dialog, 'keydown', event => {
        if (kind === 'settings' && event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault();
            close();
        }
        event.stopPropagation();
    });
    try {
        if (scPanelTransport?.proxyRecovery()) scMountProxyRecovery(session);
        else if (kind === 'settings') scMountSettings(session);
        else scMountHistory(session);
        if (typeof dialog.showModal === 'function') dialog.showModal();
        else dialog.setAttribute('open', '');
        return true;
    } catch {
        close();
        console.warn('Не удалось открыть панель клиента');
        return false;
    }
}

function scMountProxyRecovery(session) {
    const { body, close } = session;
    const text = (ru, en) => session.page.lang === 'en' ? en : ru;
    const card = scPanelNode('div', 'dialog volna-proxy-recovery');
    const head = scPanelNode('header', 'dialog-head head-row');
    const title = scPanelNode('h1', '', text('Подключение', 'Connection'));
    title.id = 'volna-panel-title';
    const exit = scPanelCloseButton(text('Закрыть', 'Close'));
    session.on(exit, 'click', close);
    head.append(title, exit);
    const content = scPanelNode('div', 'dialog-body');
    const description = scPanelNode('p', 'volna-proxy-recovery-description', text(
        'Не удалось загрузить SoundCloud. Проверь подключение или отключи прокси.',
        'Could not load SoundCloud. Check your connection or turn off the proxy.'));
    description.id = 'volna-proxy-recovery-description';
    session.dialog.setAttribute('aria-describedby', description.id);
    const target = scPanelNode('div', 'volna-desktop-area');
    content.append(description, target);
    card.append(head, content);
    body.append(card);
    scDesktopSettings(session, scSettingsLabel).show('proxyRecovery', target);
}

function scPanelCover(url) {
    return typeof url === 'string' && url.length <= 2048 &&
        /^https:\/\/i[1-4]\.sndcdn\.com\/[a-z0-9_./%+~-]+$/i.test(url) ? url : '';
}

function scHistoryMarkup(view, markup) {
    if (typeof view.setHTML === 'function') {
        view.setHTML(markup, { sanitizer: { removeElements: ['a', 'base', 'embed', 'form', 'iframe', 'link', 'object', 'script', 'style'],
            removeAttributes: ['href', 'srcset'] } });
    } else {
        // Разметку создал локальный рендерер. Значения из журнала экранированы, CDN проверен выше.
        view.innerHTML = markup;
    }
    for (const element of view.querySelectorAll('[data-volna-style]')) {
        const style = element.dataset.volnaStyle;
        if (/^(?:(?:width|height|bottom):\d{1,3}(?:\.\d)?%|margin-top:\d{1,2}px|background:var\(--h[0-5]\)|background:linear-gradient\(135deg,#[\da-f]{6},#[\da-f]{6}\)|grid-template-columns:repeat\(\d{1,2},minmax\(0,1fr\)\))$/i.test(style)) {
            const colon = style.indexOf(':');
            element.style.setProperty(style.slice(0, colon), style.slice(colon + 1));
        }
    }
    const title = view.querySelector('h1');
    if (title) title.id = 'volna-panel-title';
}

function scHistoryTrackPath(path) {
    return typeof path === 'string' && /^\/[a-z\d_-]+\/[a-z\d_-]+$/i.test(path);
}

function scHistoryTrackMenu(session, view, tip, run) {
    const { dialog, body, root, page } = session;
    const text = (ru, en) => page.lang === 'en' ? en : ru;
    const menu = scPanelNode('div', 'volna-history-track-menu');
    menu.id = 'volna-history-track-menu';
    menu.setAttribute('role', 'menu');
    menu.hidden = true;
    const status = scPanelNode('div', 'volna-history-track-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    body.append(menu, status);
    let origin, statusTimer, dismissedByPointer, scrollLeft, scrollTop;
    let busy = false;

    function dismiss(restoreFocus = false) {
        if (!origin) return;
        const row = origin;
        origin = null;
        row.removeAttribute('aria-expanded');
        row.removeAttribute('aria-controls');
        menu.hidden = true;
        if (restoreFocus && view.contains(row)) row.focus({ preventScroll: true });
    }

    function announce(message, transient = true) {
        window.clearTimeout(statusTimer);
        status.textContent = message;
        if (transient) statusTimer = window.setTimeout(() => { status.textContent = ''; }, 4500);
    }

    function open(event, keyboard) {
        const row = event.target.closest?.('.play[data-path]');
        if (!event.isTrusted || !view.contains(row) || !scHistoryTrackPath(row.dataset.path) || !session.active()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (busy) return;
        dismiss();
        origin = row;
        scrollLeft = view.scrollLeft;
        scrollTop = view.scrollTop;
        tip.hidden = true;
        menu.setAttribute('aria-label', text('Действия с треком', 'Track actions'));
        const buttons = [
            ['', text('Слушать', 'Play'), 'M5 3l10 5-10 5z'],
            ['next', text('Слушать следующим', 'Play next'), 'M2 4h7M2 8h7M2 12h5m5-5v6m-3-3h6'],
            ['last', text('В конец очереди', 'Add to end of queue'), 'M2 4h12M2 8h12M2 12h5m5-2v5m-2.5-2.5h5'],
        ].map(([action, label, glyph]) => {
            const button = scPanelButton('', 'volna-history-track-item');
            button.tabIndex = -1;
            button.setAttribute('role', 'menuitem');
            button.dataset.queueAction = action;
            const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('viewBox', '0 0 16 16');
            svg.setAttribute('aria-hidden', 'true');
            const icon = document.createElementNS(svg.namespaceURI, 'path');
            icon.setAttribute('d', glyph);
            if (action) {
                icon.setAttribute('fill', 'none');
                icon.setAttribute('stroke', 'currentColor');
                icon.setAttribute('stroke-linecap', 'round');
                icon.setAttribute('stroke-width', '1.35');
            } else icon.setAttribute('fill', 'currentColor');
            svg.append(icon);
            button.append(svg, scPanelNode('span', '', label));
            return button;
        });
        menu.replaceChildren(...buttons);
        row.setAttribute('aria-expanded', 'true');
        row.setAttribute('aria-controls', menu.id);
        menu.hidden = false;
        const limit = dialog.getBoundingClientRect();
        const anchor = row.getBoundingClientRect();
        const x = keyboard ? anchor.left + 8 : event.clientX;
        const y = keyboard ? anchor.bottom : event.clientY;
        menu.style.left = Math.max(limit.left + 8, Math.min(x, limit.right - menu.offsetWidth - 8)) + 'px';
        menu.style.top = Math.max(limit.top + 8, Math.min(y, limit.bottom - menu.offsetHeight - 8)) + 'px';
        buttons[0].focus({ preventScroll: true });
    }

    session.on(view, 'contextmenu', event => open(event, false));
    session.on(body, 'keydown', event => {
        if (!event.isTrusted) return;
        if (!origin) {
            if (!event.repeat && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) open(event, true);
            return;
        }
        if (!['Escape', 'Tab', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.key === 'Escape' || event.key === 'Tab') {
            dismiss(true);
            return;
        }
        const items = [...menu.children];
        const current = items.indexOf(root.activeElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
            (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next].focus({ preventScroll: true });
    });
    session.on(menu, 'click', async event => {
        const button = event.target.closest('[data-queue-action]');
        if (!event.isTrusted || busy || !origin || !menu.contains(button) || !view.contains(origin)) return;
        const action = button.dataset.queueAction;
        const path = origin.dataset.path;
        busy = true;
        dismiss(true);
        announce(action ? text('Добавляю в очередь…', 'Adding to queue…') :
            text('Включаю трек…', 'Starting playback…'), false);
        try {
            const result = await run(path, action);
            if (!session.active()) return;
            if (action && result === 'queued') {
                announce(action === 'next' ? text('Добавлено следующим', 'Added to play next') :
                    text('Добавлено в конец очереди', 'Added to the end of the queue'));
                return;
            }
            if (!action && result === 'played') {
                announce(text('Трек включён', 'Playback started'));
                return;
            }
        } catch {
            if (!session.active()) return;
        } finally {
            busy = false;
        }
        announce(action ? text('Не удалось добавить трек в очередь', 'Could not add the track to the queue') :
            text('Не удалось включить трек', 'Could not play the track'));
    });
    session.on(dialog, 'pointerdown', event => {
        dismissedByPointer = event.button === 0 && origin && !menu.contains(event.target) ? event.target : null;
        if (origin && !menu.contains(event.target)) dismiss();
    });
    dialog.addEventListener('click', event => {
        if (event.detail > 0 && event.target === dismissedByPointer) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
        dismissedByPointer = null;
    }, { capture: true, signal: session.signal });
    session.on(view, 'scroll', () => {
        if (view.scrollLeft !== scrollLeft || view.scrollTop !== scrollTop) dismiss(true);
    });
    session.on(window, 'resize', () => dismiss(true));
    session.signal.addEventListener('abort', () => window.clearTimeout(statusTimer), { once: true });
    return target => {
        if (target !== view) return;
        if (origin && !view.contains(origin)) dismiss();
        for (const row of view.querySelectorAll('.play[data-path]')) {
            if (scHistoryTrackPath(row.dataset.path)) row.setAttribute('aria-haspopup', 'menu');
        }
    };
}

function scMountHistory(session) {
    const { body, root, page, close } = session;
    const view = scPanelNode('main', 'hv');
    view.id = 'view';
    const tip = scPanelNode('div', 'tip');
    tip.id = 'tip';
    tip.setAttribute('role', 'tooltip');
    tip.hidden = true;
    body.append(view, tip);
    if (scSettings().reduceMotion) page.classList.add('reduce-motion');
    const listeners = new Map();
    const timed = new Set();
    let user;
    const recap = !!scPanelTransport;
    const exportRecap = recap && !scPanelTransport.qa();
    const week = (year, number) => Number.isSafeInteger(year) && year >= 1970 && year < 2100 &&
        Number.isSafeInteger(number) && number >= 1 && number <= 53;

    function showFailure() {
        if (!session.active()) return;
        const alert = scPanelNode('div', 'empty wide', scSettings().siteLanguage === 'en'
            ? 'Could not load listening history' : 'Историю не удалось открыть');
        alert.setAttribute('role', 'alert');
        const exit = scPanelButton(scSettings().siteLanguage === 'en' ? 'Close history' : 'Закрыть историю', 'link');
        session.on(exit, 'click', close);
        alert.append(exit);
        view.replaceChildren(alert);
    }

    function requireActive() {
        if (!session.active()) throw new Error('Панель закрыта');
    }

    async function request(channel, args) {
        requireActive();
        const current = await scPanelUser();
        requireActive();
        if (user === undefined) user = current;
        if (!session.bindUser(current) || user !== current || !current) throw new Error('Аккаунт истории изменился');
        const result = await scPanelRequest(user, channel, args);
        requireActive();
        if (!session.bindUser(await scPanelUser())) throw new Error('Аккаунт истории изменился');
        requireActive();
        return result;
    }

    async function fillMissing() {
        let changed = false;
        for (let round = 0; round < 10 && session.active(); round++) {
            const ids = await request('history:missing', []);
            if (!Array.isArray(ids) || !ids.length || ids.length > 200) break;
            const result = await request('history:lookup', [ids]);
            if (!Array.isArray(result?.asked) || !Array.isArray(result.tracks)) break;
            const wanted = new Set(ids);
            const asked = result.asked.filter(id => wanted.has(id));
            if (!asked.length) break;
            if (await request('history:resolve', [asked, result.tracks])) changed = true;
            if (asked.length < ids.length) break;
        }
        if (changed && session.active()) await listeners.get('history:changed')?.();
    }

    const api = {
        async invoke(channel, ...args) {
            requireActive();
            if (channel === 'history:init') {
                user = await scPanelUser(true);
                requireActive();
                if (!session.bindUser(user)) throw new Error('Аккаунт истории изменился');
                const initial = user ? await request(channel, []) : { signedIn: false };
                if (scPanelTransport && initial.signedIn && !scPanelTransport.qa()) {
                    void fillMissing().catch(() => {
                        if (session.active()) panelLog.warn('Не удалось дополнить названия в истории');
                    });
                }
                const prefs = scSettings();
                return { signedIn: initial.signedIn === true, playing: scPanelTransport?.playing() ||
                        (Number.isSafeInteger(initial.playing) ? initial.playing : 0),
                    language: prefs.siteLanguage, reduceMotion: prefs.reduceMotion, recap: recap && initial.recap === true,
                    recapPending: recap && initial.recapPending === true };
            }
            if (channel === 'history:play') {
                if (!scHistoryTrackPath(args[0]) || !user ||
                    !session.bindUser(await scPanelUser())) return 'not-ready';
                if (args.length === 2 && scPanelTransport && ['next', 'last'].includes(args[1])) return request(channel, args);
                if (args.length !== 1) return 'not-ready';
                if (!scPanelTransport) return window.__scOpenTrack?.(args[0], false) || 'not-ready';
                return request(channel, [args[0]]);
            }
            if (['history:overview', 'history:day', 'history:wave'].includes(channel)) {
                const [from, to] = args;
                if (!(from === null && channel !== 'history:day' || Number.isFinite(from)) ||
                    !Number.isFinite(to) || (from !== null && from >= to)) throw new Error('Неверный период истории');
                return request(channel, [from, to]);
            }
            if (channel === 'history:search' && typeof args[0] === 'string' && args[0].length <= 250) {
                return request(channel, [args[0]]);
            }
            if (channel === 'history:taste') return request(channel, []);
            if (channel === 'history:recap-copy' || channel === 'history:recap-save') {
                const [image, year, number] = args;
                if (!exportRecap || typeof image !== 'string' || image.length > 10 * 1024 * 1024 ||
                    !/^data:image\/png;base64,[a-z\d+/]+=*$/i.test(image)) throw new Error('Выгрузка сводки недоступна');
                if (channel === 'history:recap-copy') return request(channel, [image]);
                if (!week(year, number)) throw new Error('Неверная неделя сводки');
                const result = await request(channel, [image, year, number]);
                return result === true || result?.ok === true ? 'saved' : result;
            }
            if (channel === 'history:taste-remove') {
                const [kind, key, removed] = args;
                const valid = kind === 'artist' ? Number.isSafeInteger(key) && key > 0 :
                    kind === 'tag' && typeof key === 'string' && key.length > 0 && key.length <= 200 && !key.includes('\0');
                if (valid && typeof removed === 'boolean') return request(channel, [kind, key, removed]);
            }
            throw new Error('Действие истории недоступно');
        },
        send(channel, path, number) {
            if (!session.active()) return;
            if (channel === 'history:close') close();
            if (channel === 'history:recap-seen' && recap && week(path, number)) {
                request(channel, [path, number]).catch(() => panelLog.warn('Не удалось отметить просмотр сводки'));
            }
            if (channel === 'history:artist' && typeof path === 'string' && /^\/[a-z\d_-]+$/i.test(path)) {
                if (scPanelTransport ? scPanelTransport.action('navigate', path) : window.__scNavigate?.(path)) close();
            }
        },
        on(channel, listener) {
            if (['history:language','history:now','history:changed'].includes(channel)) listeners.set(channel, listener);
        },
    };
    const unsubscribe = scSubscribeSettings((settings, key) => {
        if (key === 'siteLanguage') listeners.get('history:language')?.(settings.siteLanguage);
        if (key === 'reduceMotion') page.classList.toggle('reduce-motion', settings.reduceMotion);
    });
    const unsubscribeTrack = scPanelTransport?.subscribeTrack(track => listeners.get('history:now')?.(track));
    session.signal.addEventListener('abort', () => {
        unsubscribe();
        unsubscribeTrack?.();
        for (const timer of timed) window.clearTimeout(timer);
        timed.clear();
    }, { once: true });
    const panelDocument = {
        documentElement: page,
        body,
        fonts: document.fonts || { load: async () => [] },
        get activeElement() { return root.activeElement; },
        set title(text) { session.dialog.setAttribute('aria-label', text); },
        getElementById: id => root.getElementById(id),
        createElement: tag => document.createElement(tag),
        addEventListener: (event, listener) => session.on(body, event, listener),
    };
    const panelWindow = {
        get innerWidth() { return window.innerWidth; },
        get localStorage() { return window.localStorage; },
        Image: window.Image,
        matchMedia: query => window.matchMedia?.(query) || { matches: false },
        setTimeout(callback, delay) {
            const timer = window.setTimeout(() => {
                timed.delete(timer);
                if (session.active()) void callback();
            }, delay);
            timed.add(timer);
            return timer;
        },
        clearTimeout(timer) {
            timed.delete(timer);
            window.clearTimeout(timer);
        },
    };
    const logMessage = message => { if (session.active()) console.warn(message); };
    const panelLog = { error: logMessage, warn: logMessage };
    const decorate = scPanelTransport ? scHistoryTrackMenu(session, view, tip, (path, action) =>
        action ? api.invoke('history:play', path, action) : api.invoke('history:play', path)) : null;
    const render = decorate ? (target, markup) => {
        scHistoryMarkup(target, markup);
        decorate(target);
    } : scHistoryMarkup;
    scLegacyHistory(panelDocument, panelWindow, api, render, scPanelCover, session.active, showFailure,
        recap, exportRecap, panelLog);
}
