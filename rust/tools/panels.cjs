'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const local = path.join(__dirname, '../src/panels');
const read = (base, file) => fs.readFileSync(path.join(base, file), 'utf8').replace(/\r\n/g, '\n');

function replace(source, oldText, newText) {
    if (source.indexOf(oldText) < 0 || source.indexOf(oldText) !== source.lastIndexOf(oldText)) {
        throw new Error('В старой панели изменилась строка: ' + oldText);
    }
    return source.replace(oldText, () => newText);
}

function adaptHistory(source) {
    let result = source;
    const edits = [
        ['    const api = window.historyAPI;\n', ''],
        ["state.signedIn && !state.query ? periodSeg() + (state.loaded && !state.failed ? recapButton() : '') : ''", "state.signedIn && state.loaded && !state.failed && !state.query ? periodSeg() + (panelRecap ? recapButton() : '') : ''"],
        [`        view.innerHTML = '<div class="wrap">' + head(tools) + body + '</div>';`, `        panelRender(view, '<div class="wrap">' + head(tools) + body + '</div>');`],
        ['    function render(keepScroll) {', '    function render(keepScroll) {\n        if (!panelActive()) return;'],
        ['        setLanguage(document.documentElement.lang);', '        setLanguage(document.documentElement.lang);\n        render(false);'],
        ['    start();', '    start().catch(panelError);'],
        ["    const bigArt = (url) => url.replace(/-large\\.(jpg|png)$/, '-t300x300.$1');", "    const bigArt = (url) => panelCover(url).replace(/-large\\.(jpg|png)$/, '-t300x300.$1');"],
        [`    const art = (url, cls) => (url ? '<img class="' + cls + '" src="' + esc(url) + '" alt="" loading="lazy">' : '<span class="' + cls + '" aria-hidden="true"></span>');`,
            `    const art = (url, cls) => {
        const cover = panelCover(url);
        return cover ? '<img class="' + cls + '" src="' + esc(cover) + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '<span class="' + cls + '" aria-hidden="true"></span>';
    };`],
        [`                const cover = a.artwork ? '<img src="' + esc(bigArt(a.artwork)) + '" alt="" loading="lazy">' : '';`, "                const cover = art(bigArt(a.artwork), 'artist-avatar');"],
        [" + r.id : '';", " + esc(r.id) : '';"],
        [" + e.plays + '</span></span>' +", " + esc(e.plays) + '</span></span>' +"],
        [" + s.plays + '</td>' +", " + esc(s.plays) + '</td>' +"],
        [" + s.likes + '</td></tr>'", " + esc(s.likes) + '</td></tr>'"],
        [" + v + '</b><span>' + esc(l)", " + esc(v) + '</b><span>' + esc(l)"],
        ["        if (data.drop || data.restore) {", "        if (data.drop || data.restore) {\n            if (!event.isTrusted) return;"],
        ["        if (data.artist) return api.send('history:artist', data.artist);", "        if (event.isTrusted && data.artist) return api.send('history:artist', data.artist);"],
        ["        if (data.path) return play(data.path, data.id);", "        if (event.isTrusted && data.path) return play(data.path, data.id);"],
        ["    document.addEventListener('keydown', (event) => {\n", "    document.addEventListener('keydown', (event) => {\n        if (!event.isTrusted) return;\n"],
        ["        state.query = event.target.value.trim();", "        state.query = event.target.value.trim().slice(0, 250);\n        searchToken++;"],
        ["            searchEmpty: 'Ничего не нашлось',", "            searchEmpty: 'Ничего не нашлось',\n            searchFailed: 'Поиск по истории не удался',"],
        ["            searchEmpty: 'Nothing found',", "            searchEmpty: 'Nothing found',\n            searchFailed: 'Could not search history',"],
        ["    function renderResults() {\n        const list", `    function renderResults() {
        if (searchFailed) return '<p class="empty">' + esc(T.searchFailed) + '<br><button class="link" data-act="search-retry">' + esc(T.retry) + '</button></p>';
        const list`],
        [`    let searchToken = 0;
    async function loadResults() {
        const token = ++searchToken;
        const rows = await api.invoke('history:search', state.query);
        if (token === searchToken) state.results = Array.isArray(rows) ? rows : [];
    }`, `    let searchToken = 0, searchFailed = false;
    async function loadResults() {
        const token = ++searchToken;
        try {
            const rows = await api.invoke('history:search', state.query);
            if (token !== searchToken || !panelActive()) return;
            if (!Array.isArray(rows)) throw new Error('Пустой ответ поиска');
            state.results = rows;
            searchFailed = false;
        } catch (error) {
            if (token !== searchToken || !panelActive()) return;
            console.error('Поиск не удался:', error);
            state.results = [];
            searchFailed = true;
        }
    }`],
        [`            if (state.query) {
                try {
                    await loadResults();
                } catch (error) {
                    console.error('Поиск не удался:', error);
                    state.results = [];
                }
            }`, "            if (state.query) await loadResults();"],
        ["        if (data.act === 'recap') return openRecap();", "        if (data.act === 'recap') return openRecap();\n        if (data.act === 'search-retry') {\n            await loadResults();\n            return render(false);\n        }"],
        ["                q.value = '';\n                state.query = '';", "                q.value = '';\n                state.query = '';\n                searchToken++;\n                window.clearTimeout(searchTimer);"],
        ["    async function loadOverview() {\n        state.overview = await api.invoke('history:overview', periodFrom(), addDays(today(), 1));\n        if (!state.overview) throw new Error('Пустой ответ обзора');\n    }",
            "    let reloadToken = 0, dayToken = 0, waveToken = 0;\n    async function loadOverview() {\n        const overview = await api.invoke('history:overview', periodFrom(), addDays(today(), 1));\n        if (!overview) throw new Error('Пустой ответ обзора');\n        return overview;\n    }"],
        ["    async function loadWave() {\n        try {", "    async function loadWave() {\n        const token = ++waveToken;\n        try {"],
        ["            if (!data) throw new Error('Пустой ответ замера волны');", "            if (token !== waveToken || !panelActive()) return;\n            if (!data) throw new Error('Пустой ответ замера волны');"],
        ["            console.error('Замер волны не загружен:', error);", "            if (token !== waveToken || !panelActive()) return;\n            console.error('Замер волны не загружен:', error);"],
        ["    async function loadDay(start) {\n        const data = await api.invoke('history:day', start, addDays(start, 1));", "    async function loadDay(start) {\n        const token = ++dayToken;\n        const data = await api.invoke('history:day', start, addDays(start, 1));\n        if (token !== dayToken || !panelActive()) return false;"],
        ["        state.day = data;\n    }", "        state.day = data;\n        return true;\n    }"],
        ["    async function reload(first) {\n        try {", "    async function reload(first) {\n        const token = ++reloadToken;\n        const current = () => token === reloadToken && panelActive();\n        dayToken++;\n        waveToken++;\n        try {"],
        ["            await Promise.all([loadOverview(), first ? loadTaste() : Promise.resolve(), state.waveOpen ? loadWave() : Promise.resolve()]);",
            "            const [overview] = await Promise.all([loadOverview(), first ? loadTaste() : Promise.resolve(), state.waveOpen ? loadWave() : Promise.resolve()]);\n            if (!current()) return false;\n            state.overview = overview;"],
        ["            await loadDay(inside ? state.selected : today());", "            const selected = await loadDay(inside ? state.selected : today());\n            if (!current()) return false;"],
        ["            if ((first || !inside) && !state.day.rows.length", "            if (selected && (first || !inside) && !state.day.rows.length"],
        ["            if (state.query) await loadResults();\n            state.failed = false;", "            if (state.query) await loadResults();\n            if (!current()) return false;\n            state.failed = false;"],
        ["            console.error('История не загружена:', error);", "            if (!current()) return false;\n            console.error('История не загружена:', error);"],
        ["        state.loaded = true;\n    }\n\n    let playRequest", "        state.loaded = true;\n        return true;\n    }\n\n    let playRequest"],
        ["            await reload(false);\n            return render(true);", "            if (await reload(false)) return render(true);\n            return;"],
        ["                await loadDay(Number(data.day));", "                if (!await loadDay(Number(data.day))) return;"],
        ["                await loadDay(dayStart(wave.from + index * wave.binHours * 3600000));", "                if (!await loadDay(dayStart(wave.from + index * wave.binHours * 3600000))) return;"],
        ["        await reload(false);\n        render(true);", "        if (await reload(false)) render(true);"],
        ["    const playingKey = (rows) => {\n        const found = state.nowId ? rows.find((r) => r.id === state.nowId) : null;", "    const playingKey = (rows) => {\n        const found = state.nowId ? rows.find((r) => typeof state.nowId === 'string' ? r.path === state.nowId : r.id === state.nowId) : null;"],
        ["        const next = typeof id === 'number' && id > 0 ? id : 0;", "        const next = typeof id === 'string' || (typeof id === 'number' && id > 0) ? id : 0;"],
        ["            state.nowId = typeof init.playing === 'number' && init.playing > 0 ? init.playing : 0;", "            state.nowId = typeof init.playing === 'string' || (typeof init.playing === 'number' && init.playing > 0) ? init.playing : 0;"],
        ["    function picture(url) {\n        if (!url)", "    function picture(url) {\n        url = panelCover(url);\n        if (!url)"],
        ["                    img.crossOrigin = 'anonymous';", "                    img.crossOrigin = 'anonymous';\n                    img.referrerPolicy = 'no-referrer';"],
        ["        modal.innerHTML =\n", "        panelRender(modal,\n"],
        [`            '<div class="rc-body"></div>';`, `            '<div class="rc-body"></div>');`],
        ["        modal.innerHTML = '';", '        modal.replaceChildren();'],
        [`            body.innerHTML = '<p class="empty">' + esc(note) + '</p>';`, `            panelRender(body, '<p class="empty">' + esc(note) + '</p>');`],
        [`            body.innerHTML = '<p class="empty">' + esc(T.recapFailed) + '</p>';`, `            panelRender(body, '<p class="empty">' + esc(T.recapFailed) + '</p>');`],
        ["node.disabled = !recap.canvas || recap.busy", "node.disabled = !panelExport || !recap.canvas || recap.busy"],
        ["    async function recapAction(kind) {\n        if (!recap.canvas", "    async function recapAction(kind) {\n        if (!panelExport || !recap.canvas"],
        ["        if (!target || target.disabled) return;\n        const act = target.dataset.rc;", "        if (!event.isTrusted || !target || target.disabled) return;\n        const act = target.dataset.rc;"],
        ["        nowId: 0,", "        nowId: 0,\n        recapPending: false,"],
        ["            initRecap = init.recap === true;", "            initRecap = init.recap === true;\n            state.recapPending = init.recapPending === true;"],
        ["+ ICON.recap + esc(T.recap) + '</button>';", "+ ICON.recap + esc(T.recap) + (state.recapPending ? '<span class=\"volna-recap-dot\" aria-hidden=\"true\"></span>' : '') + '</button>';"],
        ["            if (current() && week === 'last' && recap.model) api.send('history:recap-seen', recap.model.year, recap.model.number);",
            "            if (current() && week === 'last' && recap.model) {\n                state.recapPending = false;\n                api.send('history:recap-seen', recap.model.year, recap.model.number);\n            }"],
        ["        view.inert = false;\n        view.querySelector('[data-act=\"recap\"]')?.focus({ preventScroll: true });",
            "        view.inert = false;\n        render(true);\n        view.querySelector('[data-act=\"recap\"]')?.focus({ preventScroll: true });"],
        ["                if (x.getFullYear() !== y.getFullYear()) return fmtDayMonth.format(a) + ' ' + x.getFullYear()",
            "                if (dayStart(a) === dayStart(b)) return fmtDayMonth.format(a) + ' ' + x.getFullYear();\n                if (x.getFullYear() !== y.getFullYear()) return fmtDayMonth.format(a) + ' ' + x.getFullYear()"],
        ["                if (x.getFullYear() !== y.getFullYear()) return fmtDayMonth.format(a) + ', ' + x.getFullYear()",
            "                if (dayStart(a) === dayStart(b)) return fmtDayMonth.format(a) + ', ' + x.getFullYear();\n                if (x.getFullYear() !== y.getFullYear()) return fmtDayMonth.format(a) + ', ' + x.getFullYear()"],
        [`        if (!m.avatar) {
            font(96, 700);
            ctx.textBaseline = 'middle';
            text((m.name || 'S').charAt(0).toUpperCase(), 155, 170, '#2a1b5c', 'center');
        }`, `        if (!m.avatar && m.name) {
            font(96, 700);
            ctx.textBaseline = 'middle';
            text(m.name.charAt(0).toUpperCase(), 155, 170, '#2a1b5c', 'center');
        } else if (!m.avatar) {
            ctx.save();
            ctx.lineWidth = 7;
            ctx.lineCap = 'round';
            ctx.strokeStyle = '#2a1b5c';
            ctx.beginPath();
            [12, 24, 40, 61, 43, 31, 16, 8].forEach((bar, i) => {
                const x = 155 + (i - 3.5) * 13;
                ctx.moveTo(x, 165 - bar / 2);
                ctx.lineTo(x, 165 + bar / 2);
            });
            ctx.stroke();
            ctx.restore();
        }`],
        [`            let people = null;
            try {
                people = await api.invoke('history:people', [...new Set(data.artists.slice(0, 5).map((a) => artistPath(a.path)).filter(Boolean))]);
            } catch (error) {
                console.error('Ник и аватарки для сводки не получены:', error);
            }
            if (!current()) return;
            recap.people = people;`, '            recap.people = { me: scPanelTransport?.profile() || null };'],
    ];
    for (const [before, after] of edits) result = replace(result, before, after);
    return result.replaceAll(' style="', ' data-volna-style="')
        .replace("font: \"Onest,", "font: \"'Volna Panels Onest',")
        .replace("weight + ' 20px Onest'", "weight + ' 20px \"Volna Panels Onest\"'");
}

