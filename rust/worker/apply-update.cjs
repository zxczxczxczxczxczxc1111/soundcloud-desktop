'use strict';

const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { installedChannel, pendingUpdate, recentlyAttempted, claimUpdate, updatesEnabled } = require('./release.cjs');

async function waitForParent(pid) {
    const until = performance.now() + 30000;
    while (performance.now() < until) {
        try { process.kill(pid, 0); }
        catch (error) {
            if (error.code === 'ESRCH') return;
            throw new Error('update-parent-query');
        }
        await delay(100);
    }
    throw new Error('update-parent-timeout');
}

function startInstaller(file, args, directory) {
    return new Promise((resolve, reject) => {
        const child = spawn(file, args, { cwd: directory, detached: true, shell: false, windowsHide: true, stdio: 'ignore' });
        child.once('error', reject);
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}

function verifiedUpdate(directory, legacyDirectory, mode) {
    const channel = installedChannel(legacyDirectory);
    if (!channel || channel.testOnly || !updatesEnabled(directory)) throw new Error('update-unavailable');
    const pending = pendingUpdate({ directory, channel });
    if (!pending) throw new Error('update-not-ready');
    if (mode !== 'manual' && recentlyAttempted({ directory, channel, version: pending.version })) {
        throw new Error('update-recently-attempted');
    }
    return { channel, version: pending.version };
}

async function applyUpdate({ directory, pid, mode, legacyDirectory = join(__dirname, 'legacy'),
    onReady = () => {}, wait = waitForParent, launch = startInstaller }) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || pid === process.pid ||
        !['manual', 'restart', 'quit'].includes(mode)) throw new Error('update-arguments');
    const ready = verifiedUpdate(directory, legacyDirectory, mode);
    await onReady();
    await wait(pid);
    const current = verifiedUpdate(directory, legacyDirectory, mode);
    if (current.channel.publicKey !== ready.channel.publicKey || current.channel.version !== ready.channel.version ||
        current.version !== ready.version) throw new Error('update-changed');

    const claimed = claimUpdate({ directory, channel: current.channel, mode });
    try {
        if (!updatesEnabled(directory)) throw new Error('update-unavailable');
        const args = ['--updated', '/S'];
        if (mode !== 'quit') args.push('--force-run');
        claimed.verify();
        await launch(claimed.file, args, claimed.directory);
    } catch (error) {
        claimed.discard();
        throw error;
    }
}

function signalReady() {
    return new Promise((resolve, reject) => {
        process.stdout.write('READY\n', 'ascii', (error) => error ? reject(error) : resolve());
    });
}

if (require.main === module) {
    const [directory, parent, mode] = process.argv.slice(2);
    if (process.platform !== 'win32' || process.argv.length !== 5 || !/^[1-9]\d{0,9}$/.test(parent) || Number(parent) !== process.ppid) {
        process.exitCode = 1;
    } else {
        process.stdout.on('error', () => { process.exitCode = 1; });
        applyUpdate({ directory, pid: Number(parent), mode, onReady: signalReady }).catch(() => {
            process.stderr.write('update-not-applied\n');
            process.exitCode = 1;
        });
    }
}

module.exports = { applyUpdate };
