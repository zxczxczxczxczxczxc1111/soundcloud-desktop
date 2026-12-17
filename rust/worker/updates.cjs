'use strict';

const fs = require('node:fs');
const path = require('node:path');
const release = require('./release.cjs');
const { startInstalledUpdates } = require('./installed-updates.cjs');

// В общем репозитории есть релизы Electron. Для Rust годится только отдельный комплект.
function createUpdates({ directory, legacyDirectory, qa = false, fetchRelease = fetch, delivery = release }) {
    const { UpdateService, isNewerVersion, CHECK_INTERVAL_MS } = require(path.join(legacyDirectory, 'services/updateService.js'));
    const channel = !qa && delivery.installedChannel(legacyDirectory);
    if (channel && !channel.testOnly) {
        return startInstalledUpdates({ directory, channel, fetchRelease, delivery, interval: CHECK_INTERVAL_MS });
    }
    const prefs = path.join(directory, 'release-check.json');
    let enabled = false;
    let language = 'ru';
    let compatible = true;
    let manual;
    let status;
    let active;
    if (!qa && !channel) {
        try { enabled = JSON.parse(fs.readFileSync(prefs, 'utf8')).enabled === true; }
        catch (error) {
            if (error.code !== 'ENOENT') console.warn('Не удалось прочитать настройку проверки версий');
        }
    }

    const service = new UpdateService({
        version: process.env.SC_DESKTOP_VERSION || '0.17.5', mode: 'portable', language: () => language,
        store: { get: () => !qa && (enabled || !!manual) },
        notify() {}, onState() {},
        onStatus(next) { status = next.key; },
        loadUpdater() { throw Error('portable-only'); },
        async fetch(url, opts) {
            compatible = true;
            active = new AbortController();
            try {
                const signal = AbortSignal.any([opts.signal, active.signal, AbortSignal.timeout(6000)]);
                const list = url.replace(/\/latest$/, '');
                let info;
                for (let page = 1; page <= 3; page++) {
                    const result = await fetchRelease(list + '?per_page=100&page=' + page, { ...opts, signal, redirect: 'error' });
                    if (!result.ok) throw Error('release-unavailable');
                    const releases = await result.json();
                    if (!Array.isArray(releases)) throw Error('release-format');
                    for (const release of releases) {
                        if (!/^v?\d+\.\d+\.\d+$/.test(release?.tag_name) || release.draft || release.prerelease) continue;
                        if (!Array.isArray(release.assets) || !release.assets.some(asset =>
                            /^soundcloud[-_]?desktop[-_]+rust[-_].+\.zip$/i.test(asset?.name))) continue;
                        if (!info || isNewerVersion(release.tag_name, info.tag_name.replace(/^v/, ''))) info = release;
                    }
                    if (releases.length < 100) break;
                }
                compatible = !!info;
                return { ok: true, json: async () => info || { tag_name: '0.0.0' } };
            } finally { active = undefined; }
        }
    });
    if (enabled) service.start();
    return {
        async run(action, lang) {
            language = lang === 'en' ? 'en' : 'ru';
            const text = (ru, en) => language === 'ru' ? ru : en;
            if (!qa && !channel && (action === 'enable' || action === 'disable')) {
                const temp = prefs + '.tmp';
                fs.writeFileSync(temp, JSON.stringify({ enabled: action === 'enable' }), 'utf8');
                fs.renameSync(temp, prefs);
                enabled = action === 'enable';
                if (!enabled) active?.abort();
                service.setEnabled(enabled);
            }
            if (!qa && !channel && action === 'check' && !manual) {
                manual = Promise.resolve().then(() => service.check()).then(() => service.getState())
                    .finally(() => { manual = undefined; });
            }
            const state = action === 'check' && manual ? { ...await manual } : service.getState();
            if (channel) {
                return {mode:'installer',version:channel.version,enabled:false,canInstall:false,releaseUrl:'',
                    phase:'disabled',progress:null,availableVersion:'',hint:'',
                    status:text('Тестовый пакет. Установка отключена.', 'Test package. Installation is disabled.')};
            }
            state.enabled = enabled;
            state.hint = text('Проверяются только переносимые сборки Rust. Установка вручную.',
                'Checks for portable Rust builds only. Install manually.');
            if (qa) state.status = text('В тестовой сборке проверка отключена.', 'Checks are disabled in test builds.');
            else if (!compatible && (enabled || action === 'check')) {
                state.status = text('Среди последних выпусков нет комплекта Rust.', 'Recent releases have no Rust package.');
            }
            if (!compatible || status !== 'released' || !state.enabled && action !== 'check' ||
                !/^https:\/\/github\.com\/zxczxczxczxczxczxc1111\/soundcloud-desktop\/releases\/tag\/v?\d+\.\d+\.\d+$/.test(state.releaseUrl)) {
                state.releaseUrl = '';
            }
            return state;
        },
        close() { active?.abort(); service.dispose(); }
    };
}
module.exports = { createUpdates };
