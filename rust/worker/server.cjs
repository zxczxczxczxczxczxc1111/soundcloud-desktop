'use strict';

const { lstatSync, realpathSync } = require('node:fs');
const { join } = require('node:path');
const { createServices } = require('./services.cjs');
const { protectLogs } = require('./quiet.cjs');

const maxBytes = 12 * 1024 * 1024;
const maxPendingBytes = 2 * maxBytes;
const maxPending = 4;
const decoder = new TextDecoder('utf-8', { fatal: true });

function canonicalStorage(value) {
    if (process.platform !== 'win32' || typeof value !== 'string') return null;
    // Rust canonicalize добавляет префикс длинного пути Windows, а Node realpath
    // и проверки каталогов хранилища используют обычный путь к диску.
    const path = value.startsWith('\\\\?\\') ? value.slice(4) : value;
    if (!/^[a-z]:\\/i.test(path)) return null;
    const parts = path.slice(3).split('\\');
    const reserved = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)(?:\.|$)/i;
    if (parts.some((part) => !part || /[<>:"/|?*\p{Cc}]/u.test(part)
        || /[. ]$/.test(part) || reserved.test(part))) return null;
    try {
        let current = path.slice(0, 3);
        if (realpathSync.native(current).toLowerCase() !== current.toLowerCase()) return null;
        for (const part of parts) {
            current = join(current, part);
            const info = lstatSync(current);
            if (!info.isDirectory() || info.isSymbolicLink()) return null;
        }
        const canonical = realpathSync.native(path);
        if (canonical.toLowerCase() !== path.toLowerCase()) return null;
        return canonical;
    } catch {
        return null;
    }
}

async function* lines(input) {
    let parts = [];
    let size = 0;
    let oversized = false;
    for await (const chunk of input) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        for (let start = 0; start < bytes.length;) {
            const newline = bytes.indexOf(10, start);
            const end = newline === -1 ? bytes.length : newline;
            if (!oversized && end > start) {
                size += end - start;
                if (size > maxBytes) {
                    oversized = true;
                    parts = [];
                } else {
                    parts.push(bytes.subarray(start, end));
                }
            }
            if (newline === -1) break;
            yield oversized ? null : Buffer.concat(parts, size);
            parts = [];
            size = 0;
            oversized = false;
            start = end + 1;
        }
    }
    if (oversized || size) yield oversized ? null : Buffer.concat(parts, size);
}

function protocolFailure(error, id = 0) {
    return { id, ok: false, error };
}

function decode(line) {
    if (line === null) return { reply: protocolFailure('message-too-large') };
    try {
        return { message: JSON.parse(decoder.decode(line)) };
    } catch {
        return { reply: protocolFailure('invalid-message') };
    }
}

function encode(reply) {
    const id = Number.isSafeInteger(reply?.id) ? reply.id : 0;
    try {
        const json = JSON.stringify(reply);
        if (Buffer.byteLength(json) <= maxBytes) return json + '\n';
        return JSON.stringify(protocolFailure('response-too-large', id)) + '\n';
    } catch {
        return JSON.stringify(protocolFailure('request-failed', id)) + '\n';
    }
}

function write(output, line) {
    return new Promise((resolve, reject) => {
        output.write(line, (error) => error ? reject(error) : resolve());
    });
}

async function serveRequests(input, output, dispatch, recordPerformance) {
    const pending = new Set();
    const tails = { ordinary: Promise.resolve(), urgent: Promise.resolve() };
    let pendingBytes = 0;
    let inputError;
    let outputError;

    function stopOutput(error) {
        if (outputError) return;
        outputError = error;
        input.destroy?.();
    }

    function enqueue(frame, size) {
        const { message } = frame;
        const urgent = message?.trusted === true
            && (message.channel === 'desktop:playback' || message.channel === 'desktop:incognito'
                || (message.channel === 'desktop:set' && Array.isArray(message.args)
                    && message.args[0] === 'discordIncognito'));
        const lane = urgent ? 'urgent' : 'ordinary';
        pendingBytes += size;
        const request = tails[lane].then(async () => {
            if (outputError) return;
            let reply = frame.reply;
            if (!reply) {
                try {
                    reply = await dispatch(message);
                } catch {
                    const id = Number.isSafeInteger(message?.id) ? message.id : 0;
                    reply = protocolFailure('request-failed', id);
                }
            }
            if (!outputError) await write(output, encode(reply));
        }).catch(stopOutput).finally(() => {
            pending.delete(request);
            pendingBytes -= size;
        });
        tails[lane] = request;
        pending.add(request);
    }

    output.on('error', stopOutput);
    try {
        for await (const line of lines(input)) {
            if (line?.length === 0) continue;
            const size = line?.length ?? 0;
            // У Rust по одному запросу на очередь. Запас ограничивает память,
            // даже если другой отправитель пишет несколько строк подряд.
            while (!outputError && (pending.size >= maxPending || pendingBytes + size > maxPendingBytes)) {
                await Promise.race(pending);
            }
            if (outputError) break;
            const frame = decode(line);
            const { message } = frame;
            // Служебный кадр от Rust не ждёт ответа и не занимает очередь запросов.
            if (recordPerformance && message?.id === 0 && message.user === 0
                && message.trusted === true && message.channel === 'desktop:performance') {
                try {
                    if (size <= 512) recordPerformance(message.args);
                } catch {
                    console.warn('performance-sample-failed');
                }
                continue;
            }
            enqueue(frame, size);
        }
    } catch (error) {
        inputError = error;
    } finally {
        await Promise.all(pending);
        output.off('error', stopOutput);
    }
    if (outputError) throw outputError;
    if (inputError) throw inputError;
}

async function serve({ directory, legacyDirectory, workerPath, input = process.stdin, output = process.stdout,
    captureDiagnostics = false }) {
    const storage = canonicalStorage(directory);
    if (!storage) throw Object.assign(new Error('invalid-data-directory'), { code: 'invalid-data-directory' });
    const services = createServices({ directory: storage, legacyDirectory, workerPath, captureDiagnostics });
    try {
        await serveRequests(input, output, services.dispatch, services.recordPerformance);
    } finally {
        await services.close();
    }
}

if (require.main === module) {
    protectLogs();
    process.stdout.on('error', () => {
        process.exitCode = 1;
        process.stdin.destroy();
    });
    const directory = process.argv[2];
    if (process.argv.length !== 3 || !directory) {
        process.stderr.write('invalid-data-directory\n');
        process.exitCode = 1;
    } else {
        serve({ directory, legacyDirectory: join(__dirname, 'legacy'), workerPath: join(__dirname, 'library.cjs'),
            captureDiagnostics: true })
            .catch((error) => {
                process.stderr.write(error.code === 'invalid-data-directory' ? 'invalid-data-directory\n' : 'worker-failed\n');
                process.exitCode = 1;
            });
    }
}

module.exports = { serve, serveRequests };
