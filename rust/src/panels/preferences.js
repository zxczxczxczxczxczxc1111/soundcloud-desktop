const scSettingsKey = 'volna-player.settings.v1';
const scSettingsListeners = new Set();
const scSettingsDefaults = Object.freeze({
    siteLanguage: 'ru', reduceMotion: false,
    hidePromotions: true, hideEventsNearYou: true, hideArtistUpsells: true, hideHeaderExtras: true,
    fullShuffle: true, quietEdges: true, crossfade: true, crossfadeSeconds: 5,
    ...scPanelSpec.home,
    radarDay: scPanelSpec.radar.day, radarTime: scPanelSpec.radar.time, radarZone: scPanelZone(),
});
let scSettingsCache;

function scPanelZone() {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return scValidZone(zone) ? zone : scPanelSpec.radar.zone;
}

function scValidZone(value) {
    if (typeof value !== 'string' || !/^[a-z0-9._+/-]{1,80}$/i.test(value)) return false;
    try {
        new Intl.DateTimeFormat('en', { timeZone: value });
        return true;
    } catch {
        return false;
    }
}

function scValidSetting(key, value) {
    if (!Object.hasOwn(scSettingsDefaults, key)) return false;
    if (typeof scSettingsDefaults[key] === 'boolean') return typeof value === 'boolean';
    switch (key) {
        case 'siteLanguage': return value === 'ru' || value === 'en';
        case 'crossfadeSeconds': return Number.isInteger(value) && value >= 1 && value <= 12;
        case 'radarDay': return Number.isInteger(value) && value >= 0 && value <= 6;
        case 'radarTime': return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
        case 'radarZone': return scValidZone(value);
        default: return false;
    }
}

function scSettings() {
    if (scSettingsProvider) return scSettingsProvider.get();
    if (scSettingsCache) return scSettingsCache;
    const result = { ...scSettingsDefaults };
    try {
        const data = window.localStorage.getItem(scSettingsKey);
        const values = data && data.length <= 8192 ? JSON.parse(data) : null;
        Object.assign(result, scCleanSettings(values));
    } catch {
        // Если хранилище закрыто или испорчено, настройки начинают с безопасных значений.
        scSettingsCache = scSettingsDefaults;
        return scSettingsCache;
    }
    scSettingsCache = Object.freeze(result);
    return scSettingsCache;
}

function scSubscribeSettings(listener) {
    scSettingsListeners.add(listener);
    return () => scSettingsListeners.delete(listener);
}

function scCleanSettings(values) {
    const result = { ...scSettingsDefaults };
    if (values && typeof values === 'object' && !Array.isArray(values)) {
        for (const [key, value] of Object.entries(values)) {
            if (scValidSetting(key, value)) result[key] = value;
        }
    }
    return Object.freeze(result);
}

function scPublishSettings(data, key) {
    for (const listener of scSettingsListeners) {
        try {
            listener(data, key);
        } catch {
            console.warn('Не удалось передать настройку клиенту');
        }
    }
}

function scChangeSetting(key, value) {
    if (!scValidSetting(key, value)) return false;
    if (scSettingsProvider) return scSettingsProvider.set(key, value);
    const previous = scSettings();
    if (previous[key] === value) return true;
    scSettingsCache = Object.freeze({ ...previous, [key]: value });
    let saved = true;
    try {
        window.localStorage.setItem(scSettingsKey, JSON.stringify(scSettingsCache));
    } catch {
        saved = false;
    }
    scPublishSettings(scSettingsCache, key);
    return saved;
}
