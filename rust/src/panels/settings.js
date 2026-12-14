const scPanelLaunchLanguage = scSettings().siteLanguage;
const scSettingRows = {
    general: [
        ['siteLanguage', 'Язык'],
        ['reduceMotion', 'Меньше анимаций'],
    ],
    soundcloud: [
        ['hidePromotions', 'Скрывать рекламные блоки'],
        ['hideEventsNearYou', 'Скрывать концерты поблизости'],
        ['hideArtistUpsells', 'Скрывать предложения Artist Pro'],
        ['hideHeaderExtras', 'Скрывать Go+, Artist Studio и загрузку в шапке'],
        ['fullShuffle', 'Перемешивать всю очередь', 'Сам SoundCloud перемешивает только загруженные треки'],
        ['quietEdges', 'Пропускать тишину в начале и конце трека', 'По форме волны: тихое вступление и тихий хвост проматываются'],
        ['crossfade', 'Плавный переход между треками', 'Последние секунды трека затихают, следующий вступает поверх них'],
        ['crossfadeSeconds', 'Длина перехода'],
    ],
    home: [
        ['homeMore', 'Больше того, что тебе нравится'], ['homeRecent', 'Недавно играло'],
        ['homeMixed', 'Миксы для тебя'], ['homeStations', 'Станции'],
        ['homeTrending', 'В тренде по жанрам'], ['homeMade', 'Для тебя'],
        ['homeCurated', 'Подборки SoundCloud'], ['homeAlbums', 'Альбомы для тебя'],
        ['homeLiked', 'Лайкнули'], ['homeBuzzing', 'Артисты, за которыми стоит следить'],
        ['homeVoiceNotes', 'Голосовые от артистов'], ['homeNewMusic', 'Новая музыка от артистов'],
        ['homeOther', 'Другие полки'], ['homeNewTracks', 'Новые треки'],
        ['homeFollow', 'Кого послушать'], ['homeLikes', 'Лайки'],
        ['homeHistory', 'История прослушивания'], ['homeMobile', 'SoundCloud на телефоне и подвал'],
    ],
    wave: [
        ['homeWave', 'Показывать на главной'],
        ['radarDay', 'День выпуска', 'Если клиент был закрыт, выпуск соберётся при следующем запуске'],
        ['radarTime', 'Время выпуска'], ['radarZone', 'Часовой пояс'],
    ],
};

function scSettingsLabel(text, lang = scSettings().siteLanguage) {
    if (lang !== 'en') return text;
    return scPanelSpec.en[text] || ({
        'Настройка действует до перезагрузки': 'This setting is active until reload',
        'Список пуст': 'Nothing here yet',
        'Загружаю отметки': 'Loading marks',
        'Отметки не загрузились': 'Could not load marks',
        'Не удалось убрать отметку': 'Could not remove the mark',
        'Войди в SoundCloud, чтобы увидеть отметки': 'Sign in to SoundCloud to see your marks',
        'Трек без названия': 'Untitled track',
        'Вернуть': 'Restore',
        'Повторить': 'Try again',
    })[text] || text;
}

