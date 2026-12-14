const scWavePreferenceKeys = [
    'scDesktopWave', 'scDesktopWavePins', 'scDesktopWaveMoods', 'scDesktopWavePlaylistMoods',
];
const scWavePreferencePrefix = 'volna.wave.v1.';
const scUnscopedWaveOwner = scWavePreferencePrefix + 'unscoped-owner';
const scWavePreferenceKey = (user, key) => scWavePreferencePrefix + user + '.' + key;
const scWavePreferencesLoaded = user => localStorage.getItem(scWavePreferenceKey(user, 'imported')) === '1';

function scClaimUnscopedWavePreferences(user) {
    const claimant = String(user);
    const claim = localStorage.getItem(scUnscopedWaveOwner);
    if (claim === null) localStorage.setItem(scUnscopedWaveOwner, claimant);
    else if (claim !== claimant) return;

    // Сначала закрепляем владельца, чтобы даже частично перенесённые значения не достались другому аккаунту.
    for (const key of scWavePreferenceKeys) {
        const previous = localStorage.getItem(key);
        if (previous === null) continue;
        const target = scWavePreferenceKey(user, key);
        if (localStorage.getItem(target) === null) localStorage.setItem(target, previous);
        localStorage.removeItem(key);
    }
    localStorage.setItem(scUnscopedWaveOwner, 'done:' + claimant);
}

function scImportWavePreferences(user, result) {
    if (!result || !Object.hasOwn(result, 'claimLocal') || !Object.hasOwn(result, 'values') ||
        typeof result.claimLocal !== 'boolean' || result.values === null ||
        typeof result.values !== 'object' || Array.isArray(result.values)) {
        throw new Error('Неверные данные Волны');
    }
    if (scWavePreferencesLoaded(user)) return;
    if (result.claimLocal === true) scClaimUnscopedWavePreferences(user);
    const values = result.values;
    for (const key of scWavePreferenceKeys) {
        if (!Object.hasOwn(values, key)) continue;
        const value = values[key];
        const isList = key === 'scDesktopWavePins' || key === 'scDesktopWavePlaylistMoods';
        if (value === null || typeof value !== 'object' || Array.isArray(value) !== isList) continue;
        const target = scWavePreferenceKey(user, key);
        if (localStorage.getItem(target) === null) localStorage.setItem(target, JSON.stringify(value));
    }
    // Пустой успешный ответ тоже завершает перенос. Ручное удаление ключа после этого остаётся удалением.
    localStorage.setItem(scWavePreferenceKey(user, 'imported'), '1');
}
