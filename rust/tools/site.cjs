'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const read = file => fs.readFileSync(file, 'utf8');
const withoutMap = text => text.replace(/^\/\/# sourceMappingURL=.*$/gm, '');

function once(text, fragment, replacement) {
    const at = text.indexOf(fragment);
    if (at === -1 || text.indexOf(fragment, at + fragment.length) !== -1) {
        throw new Error('В исходном скрипте изменилась сигнатура: ' + fragment);
    }
    return text.slice(0, at) + replacement + text.slice(at + fragment.length);
}

function booleanScript(make, name) {
    const off = make(false);
    const on = make(true);
    let start = 0;
    while (start < off.length && off[start] === on[start]) start++;
    if (off.slice(start, start + 5) !== 'false' || on.slice(start, start + 4) !== 'true' ||
        off.slice(start + 5) !== on.slice(start + 4)) throw new Error('Изменилась настройка ' + name);
    return `(${name}) => {\n${off.slice(0, start)}${name}${off.slice(start + 5)}\n}`;
}

function compiledModule(text, returned, before = '') {
    return `(() => {\nconst exports = {};\n${before}\n${withoutMap(text)}\nreturn ${returned};\n})()`;
}

function watchSpa(script, listener, refresh) {
    const add = "window.addEventListener('popstate', " + listener + ");";
    const remove = "window.removeEventListener('popstate', " + listener + ");";
    return once(once(script, add, add + "\n    window.navigation?.addEventListener('currententrychange', " + refresh + ");"),
        remove, remove + "\n        window.navigation?.removeEventListener('currententrychange', " + refresh + ");");
}

function adaptHomeScript(script) {
    script = watchSpa(script, 'schedule', 'schedule');
    script = once(script, '    function update() {', `    let legacyHome = null;
    const shelfTitles = new MutationObserver(records => {
        if (records.some(({ target }) => target.parentElement?.closest('.mixedSelectionModule__titleText'))) schedule();
    });
    function update() {`);
    script = once(script, '        if (!home)\n            return;', `        const nextHome = home
            ? document.querySelector('.l-content .modular-home-mixed-selection:not(.latestUpload)') : null;
        if (legacyHome !== nextHome) {
            shelfTitles.disconnect();
            legacyHome = nextHome;
            if (legacyHome) shelfTitles.observe(legacyHome, { subtree: true, characterData: true });
        }
        if (!home) return;`);
    script = once(script, "li.mixedModularHome__item:not([data-sc-shelf])", "li.mixedModularHome__item");
    script = once(script, `            const shelf = title && shelves.find(([, pattern]) => pattern.test(title));
            // Новые полки сайта управляются общим переключателем, независимо от их заголовка.
            if (title)
                item.setAttribute('data-sc-shelf', shelf ? shelf[0] : 'other');`,
        `            if (!title) continue;
            const shelf = shelves.find(([, english, , russian]) => english.test(title) || russian.test(title));
            const key = shelf ? shelf[0] : 'other';
            if (item.getAttribute('data-sc-shelf') !== key) item.setAttribute('data-sc-shelf', key);`);
    return once(script, '        observer.disconnect();', '        observer.disconnect();\n        shelfTitles.disconnect();');
}

function adaptWaveScript(script, quiet) {
    const replacements = [
        ['    const save = () => persist(true);', `    let checkpointed = false;
    const checkpoint = write => {
        if (!restored || restoring || checkpointed) return false;
        const snapshot = host.snapshot();
        checkpointed = !!snapshot && write(snapshot);
        return checkpointed;
    };
    const save = () => persist(true);`],
        ['    async function persist(force) {', '    async function persist(force) {\n        if (checkpointed) return;'],
        ['if (id && !await host.library.saveSession(id, snapshot))',
            'if (!checkpointed && id && !await host.library.saveSession(id, snapshot))'],
        ['return { ready, add, addMany, addFuture, toggle, save, tick, dispose };',
            'return { ready, add, addMany, addFuture, toggle, save, checkpoint, tick, dispose };'],
        ['host.__scSaveSession = () => queueControls.save();', `host.__scSaveSession = () => queueControls.save();
    if (typeof scInstallWaveCheckpoint === 'function') {
        scInstallWaveCheckpoint(user => queueControls.checkpoint(snapshot =>
            scCheckpoint(user, 'soundcloud:library:saveSession', [user, snapshot])));
    }`],
        ['"quiet":' + JSON.stringify(quiet), '"quiet":options'],
        ['"resume":false', '"language":language,"resume":typeof scResumePlayback === "function" && scResumePlayback()'],
        [', installPlaybackPage, installPlaybackRecovery);',
            `, installPlaybackPage, installPlaybackRecovery,
       typeof scSubscribeWindowHidden === 'function' && typeof scIsWindowHidden === 'function'
           ? { hidden: scIsWindowHidden, subscribe: scSubscribeWindowHidden } : undefined);`],
        ["const T = config.texts[host.__scSiteTranslation?.language === 'ru' ? 'ru' : 'en'];", 'const T = config.texts[config.language];'],
        ["kind: 'moment', title: typeof card.title === 'string' ? card.title : '', sub: typeof card.sub === 'string' ? card.sub : '',",
            `kind: 'moment', title: scCachedMomentLabel(T, entry.day, entry.slot),
                    sub: scMixGenreTitle(Array.isArray(card.labels)
                        ? card.labels.filter(label => typeof label === 'string' && label).slice(0, 2)
                        : scMixGenreParts(typeof card.sub === 'string' ? card.sub : '', [], value => genreMain(value).key), T, genreEnglish),`],
        [`const [a, b] = [...genres.values()].sort((x, y) => y.count - x.count).map((entry) => capital(entry.label));
        const sub = a && b ? fillText(T.groupAnd, { a, b }) : a ?? '';
        return { kind: 'moment', title: momentName(now), sub,`,
        `const labels = [...genres.values()].sort((x, y) => y.count - x.count).slice(0, 2).map((entry) => capital(entry.label));
        return { kind: 'moment', title: momentName(now), sub: scMixGenreTitle(labels, T, genreEnglish), labels,`],
        ['if (entry.ids.length)\n                cards.push(entry);',
            `if (entry.ids.length) {
                if (entry.kind === 'group') entry.title = scMixGenreTitle(scMixGenreParts(entry.title, entry.keys, value => genreMain(value).key), T, genreEnglish);
                cards.push(entry);
            }`],
        ['const [a, b] = group.labels.map(capital);', 'const title = scMixGenreTitle(group.labels.slice(0, 2).map(capital), T, genreEnglish);'],
        ['title: b ? fillText(T.groupAnd, { a, b }) : a,', 'title,'],
        ["return card.title.split(T.groupAnd.replace('{a}', '').replace('{b}', '')).join(', ');",
            "return scMixGenreParts(card.title, card.keys, value => genreMain(value).key).join(', ');"],
        ['seed = saved.seed;', `seed = saved.seed;
        if (seed?.kind === 'group') seed = { ...seed, title: scRestoredMixTitle(seed.title, T, config.texts, value => genreMain(value).key, genreEnglish) };
        else if (seed?.kind === 'daily') seed = { ...seed, title: T.shelfDaily };
        else if (seed?.kind === 'forgotten') seed = { ...seed, title: T.shelfForgotten };
        else if (seed?.kind === 'liked') seed = { ...seed, title: T.shelfLiked };`],
        ["node.dataset.card = String(index);\n        node.classList.toggle('on', playing);",
            "node.dataset.card = String(index);\n        node.dataset.kind = kind;\n        node.classList.toggle('on', playing);"],
        ["'#sc-wave .scw-card-open{display:block;width:100%;min-width:0;text-align:left}',",
            `'#sc-wave .scw-card-open{display:block;width:100%;min-width:0;text-align:left}',
        '#sc-wave .scw-card[data-kind="moment"] .scw-face b{font-size:clamp(8px,10.5cqi,23px);text-wrap:balance;overflow-wrap:anywhere}',
        '@media(max-width:520px){#sc-wave .scw-card-over{container-type:inline-size}#sc-wave .scw-card .scw-card-play{right:4px;bottom:4px;width:clamp(24px,44cqi,32px);height:auto;aspect-ratio:1}#sc-wave .scw-card-play svg{width:14px;height:14px}}',`],
        ['const cut = (node) => !!node && node.scrollWidth > node.clientWidth + 1;',
            'const cut = (node) => !!node && (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1);'],
        ['if (!hint && !lines.some(cut))', "if (!hint && !lines.some(cut) && !cut(target.querySelector('.scw-face b')))"],
        [`if (next === myMusic.mode)
            return;
        myMusic = { mode: next, pick: myMusic.pick };`,
        `if (next === myMusic.mode && (!playingLibrary() || core.seed()?.library?.mode === next || rebuilding))
            return;
        myMusic = { mode: next, pick: myMusic.pick };`],
        ['function render(rowsAt, libraryAt) {', `function render(rowsAt, libraryAt) {
        if (typeof scReportLibraryMode === 'function') scReportLibraryMode();`],
        ['disposed = true;\n        dispatcher.dispose();', `disposed = true;
        if (typeof scReportLibraryMode === 'function') scReportLibraryMode();
        dispatcher.dispose();`],
        ['function playingLibrary() {', `if (typeof scBindLibraryMode === 'function') {
        const nextMode = Object.freeze({ order: 'shuffle', shuffle: 'smart', smart: 'order' });
        const read = () => {
            if (core.disposed() || !playingLibrary()) return null;
            const mode = rebuilding ? myMusic.mode : core.seed()?.library?.mode;
            return Object.hasOwn(nextMode, mode) ? mode : null;
        };
        scBindLibraryMode({
            read,
            cycle(expected) {
                const mode = read();
                if (mode === null || expected !== mode) return false;
                setLibraryMode(nextMode[mode]);
                return true;
            },
        });
    }
    function playingLibrary() {`],
        ['async function request(name, path, query) {', 'async function request(name, path, query, keepEnvelope = false) {'],
        ['return result.body;\n    }\n    function call(name, path, query)', 'return keepEnvelope ? result : result.body;\n    }\n    function call(name, path, query)'],
        ['async function openTrack(path, go = true) {\n        const request = ++openRequest;',
            `async function openTrack(path, go = true, guard = () => true) {
        if (!guard()) return 'superseded';
        const request = ++openRequest;`],
        [`if (current && trackPath(current.attributes?.permalink_url) === path.toLowerCase()) {
            if (!player.isPlaying())`, `if (current && trackPath(current.attributes?.permalink_url) === path.toLowerCase()) {
            if (!guard()) return 'superseded';
            if (!player.isPlaying())`],
        ["return request === openRequest ? 'failed' : 'superseded';", "return request === openRequest && guard() ? 'failed' : 'superseded';"],
        ['if (disposed || request !== openRequest || player.getCurrentQueueItem() !== previous)',
            'if (disposed || request !== openRequest || player.getCurrentQueueItem() !== previous || !guard())'],
        [`item.release?.();
        player.replaceQueue([item], 0);
        player.playCurrent({ userInitiated: true });
        return 'played';`, `item.release?.();
        if (!guard()) return 'superseded';
        player.replaceQueue([item], 0);
        if (!guard()) return 'superseded';
        player.playCurrent({ userInitiated: true });
        return 'played';`],
        ['    host.__scOpenTrack = openTrack;', `    host.__scOpenTrack = openTrack;
    const unbindHistoryQueue = typeof scBindHistoryQueue === 'function'
        ? scBindHistoryQueue(async (path, next, guard) => {
            if (disposed || !guard()) return 'superseded';
            if (!scCleanPath(path, true)) return 'unavailable';
            const currentPlayer = player;
            const queue = currentPlayer?.getQueue();
            const index = currentPlayer?.getQueueState()?.currentIndex;
            const item = currentPlayer?.getCurrentQueueItem();
            const sound = currentPlayer?.getCurrentSound();
            if (!api || !SoundModel || !currentPlayer || !queue || !Number.isSafeInteger(index) || index < 0 ||
                !item || !sound || item.sound !== sound || currentPlayer.getState('globalPlayLock') ||
                !scMusicUrl(sound.attributes?.permalink_url, true) || sound.isBlocked?.() ||
                sound.isPlayable?.() === false || sound.isSnippetized?.()) return 'not-ready';
            const stillCurrent = () => !disposed && guard() && player === currentPlayer &&
                player.getQueue() === queue && player.getQueueState()?.currentIndex === index &&
                player.getCurrentQueueItem() === item && player.getCurrentSound() === sound &&
                !player.getState('globalPlayLock');
            const url = 'https://soundcloud.com' + path;
            try {
                const track = asTrack(await resolveUrl(url));
                if (!stillCurrent()) return 'superseded';
                const permalink = typeof track?.permalink_url === 'string' ? track.permalink_url.toLowerCase() : '';
                if (!Number.isSafeInteger(track?.id) || track.id < 1 ||
                    (track.kind != null && track.kind !== 'track') ||
                    (track.sharing != null && track.sharing !== 'public') ||
                    (permalink !== url.toLowerCase() && permalink !== url.toLowerCase() + '/')) return 'unavailable';
                return queueControls.addFuture(track, next, stillCurrent);
            } catch {
                return stillCurrent() ? 'failed' : 'superseded';
            }
        }) : null;`],
        ['        delete host.__scOpenTrack;', '        unbindHistoryQueue?.();\n        delete host.__scOpenTrack;'],
        ['host.__scResolveTracks = async (ids) => {\n        if (!api || !Array.isArray(ids))',
            'host.__scResolveTracks = async (ids, guard = () => true) => {\n        if (!api || disposed || !Array.isArray(ids) || !guard())'],
        [`for (const track of collection(await call('trackBatch', {}, { ids: part.join(',') })).map(asTrack)) {
                    if (!track)
                        continue;`, `if (disposed || !guard()) return null;
                const response = await dispatcher.user(() => request('trackBatch', {}, { ids: part.join(',') }, true));
                if (!guard() || disposed) return null;
                const body = response?.body;
                const rows = Array.isArray(body) ? body : body?.collection;
                const hasError = value => value?.ok === false || value?.success === false || value?.error ||
                    (value?.status !== undefined && !/^2[0-9]{2}$/.test(String(value.status))) ||
                    (Array.isArray(value?.errors) ? value.errors.length > 0 : value?.errors);
                if (hasError(response) || hasError(body) || !Array.isArray(rows) ||
                    rows.some(row => !part.includes(asTrack(row)?.id))) {
                    throw new Error('Сайт не подтвердил пачку треков истории');
                }
                for (const track of rows) {`],
        ['return { asked, tracks };', 'return !disposed && guard() ? { asked, tracks } : null;'],
    ];
    for (const [constant, key] of [
        ['STORE_KEY', 'scDesktopWave'], ['PINS_KEY', 'scDesktopWavePins'],
        ['MOODS_KEY', 'scDesktopWaveMoods'], ['PLAYLIST_MOODS_KEY', 'scDesktopWavePlaylistMoods'],
    ]) replacements.push([`const ${constant} = '${key}';`,
        `const ${constant} = scWavePreferenceKey(owner, '${key}');`]);
    for (const [before, after] of replacements) script = once(script, before, after);
    // У обычной SPA-навигации нет popstate. Отдельная подписка не помечает переход как «Назад».
    return watchSpa(script, 'onPop', 'scheduleMount');
}

module.exports = function buildSite({ legacy, source }) {
    if (!path.isAbsolute(legacy ?? '') || !path.isAbsolute(source ?? '')) {
        throw new Error('Нужны абсолютные пути к tsc и src версии 0.16.2');
    }
    const desktop = path.resolve(__dirname, '../../package.json');
    const ts = createRequire(desktop)('typescript');
    const requireLegacy = createRequire(path.join(legacy, '__volna_site__.cjs'));
    const file = (root, relative) => path.join(root, relative);
    const legacyText = relative => read(file(legacy, relative));
    const parse = fileName => ts.createSourceFile(fileName, read(fileName), ts.ScriptTarget.Latest, true);
    const fn = (tree, name) => {
        const found = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
        if (!found?.body) throw new Error('Не найдена функция ' + name);
        return found;
    };

    // Берём функцию и форму API из preload, не выполняя его верхний уровень с IPC Electron.
    const preload = parse(file(legacy, 'preload.js'));
    const expose = preload.statements.flatMap(node => ts.isExpressionStatement(node) ? [node.expression] : [])
        .find(node => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'exposeInMainWorld' && node.arguments[0]?.text === 'soundcloudAPI');
    const apiObject = expose?.arguments[1];
    if (!apiObject || !ts.isObjectLiteralExpression(apiObject) ||
        !ts.isPropertyAccessExpression(expose.expression.expression)) throw new Error('Не найден API старого preload');
    const electronName = expose.expression.expression.expression;
    if (!ts.isIdentifier(electronName)) throw new Error('Изменился импорт Electron');
    const translate = fn(preload, 'installSiteTranslation').getText(preload);

    const main = parse(file(source, 'main.ts'));
    const arrayInJoin = expression => {
        if (!expression || !ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression) ||
            expression.expression.name.text !== 'join' || !ts.isArrayLiteralExpression(expression.expression.expression)) {
            throw new Error('Изменилась сборка стилей страницы');
        }
        return expression.expression.expression.elements;
    };
    const rules = arrayInJoin(fn(main, 'hiddenBlocksCSS').body.statements.find(ts.isReturnStatement)?.expression)
        .filter(ts.isConditionalExpression).map(node => {
            const setting = node.condition;
            if (!ts.isCallExpression(setting) || !ts.isStringLiteral(setting.arguments[0])) {
                throw new Error('Изменилась настройка стилей страницы');
            }
            const value = node.whenTrue;
            const css = ts.isStringLiteral(value) ? value.text :
                (ts.isIdentifier(value) && value.text === 'ARTIST_TOOLS_CSS'
                    ? requireLegacy('./services/pageFeatures.js').ARTIST_TOOLS_CSS : null);
            if (typeof css !== 'string') throw new Error('Не найден стиль ' + setting.arguments[0].text);
            return [setting.arguments[0].text, setting.arguments[1]?.kind !== ts.SyntaxKind.FalseKeyword, css];
        });
    const themeDeclaration = fn(main, 'applyThemeToContent').body.statements.filter(ts.isVariableStatement)
        .flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText(main) === 'css');
    const theme = arrayInJoin(themeDeclaration?.initializer).filter(ts.isStringLiteral).map(node => node.text).join('\n');

    const home = requireLegacy('./services/homeBlocks.js');
    const makeShuffle = requireLegacy('./services/fullShuffle.js').fullShuffleScript;
    const makeMotion = requireLegacy('./services/pageMotion.js').pageMotionScript;
    const { waveScript } = requireLegacy('./services/wave.js');
    const { searchLinkScript } = requireLegacy('./services/searchLink.js');
    const { getSiteDictionary } = requireLegacy('./services/siteDictionary.js');
    const { siteRequires } = requireLegacy('./services/siteModules.js');
    const { executePageCommand } = requireLegacy('./services/playbackController.js');
    const { installMediaControls } = requireLegacy('./services/mediaControls.js');
    const { installAudioMonitor } = requireLegacy('./services/audioMonitorService.js');
    const audio = once(once(installAudioMonitor.toString(), 'function installAudioMonitor()',
        'function installAudioMonitor(onSnapshot)'), 'host.__soundCloudMonitor = { dispose };',
        `host.__soundCloudMonitor = { dispose };
    onSnapshot(() => { bind(); return read(); });`);
    const waveMarker = { edges: false, crossfade: 65111 };
    const wave = adaptWaveScript(waveScript(false, waveMarker), waveMarker);
    const timeout = compiledModule(legacyText('utils/withTimeout.js'), 'exports');
    const radar = once(legacyText('services/radarSchedule.js'), 'require("../utils/withTimeout")', 'siteTimeout');

    return `
${read(path.join(__dirname, '../src/site/mix-labels.js'))}
${read(path.join(__dirname, '../src/site/wave-preferences.js'))}
const scLegacySite = (() => {
    const siteTimeout = ${timeout};
    return {
        timeout: siteTimeout.withTimeout,
        radar: ${compiledModule(radar, 'exports')},
        home: ${compiledModule(legacyText('services/homeBlocks.js'), '{ defaults: exports.homeBlockDefaults, css: exports.homeBlocksCss, frame: homeFrameCss }')},
        theme: ${JSON.stringify(theme)},
        rules: ${JSON.stringify(rules)},
        dictionary: ${JSON.stringify(getSiteDictionary())},
        translate: (${translate}),
        requires: (${siteRequires}),
        playback: (${executePageCommand}),
        media: (${installMediaControls}),
        audio: (${audio}),
        makeApi(ipcRenderer) {
            const ${electronName.text} = { ipcRenderer };
            return ${apiObject.getText(preload)};
        },
        homePage() { ${adaptHomeScript(home.homePageScript(() => true))} },
        motion: ${booleanScript(makeMotion, 'reduce')},
        shuffle: ${booleanScript(makeShuffle, 'enabled')},
        wave(options, language, owner) { ${wave} },
        search() { ${once(searchLinkScript(), 'location.assign(link);',
            "if (link.startsWith('https://on.soundcloud.com/')) scShortLink(link); else location.assign(link);")} },
    };
})();
${read(path.join(__dirname, '../src/site/runtime.js'))}
`;
};
