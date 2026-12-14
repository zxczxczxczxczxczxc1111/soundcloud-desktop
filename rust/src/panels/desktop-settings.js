function scDesktopSettings(session, label) {
    let active;
    let showNotice = '';
    let selectedBackup = null;
    let pendingProfile = null;
    let selectedTemplate = 'discordLine1';
    let incognito;
    let incognitoRevision = 0;
    let updateView, updateTimer, updateAction;
    let updateReading = false, updateReadFailed = false, updateInstallAccepted = false, updateRevision = 0;
    let updateActionError = '';
    const data = Object.create(null);
    const waiting = new Set();
    const failed = new Set();
    const qa = scPanelTransport.qa();
    const words = (ru, en) => scSettings().siteLanguage === 'en' ? en : ru;
    const errorText = () => words('Не удалось выполнить действие', 'Could not complete the action');

    function latest(name) {
        return data[name];
    }

    function syncIncognito(enabled) {
        if (typeof enabled !== 'boolean' || incognito === enabled) return;
        incognito = enabled;
        incognitoRevision++;
        if (data.desktop) data.desktop.discordIncognito = enabled;
        const toggle = active?.target.querySelector('#discordIncognito');
        if (toggle) toggle.checked = enabled;
        delete data.presence;
        failed.delete('presence');
        paintPresence();
    }

    function cacheDesktop(value, revision) {
        if (revision !== incognitoRevision) value.discordIncognito = incognito;
        data.desktop = value;
        syncIncognito(value.discordIncognito);
    }

    async function read(name, channel, args = [], force = false) {
        if (waiting.has(name) || (!force && data[name] !== undefined)) return;
        const revision = incognitoRevision;
        waiting.add(name);
        failed.delete(name);
        try {
            const result = await scPanelTransport.request(channel, args);
            if (!session.active()) return;
            if (name === 'presence' && revision !== incognitoRevision) return;
            if (result === null || typeof result !== 'object') throw new Error('Пустой ответ настроек');
            if (name === 'desktop') cacheDesktop(result, revision);
            else data[name] = result;
        } catch {
            if (session.active() && (name !== 'presence' || revision === incognitoRevision)) failed.add(name);
        } finally {
            waiting.delete(name);
            if (session.active()) {
                if (name === 'presence') paintPresence();
                else if (active?.tab === 'advanced' && (name === 'platform' || name === 'desktop')) {
                    paintAdvancedSection(active.target.querySelector('[data-advanced-section="' + name + '"]'), name);
                }
                else paint();
            }
        }
    }

    async function perform(button, channel, args, handler) {
        const revision = incognitoRevision;
        button.disabled = true;
        try {
            const value = await scPanelTransport.request(channel, args);
            if (!session.active()) return;
            if (value === null || value === false || value?.ok === false) throw new Error('Локальное действие отклонено');
            return await handler(value, revision) ?? true;
        } catch {
            if (session.active()) {
                showNotice = errorText();
                updateNotice();
            }
            return false;
        } finally {
            if (session.active() && button.isConnected) button.disabled = false;
        }
    }

    function updateNotice(message = showNotice) {
        showNotice = message;
        if (!active) return;
        const status = active.target.querySelector('.volna-native-notice');
        if (!status) return;
        status.textContent = message;
        status.hidden = !message;
    }

    function control(text, name, onClick, primary = false) {
        const button = scPanelButton(text, primary ? 'btn solid' : 'btn');
        if (name) button.id = name;
        session.on(button, 'click', event => { if (event.isTrusted) void onClick(button); });
        return button;
    }

    function hint(text) {
        return scPanelNode('p', 'hint pad', text);
    }

    function group(element, title, subtle = '') {
        const field = scPanelNode('div', 'item');
        field.append(scPanelNode('h3', 'group', title));
        if (subtle) field.append(hint(subtle));
        element.append(field);
        return field;
    }

    function status(target, current, message) {
        if (current) target.append(hint(message));
    }

    function checkbox(key, title, value, callback, { help = '', disabled = false } = {}) {
        const row = scPanelNode('label', 'row');
        const text = scPanelNode('span', 'text');
        text.append(scPanelNode('span', '', title));
        if (help) text.append(scPanelNode('span', 'hint', help));
        const toggle = scPanelNode('span', 'toggle');
        const input = scPanelNode('input');
        input.type = 'checkbox';
        input.id = key;
        input.checked = value === true;
        input.disabled = disabled;
        session.on(input, 'change', async event => {
            if (!event.isTrusted) return;
            const checked = input.checked;
            const revision = incognitoRevision;
            if (await callback(checked, input) === false && input.isConnected) {
                input.checked = key === 'discordIncognito' && revision !== incognitoRevision ? incognito : !checked;
            }
        });
        toggle.append(input, scPanelNode('span', 'slider'));
        row.append(text, toggle);
        return { row, input };
    }

    function field(key, title, value, type = 'text', max = 256) {
        const wrapper = scPanelNode('label', 'row volna-native-field');
        const input = scPanelNode(type === 'textarea' ? 'textarea' : 'input', type === 'textarea' ? 'input area' : 'input');
        input.id = key;
        if (type !== 'textarea') input.type = type;
        else input.rows = 2;
        input.maxLength = max;
        input.autocomplete = type === 'password' ? 'new-password' : 'off';
        input.spellcheck = false;
        input.value = typeof value === 'string' || typeof value === 'number' ? String(value) : '';
        wrapper.append(scPanelNode('span', 'text', title), input);
        return { row: wrapper, input };
    }

    function combo(key, title, options, value) {
        const wrapper = scPanelNode('label', 'row');
        const select = scPanelNode('select', 'input');
        select.id = key;
        for (const [id, name, enabled = true] of options) {
            const item = scPanelNode('option', '', name);
            item.value = String(id);
            item.disabled = !enabled;
            select.append(item);
        }
        select.value = String(value ?? '');
        wrapper.append(scPanelNode('span', 'text', title), select);
        return { row: wrapper, input: select };
    }

    const channels = {
        platform: ['platform:get', []],
        desktop: ['desktop:get', []],
        presence: ['desktop:presence', []],
        backups: ['desktop:backups', []],
    };

    function ensure(target, name) {
        const [channel, args] = channels[name];
        if (failed.has(name)) {
            target.append(hint(errorText()), control(words('Повторить', 'Try again'), '', () => read(name, channel, args, true)));
        } else if (latest(name) === undefined) {
            target.append(hint(words('Загрузка…', 'Loading…')));
            void read(name, channel, args);
        }
        return latest(name);
    }

    function platformToggle(target, prefs, key, title) {
        const { row } = checkbox(key, title, prefs[key], (value, input) => perform(input, 'platform:set', [key, value], result => {
            data.platform = result;
            input.checked = result[key] === true;
            updateNotice(words('Настройка сохранена', 'Setting saved'));
        }));
        target.append(row);
    }

    function setDesktop(source, key, value, refresh = false) {
        return perform(source, 'desktop:set', [key, value], (result, revision) => {
            cacheDesktop(result, revision);
            if (source.type === 'checkbox') source.checked = data.desktop[key] === true;
            updateNotice(words('Настройка сохранена', 'Setting saved'));
            if (refresh) paint();
            refreshPresence();
        });
    }

    function desktopToggle(target, prefs, key, title, options = {}) {
        const { row } = checkbox(key, title, prefs[key], (value, input) =>
            setDesktop(input, key, value, options.refresh), options);
        target.append(row);
    }

    function accounts(target, prefs) {
        const migration = {
            damaged: words('Не удалось прочитать отметку о переносе. Проверь историю в профиле «SoundCloud 0.16.2». Чтобы избежать дубликатов, повторный перенос остановлен.',
                'The import record is unreadable. Check your history in the SoundCloud 0.16.2 profile. Automatic import stopped to avoid duplicates.'),
            active: words('Здесь хранится копия библиотеки старого клиента. Войди в тот же аккаунт SoundCloud, чтобы увидеть свою историю.',
                'This profile contains a copy of your previous library. Sign in with the same SoundCloud account to see your history.'),
            separate: words('Старая библиотека сохранена отдельно. Выбери «SoundCloud 0.16.2» и войди в прежний аккаунт.',
                'Your previous library is stored separately. Choose SoundCloud 0.16.2 and sign in with your previous account.'),
            busy: words('Закрой старый SoundCloud, включая значок в трее, и перезапусти этот клиент. Перенос повторится автоматически.',
                'Quit the previous SoundCloud app, including its tray icon, and restart this client. Import will retry automatically.'),
            failed: words('Не удалось проверить и перенести старые данные. Исходная папка осталась на месте. Проверь свободное место и закрой прежнюю версию перед следующим запуском.',
                'Could not verify and import your previous library. The source folder is unchanged. Check free disk space and close the previous version before restarting.'),
        };
        const message = migration[({activated:'active',added:'separate'})[prefs.migration] || prefs.migration];
        if (message) target.append(hint(message));
        const pageStatus = {
            busy: words('Для переноса закреплений и настроек закрой прежнюю версию в трее и перезапусти клиент.',
                'Quit the previous version in the tray and restart to import pins and settings.'),
            pending: words('Перенос настроек завершён не полностью. Оставь старую папку на месте и перезапусти клиент.',
                'Some settings are still pending. Keep the previous data folder in place and restart the app.'),
            ambiguous: words('Не удалось однозначно определить владельца закреплений и настроений. Они остались в старой папке.',
                'The owner of the pins and moods is unclear. The original data is still in the previous folder.'),
            damaged: words('Не удалось прочитать копию закреплений и настроений. Исходная папка сохранена.',
                'The copy of pins and moods could not be read. The original folder is unchanged.'),
        }[prefs.pageImport];
        if (pageStatus) target.append(hint(pageStatus));
        const accounts = Array.isArray(prefs.accounts) ? prefs.accounts.filter(item =>
            typeof item?.id === 'string' && typeof item.name === 'string') : [];
        const selected = pendingProfile || prefs.active;
        const accountName = item => item.id === 'default' && item.name === 'Основной аккаунт'
            ? words('Основной аккаунт', 'Main account') : item.name;
        const picker = combo('accountSelector', words('Аккаунт', 'Account'),
            accounts.map(item => [item.id, accountName(item), item.enabled !== false]), selected);
        target.append(picker.row);
        const controls = scPanelNode('div', 'controls');
        const switchAction = control(words('Сменить и перезапустить', 'Switch and restart'), 'volna-switch-account', button =>
            perform(button, 'platform:switch', [picker.input.value], result => {
                data.platform = result;
                pendingProfile = null;
                updateNotice(result.restartRequired ? words('Клиент перезапустится с выбранным аккаунтом', 'The client will restart with the selected account') :
                    words('Аккаунт выбран', 'Account selected'));
                paint();
            }), true);
        switchAction.disabled = qa || !selected || selected === prefs.active;
        session.on(picker.input, 'change', event => {
            if (!event.isTrusted) return;
            pendingProfile = picker.input.value;
            switchAction.disabled = qa || !pendingProfile || pendingProfile === prefs.active;
        });
        controls.append(switchAction);
        target.append(controls, hint(label('Смена аккаунта перезапускает клиент')));

        const add = group(target, label('Добавить аккаунт'));
        const name = field('volna-profile-name', words('Название профиля', 'Profile name'), '', 'text', 60);
        const create = control(label('Добавить аккаунт'), 'volna-add-account', button => {
            const value = name.input.value.trim();
            if (!value) {
                name.input.focus();
                return;
            }
            return perform(button, 'platform:add', [value], result => {
                data.platform = result;
                pendingProfile = null;
                updateNotice(words('Профиль добавлен', 'Profile added'));
                paint();
            });
        });
        create.disabled = qa;
        add.append(name.row, create);

        const extra = accounts.filter(account => account.id !== 'default' && account.id !== prefs.active);
        if (extra.length) {
            const profiles = group(target, words('Доступные профили', 'Available profiles'));
            for (const item of extra) {
                const row = scPanelNode('div', 'row');
                const button = control(item.enabled === false ? words('Включить', 'Enable') : words('Отключить', 'Disable'), '', source =>
                    perform(source, 'platform:set', ['accountEnabled', { id: item.id, enabled: item.enabled === false }], result => {
                        data.platform = result;
                        pendingProfile = null;
                        paint();
                    }));
                button.disabled = qa;
                row.append(scPanelNode('span', 'text', accountName(item)), button);
                profiles.append(row);
            }
        }
    }

    function proxy(target, prefs) {
        const block = group(target, words('Прокси', 'Proxy'));
        const enabled = checkbox('proxyEnabled', label('Подключаться через прокси'), prefs.proxyEnabled, () => {}, { disabled: qa });
        const host = field('proxyHost', words('Адрес прокси', 'Proxy address'), prefs.proxyHost);
        const port = field('proxyPort', words('Порт прокси', 'Proxy port'), prefs.proxyPort, 'text', 5);
        port.input.inputMode = 'numeric';
        const login = field('proxyUsername', words('Логин прокси', 'Proxy username'), prefs.proxyUsername);
        const password = field('proxyPassword', words('Пароль прокси', 'Proxy password'), '', 'password', 4096);
        const clear = checkbox('volna-clear-proxy', words('Удалить сохранённый пароль', 'Clear the saved password'), false, () => {}, { disabled: qa });
        const submit = control(words('Применить прокси', 'Apply proxy'), 'volna-save-proxy', button => {
            const payload = {
                proxyEnabled: enabled.input.checked, proxyHost: host.input.value.trim(),
                proxyPort: port.input.value.trim(), proxyUsername: login.input.value,
            };
            if (payload.proxyEnabled && (!payload.proxyHost || !/^\d{1,5}$/.test(payload.proxyPort) ||
                Number(payload.proxyPort) < 1 || Number(payload.proxyPort) > 65535)) {
                updateNotice(words('Проверь адрес и порт прокси', 'Check the proxy address and port'));
                return;
            }
            if (clear.input.checked || password.input.value) payload.proxyPassword = clear.input.checked ? '' : password.input.value;
            password.input.value = '';
            return perform(button, 'platform:proxy', [payload], result => {
                data.platform = result;
                updateNotice(result.restartRequired ? words('Клиент перезапустится с новым прокси', 'The client will restart with the new proxy') :
                    words('Прокси сохранён', 'Proxy saved'));
                paint();
            });
        }, true);
        submit.disabled = qa;
        block.append(enabled.row, host.row, port.row, login.row, password.row);
        status(block, prefs.hasProxyPassword, words('Пароль уже сохранён. Пустое поле оставляет его для прежнего сервера и логина.',
            'A password is saved. Leaving the field blank keeps it for the same server and username.'));
        if (prefs.hasProxyPassword) block.append(clear.row);
        block.append(hint(words('Смена рабочего прокси перезапускает клиент.', 'Changing the active proxy restarts the client.')), submit);
    }

    function discord(target, prefs) {
        desktopToggle(target, prefs, 'discordRichPresence', label('Показывать трек в статусе'), { disabled: qa });
        desktopToggle(target, prefs, 'discordIncognito', label('Инкогнито'), { help: 'Ctrl+Shift+N' });
        for (const [key, title] of [
            ['displaySCSmallIcon', 'Значок SoundCloud на обложке'],
            ['displayGithubLink', 'Значок GitHub со ссылкой на клиент'],
            ['displayButtons', 'Кнопка перехода к треку'],
        ]) desktopToggle(target, prefs, key, label(title));
        const statusLine = combo('statusDisplayType', label('Вторая строка под ником'), [
            [0, 'SoundCloud'], [1, words('Артист', 'Artist')], [2, words('Название трека', 'Track title')],
        ], prefs.statusDisplayType);
        session.on(statusLine.input, 'change', async event => {
            if (!event.isTrusted) return;
            const previous = latest('desktop').statusDisplayType;
            if (await setDesktop(statusLine.input, 'statusDisplayType', Number(statusLine.input.value)) === false) {
                statusLine.input.value = String(previous);
            }
        });
        target.append(statusLine.row);
        const templates = group(target, label('Строки карточки'));
        const boxes = {};
        for (const [key, title] of [['discordLine1', 'Первая'], ['discordLine2', 'Вторая'], ['discordCoverText', 'На обложке']]) {
            const value = field(key, label(title), prefs[key]);
            boxes[key] = value.input;
            session.on(value.input, 'focus', () => { selectedTemplate = key; });
            templates.append(value.row);
        }
        const tokens = scPanelNode('div', 'tokens');
        for (const value of ['track', 'artist', 'genre', 'wave', 'plays', 'likes']) {
            tokens.append(control('{' + value + '}', '', () => {
                const input = boxes[selectedTemplate];
                input.setRangeText('{' + value + '}', input.selectionStart, input.selectionEnd, 'end');
                input.focus();
            }));
        }
        tokens.append(control(label('Как было'), 'volna-reset-discord', () => {
            boxes.discordLine1.value = '{track}';
            boxes.discordLine2.value = '{artist}';
            boxes.discordCoverText.value = '';
        }));
        templates.append(tokens);
        const exclusions = group(target, label('Не показывать в Discord'));
        const artists = field('discordHiddenArtists', label('Артисты через запятую'), prefs.discordHiddenArtists, 'textarea', 4000);
        const genres = field('discordHiddenGenres', label('Жанры через запятую'), prefs.discordHiddenGenres, 'textarea', 4000);
        exclusions.append(artists.row, genres.row);
        const save = control(words('Сохранить оформление', 'Save appearance'), 'volna-save-discord', async button => {
            const changes = Object.entries({ ...boxes, discordHiddenArtists: artists.input, discordHiddenGenres: genres.input })
                .map(([key, input]) => [key, input.value])
                .filter(([key, value]) => value !== data.desktop[key]);
            for (const [key, value] of changes) {
                if (!session.active()) return;
                const next = await perform(button, 'desktop:set', [key, value], cacheDesktop);
                if (next === false) return;
            }
            if (session.active()) {
                updateNotice(words('Оформление сохранено', 'Appearance saved'));
                refreshPresence();
            }
        }, true);
        target.append(save);
        desktopToggle(target, prefs, 'richPresencePreviewEnabled', words('Предпросмотр статуса', 'Preview status'), { refresh: true });
        if (prefs.richPresencePreviewEnabled) {
            target.append(scPanelNode('div', 'volna-presence-area'));
            paintPresence();
        }
    }

    function paintPresence() {
        const area = active?.target.querySelector('.volna-presence-area');
        if (!area) return;
        const hadFocus = area.contains(session.root.activeElement);
        area.replaceChildren();
        const preview = group(area, label('Так статус видят в Discord'));
        if (incognito === true) {
            preview.append(hint(words('Статус скрыт в режиме инкогнито.', 'Incognito mode hides your status.')));
            return;
        }
        const current = ensure(preview, 'presence');
        if (!current) return;
        const card = current.card;
        if (!card) preview.append(hint(label('Сейчас ничего не играет')));
        else {
            const wrap = scPanelNode('div', 'discord-preview volna-presence-preview');
            const cover = scPanelCover(card.image) || scPanelCover(current.track?.artwork);
            if (cover) {
                const img = scPanelNode('img');
                img.src = cover;
                img.alt = '';
                if (typeof card.largeText === 'string') img.title = card.largeText.slice(0, 256);
                img.referrerPolicy = 'no-referrer';
                wrap.append(img);
            }
            const info = scPanelNode('div', 'text');
            for (const text of [card.statusLine, card.details, card.state]) {
                if (typeof text === 'string' && text) info.append(scPanelNode('div', '', text));
            }
            wrap.append(info);
            preview.append(wrap);
        }
        const refresh = control(words('Обновить предпросмотр', 'Refresh preview'), 'volna-refresh-presence',
            () => read('presence', 'desktop:presence', [], true));
        preview.append(refresh);
        if (hadFocus) refresh.focus({ preventScroll: true });
    }

    function refreshPresence() {
        if (active?.tab === 'discord' && latest('desktop')?.richPresencePreviewEnabled && incognito !== true) {
            void read('presence', 'desktop:presence', [], true);
        }
    }

    function webhook(target, prefs) {
        const block = group(target, label('Отправлять вебхук'),
            words('Адрес хранится до закрытия клиента. Сохрани адрес и включи отправку отдельно.',
                'The address lasts until the client closes. Save it before enabling delivery.'));
        const url = field('webhookUrl', label('Адрес вебхука'), '', 'password', 2048);
        url.input.placeholder = 'https://…';
        url.input.disabled = qa;
        const saveAddress = control(words('Сохранить адрес', 'Save address'), 'volna-save-webhook', button => {
            const value = url.input.value.trim();
            if (!value) {
                url.input.focus();
                return;
            }
            return perform(button, 'desktop:set', ['webhookUrl', value], (result, revision) => {
                cacheDesktop(result, revision);
                url.input.value = '';
                updateNotice(words('Адрес сохранён до закрытия клиента', 'Address saved until the client closes'));
                paint();
            });
        });
        saveAddress.disabled = qa;
        block.append(url.row, saveAddress);
        if (prefs.hasWebhookUrl) {
            const clear = control(words('Удалить адрес', 'Clear address'), 'volna-clear-webhook', button =>
                perform(button, 'desktop:set', ['webhookUrl', ''], (result, revision) => {
                    cacheDesktop(result, revision);
                    updateNotice(words('Адрес удалён', 'Address cleared'));
                    paint();
                }));
            clear.disabled = qa;
            block.append(clear);
        }
        desktopToggle(block, prefs, 'webhookEnabled', words('Отправка включена', 'Enable delivery'), {
            disabled: qa || !prefs.hasWebhookUrl,
            help: prefs.hasWebhookUrl ? words('Адрес сохранён', 'Address saved') : words('Сначала сохрани адрес', 'Save an address first'),
        });
        const threshold = field('webhookTriggerPercentage', label('Процент проигрывания'), prefs.webhookTriggerPercentage, 'number');
        threshold.input.min = '0';
        threshold.input.max = '100';
        threshold.input.step = '1';
        session.on(threshold.input, 'change', event => {
            if (event.isTrusted && threshold.input.validity.valid && threshold.input.value !== '') {
                void setDesktop(threshold.input, 'webhookTriggerPercentage', threshold.input.valueAsNumber);
            }
        });
        block.append(threshold.row);
    }

    function copyArea(target, text, labelText) {
        const area = scPanelNode('textarea', 'input area volna-copy-area');
        area.readOnly = true;
        area.rows = 4;
        area.value = text;
        area.setAttribute('aria-label', labelText);
        const copy = control(words('Копировать', 'Copy'), '', async () => {
            try {
                if (typeof window.navigator.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
                await window.navigator.clipboard.writeText(text);
                if (session.active()) updateNotice(words('Скопировано', 'Copied'));
            } catch {
                area.focus();
                area.select();
                if (session.active()) updateNotice(words('Текст выделен. Нажми Ctrl+C.', 'Text selected. Press Ctrl+C.'));
            }
        });
        copy.disabled = qa;
        target.append(area, copy);
    }

    function diagnostics(target) {
        const block = group(target, label('Журнал диагностики'), label('Ошибки и нагрузка, без паролей и названий треков'));
        block.append(control(words('Показать отчёт', 'Show report'), 'volna-show-diagnostics', button =>
            perform(button, 'desktop:diagnostics', [], report => {
                data.diagnostics = report;
                paint();
            })));
        if (data.diagnostics) copyArea(block, JSON.stringify(data.diagnostics, null, 2).slice(0, 100000), label('Журнал диагностики'));
    }

    const updatesVisible = () => session.active() && active?.tab === 'advanced' &&
        updateView?.block.isConnected && !document.hidden;
    const updateWorking = current => current?.phase === 'checking' || current?.phase === 'downloading';
    const canInstallUpdate = current => !qa && current?.mode === 'installer' && current.enabled === true && current.canInstall === true;
    const updateLanguage = () => scSettings().siteLanguage;

    function stopUpdateTimer() {
        window.clearTimeout(updateTimer);
        updateTimer = undefined;
    }

    function scheduleUpdateRead() {
        stopUpdateTimer();
        const current = latest('updates');
        if (!updatesVisible() || updateReading || updateAction || updateInstallAccepted ||
            (!updateWorking(current) && !updateReadFailed && (!current?.enabled || qa))) return;
        updateTimer = window.setTimeout(refreshUpdates, updateWorking(current) ? 650 : 2500);
    }

    function cacheUpdates(value) {
        if (!value || typeof value !== 'object' || !['installer', 'portable'].includes(value.mode) || typeof value.enabled !== 'boolean') {
            throw new Error('Пустой ответ обновлений');
        }
        data.updates = value;
        updateReadFailed = false;
    }

    async function refreshUpdates() {
        stopUpdateTimer();
        if (!updatesVisible() || updateReading || updateAction || updateInstallAccepted) return;
        const revision = updateRevision;
        updateReading = true;
        try {
            const value = await scPanelTransport.request('desktop:updates', ['get', updateLanguage()]);
            if (session.active() && revision === updateRevision) cacheUpdates(value);
        } catch {
            if (session.active() && revision === updateRevision) updateReadFailed = true;
        } finally {
            updateReading = false;
            paintUpdates();
            scheduleUpdateRead();
        }
    }

    async function runUpdateAction(action) {
        const current = latest('updates');
        if (!updatesVisible() || !current || qa || updateAction || updateInstallAccepted ||
            (action === 'install' && (!canInstallUpdate(current) || updateReadFailed)) ||
            (action === 'check' && updateWorking(current))) return false;
        const install = action === 'install';
        const revision = ++updateRevision;
        updateAction = action;
        updateActionError = '';
        stopUpdateTimer();
        paintUpdates();
        try {
            const result = await scPanelTransport.request(install ? 'panel:install-update' : 'desktop:updates',
                install ? [] : [action, updateLanguage()]);
            if (!session.active() || revision !== updateRevision) return false;
            if (install) {
                if (result?.accepted !== true) throw new Error('Установка не запущена');
                updateInstallAccepted = true;
            } else {
                cacheUpdates(result);
            }
            return true;
        } catch {
            if (session.active() && revision === updateRevision) {
                updateActionError = install ? words('Не удалось запустить установку обновления', 'Could not start installing the update') : errorText();
            }
            return false;
        } finally {
            updateAction = undefined;
            paintUpdates();
            if (updateActionError) void refreshUpdates();
            else scheduleUpdateRead();
        }
    }

    function updateText(element, message) {
        if (element.textContent !== message) element.textContent = message;
        element.hidden = !message;
    }

    function paintUpdates() {
        if (!updatesVisible()) return;
        const { version, message, details, guidance, problem, download, progress, percent, toggle, check, install, retry, release } = updateView;
        const current = latest('updates');
        const installer = current?.mode === 'installer';
        const restarting = !updateActionError && (updateAction === 'install' || updateInstallAccepted);
        const reported = typeof current?.status === 'string' ? current.status : '';
        const announcement = restarting ? words('Подготовка к перезапуску…', 'Getting ready to restart…') :
            updateAction === 'check' ? words('Проверяю обновления…', 'Checking for updates…') :
                (reported || (current || updateReadFailed ? '' : words('Загрузка…', 'Loading…')));
        const available = typeof current?.availableVersion === 'string' && current.availableVersion &&
            current.availableVersion !== current.version && !reported.includes(current.availableVersion) ? current.availableVersion : '';
        const versions = [typeof current?.version === 'string' ? words('Версия ', 'Version ') + current.version : '',
            available ? words('Доступна ', 'Available ') + available : ''];
        updateText(version, versions.filter(Boolean).join(' · '));
        updateText(message, announcement);
        const hintText = typeof current?.hint === 'string' ? current.hint : '';
        updateText(details, hintText);
        updateText(guidance, installer && current.enabled && !(current.phase === 'ready' && current.autoRestart === false) ?
            words('Загруженное обновление установится при выходе из клиента. Сворачивание в трей оставляет клиент открытым.',
                'Downloaded updates install when you quit. Minimizing to the tray keeps the client running.') : '');
        updateText(problem, updateActionError || (updateReadFailed ? words('Не удалось получить статус обновлений', 'Could not get the update status') : ''));

        download.hidden = current?.phase !== 'downloading';
        if (!download.hidden) {
            const value = Number.isFinite(current.progress) ? Math.min(100, Math.max(0, current.progress)) : null;
            if (value === null) progress.removeAttribute('value');
            else progress.value = value;
            const text = value === null ? '' : new Intl.NumberFormat(updateLanguage(), { style: 'percent' }).format(value / 100);
            updateText(percent, text);
        }

        toggle.row.hidden = !current;
        const toggleName = installer ? words('Автообновление', 'Automatic updates') : label('Проверять обновления');
        updateText(toggle.row.querySelector('.text > span'), toggleName);
        toggle.input.checked = current?.enabled === true;
        toggle.input.disabled = qa || !current || !!updateAction || updateInstallAccepted;
        check.hidden = !current;
        check.disabled = toggle.input.disabled || updateWorking(current);
        install.hidden = !canInstallUpdate(current);
        install.disabled = install.hidden || toggle.input.disabled || updateReadFailed;
        retry.hidden = !!current || !updateReadFailed;
        retry.disabled = updateReading;

        const url = current?.mode === 'portable' && typeof current.releaseUrl === 'string' &&
            /^https:\/\/github\.com\/[a-z\d_-]+\/[a-z\d_-]+\/releases\/tag\/v?\d+\.\d+\.\d+$/i.test(current.releaseUrl) ? current.releaseUrl : '';
        if (updateView.releaseUrl !== url) {
            updateView.releaseUrl = url;
            release.replaceChildren();
            if (url) copyArea(release, url, words('Адрес выпуска', 'Release address'));
        }
    }

    function updates(target) {
        const block = group(target, words('Обновления', 'Updates'));
        block.classList.add('volna-updates');
        const version = hint('');
        const message = hint('');
        message.setAttribute('role', 'status');
        const details = hint('');
        const guidance = hint('');
        const problem = hint('');
        problem.setAttribute('role', 'status');
        const download = scPanelNode('div', 'volna-update-download');
        const progress = scPanelNode('progress');
        progress.max = 100;
        progress.setAttribute('aria-label', words('Загрузка обновления', 'Update download'));
        const percent = scPanelNode('span');
        percent.setAttribute('aria-hidden', 'true');
        download.append(progress, percent);
        const toggle = checkbox('autoUpdateEnabled', label('Проверять обновления'), false, value => runUpdateAction(value ? 'enable' : 'disable'));
        const check = control(words('Проверить сейчас', 'Check now'), 'volna-check-updates', () => runUpdateAction('check'));
        const install = control(label('Установить и перезапустить'), 'volna-install-update', () => runUpdateAction('install'), true);
        const retry = control(words('Повторить', 'Try again'), 'volna-retry-updates', refreshUpdates);
        const actions = scPanelNode('div', 'controls volna-update-actions');
        actions.append(check, install, retry);
        const release = scPanelNode('div');
        block.append(version, message, download, details, guidance, problem, toggle.row, actions, release);
        updateView = { block, version, message, details, guidance, problem, download, progress, percent, toggle, check, install, retry, release, releaseUrl: '' };
        paintUpdates();
    }

    const date = value => Number.isFinite(value) && value > 0 && value <= 8640000000000000
        ? new Intl.DateTimeFormat(scSettings().siteLanguage, { dateStyle: 'medium', timeStyle: 'short' }).format(value) : '';
    function size(value) {
        if (!Number.isFinite(value) || value < 0) return '';
        const index = value < 1024 ? 0 : value < 1024 ** 2 ? 1 : 2;
        const unit = ['byte', 'kilobyte', 'megabyte'][index];
        return new Intl.NumberFormat(scSettings().siteLanguage, { style: 'unit', unit, maximumFractionDigits: 2 })
            .format(value / 1024 ** index);
    }

    function backups(target, prefs) {
        const savedMessage = result => result.settingsIncomplete === true
            ? words('Копия сохранена без части настроек.', 'Backup saved with some settings missing.')
            : words('Копия сохранена', 'Backup saved');
        target.append(hint(words('Копия сохраняет историю, отметки волны, подборки и источники «Моей музыки». В неё входят безопасные настройки окна, сайта, оформления Discord и процента проигрывания для вебхука.',
            'The backup includes listening history, Wave marks, mixes and My Music sources. It also includes safe window and site settings, Discord appearance and the webhook playback percentage.')));
        target.append(hint(words('Адреса и пароли прокси и вебхука, включение Discord и вебхука, общий переключатель обновлений и данные входа в копию не входят.',
            'The backup excludes proxy and webhook addresses and passwords, the Discord and webhook on/off settings, the shared update setting and sign-in data.')));
        target.append(hint(words('«Восстановить» распаковывает копию в отдельную папку. Чтобы создать отдельный профиль из копии, закрой клиент и запусти Backup.ps1 с действием Import.',
            'Restore extracts the backup into a separate folder. To create a separate profile from the backup, close the app and run Backup.ps1 with the Import action.')));
        const actions = scPanelNode('div', 'controls');
        target.append(actions);
        actions.append(control(words('Сохранить копию', 'Save backup'), 'volna-save-backup', button =>
            perform(button, 'desktop:backup', [], result => {
                updateNotice(savedMessage(result));
                data.backupSaved = result;
                selectedBackup = null;
                prefs.backupLastAt = Date.now();
                void read('backups', 'desktop:backups', [], true);
            }), true));
        if (!qa) {
            const fileAction = (opening, title, action) => control(title, 'volna-' + action, button =>
                perform(button, 'panel:' + action, [], result => {
                    if (result.cancelled) return;
                    if (opening && (!result.id || !/^[a-f\d]{64}$/i.test(result.hash))) throw Error('Invalid archive');
                    selectedBackup = opening ? result : null;
                    data.backupSaved = null;
                    updateNotice(opening ? words('Копия проверена и добавлена в список', 'Backup verified and added to the list') :
                        savedMessage(result));
                    void read('backups', 'desktop:backups', [], true);
                }));
            actions.append(fileAction(false, words('Сохранить как…', 'Save as…'), 'export-file'),
                fileAction(true, words('Добавить из файла…', 'Add from file…'), 'open-file'));
        }
        if (data.backupSaved?.path) target.append(hint(data.backupSaved.path));
        desktopToggle(target, prefs, 'backupAutoEnabled', label('Автокопия раз в неделю'));
        const list = ensure(target, 'backups');
        if (!Array.isArray(list)) return;
        const last = list[0]?.created ?? prefs.backupLastAt;
        if (last) target.append(hint(words('Последняя копия: ', 'Last backup: ') + date(last)));
        if (!list.length) target.append(hint(words('Доступных копий пока нет', 'No backups yet')));
        for (const item of list) {
            if (typeof item?.id !== 'string' || !item.id) continue;
            const row = scPanelNode('div', 'row');
            row.append(scPanelNode('span', 'text', [date(item.created), size(item.size)].filter(Boolean).join(' · ') || words('Резервная копия', 'Backup')));
            row.append(control(words('Проверить копию', 'Preview backup'), '', button =>
                perform(button, 'desktop:backups', [item.id], result => {
                    if (typeof result.hash !== 'string' || !/^[a-f\d]{64}$/i.test(result.hash)) throw new Error('Неверный отпечаток');
                    selectedBackup = { ...result, id: item.id };
                    paint();
                })));
            target.append(row);
        }
        if (!selectedBackup) return;
        const preview = group(target, words('Восстановление в отдельную папку', 'Restore to a separate folder'),
            words('Текущая история и настройки останутся на месте.', 'Your current history and settings stay in place.'));
        if (selectedBackup.created) preview.append(hint(date(selectedBackup.created)));
        for (const [key, title] of [['accounts', words('Аккаунты', 'Accounts')], ['plays', words('Записи истории', 'History entries')],
            ['marks', words('Отметки волны', 'Wave marks')], ['mixes', words('Подборки', 'Mixes')], ['editions', words('Выпуски радара', 'Radar editions')]]) {
            if (Number.isFinite(selectedBackup[key])) preview.append(hint(title + ': ' + selectedBackup[key]));
        }
        preview.append(control(label('Восстановить'), 'volna-confirm-restore', button => {
            const { id, hash } = selectedBackup;
            return perform(button, 'desktop:restore', [id, hash, true], result => {
                updateNotice(words('Копия восстановлена', 'Backup restored'));
                data.backupSaved = result;
                selectedBackup = null;
                paint();
            });
        }, true), control(label('Отмена'), 'volna-cancel-restore', () => { selectedBackup = null; paint(); }));
        preview.scrollIntoView?.({ block: 'nearest' });
    }

    function paintAdvancedSection(target, name) {
        if (!target) return;
        target.replaceChildren();
        const prefs = ensure(target, name);
        if (!prefs) return;
        if (name === 'platform') proxy(target, prefs);
        else {
            desktopToggle(target, prefs, 'trackParserEnabled', label('Разбирать названия треков'),
                { help: label('Отделяет артиста от названия, когда оба в одной строке') });
            webhook(target, prefs);
        }
    }

    function paint() {
        if (!active || !session.active()) return;
        const { tab, target } = active;
        const focus = session.root.activeElement;
        const focusId = target.contains(focus) ? focus.id : '';
        target.replaceChildren();
        const message = scPanelNode('p', 'notice volna-native-notice', showNotice);
        message.setAttribute('role', 'status');
        message.hidden = !showNotice;
        target.append(message);
        if (tab === 'proxyRecovery') {
            const prefs = ensure(target, 'platform');
            if (prefs) proxy(target, prefs);
        }
        if (tab === 'account' || tab === 'general' || tab === 'soundcloud') {
            const system = ensure(target, 'platform');
            if (system) {
                if (tab === 'account') accounts(target, system);
                if (tab === 'general') {
                    platformToggle(target, system, 'minimizeToTray', label('Сворачивать в трей'));
                    platformToggle(target, system, 'navigationControlsEnabled', label('Кнопки навигации в шапке'));
                }
                if (tab === 'soundcloud') platformToggle(target, system, 'adBlocker', label('Блокировать рекламу'));
            }
        }
        if (tab === 'discord' || tab === 'backup') {
            const prefs = ensure(target, 'desktop');
            if (prefs) {
                if (tab === 'discord') discord(target, prefs);
                if (tab === 'backup') backups(target, prefs);
            }
        }
        if (tab === 'advanced') {
            for (const name of ['platform', 'desktop']) {
                const section = scPanelNode('div');
                section.dataset.advancedSection = name;
                target.append(section);
                paintAdvancedSection(section, name);
            }
            diagnostics(target);
            updates(target);
        }
        if (focusId) session.root.getElementById(focusId)?.focus({ preventScroll: true });
    }

    const unsubscribeTrack = scPanelTransport.subscribeTrack(refreshPresence);
    session.signal.addEventListener('abort', unsubscribeTrack, { once: true });
    const unsubscribeIncognito = scPanelTransport.subscribeIncognito(syncIncognito);
    session.signal.addEventListener('abort', unsubscribeIncognito, { once: true });
    session.signal.addEventListener('abort', stopUpdateTimer, { once: true });
    session.on(document, 'visibilitychange', () => {
        if (document.hidden) stopUpdateTimer();
        else void refreshUpdates();
    });

    return {
        show(tab, target) {
            const enteringUpdates = tab === 'advanced' && active?.tab !== 'advanced';
            if (tab !== 'advanced') stopUpdateTimer();
            active = target ? { tab, target } : null;
            showNotice = '';
            paint();
            if (enteringUpdates) void refreshUpdates();
        },
    };
}