function scMountSettings(session) {
    const { body, close } = session;
    const tabs = { general: 'Основное', soundcloud: 'SoundCloud', home: 'Главная', wave: 'Моя волна',
        ...(scPanelTransport ? { discord: 'Discord', account: 'Аккаунт', backup: 'Резервная копия', advanced: 'Дополнительно' } : {}) };
    let activeTab = 'general';
    let marks;
    let loading;
    let markError = '';
    let loadSeq = 0;
    let saveError = false;
    let marksUser = 0;
    let marksArea;

    const label = text => scSettingsLabel(text);
    const desktop = scPanelTransport ? scDesktopSettings(session, label) : null;

    function option(control, value, text) {
        const item = scPanelNode('option', '', text);
        item.value = String(value);
        control.append(item);
    }

    function createRow([key, name, hint]) {
        const value = scSettings()[key];
        const isSwitch = typeof value === 'boolean';
        const outer = scPanelNode(isSwitch ? 'label' : 'div', 'row');
        const text = scPanelNode('span', 'text');
        text.append(scPanelNode('span', '', label(name)));
        if (hint) text.append(scPanelNode('span', 'hint', label(hint)));
        outer.append(text);
        const input = scPanelNode(isSwitch || key === 'radarTime' ? 'input' : 'select', isSwitch ? '' : 'input');
        input.id = key;
        input.setAttribute('aria-label', label(name));
        if (isSwitch) {
            input.type = 'checkbox';
            input.checked = value;
            const toggle = scPanelNode('span', 'toggle');
            toggle.append(input, scPanelNode('span', 'slider'));
            outer.append(toggle);
        } else {
            if (key === 'siteLanguage') {
                option(input, 'ru', 'Русский');
                option(input, 'en', 'English');
            } else if (key === 'crossfadeSeconds') {
                for (let seconds = 1; seconds <= 12; seconds++) option(input, seconds, label(seconds + ' с'));
                input.disabled = !scSettings().crossfade;
            } else if (key === 'radarDay') {
                ['Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота', 'Воскресенье']
                    .forEach((day, index) => option(input, (index + 1) % 7, label(day)));
            } else if (key === 'radarZone') {
                const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
                for (const zone of new Set([value, scPanelZone(), 'UTC', ...zones])) option(input, zone, zone);
            } else {
                input.type = 'time';
                input.classList.add('time');
                input.step = '60';
            }
            input.value = String(value);
            outer.append(input);
        }
        return outer;
    }

    function notice(area) {
        const reload = scSettings().siteLanguage !== (scPanelTransport?.launchLanguage() || scPanelLaunchLanguage);
        area.hidden = !reload && !saveError;
        area.replaceChildren();
        if (reload || saveError) {
            area.append(scPanelNode('span', '', label(saveError ? 'Настройка действует до перезагрузки' : 'Нужна перезагрузка страницы')));
        }
        if (reload && !saveError) {
            const button = scPanelButton(label('Перезагрузить'), 'btn solid');
            session.on(button, 'click', event => {
                if (!event.isTrusted) return;
                if (scPanelTransport) {
                    if (scPanelTransport.action('reload')) close();
                } else {
                    window.location.reload();
                }
            });
            area.append(button);
        }
    }

    function paint() {
        const dialog = scPanelNode('div', 'dialog');
        const head = scPanelNode('header', 'dialog-head');
        const titleRow = scPanelNode('div', 'head-row');
        const title = scPanelNode('h1', '', label('Настройки'));
        title.id = 'volna-panel-title';
        const closeButton = scPanelCloseButton(label('Закрыть настройки'));
        closeButton.id = 'close-settings';
        session.on(closeButton, 'click', close);
        const area = scPanelNode('div', 'notice');
        area.setAttribute('role', 'status');
        titleRow.append(title, closeButton);
        notice(area);
        head.append(titleRow, area);
        const content = scPanelNode('div', 'dialog-main');
        const navigation = scPanelNode('nav', 'nav-list');
        navigation.setAttribute('aria-label', label('Разделы настроек'));
        const rows = scPanelNode('div', 'dialog-body');
        for (const [id, name] of Object.entries(tabs)) {
            const tab = scPanelButton(label(name));
            tab.dataset.target = id;
            tab.setAttribute('aria-current', String(id === activeTab));
            tab.setAttribute('aria-controls', 'volna-settings-' + id);
            navigation.append(tab);
            const section = scPanelNode('section', 'section');
            section.id = 'volna-settings-' + id;
            section.hidden = id !== activeTab;
            section.append(scPanelNode('h2', '', label(name)));
            (scSettingRows[id] || []).forEach((row, index) => {
                if (id === 'home' && (index === 0 || index === 13)) {
                    section.append(scPanelNode('div', 'group', label(index === 0 ? 'Полки' : 'Справа')));
                }
                if (id === 'wave' && index === 1) {
                    marksArea = scPanelNode('div', 'volna-wave-marks');
                    section.append(marksArea, scPanelNode('div', 'group', label('Радар релизов')));
                }
                section.append(createRow(row));
            });
            if (desktop && ['general', 'soundcloud', 'discord', 'account', 'backup', 'advanced'].includes(id)) {
                section.append(scPanelNode('div', 'volna-desktop-area'));
            }
            rows.append(section);
        }
        content.append(navigation, rows);
        dialog.append(head, content);
        body.replaceChildren(dialog);
        body.classList.toggle('reduce-motion', scSettings().reduceMotion);
        if (activeTab === 'wave') paintMarks();
        desktop?.show(activeTab, rows.querySelector('#volna-settings-' + activeTab + ' .volna-desktop-area'));
        session.on(navigation, 'click', event => {
            const button = event.target.closest('button[data-target]');
            if (!button || button.dataset.target === activeTab) return;
            activeTab = button.dataset.target;
            for (const item of navigation.children) item.setAttribute('aria-current', String(item === button));
            for (const section of rows.children) section.hidden = section.id !== 'volna-settings-' + activeTab;
            rows.scrollTop = 0;
            desktop?.show(activeTab, rows.querySelector('#volna-settings-' + activeTab + ' .volna-desktop-area'));
            if (activeTab === 'wave') {
                paintMarks();
                if (!marks && !loading) loadMarks();
            }
        });
        session.on(rows, 'change', event => {
            const input = event.target;
            const key = input.id;
            if (!event.isTrusted || !key || !Object.hasOwn(scSettingsDefaults, key)) return;
            const value = input.type === 'checkbox' ? input.checked :
                ['crossfadeSeconds', 'radarDay'].includes(key) ? Number(input.value) : input.value;
            if (!scValidSetting(key, value)) {
                input.value = String(scSettings()[key]);
                return;
            }
            saveError = !scChangeSetting(key, value);
            if (key === 'siteLanguage') {
                paint();
                body.querySelector('#siteLanguage')?.focus({ preventScroll: true });
                return;
            }
            body.classList.toggle('reduce-motion', scSettings().reduceMotion);
            rows.querySelector('#crossfadeSeconds').disabled = !scSettings().crossfade;
            notice(area);
        });
    }

    const markGroups = [
        ['Не нравится', 'tracks', 'track'],
        ['Скрытые аккаунты', 'artists', 'artist'],
        ['Не сейчас', 'laterTracks', 'later-track', 'laterArtists', 'later-artist'],
        ['Больше такого', 'more', 'more'],
        ['Только эта версия', 'families', 'family'],
    ];

    function paintMarks() {
        if (!marksArea || !session.active()) return;
        const open = new Set([...marksArea.querySelectorAll('details[open]')].map(item => item.dataset.group));
        marksArea.replaceChildren();
        if (!marks || markError) {
            marksArea.append(scPanelNode('p', 'hint pad', label(markError || 'Загружаю отметки')));
            if (markError && !loading) {
                const retry = scPanelButton(label('Повторить'), 'btn');
                session.on(retry, 'click', loadMarks);
                marksArea.append(retry);
            }
            if (!marks) return;
        }
        for (const [title, key, kind, extraKey, extraKind] of markGroups) {
            const primary = markRows(marks[key], kind);
            const secondary = extraKey ? markRows(marks[extraKey], extraKind) : [];
            const entries = [...primary, ...secondary];
            const detail = scPanelNode('details', 'fold');
            detail.dataset.group = key;
            detail.open = open.has(key);
            const caption = scPanelNode('summary', 'row');
            caption.append(scPanelNode('span', 'text', label(title)), scPanelNode('span', 'fold-side', String(entries.length)));
            detail.append(caption);
            const list = scPanelNode('div', 'excluded sub volna-marks-list');
            if (!entries.length) list.append(scPanelNode('p', 'hint', label('Список пуст')));
            for (const item of entries) {
                const row = scPanelNode('div', 'row');
                const name = scPanelNode('span', 'text', item.name);
                const remove = scPanelButton(label('Вернуть'), 'btn');
                session.on(remove, 'click', event => {
                    if (event.isTrusted && !loading) void removeMark(item, remove);
                });
                row.append(name, remove);
                list.append(row);
            }
            detail.append(list);
            marksArea.append(detail);
        }
    }

    function markRows(list, kind) {
        if (!Array.isArray(list)) return [];
        return list.filter(item => Number.isSafeInteger(item?.id) && item.id > 0).map(item => ({
            kind, id: item.id, name: typeof item.name === 'string' && item.name ? item.name : label('Трек без названия'),
        }));
    }

    async function loadMarks() {
        loading = true;
        markError = '';
        const sequence = ++loadSeq;
        paintMarks();
        try {
            const user = await scPanelUser(!marks);
            if (!session.active() || sequence !== loadSeq) return;
            if (!session.bindUser(user)) return;
            if (!user) {
                marks = null;
                marksUser = 0;
                markError = 'Войди в SoundCloud, чтобы увидеть отметки';
                return;
            }
            if (marksUser !== user) marks = null;
            const result = await scPanelRequest(user, 'soundcloud:wave-exclusions:load', [user]);
            if (!session.active() || sequence !== loadSeq || !session.bindUser(await scPanelUser())) return;
            if (!result || typeof result !== 'object') throw new Error('Нет списка отметок');
            marks = result;
            marksUser = user;
        } catch {
            if (session.active() && sequence === loadSeq) markError = 'Отметки не загрузились';
        } finally {
            if (session.active() && sequence === loadSeq) {
                loading = false;
                paintMarks();
            }
        }
    }

    async function removeMark(item, button) {
        const user = marksUser;
        if (!user) return;
        button.disabled = true;
        loading = true;
        try {
            const current = await scPanelUser();
            if (!session.bindUser(current) || user !== current) return;
            const result = await scPanelRequest(user, 'soundcloud:wave-exclusions:set', [user, item.kind, { id: item.id }, false]);
            if (!session.active() || !session.bindUser(await scPanelUser())) return;
            if (!result) throw new Error('Отметка не изменилась');
            if (scPanelTransport) scPanelTransport.action('refreshMarks');
            else window.__scWaveExclusionsChanged?.();
            await loadMarks();
        } catch {
            if (session.active()) {
                markError = 'Не удалось убрать отметку';
                paintMarks();
            }
        } finally {
            if (session.active()) {
                loading = false;
                button.disabled = false;
            }
        }
    }

    paint();
}
