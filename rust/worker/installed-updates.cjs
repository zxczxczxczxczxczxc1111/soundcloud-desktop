'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { join } = require('node:path');

const { applicationChoice } = require('./release.cjs');

function readChoice(file) {
    try {
        const info = fs.lstatSync(file);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 4096) return false;
        return JSON.parse(fs.readFileSync(file, 'utf8'))?.enabled === true;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        return false;
    }
}

function writeChoice(file, enabled) {
    const pending = file + '.' + randomUUID() + '.tmp';
    const fd = fs.openSync(pending, 'wx');
    try {
        try {
            fs.writeFileSync(fd, JSON.stringify({ enabled }));
            fs.fsyncSync(fd);
        } finally { fs.closeSync(fd); }
        fs.renameSync(pending, file);
    } catch (error) {
        try { fs.unlinkSync(pending); }
        catch (cleanup) { if (cleanup.code !== 'ENOENT') console.warn('update-settings-temp'); }
        throw error;
    }
}

// Доставку запускает только установленная версия. Окно и решение о выходе принадлежат хосту.
function startInstalledUpdates({ directory, channel, fetchRelease, delivery, interval }) {
    const file = join(directory, 'release-check.json');
    const local = { directory, channel };
    // Установленная программа общая для всех профилей, в том числе для нового аккаунта.
    const shared = applicationChoice(directory);
    const previous = readChoice(file);
    const globalChoice = shared && readChoice(shared);
    let enabled = globalChoice ?? previous ?? true;
    try {
        if (shared && globalChoice === null) writeChoice(shared,enabled);
        if (previous !== enabled) writeChoice(file,enabled);
    } catch { enabled = false; }
    let phase = enabled ? 'idle' : 'disabled';
    let progress = null;
    let availableVersion = '';
    let autoRestart = false;
    let closed = false;
    let job;
    let timer;
    let generation = 0;
    let recheck = false;

    function state(lang) {
        const text = (ru, en) => lang === 'en' ? en : ru;
        const version = availableVersion;
        const messages = {
            idle: text('Автообновление включено', 'Automatic updates are on'),
            checking: text('Проверяем обновления…', 'Checking for updates…'),
            downloading: text('Загружаем обновление…', 'Downloading update…'),
            available: text('Доступна версия ' + version + '. Для загрузки включи автообновление.',
                'Version ' + version + ' is available. Enable automatic updates to download it.'),
            ready: autoRestart
                ? text('Версия ' + version + ' готова к установке', 'Version ' + version + ' is ready to install')
                : text('Версия ' + version + ' не установилась. Можно повторить вручную.',
                    'Version ' + version + ' did not install. You can try again manually.'),
            latest: text('Установлена последняя версия', 'You have the latest version'),
            failed: text('Не удалось получить или проверить обновление. Попробуй позже.',
                'Could not download or verify the update. Try again later.'),
            disabled: text('Автообновление выключено', 'Automatic updates are off'),
        };
        return { mode:'installer', version:channel.version, enabled, phase, progress, availableVersion,
            autoRestart:enabled && phase === 'ready' && autoRestart,
            canInstall:enabled && phase === 'ready', status:messages[phase], releaseUrl:'', hint:'' };
    }

    function ready(pending) {
        if (!pending) return false;
        availableVersion = pending.version;
        autoRestart = !delivery.recentlyAttempted({...local, version:pending.version});
        progress = 100;
        phase = 'ready';
        return true;
    }

    function check(manual = false) {
        if (closed || (!enabled && !manual)) return;
        if (job) {
            if (job.controller.signal.aborted) recheck = true;
            return;
        }
        const controller = new AbortController();
        const epoch = generation;
        const current = () => !closed && epoch === generation;
        const checkOnly = !enabled;
        phase = 'checking';
        progress = null;
        availableVersion = '';
        const task = Promise.resolve().then(async () => {
            if (!current()) return;
            if (!checkOnly && ready(delivery.pendingUpdate(local))) return;
            const result = await delivery.downloadUpdate({ ...local, fetchRelease, signal:controller.signal, checkOnly,
                onProgress(value) {
                    if (current() && !checkOnly && Number.isFinite(value)) {
                        phase = 'downloading';
                        progress = Math.max(0, Math.min(100, Math.round(value)));
                    }
                },
            });
            if (!current()) return;
            if (!result) { phase = 'latest'; progress = null; }
            else if (checkOnly) { phase = 'available'; availableVersion = result.version; }
            else if (!ready(delivery.pendingUpdate(local))) throw Error('update-unverified');
        }).catch(() => {
            if (current()) { phase = 'failed'; progress = null; }
        }).finally(() => {
            job = undefined;
            // Отключение могло совпасть с публикацией уже проверенного файла.
            if (epoch !== generation && !checkOnly) {
                try { delivery.clearUpdate(local); }
                catch { console.warn('update-cancel-cleanup'); }
            }
            if (recheck && !closed) {
                recheck = false;
                check(true);
            }
        });
        job = { controller, task };
    }
    function schedule() {
        clearInterval(timer);
        if (!enabled || closed) return;
        timer = setInterval(check, interval);
        timer.unref?.();
        check();
    }
    schedule();
    return {
        async run(action, lang) {
            if (closed) throw Error('updates-closed');
            if (action === 'enable' || action === 'disable') {
                const next = action === 'enable';
                if (enabled !== next) {
                    if (shared) writeChoice(shared, next);
                    writeChoice(file, next);
                    enabled = next;
                    generation++;
                    recheck = false;
                    job?.controller.abort();
                    phase = enabled ? 'idle' : 'disabled';
                    progress = null;
                    availableVersion = '';
                    if (!enabled) {
                        clearInterval(timer);
                        try { delivery.clearUpdate(local); }
                        catch { console.warn('update-cancel-cleanup'); }
                    } else schedule();
                }
            } else if (action === 'check') check(true);
            return state(lang);
        },
        async close() {
            closed = true;
            clearInterval(timer);
            job?.controller.abort();
            await job?.task;
        },
    };
}
module.exports = { startInstalledUpdates };