function adaptCss(source, kind) {
    return source
        .replace(/@font-face\s*\{[^}]*\}\s*/g, '')
        .replace(/^:root\s*\{/m, '.sc-panel-page {')
        .replace(/^html,\s*\nbody\s*\{/m, '.sc-panel-page,\n.sc-panel-body {')
        .replace(/^body(?=[ .{])/gm, '.sc-panel-body')
        .replaceAll('.reduce-motion body', '.reduce-motion .sc-panel-body')
        .replaceAll('Söhne,', '"Volna Panels Onest",')
        .replaceAll("font-family: 'Whitney',", 'font-family: "Volna Panels Onest",') + (kind === 'history' ? '\n.hv { min-height: 0; }' : '');
}

function siteSpec(legacy) {
    const { homeBlockDefaults } = require(path.join(legacy, 'services/homeBlocks.js'));
    const { DEFAULT_RADAR_SCHEDULE } = require(path.join(legacy, 'services/radarSchedule.js'));
    return { home: homeBlockDefaults, radar: DEFAULT_RADAR_SCHEDULE };
}

function buildPanels({ legacy, source }) {
    const en = { window: {} };
    vm.runInNewContext(read(source, 'settings/settingsText.js'), en, { filename: 'settingsText.js', timeout: 500 });
    const resource = {
        ...siteSpec(legacy),
        en: en.window.SETTINGS_EN,
        css: {
            history: adaptCss(read(source, 'history/history.css'), 'history'),
            settings: adaptCss(read(source, 'settings/settings.css'), 'settings'),
            panel: read(local, 'panels.css'),
        },
        fonts: ['cyrillic', 'latin'].map(script =>
            fs.readFileSync(path.join(source, 'history/fonts', 'onest-' + script + '.woff2')).toString('base64')),
    };
    const history = adaptHistory(read(source, 'history/history.js'));
    return [
        'const scPanelSpec = ' + JSON.stringify(resource) + ';',
        read(local, 'transport.js'),
        read(local, 'preferences.js'),
        'function scLegacyHistory(document, window, api, panelRender, panelCover, panelActive, panelError, panelRecap, panelExport, console) {\n' + history + '\n}',
        read(local, 'desktop-settings.js'),
        read(local, 'settings.js'),
        read(local, 'panels.js'),
        'scPanelTransport?.ready();',
    ].join('\n');
}

module.exports = buildPanels;
module.exports.local = buildPanels;
module.exports.site = function buildSiteSettings({ legacy }) {
    return 'const scPanelSpec = ' + JSON.stringify(siteSpec(legacy)) + ';\nconst scSettingsProvider = null;\n' + read(local, 'preferences.js');
};
