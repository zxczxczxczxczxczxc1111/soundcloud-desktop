function mountPlayer(deck, html, css) {
  "use strict";

  const language = typeof SC_PLAYER_LANG !== "undefined" && SC_PLAYER_LANG === "en" ? "en" : "ru";
  const english = {
    "Плеер": "Player",
    "Очередь": "Queue",
    "Открыть обложку на весь экран": "Open cover in full screen",
    "Позиция в треке": "Track position",
    "Громкость": "Volume",
    "Развернуть волну": "Expand waveform",
    "Поставить лайк": "Like track",
    "Убрать лайк": "Unlike track",
    "Перемешать очередь": "Shuffle queue",
    "Выключить перемешивание": "Turn shuffle off",
    "По порядку. Включить перемешивание": "In order. Turn shuffle on",
    "Перемешивание. Включить умное перемешивание": "Shuffle. Turn smart shuffle on",
    "Умное перемешивание. Играть по порядку": "Smart shuffle. Play in order",
    "Предыдущий трек": "Previous track",
    "Следующий трек": "Next track",
    "Воспроизвести": "Play",
    "Отменить запуск": "Cancel playback start",
    "Пауза": "Pause",
    "Включить повтор": "Turn repeat on",
    "Повтор выключен": "Repeat off",
    "Повтор очереди": "Repeat queue",
    "Повтор трека": "Repeat track",
    "Выключить звук": "Mute",
    "Включить звук": "Unmute",
    "Показать очередь": "Show queue",
    "Скрыть очередь": "Hide queue",
    "Очередь пока недоступна": "Queue is currently unavailable",
    "На весь экран": "Full screen",
    "Свернуть в полосу": "Back to mini player",
    "Свернуть обложку": "Exit full screen",
    "Свернуть": "Minimize",
    "Предыдущая часть очереди": "Previous queue page",
    "Следующая часть очереди": "Next queue page",
    "Редактировать следующие треки": "Reorder upcoming tracks",
    "Закончить перестановку": "Finish reordering",
    "Восстановить порядок": "Reset queue order",
    "Слушать следующим": "Play next",
    "В конец очереди": "Add to queue",
    "Порядок треков": "Track order",
    "Выбери трек": "Choose a track",
    "Нет следующих треков": "No upcoming tracks",
    "Очередь пока пуста": "Queue is empty",
    "Передвинуть раньше": "Move earlier",
    "Передвинуть позже": "Move later",
    "Действие сейчас недоступно": "Action unavailable",
    "Сайт не принял действие": "SoundCloud declined this action",
    "Недоступный трек": "Track unavailable",
    " из ": " of ",
  };
  const text = label => language === "en" && Object.hasOwn(english, label) ? english[label] : label;

  const icons = {
    play: '<path d="M8 5.7a.8.8 0 0 1 1.2-.7l10 6.3a.8.8 0 0 1 0 1.4l-10 6.3a.8.8 0 0 1-1.2-.7Z" fill="currentColor" stroke="none"/>',
    pause: '<rect x="7" y="5" width="3.6" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.4" y="5" width="3.6" height="14" rx="1" fill="currentColor" stroke="none"/>',
    prev: '<path d="M6 6.1v11.8"/><path d="m18.7 5.7-9.2 5.6a.8.8 0 0 0 0 1.4l9.2 5.6a.8.8 0 0 0 1.2-.7V6.4a.8.8 0 0 0-1.2-.7Z" fill="currentColor" stroke="none"/>',
    next: '<path d="M18 6.1v11.8"/><path d="m5.3 5.7 9.2 5.6a.8.8 0 0 1 0 1.4l-9.2 5.6a.8.8 0 0 1-1.2-.7V6.4a.8.8 0 0 1 1.2-.7Z" fill="currentColor" stroke="none"/>',
    shuffle: '<path d="M3 6.5h2.3c2 0 2.9 1.2 4.2 3m4.5-2c1-.7 1.6-1 3-1h4m-3-3 3 3-3 3M3 17.5h2.3c2.4 0 3.4-1.5 5.7-5.3l1-1.5m2 4.8c1 1.2 2 2 3 2h4m-3-3 3 3-3 3"/>',
    smartShuffle: '<path d="M2 7h2c2 0 3 1 4.4 3m5.1-2.2Q15 6 17 6h4m-3-3 3 3-3 3M2 18h2c2 0 3.6-1.5 5.6-5l1-1.6m2.8 4q1.6 2.6 4 2.6H21m-3-3 3 3-3 3"/><path fill="currentColor" stroke="none" d="M7 0 8.3 3 11 4.1 8.3 5.2 7 8 5.8 5.2 3 4.1 5.8 3Z"/>',
    repeat: '<path d="M3.3 10V8.6A3.6 3.6 0 0 1 7 5h12m-3-3 3 3-3 3m4.7 6v1.4A3.6 3.6 0 0 1 17 19H5m3-3-3 3 3 3"/>',
    one: '<path d="M3.3 10V8.6A3.6 3.6 0 0 1 7 5h12m-3-3 3 3-3 3m4.7 6v1.4A3.6 3.6 0 0 1 17 19H5m3-3-3 3 3 3m3.3-11.1 1.1-.7v4"/>',
    volume: '<path d="M3.5 9.5h3.2l4.7-3.8v12.6l-4.7-3.8H3.5Zm11.4-.8a4.2 4.2 0 0 1 0 6.6m2.8-9.2a8 8 0 0 1 0 11.8"/>',
    muted: '<path d="M3.5 9.5h3.2l4.7-3.8v12.6l-4.7-3.8H3.5Zm11.5.1 4.8 4.8m0-4.8-4.8 4.8"/>',
    queue: '<path d="M3.5 6.5h17m-17 5.3h17m-17 5.4h9.4"/><path d="m16.5 14.8 4.1 2.7-4.1 2.7Z" fill="currentColor" stroke="none"/>',
    heart: '<path d="M12 19.8 4.9 13c-5.3-5.2 1.6-11 7.1-5.8 5.5-5.2 12.4.6 7.1 5.8Z"/>',
    filledHeart: '<path d="M12 19.8 4.9 13c-5.3-5.2 1.6-11 7.1-5.8 5.5-5.2 12.4.6 7.1 5.8Z" fill="currentColor"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    sort: '<path d="M8 18V5m-4 4 4-4 4 4m4-3v13m-4-4 4 4 4-4"/>',
    reset: '<path d="M5 8a7.5 7.5 0 1 1 0 8m.2-12-.2 4.2 4.2-.1"/>',
    earlier: '<path d="M12 19V5m-5 5 5-5 5 5"/>',
    later: '<path d="M12 5v14m-5-5 5 5 5-5"/>',
    expand: '<path d="m6 13 6-6 6 6m-12 4h12"/>',
    collapse: '<path d="m6 9 6 6 6-6M6 5h12"/>',
    fullscreen: '<path d="M9 4.5H6A1.5 1.5 0 0 0 4.5 6v3m10.5-4.5h3A1.5 1.5 0 0 1 19.5 6v3M4.5 15v3A1.5 1.5 0 0 0 6 19.5h3m10.5-4.5v3a1.5 1.5 0 0 1-1.5 1.5h-3"/>',
    exitFull: '<path d="M4.5 9H8a1 1 0 0 0 1-1V4.5M19.5 9H16a1 1 0 0 1-1-1V4.5M9 19.5V16a1 1 0 0 0-1-1H4.5M15 19.5V16a1 1 0 0 1 1-1h3.5"/>',
    pagePrev: '<path d="m14.5 6-6 6 6 6"/>',
    pageNext: '<path d="m9.5 6 6 6-6 6"/>',
  };

  const host = document.createElement("div");
  const mountedBody = document.body;
  host.id = "volna-player";
  host.hidden = true;
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = html;
  if ("adoptedStyleSheets" in root && typeof CSSStyleSheet === "function" &&
      typeof CSSStyleSheet.prototype.replaceSync === "function") {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
  } else {
    const style = document.createElement("style");
    style.textContent = css;
    root.prepend(style);
  }

  const fontFaces = [];
  if (typeof FontFace === "function" && document.fonts) {
    const sources = [...css.matchAll(/src:\s*url\("(data:font\/woff2;base64,[a-z0-9+/=]+)"\)/gi)];
    const ranges = ["U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116", "U+0000-024F, U+2000-206F, U+2190-2199, U+2212, U+FFFD"];
    sources.slice(0, ranges.length).forEach((source, index) => {
      const face = new FontFace("Volna Onest", 'url("' + source[1] + '")', {
        weight: "100 900", display: "swap", unicodeRange: ranges[index],
      });
      fontFaces.push(face);
      document.fonts.add(face);
      face.load().catch(() => document.fonts.delete(face));
    });
  }

  const scene = root.getElementById("scene");
  scene.lang = language;
  scene.setAttribute("aria-label", text(scene.getAttribute("aria-label")));
  const view = root.getElementById("view");
  const error = root.getElementById("player-error");
  const space = root.querySelector(".scroll-space");
  const controller = new AbortController();
  const narrow = window.matchMedia?.("(max-width: 620px)");
  const queueOpen = { 1: false, 2: true, 3: !narrow?.matches };
  const pageSize = 24;
  const maxInterpolation = 450;
  let state = deck.getState();
  let tracks = mapTracks(state.tracks);
  let positions = mapPositions(state.order);
  let mode = 1;
  let exitFullTo = 2;
  let wideCoverQueue = true;
  let slots;
  let controls;
  let queuePage = null;
  let sorting = false;
  let dragRow = null;
  let gesture = null;
  let likeIntent = null;
  let frame = null;
  let sampleAt = performance.now();
  let destroyed = false;
  let pageLock = null;
  let measuredDeck = 0;
  let app = null;
  let guestQueueMenu = null;
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measureDeck) : null;
  const flow = typeof ResizeObserver === "function" ? new ResizeObserver(updateReserve) : null;
  const placement = new MutationObserver(keepReserveLast);

  function on(target, event, fn, options = {}) {
    target.addEventListener(event, fn, { ...options, signal: controller.signal });
  }

  function mapTracks(list) {
    return new Map(list.map(track => [track.id, track]));
  }

  function mapPositions(order) {
    return new Map(order.map((id, index) => [id, index]));
  }

  function node(tag, name, text = "") {
    const element = document.createElement(tag);
    element.className = name;
    element.textContent = text;
    return element;
  }

  function setText(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }

  function setAttribute(element, attribute, value) {
    const text = String(value);
    if (element.getAttribute(attribute) !== text) element.setAttribute(attribute, text);
  }

  function trackPath(track) {
    const path = track?.path;
    return track?.disabled !== true && typeof path === "string" && /^\/[a-z\d_-]{1,100}\/[a-z\d_-]{1,255}$/.test(path) ? path : "";
  }

  function markTrack(element, path, keyboard = false) {
    if (!element) return;
    if (path) setAttribute(element, "data-volna-track-path", path);
    else element.removeAttribute("data-volna-track-path");
    if (!keyboard) return;
    if (path) setAttribute(element, "aria-haspopup", "menu");
    else element.removeAttribute("aria-haspopup");
    if (element.tagName !== "BUTTON") {
      if (path) setAttribute(element, "tabindex", "0");
      else element.removeAttribute("tabindex");
    }
  }

  function svg(name) {
    return '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true">' + icons[name] + "</svg>";
  }

  function setupButton(element, name, label) {
    label = text(label);
    if (element.dataset.glyph !== name) {
      element.dataset.glyph = name;
      element.innerHTML = svg(name);
    }
    if (element.title !== label) {
      element.title = label;
      element.setAttribute("aria-label", label);
    }
  }

  function button(action, name, label) {
    const element = node("button", "icon");
    element.type = "button";
    element.dataset.action = action;
    setupButton(element, name, label);
    return element;
  }

  function number(value, max) {
    return Number.isFinite(value) ? Math.min(max, Math.max(0, value)) : 0;
  }

  function clock(time) {
    const seconds = Math.floor(number(time, 359999));
    const minutes = Math.floor(seconds / 60);
    const tail = String(seconds % 60).padStart(2, "0");
    if (minutes < 60) return minutes + ":" + tail;
    return Math.floor(minutes / 60) + ":" + String(minutes % 60).padStart(2, "0") + ":" + tail;
  }

  function identity(snapshot) {
    const track = snapshot.id === -1 && snapshot.trackRevision === undefined ? tracks.get(-1) : null;
    return { id: snapshot.id, revision: snapshot.trackRevision, title: track?.title, artist: track?.artist };
  }

  function sameTrack(first, second) {
    return first.id === second.id && first.revision === second.revision &&
      first.title === second.title && first.artist === second.artist;
  }

  function coverUrl(url) {
    if (typeof url !== "string" || url.length > 2048) return "";
    return /^https:\/\/i[1-4]\.sndcdn\.com\/[a-z0-9_./%+~-]+$/i.test(url) ? url : "";
  }

  function image(url, lazy = false, fallback = "") {
    const cover = document.createElement("img");
    cover.alt = "";
    cover.referrerPolicy = "no-referrer";
    cover.draggable = false;
    cover.decoding = "async";
    if (lazy) cover.loading = "lazy";
    cover.addEventListener("error", () => {
      if (!fallback) {
        cover.remove();
      } else {
        const original = fallback;
        fallback = "";
        cover.src = original;
      }
    });
    cover.src = url;
    return cover;
  }

  function swapArt(target, url, light = false) {
    if (!target || target.dataset.cover === url) return;
    target.dataset.cover = url;
    if (!url) {
      target.replaceChildren();
      return;
    }
    const previous = target.lastElementChild;
    const large = target.classList.contains("cover-art")
      ? url.replace(/-(?:large|small|tiny|mini|badge|t\d{2,3}x\d{2,3})(?=\.[a-z0-9]+$)/i, "-t500x500")
      : url;
    const incoming = image(large, false, large === url ? "" : url);
    incoming.className = light ? "light-image" : "album-image";
    incoming.addEventListener("load", () => incoming.classList.add("arriving"), { once: true });
    if (previous) {
      previous.classList.add("leaving");
      target.replaceChildren(previous, incoming);
      previous.addEventListener("animationend", () => previous.remove(), { once: true });
    } else {
      target.append(incoming);
    }
  }

  function range(kind, waveform = false) {
    const level = node("div", "level");
    level.dataset.kind = kind;
    const rail = '<span class="level-rail"></span><span class="level-done"></span><span class="level-dot"></span>';
    level.innerHTML = rail;
    if (waveform) {
      level.dataset.wave = "false";
      level.insertAdjacentHTML("afterbegin",
        '<svg class="wave-shape" viewBox="0 0 1024 164" preserveAspectRatio="none" aria-hidden="true">' +
        '<defs><clipPath id="progress-mask"><rect x="0" y="0" width="0" height="164"/></clipPath></defs>' +
        '<path d="M0 82H1024" fill="none" stroke="#505050" stroke-width="1"/>' +
        '<path class="wave-base" fill="none" stroke="#888" stroke-width="2.55" stroke-linecap="round"/>' +
        '<path class="wave-done" clip-path="url(#progress-mask)" fill="none" stroke="#f50" stroke-width="2.55" stroke-linecap="round"/>' +
        '</svg><span class="wave-cursor"></span>');
    }
    const hint = node("span", "range-hint");
    hint.hidden = true;
    hint.setAttribute("aria-hidden", "true");
    const input = document.createElement("input");
    input.type = "range";
    input.className = kind + "-input";
    input.min = "0";
    input.max = kind === "seek" ? "0" : "1";
    input.step = kind === "seek" ? "1" : ".01";
    input.setAttribute("aria-label", text(kind === "seek" ? "Позиция в треке" : "Громкость"));
    level.append(hint, input);
    return { level, hint, input, mask: level.querySelector("#progress-mask rect") };
  }

  function buildTrack() {
    const copy = node("div", "track-copy");
    controls.title = node(mode === 1 ? "strong" : "h1", "now-title");
    controls.artist = node("p", "now-artist");
    copy.append(controls.title, controls.artist);
    if (mode === 1) {
      controls.deckArt = node("div", "deck-art media-stack");
      controls.deckOpen = node("button", "deck-open");
      controls.deckOpen.type = "button";
      controls.deckOpen.dataset.action = "expand";
      controls.deckOpen.title = text("Развернуть волну");
      controls.title.classList.add("track-name");
      controls.artist.classList.add("track-subtitle");
      controls.deckOpen.append(controls.deckArt, copy);
      slots.track.append(controls.deckOpen);
    } else {
      slots.track.append(copy);
      slots.art.classList.add("media-stack");
    }
    const actions = node("div", "track-actions");
    controls.like = button("like", "heart", "Поставить лайк");
    actions.append(controls.like);
    (slots["track-tools"] || slots.track).append(actions);
  }

  function buildTransport() {
    const group = node("div", "transport");
    controls.shuffle = button("shuffle", "shuffle", "Перемешать очередь");
    controls.prev = button("prev", "prev", "Предыдущий трек");
    controls.play = button("toggle", "play", "Воспроизвести");
    controls.play.classList.add("play");
    controls.next = button("next", "next", "Следующий трек");
    controls.repeat = button("repeat", "repeat", "Включить повтор");
    group.append(controls.shuffle, controls.prev, controls.play, controls.next, controls.repeat);
    slots.transport.append(group);
    const seek = node("div", "seek-row");
    controls.seek = range("seek", mode === 2);
    controls.elapsed = node("time", "elapsed");
    controls.total = node("time", "total");
    seek.append(controls.elapsed, controls.seek.level, controls.total);
    slots.seek.append(seek);
  }

  function buildTools() {
    const group = node("div", "player-tools");
    const volume = node("div", "volume");
    controls.mute = button("mute", "volume", "Выключить звук");
    controls.volume = range("volume");
    volume.append(controls.mute, controls.volume.level);
    controls.queue = button("queue", "queue", "Показать очередь");
    controls.queue.classList.add("queue-toggle");
    controls.queue.setAttribute("aria-controls", "queue");
    group.append(volume, controls.queue);
    if (mode === 1) {
      const shortcuts = node("div", "mode-tools");
      shortcuts.append(button("expand", "expand", "Развернуть волну"),
        button("fullscreen", "fullscreen", "На весь экран"));
      group.append(shortcuts);
    } else if (mode === 2) {
      slots["mode-tools"].append(button("collapse", "collapse", "Свернуть в полосу"),
        button("fullscreen", "fullscreen", "На весь экран"));
    } else {
      const back = button("collapse", "exitFull", "Свернуть обложку");
      back.classList.add("back-control");
      back.append(node("span", "", text("Свернуть")));
      slots["mode-tools"].append(back);
    }
    slots.tools.append(group);
  }

  function buildQueue() {
    const header = node("header", "queue-head");
    const actions = node("div", "queue-actions");
    controls.pagePrev = button("page-prev", "pagePrev", "Предыдущая часть очереди");
    controls.pageNext = button("page-next", "pageNext", "Следующая часть очереди");
    controls.pageLabel = node("span", "queue-page");
    controls.edit = button("queue-edit", "sort", "Редактировать следующие треки");
    controls.reset = button("reset-order", "reset", "Восстановить порядок");
    actions.append(controls.pagePrev, controls.pageLabel, controls.pageNext, controls.edit, controls.reset,
      button("queue-close", "close", "Скрыть очередь"));
    header.append(node("h2", "", text("Очередь")), actions);
    controls.queueList = node("ol", "queue-list");
    controls.queueList.setAttribute("aria-label", text("Порядок треков"));
    controls.queueEmpty = node("p", "queue-empty");
    controls.queueEmpty.hidden = true;
    slots.queue.append(header, controls.queueList, controls.queueEmpty);
    controls.queueRows = [];
  }

  function measureDeck() {
    const bar = view.querySelector(".deck-bar");
    const height = bar?.getBoundingClientRect().height;
    if (mode === 1 && height > 0) measuredDeck = height;
    updateReserve();
  }

  function updateReserve() {
    if (!state.visible || !host.isConnected) return;
    const height = measuredDeck || parseFloat(getComputedStyle(host).getPropertyValue("--deck-height")) || 88;
    const viewport = document.scrollingElement;
    const bottom = app?.getBoundingClientRect().bottom;
    const occupied = host.getBoundingClientRect().height;
    const free = viewport && bottom > 0
      ? Math.max(0, Math.max(viewport.clientHeight, viewport.scrollHeight - occupied) - (bottom + window.scrollY))
      : 0;
    const needed = Math.ceil(Math.max(0, height - free)) + "px";
    if (space.style.getPropertyValue("--bottom-reserve") !== needed) space.style.setProperty("--bottom-reserve", needed);
  }

  function keepReserveLast() {
    const body = document.body;
    if (body !== mountedBody || host.parentNode !== body) {
      releasePageScroll();
      return;
    }
    if (body.lastElementChild !== host) {
      if (typeof body.moveBefore === "function") body.moveBefore(host, null);
      else body.append(host);
    }
    const area = document.getElementById("app");
    if (area !== app) {
      app = area;
      flow?.disconnect();
      if (app) flow?.observe(app);
    }
    updateReserve();
  }

  function lockPageScroll() {
    if (pageLock || host.hidden || document.hidden || document.body !== mountedBody ||
        host.parentNode !== mountedBody) return;
    const scroll = document.scrollingElement;
    if (!scroll) return;
    const top = scroll.scrollTop;
    const left = scroll.scrollLeft;
    const url = window.location.href;
    const entry = window.navigation?.currentEntry?.key;
    const marker = "#volna-player[data-volna-scroll-lock]:not([hidden])";
    const rule = "html:has(> body > " + marker + "), html > body:has(> " + marker + ") {" +
      "overflow: hidden !important; overscroll-behavior: none !important; " +
      "scrollbar-width: none !important; scrollbar-gutter: auto !important; }";
    let remove;
    if ("adoptedStyleSheets" in document && typeof CSSStyleSheet === "function" &&
        typeof CSSStyleSheet.prototype.replaceSync === "function") {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(rule);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      remove = () => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet); };
    } else {
      const style = document.createElement("style");
      style.textContent = rule;
      (document.head || document.documentElement).append(style);
      remove = () => style.remove();
    }
    pageLock = { scroll, top, left, url, entry, remove };
    host.setAttribute("data-volna-scroll-lock", "");
  }

  function releasePageScroll() {
    const current = pageLock;
    if (!current) return;
    pageLock = null;
    host.removeAttribute("data-volna-scroll-lock");
    current.remove();
    if (document.body === mountedBody && document.scrollingElement === current.scroll &&
        window.location.href === current.url && window.navigation?.currentEntry?.key === current.entry &&
        (current.scroll.scrollTop !== current.top || current.scroll.scrollLeft !== current.left)) {
      current.scroll.scrollTo({ top: current.top, left: current.left, behavior: "instant" });
    }
  }

  function syncVisibility() {
    const wasHidden = host.hidden;
    const hidden = !state.visible || document.hidden || document.body !== mountedBody;
    if (hidden) releasePageScroll();
    host.hidden = hidden;
    if (hidden || mode !== 3) return;
    lockPageScroll();
    const active = document.activeElement;
    if (wasHidden && !root.activeElement &&
        (!active || active === document.body || active === document.documentElement || active === host)) {
      view.querySelector('[data-action="collapse"]')?.focus({ preventScroll: true });
    }
  }

  function mount(next) {
    closeGuestQueueMenu();
    cancelFrame();
    gesture = null;
    dragRow = null;
    likeIntent = null;
    observer?.disconnect();
    mode = next;
    host.dataset.mode = mode;
    view.dataset.view = mode;
    view.classList.remove("enter");
    view.replaceChildren(root.getElementById("scene-" + mode).content.cloneNode(true));
    for (const element of view.querySelectorAll("[aria-label], [title]")) {
      for (const key of ["aria-label", "title"]) {
        if (element.hasAttribute(key)) element.setAttribute(key, text(element.getAttribute(key)));
      }
    }
    view.classList.add("enter");
    slots = Object.fromEntries([...view.querySelectorAll("[data-slot]")].map(el => [el.dataset.slot, el]));
    controls = {};
    buildTrack();
    buildTransport();
    buildTools();
    buildQueue();
    showQueue();
    paintTrack();
    paintControls();
    refreshProgress();
    if (mode === 1) observer?.observe(view.querySelector(".deck-bar"));
    measureDeck();
  }

  function showMode(next) {
    if (mode === next) return;
    if (next === 3) exitFullTo = mode;
    releasePageScroll();
    mount(next);
    const action = controls.play.disabled
      ? view.querySelector(mode === 1 ? 'button[data-action="expand"]' : '[data-action="collapse"]')
      : controls.play;
    action.focus({ preventScroll: true });
    if (next === 3) lockPageScroll();
  }

  function collapse() {
    showMode(mode === 3 ? exitFullTo : 1);
  }

  function playbackLabel() {
    if (state.starting) return text("Отменить запуск");
    return text(state.playing ? "Пауза" : "Воспроизвести");
  }

  function paintTrack() {
    const track = tracks.get(state.id);
    const title = track?.title || text("Выбери трек");
    const artist = track?.artist || "";
    const cover = coverUrl(track?.cover);
    const publicPath = trackPath(track);
    if (mode === 1) markTrack(controls.deckOpen, publicPath, true);
    else {
      markTrack(controls.title, publicPath, true);
      markTrack(controls.artist, publicPath);
      markTrack(slots.art, publicPath, true);
    }
    setText(controls.title, title);
    setText(controls.artist, artist);
    setAttribute(controls.title, "title", title);
    controls.artist.hidden = !artist;
    if (controls.deckOpen) setAttribute(controls.deckOpen, "aria-label", text("Развернуть волну") + ": " + title);
    swapArt(controls.deckArt, cover);
    swapArt(slots.art, cover);
    swapArt(slots.light, cover, true);
    if (mode !== 2 || controls.wavePeaks === track?.peaks) return;
    const peaks = track?.peaks;
    controls.wavePeaks = peaks;
    const count = Array.isArray(peaks) ? Math.min(256, peaks.length) : 0;
    controls.seek.level.dataset.wave = String(count > 0);
    if (!count) return;
    const columns = [];
    for (let index = 0; index < count; index++) {
      const x = ((index + .5) * 1024 / count).toFixed(2);
      const amp = 1.25 + 77 * number(peaks[index], 1);
      columns.push("M" + x + " " + (82 - amp).toFixed(2) + "V" + (82 + amp).toFixed(2));
    }
    const path = columns.join(" ");
    for (const curve of controls.seek.level.querySelectorAll(".wave-base, .wave-done")) curve.setAttribute("d", path);
  }

  function paintControls() {
    const { can } = state;
    const active = state.playing || state.starting;
    setupButton(controls.play, active ? "pause" : "play", playbackLabel());
    controls.play.disabled = !can.toggle;
    controls.prev.disabled = !can.prev;
    controls.next.disabled = !can.next;
    controls.seek.input.disabled = !can.seek || state.duration <= 0;
    controls.volume.input.disabled = !can.volume;
    controls.mute.disabled = !can.mute;
    controls.like.disabled = !can.like || state.id === 0;
    controls.like.dataset.id = state.id;
    const liked = state.liked.includes(state.id);
    setupButton(controls.like, liked ? "filledHeart" : "heart", liked ? "Убрать лайк" : "Поставить лайк");
    setAttribute(controls.like, "aria-pressed", liked);
    controls.shuffle.disabled = !can.shuffle;
    setAttribute(controls.shuffle, "aria-pressed", state.shuffle);
    const orderLabel = {
      order: "По порядку. Включить перемешивание",
      shuffle: "Перемешивание. Включить умное перемешивание",
      smart: "Умное перемешивание. Играть по порядку",
    }[state.libraryMode];
    setupButton(controls.shuffle, state.libraryMode === "smart" ? "smartShuffle" : "shuffle",
      orderLabel || (state.shuffle ? "Выключить перемешивание" : "Перемешать очередь"));
    controls.repeat.disabled = !can.repeat;
    controls.repeat.dataset.on = String(state.repeat !== "off");
    const labels = { off: "Повтор выключен", all: "Повтор очереди", one: "Повтор трека" };
    setupButton(controls.repeat, state.repeat === "one" ? "one" : "repeat", labels[state.repeat]);
    controls.volume.input.value = String(number(state.volume, 1));
    controls.volume.level.style.setProperty("--progress", number(state.volume, 1) * 100 + "%");
    setAttribute(controls.volume.input, "aria-valuetext", Math.round(number(state.volume, 1) * 100) + "%");
    setAttribute(controls.mute, "aria-pressed", state.muted);
    setupButton(controls.mute, state.muted || state.volume === 0 ? "muted" : "volume",
      state.muted ? "Включить звук" : "Выключить звук");
    setText(error, text(state.error || ""));
    error.hidden = !state.error;
  }

  function showQueue() {
    const open = state.can.queue && queueOpen[mode];
    if (!open) closeGuestQueueMenu();
    slots.queue.hidden = !open;
    if (mode === 3) view.firstElementChild.classList.toggle("queue-hidden", !open);
    controls.queue.disabled = !state.can.queue;
    setAttribute(controls.queue, "aria-expanded", open);
    controls.queue.dataset.on = String(open);
    setupButton(controls.queue, "queue", !state.can.queue ? "Очередь пока недоступна" :
      open ? "Скрыть очередь" : "Показать очередь");
    if (open) paintQueue();
  }

  function paintQueue() {
    if (slots.queue.hidden) return;
    const current = positions.get(state.id);
    if (sorting && (!state.can.edit || current === undefined)) {
      sorting = false;
      queuePage = null;
    }
    const first = sorting ? current + 1 : 0;
    const length = Math.max(0, state.order.length - first);
    const lastPage = Math.max(0, Math.ceil(length / pageSize) - 1);
    const requested = queuePage ?? Math.floor(Math.max(0, (current ?? 0) - first) / pageSize);
    const page = number(requested, lastPage);
    controls.queuePage = page;
    controls.pagePrev.disabled = page === 0;
    controls.pageNext.disabled = page >= lastPage;
    for (const control of [controls.pagePrev, controls.pageNext, controls.pageLabel]) control.hidden = lastPage === 0;
    setText(controls.pageLabel, page + 1 + " / " + (lastPage + 1));
    controls.edit.disabled = !state.can.edit || current === undefined || state.order.length - current <= 2;
    controls.reset.disabled = !state.can.reset;
    setAttribute(controls.edit, "aria-pressed", sorting);
    setupButton(controls.edit, "sort", sorting ? "Закончить перестановку" : "Редактировать следующие треки");
    controls.queueList.classList.toggle("sorting", sorting);

    const start = first + pageSize * page;
    const rows = state.order.slice(start, start + pageSize).flatMap((id, offset) => {
      const track = tracks.get(id);
      if (!track) return [];
      const index = start + offset;
      const disabled = track.disabled === true;
      const title = disabled && track.title === "Недоступный трек" ? text(track.title) : track.title;
      return [{ id, path: trackPath(track), title, artist: track.artist, cover: coverUrl(track.cover), duration: track.duration,
        sorting, disabled, earlier: sorting && !disabled && index > first && canMoveTo(index - 1),
        later: sorting && !disabled && index < state.order.length - 1 && canMoveTo(index + 1) }];
    });
    const old = controls.queueRows;
    const unchanged = old.length === rows.length && rows.every((row, i) => {
      const before = old[i];
      return row.id === before.id && row.path === before.path && row.title === before.title && row.artist === before.artist &&
        row.cover === before.cover && row.duration === before.duration && row.sorting === before.sorting &&
        row.disabled === before.disabled &&
        row.earlier === before.earlier && row.later === before.later;
    });
    controls.queueEmpty.hidden = rows.length > 0;
    setText(controls.queueEmpty, text(sorting ? "Нет следующих треков" : "Очередь пока пуста"));
    if (!unchanged) {
      closeGuestQueueMenu();
      const list = controls.queueList;
      const focus = list.contains(root.activeElement) ? root.activeElement : null;
      const focusedRow = focus?.closest(".queue-row")?.dataset.id;
      const offset = list.scrollLeft;
      controls.queueRows = rows;
      list.replaceChildren(...rows.map(queueRow));
      list.scrollLeft = offset;
      if (focus) {
        const replacement = focus.dataset.action
          ? [...list.querySelectorAll("button[data-action]")].find(item =>
            item.dataset.id === focus.dataset.id && item.dataset.action === focus.dataset.action && !item.disabled)
          : [...list.children].find(item => item.dataset.id === focusedRow)?.querySelector('.row-title[tabindex="0"]');
        (replacement || (controls.edit.disabled ? controls.queue : controls.edit)).focus({ preventScroll: true });
      }
    }
    for (const item of controls.queueList.children) {
      const id = Number(item.dataset.id);
      const isCurrent = id === state.id;
      item.classList.toggle("current", isCurrent);
      const select = item.querySelector('[data-action="select"]');
      if (!select) continue;
      select.disabled = tracks.get(id).disabled === true || isCurrent && !state.can.toggle;
      if (isCurrent) setAttribute(select, "aria-current", "true");
      else select.removeAttribute("aria-current");
      setAttribute(select, "aria-label", (isCurrent ? playbackLabel() : text("Воспроизвести")) + ": " + select.title);
      const overlay = select.querySelector(".row-play");
      const glyph = isCurrent && (state.playing || state.starting) ? "pause" : "play";
      if (overlay.dataset.glyph !== glyph) {
        overlay.dataset.glyph = glyph;
        overlay.innerHTML = svg(glyph);
      }
    }
  }

  function queueRow(record) {
    const row = node("li", "queue-row");
    row.dataset.id = record.id;
    markTrack(row, record.path);
    row.draggable = record.sorting && !record.disabled;
    row.classList.toggle("unavailable", record.disabled);
    const title = node(record.sorting ? "div" : "button", "row-title");
    title.title = record.title;
    markTrack(title, record.path, true);
    if (!record.sorting) {
      title.type = "button";
      title.dataset.action = "select";
      title.dataset.id = record.id;
    }
    const art = node("span", "row-art");
    if (record.cover) art.append(image(record.cover, true));
    if (!record.sorting) art.append(node("span", "row-play"));
    const labels = node("span", "track-copy");
    labels.append(node("span", "track-name", record.title), node("span", "track-subtitle", record.artist));
    title.append(art, labels);
    row.append(title);
    if (record.sorting) {
      const moves = node("div", "move-controls");
      const earlier = button("move-earlier", "earlier", "Передвинуть раньше");
      const later = button("move-later", "later", "Передвинуть позже");
      earlier.disabled = !record.earlier;
      later.disabled = !record.later;
      earlier.dataset.id = later.dataset.id = record.id;
      moves.append(earlier, later);
      row.append(moves);
    } else {
      row.append(node("time", "queue-duration", record.duration > 0 ? clock(record.duration) : ""));
    }
    return row;
  }

  function toggleQueue(open = !queueOpen[mode], restoreFocus = false) {
    queueOpen[mode] = open;
    if (!open) {
      sorting = false;
      queuePage = null;
      endDrag();
    }
    showQueue();
    if (restoreFocus && !controls.queue.disabled) controls.queue.focus({ preventScroll: true });
  }

  function move(id, index) {
    const current = deck.getState();
    if (!sorting || !current.visible || !current.can.edit || current.order !== state.order ||
        !sameTrack(identity(state), identity(current))) return;
    const pivot = positions.get(current.id);
    const from = positions.get(id);
    if (pivot !== undefined && from > pivot && index > pivot && tracks.get(id)?.disabled !== true && canMoveTo(index)) {
      deck.move(id, index);
    }
  }

  function canMoveTo(index) {
    const track = tracks.get(state.order[index]);
    return !!track && track.disabled !== true;
  }

  function duration() {
    return state.id === 0 ? 0 : number(state.duration, Number.MAX_SAFE_INTEGER);
  }

  function canAnimate(now) {
    return state.visible && !document.hidden && state.playing && !state.starting &&
      !(gesture && !gesture.cancelled) && state.time < duration() && now - sampleAt < maxInterpolation;
  }

  function paintTime(now) {
    const total = duration();
    const advance = state.visible && !document.hidden && state.playing && !state.starting
      ? number(now - sampleAt, maxInterpolation) / 1000 : 0;
    const sample = number(state.time, total);
    const preview = gesture && !gesture.cancelled ? gesture.value : null;
    const time = number(preview ?? sample + advance, total);
    const { seek } = controls;
    const fraction = total > 0 ? time / total : 0;
    const painted = (fraction * 100).toFixed(4) + "%";
    if (seek.painted !== painted) {
      seek.painted = painted;
      seek.level.style.setProperty("--progress", painted);
      if (seek.mask) seek.mask.setAttribute("width", (fraction * 1024).toFixed(2));
    }
    setText(controls.elapsed, total ? clock(time) : "-:--");
    setText(controls.total, total ? clock(total) : "-:--");
    if (seek.input.max !== String(total)) seek.input.max = String(total);
    if (!gesture || gesture.cancelled) {
      const snapped = Math.round(time);
      if (seek.input.valueAsNumber !== snapped) seek.input.value = String(snapped);
    }
    if (total) setAttribute(seek.input, "aria-valuetext", clock(time) + text(" из ") + clock(total));
    else seek.input.removeAttribute("aria-valuetext");
  }

  function cancelFrame() {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = null;
  }

  function refreshProgress(now = performance.now()) {
    paintTime(now);
    if (!canAnimate(now)) {
      cancelFrame();
    } else if (frame === null) {
      frame = requestAnimationFrame(timestamp => {
        frame = null;
        refreshProgress(timestamp);
      });
    }
  }

  function applyState(next) {
    if (destroyed) return;
    const previous = state;
    const previousIdentity = identity(previous);
    const metadataChanged = next.tracks !== previous.tracks;
    const orderChanged = next.order !== previous.order;
    if (metadataChanged) tracks = mapTracks(next.tracks);
    if (orderChanged) positions = mapPositions(next.order);
    const changed = !sameTrack(previousIdentity, identity(next));
    const playingChanged = next.playing !== previous.playing || next.starting !== previous.starting;
    const visibilityChanged = next.visible !== previous.visible;
    if (guestQueueMenu && (changed || orderChanged || metadataChanged || visibilityChanged || next.can.edit !== previous.can.edit)) closeGuestQueueMenu();
    if (changed || playingChanged || visibilityChanged || next.time !== previous.time) sampleAt = performance.now();
    state = next;
    if (visibilityChanged) syncVisibility();
    if ((changed || !state.can.seek || !state.visible) && gesture) gesture.cancelled = true;
    if ((changed || orderChanged || !state.can.edit || !state.visible) && dragRow) endDrag();
    if (changed && queuePage === null) controls.queueList.scrollLeft = 0;
    if (metadataChanged || changed) paintTrack();
    const capabilityChanged = Object.keys(state.can).some(key => state.can[key] !== previous.can[key]);
    if (changed || playingChanged || capabilityChanged || state.duration !== previous.duration ||
        state.volume !== previous.volume || state.muted !== previous.muted || state.shuffle !== previous.shuffle ||
        state.libraryMode !== previous.libraryMode || state.repeat !== previous.repeat || state.error !== previous.error ||
        state.liked.includes(state.id) !== previous.liked.includes(previous.id)) paintControls();
    if (capabilityChanged || visibilityChanged) showQueue();
    else if (metadataChanged || orderChanged || changed || playingChanged) paintQueue();
    if (visibilityChanged && state.visible) measureDeck();
    refreshProgress();
  }

  function seek(value, expected) {
    const current = deck.getState();
    if (Number.isFinite(value) && current.visible && current.can.seek && sameTrack(expected, identity(current))) {
      deck.seek(value, expected.id, expected.revision);
    }
  }

  function finishGesture(commit) {
    const previous = gesture;
    gesture = null;
    if (commit && !previous?.cancelled) seek(previous?.value, previous?.expected);
    refreshProgress();
  }

  on(scene, "click", event => {
    const command = event.target.closest("button[data-action]");
    if (!command || command.disabled) return;
    event.stopPropagation();
    const current = deck.getState();
    if (!current.visible) return;
    const action = command.dataset.action;
    const id = Number(command.dataset.id);
    switch (action) {
      case "toggle": if (current.can.toggle) deck.toggle(); break;
      case "prev": if (current.can.prev) deck.prev(); break;
      case "next": if (current.can.next) deck.next(); break;
      case "mute": if (current.can.mute) deck.toggleMute(); break;
      case "shuffle": if (current.can.shuffle) deck.toggleShuffle(); break;
      case "repeat": if (current.can.repeat) deck.cycleRepeat(); break;
      case "like":
        const pressed = likeIntent;
        likeIntent = null;
        if (event.isTrusted && current.can.like && id !== 0 && id === current.id &&
            (pressed?.button === command ? sameTrack(pressed.expected, identity(current)) : event.detail === 0) &&
            sameTrack(identity(state), identity(current))) deck.like(id, current.trackRevision);
        break;
      case "select":
        if (!current.can.queue || sorting || !current.order.includes(id) || tracks.get(id)?.disabled === true) break;
        if (id !== current.id) deck.select(id);
        else if (current.can.toggle) deck.toggle();
        break;
      case "expand": showMode(2); break;
      case "fullscreen": showMode(3); break;
      case "collapse": collapse(); break;
      case "queue": if (current.can.queue) toggleQueue(); break;
      case "queue-close": toggleQueue(false, true); break;
      case "queue-edit":
        if (current.can.edit && sameTrack(identity(state), identity(current))) {
          sorting = !sorting;
          queuePage = null;
          paintQueue();
        }
        break;
      case "reset-order": if (current.can.reset) deck.resetOrder(); break;
      case "move-earlier": move(id, positions.get(id) - 1); break;
      case "move-later": move(id, positions.get(id) + 1); break;
      case "page-prev":
      case "page-next":
        queuePage = controls.queuePage + (action === "page-prev" ? -1 : 1);
        controls.queueList.scrollLeft = 0;
        paintQueue();
        if (command.disabled) {
          const other = action === "page-prev" ? controls.pageNext : controls.pagePrev;
          if (!other.disabled) other.focus({ preventScroll: true });
        }
        break;
    }
  });

  on(scene, "pointerdown", event => {
    const like = event.target.closest('button[data-action="like"]');
    likeIntent = like && event.isPrimary && event.button === 0 ? { button: like, expected: identity(state) } : null;
    if (event.target !== controls.seek.input || !event.isPrimary || event.button !== 0 || !state.can.seek) return;
    gesture = { pointerId: event.pointerId, expected: identity(state), value: null, cancelled: false };
    cancelFrame();
  });

  on(scene, "input", event => {
    if (event.target === controls.volume.input) {
      event.stopPropagation();
      const current = deck.getState();
      if (current.visible && current.can.volume) deck.setVolume(controls.volume.input.valueAsNumber);
    } else if (event.target === controls.seek.input) {
      event.stopPropagation();
      if (gesture) {
        if (!gesture.cancelled) gesture.value = controls.seek.input.valueAsNumber;
        refreshProgress();
      } else {
        seek(controls.seek.input.valueAsNumber, identity(state));
      }
    }
  });

  on(scene, "change", event => {
    if (event.target === controls.seek.input || event.target === controls.volume.input) event.stopPropagation();
  });

  for (const type of ["pointerup", "pointercancel"]) {
    on(window, type, event => {
      if (gesture?.pointerId === event.pointerId) finishGesture(type === "pointerup");
    }, { passive: true });
  }
  on(window, "blur", () => { if (gesture) finishGesture(false); });
  on(window, "resize", () => {
    measuredDeck = 0;
    measureDeck();
  }, { passive: true });
  on(document, "visibilitychange", () => {
    if (document.hidden && gesture) gesture.cancelled = true;
    if (!document.hidden) sampleAt = performance.now() - maxInterpolation;
    syncVisibility();
    refreshProgress();
  });

  on(scene, "pointermove", event => {
    if (event.pointerType === "touch") return;
    const part = event.target === controls.seek.input ? controls.seek :
      event.target === controls.volume.input ? controls.volume : null;
    if (!part || part.input.disabled) return;
    const rect = part.level.getBoundingClientRect();
    if (!rect.width) return;
    const fraction = number((event.clientX - rect.x) / rect.width, 1);
    const text = part === controls.seek ? clock(fraction * duration()) : Math.round(fraction * 100) + "%";
    part.level.style.setProperty("--preview", fraction * 100 + "%");
    setText(part.hint, text);
    part.hint.hidden = false;
  });

  on(scene, "pointerout", event => {
    for (const part of [controls.seek, controls.volume]) {
      if (event.target === part.input && !part.level.contains(event.relatedTarget)) part.hint.hidden = true;
    }
  });

  on(scene, "wheel", event => {
    if (mode !== 2 || !slots.queue.contains(event.target) || event.ctrlKey || event.altKey) return;
    const list = controls.queueList;
    if (list.scrollWidth <= list.clientWidth) return;
    const amount = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!amount) return;
    event.preventDefault();
    event.stopPropagation();
    const unit = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? list.clientWidth : 1;
    list.scrollLeft += amount * unit;
  }, { passive: false });

  function endDrag() {
    dragRow = null;
    for (const row of view.querySelectorAll(".dragging, .drop-target")) row.classList.remove("dragging", "drop-target");
  }

  on(scene, "dragstart", event => {
    const row = event.target.closest(".queue-row");
    if (!sorting || !state.can.edit || !row?.draggable || !event.dataTransfer) return;
    dragRow = row;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", "Волна");
    row.classList.add("dragging");
  });

  on(scene, "dragover", event => {
    const row = event.target.closest(".queue-row");
    if (!dragRow || !row?.draggable || !event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const previous = view.querySelector(".drop-target");
    if (previous !== row) previous?.classList.remove("drop-target");
    row.classList.toggle("drop-target", row !== dragRow);
  });

  on(scene, "dragend", endDrag);
  on(scene, "drop", event => {
    const row = event.target.closest(".queue-row");
    if (!dragRow || !row) return;
    event.preventDefault();
    event.stopPropagation();
    const id = Number(dragRow.dataset.id);
    const index = positions.get(Number(row.dataset.id));
    endDrag();
    if (index !== undefined) move(id, index);
  });

  function closeGuestQueueMenu(restore = false) {
    const previous = guestQueueMenu;
    guestQueueMenu = null;
    previous?.menu.remove();
    if (restore && previous?.focus?.isConnected) previous.focus.focus({ preventScroll: true });
  }

  // Сохраняем показанную позицию, независимо от совпадающих адресов треков.
  let queueMenu;
  on(scene, "contextmenu", event => {
    const row = event.target.closest('.queue-row[data-volna-track-path]');
    queueMenu = row ? { row, order: state.order, current: identity(state) } : null;
  });
  on(scene, "volna-player-queue-move", event => {
    const row = event.target.closest('.queue-row[data-volna-track-path]');
    const source = queueMenu;
    queueMenu = null;
    if (!row || row !== source?.row || !event.detail) return;
    const id = Number(row.dataset.id);
    const valid = () => {
      const current = deck.getState();
      return row.isConnected && current.visible && current.order === source.order && sameTrack(source.current, identity(current)) &&
        tracks.get(id)?.path === row.dataset.volnaTrackPath && deck.matchesQueue(id);
    };
    if (!valid()) return;
    const current = deck.getState();
    const pivot = current.order.indexOf(current.id);
    const from = current.order.indexOf(id);
    if (pivot < 0 || from < 0) return;
    const to = event.detail.action === "queue-next" ? pivot + 1 : event.detail.action === "queue-last" ? current.order.length - 1 : -1;
    if (to < 0) return;
    if (from <= pivot) {
      event.detail.add = valid;
      event.preventDefault();
    } else if (from === to || current.can.edit && deck.move(id, to)) event.preventDefault();
  });

  // Слушатель документа у Волны получает событие первым. Без неё доступны только локальные перестановки.
  on(window, "contextmenu", event => {
    closeGuestQueueMenu();
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || host.hidden || document.hidden) return;
    const path = event.composedPath();
    const boundary = path.indexOf(root);
    if (boundary < 1) return;
    const elements = path.slice(0, boundary).filter(node => node instanceof Element);
    if (elements.some(node => node.matches('input, textarea, select, [contenteditable], [data-action]:not(.row-title)'))) return;
    const row = elements.find(node => node.matches('.queue-row[data-volna-track-path]'));
    const current = deck.getState();
    if (!row || row !== queueMenu?.row || !slots.queue.contains(row) || slots.queue.hidden || !current.visible ||
        current.order !== queueMenu.order || !sameTrack(queueMenu.current, identity(current))) return;
    const id = Number(row.dataset.id);
    const pivot = current.order.indexOf(current.id);
    const from = current.order.indexOf(id);
    if (pivot < 0 || from <= pivot || !deck.matchesQueue(id)) return;
    const actions = [
      ["queue-next", "Слушать следующим", pivot + 1],
      ["queue-last", "В конец очереди", current.order.length - 1],
    ];
    if (!current.can.edit && !actions.some(([, , position]) => from === position)) return;

    event.preventDefault();
    const menu = node("div", "queue-context");
    menu.tabIndex = -1;
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", text("Очередь"));
    const items = actions.map(([action, label, position]) => {
      const item = node("button", "queue-context-item", text(label));
      item.type = "button";
      item.setAttribute("role", "menuitem");
      item.disabled = !current.can.edit && from !== position;
      item.addEventListener("click", () => {
        closeGuestQueueMenu(true);
        row.dispatchEvent(new CustomEvent("volna-player-queue-move", { bubbles: true, cancelable: true, detail: { action } }));
      });
      return item;
    });
    menu.append(...items);
    scene.append(menu);
    const focus = row.querySelector(".row-title");
    guestQueueMenu = { menu, focus };
    const keyboard = !event.clientX && !event.clientY;
    const box = keyboard ? row.getBoundingClientRect() : null;
    const x = box ? box.left : event.clientX;
    const y = box ? box.bottom : event.clientY;
    const above = y + menu.offsetHeight > window.innerHeight - 8;
    menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(above ? y - menu.offsetHeight : y, window.innerHeight - menu.offsetHeight - 8)) + "px";
    (keyboard ? items.find(item => !item.disabled) : menu).focus({ preventScroll: true });
    menu.addEventListener("keydown", key => {
      const enabled = items.filter(item => !item.disabled);
      if (key.key === "Escape" || key.key === "Tab") {
        key.preventDefault();
        key.stopPropagation();
        closeGuestQueueMenu(true);
      } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(key.key)) {
        key.preventDefault();
        key.stopPropagation();
        const at = enabled.indexOf(root.activeElement);
        const index = key.key === "Home" ? 0 : key.key === "End" ? enabled.length - 1 : at < 0
          ? (key.key === "ArrowDown" ? 0 : enabled.length - 1)
          : (at + (key.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length;
        enabled[index]?.focus({ preventScroll: true });
      }
    });
  });
  on(window, "pointerdown", event => {
    if (guestQueueMenu && !event.composedPath().includes(guestQueueMenu.menu)) closeGuestQueueMenu();
  }, { capture: true });
  on(root, "scroll", event => {
    if (guestQueueMenu && !guestQueueMenu.menu.contains(event.target)) closeGuestQueueMenu();
  }, { capture: true });
  on(document, "scroll", () => closeGuestQueueMenu(), { capture: true });
  on(document, "visibilitychange", () => { if (document.hidden) closeGuestQueueMenu(); });
  on(window, "blur", () => closeGuestQueueMenu());
  on(window, "resize", () => closeGuestQueueMenu());

  on(scene, "keydown", event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const like = event.target.closest('button[data-action="like"]');
    if (like && !event.repeat && [" ", "Enter"].includes(event.key)) likeIntent = { button: like, expected: identity(state) };
    if (event.key === "Escape" && (mode > 1 || !slots.queue.hidden)) {
      event.preventDefault();
      event.stopPropagation();
      if (mode > 1) collapse();
      else toggleQueue(false, true);
    } else if (event.target.matches("button") && [" ", "Enter"].includes(event.key) ||
      event.target.matches("input") && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      // Нативный клик и ползунки продолжают работать, клавиша не уходит на страницу.
      event.stopPropagation();
    }
  });

  if (narrow) on(narrow, "change", event => {
    if (event.matches) wideCoverQueue = queueOpen[3];
    queueOpen[3] = !event.matches && wideCoverQueue;
    if (mode === 3) showQueue();
  });

  mountedBody.append(host);
  keepReserveLast();
  placement.observe(mountedBody, { childList: true });
  placement.observe(document.documentElement, { childList: true });
  syncVisibility();
  mount(1);
  const unsubscribe = deck.subscribe(applyState);
  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      closeGuestQueueMenu();
      releasePageScroll();
      cancelFrame();
      observer?.disconnect();
      flow?.disconnect();
      placement.disconnect();
      controller.abort();
      unsubscribe();
      for (const face of fontFaces) document.fonts.delete(face);
      host.remove();
    },
  };
}
