function scMomentLabel(texts, weekday, part) {
    const days = (part === 0 ? texts.momentDaysOn : texts.momentDaysOf).split(',');
    const names = [texts.momentNight, texts.momentMorning, texts.momentDay, texts.momentEvening];
    return names[part].replace('{day}', days[weekday]);
}

function scCachedMomentLabel(texts, day, slot) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isInteger(slot) || slot < 0 || slot > 7) return '';
    const date = new Date(day + 'T12:00:00');
    return Number.isFinite(date.getTime()) ? scMomentLabel(texts, date.getDay(), Math.floor(slot / 2)) : '';
}

function scMixGenreParts(value, keys, genreKey) {
    if (!value) return [];
    // Собственный тег может содержать and. Ключи старых снимков помогают найти союз между двумя жанрами.
    if (keys.includes(genreKey(value)) || /^(?:rock and roll|rhythm and blues)$/i.test(value)) return [value];
    const cuts = [...value.matchAll(/ (?:and|и) /gi)].map(match =>
        [value.slice(0, match.index), value.slice(match.index + match[0].length)]);
    const known = cuts.find(parts => parts.every(part => keys.includes(genreKey(part))));
    return known ?? (cuts.length === 1 ? cuts[0] : [value]);
}

function scMixGenreTitle(parts, texts, translateGenre) {
    const [a, b] = parts.map(value => {
        const label = texts.lang === 'en' ? translateGenre(value) : value;
        return label === value ? label : label.charAt(0).toUpperCase() + label.slice(1);
    });
    return a && b ? texts.groupAnd.replace(/\{[ab]\}/g, token => token === '{a}' ? a : b) : a ?? '';
}

function scRestoredMixTitle(title, texts, catalogs, genreKey, translateGenre) {
    const previous = catalogs[texts.lang === 'en' ? 'ru' : 'en'];
    for (let part = 0; part < 4; part++) {
        for (let day = 0; day < 7; day++) {
            if (title === scMomentLabel(previous, day, part)) return scMomentLabel(texts, day, part);
            if (title === scMomentLabel(texts, day, part)) return title;
        }
    }
    return scMixGenreTitle(scMixGenreParts(title, [], genreKey), texts, translateGenre);
}
