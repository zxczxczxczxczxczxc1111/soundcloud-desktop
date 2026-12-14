(() => {
    'use strict';

    const origin = 'https://soundcloud.com';
    if (window !== window.top || location.origin !== origin || !window.navigation) return;
    const reserved = new Set(('account activate auth authorize callback connect embed login logout messages notifications oauth oauth2 password recover register reset settings signin sign-in signup sign-up upload verify widgets email-preferences you discover search feed stream charts stations pages terms-of-use mobile people jobs imprint pro artists creators tags recommended sets likes tracks albums reposts popular-tracks followers following comments spotlight toptracks').split(' '));
    const sensitive = /token|secret|signature|^sig$|^code$|^state$|^redirect/i;
    const playlist = /^[a-z0-9_-]{1,100}\/sets\/[a-z0-9_-]{1,255}$/;
    let intent = null;
    let pending = null;
    const watched = new WeakSet();

    function parse(value) {
        try { return new URL(value); }
        catch { return null; }
    }

    function publicPage(url) {
        if (!url || url.origin !== origin || url.username || url.password || url.hash || url.search.length > 500) return false;
        const parts = url.pathname.slice(1).split('/');
        if (!/^[a-z0-9_-]{1,100}$/.test(parts[0]) || reserved.has(parts[0])) return false;
        if (parts.length === 2 && (!/^[a-z0-9_-]{1,255}$/.test(parts[1]) || reserved.has(parts[1]))) return false;
        if (parts.length === 3 && !playlist.test(url.pathname.slice(1))) return false;
        if (parts.length > 3) return false;
        for (const [key, value] of url.searchParams) {
            if (key === 'in') {
                if (!playlist.test(value) || reserved.has(value.split('/')[0])) return false;
            } else if (!/^(?:ref|si|utm_(?:source|medium|campaign|id|term|content))$/.test(key) ||
                !/^[a-z0-9_.~+/-]{1,160}$/i.test(value)) return false;
        }
        return true;
    }

    function unsafeSource(url) {
        if (!url || url.origin !== origin) return true;
        const [, first, , key] = url.pathname.split('/');
        return /^(?:account|activate|auth|authorize|callback|connect|embed|login|logout|oauth2?|password|recover|register|reset|settings|sign-?in|sign-?up|verify|email-preferences)$/i.test(first) ||
            first.includes('%') || /^s-/i.test(key ?? '') || sensitive.test(url.hash) ||
            [...url.searchParams.keys()].some(name => sensitive.test(name));
    }

    function playing() {
        if (document.hidden || [...document.querySelectorAll('.auth-modal:not([hidden]), dialog:has(input[type="password"])[open]')]
            .some(dialog => dialog.getClientRects().length > 0)) return false;
        const bar = document.querySelector('.playControls');
        if (!bar || bar.matches('.m-ad, .m-ads, .m-advertisement, .playingAd, [data-ad-state="playing"]') ||
            bar.querySelector('.playControls__adBadge, .playControls__ad, .playbackTimeline__ad')) return false;
        const track = parse(bar.querySelector('.playbackSoundBadge__titleLink')?.href);
        if (!publicPage(track) || track.pathname.slice(1).split('/').length !== 2) return false;
        try {
            const state = window.__volnaPlayer?.diagnostics?.();
            if (state?.id) return state.playing === true && state.starting !== true;
        } catch { return false; }
        if (!bar.querySelector('.playControls__play.playing:not([aria-busy="true"])')) return false;
        const audio = [...document.querySelectorAll('audio')].filter(item => !item.paused && !item.ended);
        return audio.length === 1 && audio[0].readyState >= 3 && audio[0].currentTime > 0 && !audio[0].seeking;
    }

    function cancel() {
        if (pending) clearTimeout(pending.timer);
        pending = null;
    }

    function onClick(event) {
        if (!event.isTrusted) return;
        intent = null;
        cancel();
        if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const anchor = event.composedPath().find(node => node?.localName === 'a' && node.hasAttribute('href'));
        if (!anchor || anchor.hasAttribute('download') || !/^$|^_(?:self|top)$/i.test(anchor.target) ||
            unsafeSource(parse(anchor.ownerDocument.location?.href)) || anchor.closest('form, [contenteditable="true"]')) return;
        const to = parse(anchor.href);
        if (!publicPage(to) || to.href === location.href) return;
        const candidate = intent = { anchor, url: to.href, at: performance.now() };
        setTimeout(() => { if (intent === candidate) intent = null; }, 0);
    }

    function fallback(request) {
        if (pending !== request) return;
        cancel();
        if (location.href === request.from) location.assign(request.url);
    }

    function onNavigate(event) {
        const candidate = intent;
        intent = null;
        if (event.defaultPrevented || !event.destination) return;
        const to = parse(event.destination.url);
        if (pending && to?.href !== pending.url) cancel();
        if (event.destination.sameDocument || event.navigationType !== 'push' || !event.cancelable ||
            !event.canIntercept || event.hashChange || event.downloadRequest != null || event.formData != null) return;
        if (pending && !candidate && to?.href === pending.url) {
            // Синтетическая ссылка роутера уже начала полную загрузку этого адреса.
            const request = pending;
            setTimeout(() => { if (pending === request && !event.defaultPrevented) cancel(); }, 0);
            return;
        }
        if (!candidate || candidate.url !== to?.href || performance.now() - candidate.at > 1000 ||
            (event.sourceElement && event.sourceElement !== candidate.anchor) ||
            unsafeSource(parse(location.href)) || !playing() || typeof window.__scNavigate !== 'function') return;

        event.preventDefault();
        cancel();
        const request = pending = { url: to.href, from: location.href, timer: null };
        request.timer = setTimeout(() => fallback(request), 1500);
        queueMicrotask(() => {
            if (pending !== request || location.href !== request.from) return;
            try {
                Promise.resolve(window.__scNavigate(to.pathname + to.search)).then(done => {
                    if (done !== true) fallback(request);
                }, () => fallback(request));
            } catch { fallback(request); }
        });
    }

    function observe(frame) {
        try {
            const doc = frame.contentDocument;
            if (doc?.location?.origin === origin && !watched.has(doc)) {
                watched.add(doc);
                doc.addEventListener('click', onClick, true);
            }
        } catch { return; }
    }

    document.addEventListener('click', onClick, true);
    document.addEventListener('load', event => { if (event.target instanceof HTMLIFrameElement) observe(event.target); }, true);
    document.addEventListener('DOMContentLoaded', () => document.querySelectorAll('iframe').forEach(observe), { once: true });
    window.navigation.addEventListener('navigate', onNavigate);
    window.navigation.addEventListener('currententrychange', () => { if (pending && location.href !== pending.from) cancel(); });
    window.addEventListener('pagehide', () => { intent = null; cancel(); });
})();
