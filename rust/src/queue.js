function createQueue() {
    // Как в клиенте: находим уже загруженный проигрыватель по его методам.
    const playerMethods = [
        'replaceQueue', 'getQueue', 'getQueueState', 'playCurrent', 'pauseCurrent',
        'getCurrentSound', 'getCurrentQueueItem', 'toggleState', 'getState', 'setCurrentItem', 'isPlaying',
    ];
    const runtimes = new Set();
    let probed = new WeakMap();
    let player = null;
    let nextProbe = 0;
    let quickProbeUntil;
    let nextId = 0;
    let published = null;
    let edit = null;
    let disposed = false;

    function findPlayer() {
        const now = Date.now();
        if (now < nextProbe) return null;
        // Загрузчик сайта часто появляется сразу после первого снимка.
        quickProbeUntil ??= now + 1500;
        nextProbe = now + (now < quickProbeUntil ? 250 : 5000);
        const name = '__volnaQueue' + now + Math.random().toString(36).slice(2);
        const remember = (require) => {
            if (!disposed && require?.c) runtimes.add(require);
            return undefined;
        };
        function probe(chunks, legacy) {
            if (!Array.isArray(chunks) || chunks.push === Array.prototype.push
                || probed.get(chunks) === chunks.push) return;
            probed.set(chunks, chunks.push);
            try {
                if (legacy) {
                    chunks.push([[], { [name]: (_module, _exports, require) => remember(require) }, [[name]]]);
                } else {
                    chunks.push([[name], {}, remember]);
                }
            } catch {
                // Чужой загрузчик может иметь другой формат. Проверим остальные.
                probed.delete(chunks);
            }
        }
        probe(window.webpackJsonp, true);
        for (const key of Object.keys(window)) {
            if (key.startsWith('webpackChunk')) probe(window[key], false);
        }
        const caches = [...runtimes].map((require) => Object.values(require.c ?? {}));
        caches.sort((a, b) => b.length - a.length);
        for (const cache of caches) {
            for (const entry of cache) {
                const candidate = entry?.exports;
                if (candidate && typeof candidate === 'object'
                    && playerMethods.every((method) => typeof candidate[method] === 'function')) {
                    return candidate;
                }
            }
        }
        return null;
    }

    function publicPath(attrs, previousPath) {
        if (!attrs || (attrs.sharing != null && attrs.sharing !== 'public')
            || (attrs.kind != null && attrs.kind !== 'track')
            || typeof attrs.permalink_url !== 'string') return '';
        const url = attrs.permalink_url;
        const origin = 'https://soundcloud.com';
        if (previousPath && url.length === origin.length + previousPath.length
            && url.startsWith(origin) && url.endsWith(previousPath)) return previousPath;
        const match = /^https:\/\/soundcloud\.com(\/[a-z0-9_-]+\/[a-z0-9_-]+)\/?$/i.exec(url);
        return match ? match[1].toLowerCase() : '';
    }

    const coverUrl = /^https:\/\/i[1-4]\.sndcdn\.com\/[a-z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i;
    const waveUrl = /^https:\/\/wave\.sndcdn\.com\/[a-z0-9_-]+\.json$/i;
    const mediaUrl = (value, pattern, previous) => typeof value === 'string'
        && (value === previous || pattern.test(value)) ? value : '';
    function plainText(value, previous) {
        if (typeof value !== 'string') return '';
        return value === previous ? value : value.trim().slice(0, 512);
    }
    const playable = (sound) => sound && sound.isPlayable?.() !== false
        && !sound.isBlocked?.() && !sound.isSnippetized?.();

    function capture() {
        player ??= findPlayer();
        if (!player) return null;
        const queue = player.getQueue();
        if (edit && queue && edit.queue !== queue) edit = null;
        if (player.getState('globalPlayLock')) return null;
        const index = player.getQueueState()?.currentIndex;
        if (!Number.isSafeInteger(index) || index < 0 || !queue || typeof queue.slice !== 'function') return null;
        const items = queue.slice();
        if (!Array.isArray(items) || items.length !== queue.length) return null;
        const current = items[index];
        const sound = current?.sound;
        if (player.getCurrentQueueItem() !== current || player.getCurrentSound() !== sound || !playable(sound)) return null;
        const path = publicPath(sound.attributes);
        return path ? { queue, items, index, current, sound, path } : null;
    }

    function trackOf(item, id, previous) {
        const attrs = item?.sound?.attributes;
        const path = publicPath(attrs, previous?.path);
        const title = path && plainText(attrs.title, previous?.title) || 'Недоступный трек';
        const artist = path ? plainText(attrs.user?.username, previous?.artist) : '';
        const cover = path ? mediaUrl(attrs.artwork_url, coverUrl, previous?.cover)
            || mediaUrl(attrs.user?.avatar_url, coverUrl, previous?.cover) : '';
        const waveform = path ? mediaUrl(attrs.waveform_url, waveUrl, previous?.waveform) : '';
        const ms = path ? attrs.duration ?? attrs.full_duration : 0;
        const duration = Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0;
        if (previous?.id === id && previous.title === title && previous.artist === artist
            && previous.cover === cover && previous.waveform === waveform
            && previous.duration === duration && previous.path === path) return previous;
        return Object.freeze({ id, title, artist, cover, duration, path, waveform });
    }

    function startsWith(items, prefix) {
        if (items.length < prefix.length) return false;
        for (let index = 0; index < prefix.length; index++) {
            if (items[index] !== prefix[index]) return false;
        }
        return true;
    }

    function currentEdit(live) {
        if (!edit || typeof live.queue.reset !== 'function'
            || live.queue !== edit.queue || !startsWith(live.items, edit.expected)) {
            edit = null;
            return null;
        }
        return edit;
    }

    function resetItems(live, activeEdit) {
        if (!activeEdit) return null;
        const { items, index } = live;
        const future = new Set(items.slice(index + 1));
        // Новые позиции уже принадлежат сайту. Сброс сохраняет их в конце.
        const restored = items.slice(0, index + 1).concat(
            activeEdit.original.filter((item) => future.has(item)),
            items.slice(Math.max(index + 1, activeEdit.expected.length)),
        );
        return restored.length === items.length && !startsWith(items, restored) ? restored : null;
    }

    function read() {
        if (disposed) return null;
        try {
            const live = capture();
            if (!live) {
                // Команды ждут свежего снимка. Сброс ещё можно вернуть, если
                // после паузы сайт покажет ту же очередь и тот же порядок.
                published = null;
                return null;
            }
            const { queue, items, index } = live;
            const previous = published?.queue === queue ? published : null;
            const sameItems = previous?.items.length === items.length && startsWith(items, previous.items);
            const keys = sameItems ? previous.keys : new Map();
            const order = sameItems ? previous.view.order : [];
            const oldTracks = previous?.view.tracks;
            const byId = !sameItems && oldTracks ? new Map(oldTracks.map((track) => [track.id, track])) : null;
            let tracks = sameItems ? oldTracks : [];
            for (let position = 0; position < items.length; position++) {
                const item = items[position];
                if (!sameItems) {
                    let ids = keys.get(item);
                    if (!ids) keys.set(item, ids = []);
                    const id = previous?.keys.get(item)?.[ids.length] ?? ++nextId;
                    ids.push(id);
                    order.push(id);
                }
                const id = order[position];
                const oldTrack = sameItems ? oldTracks[position] : byId?.get(id);
                const track = trackOf(item, id, oldTrack);
                if (!sameItems) tracks.push(track);
                else if (track !== oldTrack) {
                    if (tracks === oldTracks) tracks = oldTracks.slice();
                    tracks[position] = track;
                }
            }
            // Дубликаты треков обычно имеют отдельные модели. Одну и ту же модель
            // в нескольких позициях API сайта не может однозначно выбрать или переставить.
            const canEdit = items.length - index > 2 && keys.size === items.length && typeof queue.reset === 'function';
            const activeEdit = currentEdit(live);
            const sameReset = sameItems && previous.index === index && previous.edit === activeEdit;
            const canReset = canEdit && (sameReset ? previous.view.canReset : !!resetItems(live, activeEdit));
            const id = order[index];
            const view = Object.freeze({
                id,
                order: sameItems ? order : Object.freeze(order),
                tracks: tracks === oldTracks ? tracks : Object.freeze(tracks),
                canEdit,
                canReset,
            });
            published = { ...live, keys, edit: activeEdit, view };
            return view;
        } catch {
            published = null;
            player = null;
            return null;
        }
    }

    function action(apply) {
        if (disposed || !published) return false;
        try {
            const live = capture();
            if (!live) {
                published = null;
                return false;
            }
            // Разрешаем безопасную дозагрузку в хвост. При замене источника или
            // изменении показанного порядка индексы команды уже устарели.
            if (live.queue !== published.queue || live.current !== published.current || live.sound !== published.sound
                || live.index !== published.index || live.path !== published.path
                || !startsWith(live.items, published.items)) return false;
            return apply(live) === true;
        } catch {
            published = null;
            return false;
        }
    }

    function stillPublic(item, index) {
        const path = published.view.tracks[index]?.path;
        return !!path && publicPath(item?.sound?.attributes, path) === path;
    }

    function select(id) {
        return action(({ items, index }) => {
            const at = published.view.order.indexOf(id);
            const item = items[at];
            if (at < 0 || items.indexOf(item) !== items.lastIndexOf(item)
                || !playable(item?.sound) || !stillPublic(item, at)) return false;
            if (at === index) return true;
            player.setCurrentItem(item, { userInitiated: true });
            return player.getCurrentQueueItem() === item;
        });
    }

    function matches(id) {
        return action((live) => {
            const at = published.view.order.indexOf(id);
            return live.items.length === published.items.length && at >= 0 &&
                playable(live.items[at]?.sound) && stillPublic(live.items[at], at);
        });
    }

    function position(expectedId) {
        if (disposed || !published || published.view.id !== expectedId || !player) return null;
        try {
            const sound = player.getCurrentSound();
            if (sound !== published.sound || player.getCurrentQueueItem() !== published.current
                || player.getQueue() !== published.queue || player.getQueueState()?.currentIndex !== published.index
                || player.getState('globalPlayLock') || !playable(sound)
                || publicPath(sound.attributes, published.path) !== published.path) return null;
            const ms = sound.currentTime?.();
            return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
        } catch {
            return null;
        }
    }

    function replaceFuture(live, items) {
        const host = document.getElementById('volna-player');
        const marker = 'data-volna-reordering';
        host?.setAttribute(marker, '');
        try {
            live.queue.reset(items.slice());
        } finally {
            host?.removeAttribute(marker);
        }
        const after = capture();
        return after?.queue === live.queue && after.index === live.index
            && after.current === live.current && after.sound === live.sound && after.path === live.path
            && startsWith(after.items, items);
    }

    function move(id, toIndex) {
        return action((live) => {
            if (!published.view.canEdit || !Number.isSafeInteger(toIndex) || typeof live.queue.reset !== 'function'
                || toIndex <= live.index || toIndex >= published.items.length
                || new Set(live.items).size !== live.items.length) return false;
            const at = published.view.order.indexOf(id);
            if (at <= live.index || at === toIndex || !stillPublic(live.items[at], at)) return false;
            const items = live.items.slice();
            const [item] = items.splice(at, 1);
            items.splice(toIndex, 0, item);
            const activeEdit = currentEdit(live);
            const original = activeEdit
                ? activeEdit.original.concat(live.items.slice(activeEdit.expected.length)) : live.items;
            // Как штатное перемешивание клиента: сохраняем модели и весь
            // префикс через текущий трек. Повторный запуск трека не нужен.
            if (!replaceFuture(live, items)) return false;
            edit = { queue: live.queue, original, expected: items };
            return true;
        });
    }

    function resetOrder() {
        return action((live) => {
            if (!published.view.canReset || new Set(live.items).size !== live.items.length) return false;
            const items = resetItems(live, currentEdit(live));
            if (!items) return false;
            if (!replaceFuture(live, items)) return false;
            edit = null;
            return true;
        });
    }

    function dispose() {
        disposed = true;
        published = null;
        edit = null;
        player = null;
        runtimes.clear();
        probed = new WeakMap();
    }

    return { read, select, matches, move, resetOrder, position, dispose };
}
