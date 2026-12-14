'use strict';

const { Console } = require('node:console');
const { Writable } = require('node:stream');

function protectLogs() {
    let last = -Infinity;
    const stream = new Writable({
        write(_buffer, _encoding, done) {
            const now = Date.now();
            if (now - last >= 1000) {
                last = now;
                process.stderr.write('legacy-warning\n');
            }
            done();
        },
    });
    // У старых сервисов исключение может содержать имя файла или детали записи.
    // В stdout уходят только ответы протокола, в stderr только фиксированные коды.
    globalThis.console = new Console({ stdout: stream, stderr: stream });
}

module.exports = { protectLogs };
