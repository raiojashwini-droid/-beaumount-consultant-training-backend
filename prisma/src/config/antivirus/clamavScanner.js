'use strict';

/**
 * ClamAV daemon (clamd) TCP INSTREAM MalwareScanner (Developer 3 — D3-MP5).
 *
 * Security invariants:
 *  - Communicates directly over TCP using clamd's `zINSTREAM\0` binary protocol —
 *    NEVER spawns a shell or passes filenames to external commands (zero command injection).
 *  - Enforces strict timeout (AV_SCAN_TIMEOUT_MS, default 15000ms) and fails closed (ERROR).
 *  - Parses exact `stream: OK` / `stream: <sig> FOUND` verdicts; anything else returns ERROR.
 */

const net = require('node:net');

const DEFAULT_TIMEOUT_MS = 15000;
const CHUNK_BYTES = 64 * 1024;

class ClamAVScanner {
  constructor(options = {}) {
    this.name = 'clamav';
    this.host = String(options.host || process.env.CLAMAV_HOST || '127.0.0.1').trim();
    this.port = Number(options.port || process.env.CLAMAV_PORT || 3310);
    this.timeoutMs = Math.max(500, Number(options.timeoutMs || process.env.AV_SCAN_TIMEOUT_MS || DEFAULT_TIMEOUT_MS));
  }

  scanBuffer(buffer) {
    return new Promise((resolve) => {
      if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
        resolve({ status: 'ERROR', engine: this.name, signature: null, errorCode: 'EMPTY_PAYLOAD' });
        return;
      }

      let settled = false;
      const chunks = [];
      const socket = new net.Socket();

      const finish = (verdict) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve({ engine: this.name, signature: null, errorCode: null, ...verdict });
      };

      socket.setTimeout(this.timeoutMs);

      socket.once('timeout', () => {
        finish({ status: 'ERROR', errorCode: 'SCAN_TIMEOUT' });
      });

      socket.once('error', (err) => {
        finish({ status: 'ERROR', errorCode: err?.code || 'SCANNER_UNAVAILABLE' });
      });

      socket.on('data', (data) => chunks.push(data));

      socket.once('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8').replace(/\0/g, '').trim();
        if (/^stream:\s*OK$/i.test(raw)) {
          finish({ status: 'CLEAN' });
          return;
        }
        const found = /^stream:\s*(.+?)\s+FOUND$/i.exec(raw);
        if (found) {
          finish({ status: 'INFECTED', signature: found[1].slice(0, 120) });
          return;
        }
        finish({ status: 'ERROR', errorCode: 'UNEXPECTED_SCANNER_RESPONSE' });
      });

      socket.connect(this.port, this.host, () => {
        socket.write('zINSTREAM\0');
        let offset = 0;
        while (offset < buffer.length) {
          const end = Math.min(offset + CHUNK_BYTES, buffer.length);
          const slice = buffer.subarray(offset, end);
          const lenPrefix = Buffer.alloc(4);
          lenPrefix.writeUInt32BE(slice.length, 0);
          socket.write(lenPrefix);
          socket.write(slice);
          offset = end;
        }
        // Zero-length terminator ends INSTREAM.
        socket.write(Buffer.alloc(4, 0));
      });
    });
  }
}

module.exports = { ClamAVScanner, DEFAULT_TIMEOUT_MS };
