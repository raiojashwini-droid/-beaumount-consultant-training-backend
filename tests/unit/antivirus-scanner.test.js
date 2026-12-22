'use strict';

process.env.NODE_ENV = 'test';

const net = require('node:net');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  SCAN_STATUSES,
  createMalwareScanner,
  ClamAVScanner,
  MockMalwareScanner,
} = require('../../src/config/antivirus');
const { EICAR_MARKER } = require('../../src/config/antivirus/mockScanner');

/** Start a local ephemeral TCP mock clamd server responding with `responder(payload)`. */
function startMockClamd(responder) {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => {
      const chunks = [];
      socket.on('data', (d) => {
        chunks.push(d);
        const buf = Buffer.concat(chunks);
        // Wait for INSTREAM zero-length terminator after zINSTREAM\0
        const cmdEnd = buf.indexOf(0x00);
        if (cmdEnd === -1) return;
        let offset = cmdEnd + 1;
        while (offset + 4 <= buf.length) {
          const len = buf.readUInt32BE(offset);
          offset += 4;
          if (len === 0) {
            responder(socket, buf.subarray(cmdEnd + 1));
            return;
          }
          if (offset + len > buf.length) return;
          offset += len;
        }
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        port,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('SCAN_STATUSES exposes all six lifecycle states', () => {
  assert.deepEqual(Object.keys(SCAN_STATUSES).sort(), [
    'CLEAN', 'ERROR', 'INFECTED', 'PENDING', 'QUARANTINED', 'SCANNING',
  ]);
});

test('createMalwareScanner enforces mock restriction outside test and rejects unknown providers', () => {
  const prodMock = () => createMalwareScanner({ NODE_ENV: 'production', AV_SCANNER_PROVIDER: 'mock' });
  assert.throws(prodMock, /strictly forbidden outside NODE_ENV=test/i);

  const testMock = createMalwareScanner({ NODE_ENV: 'test', AV_SCANNER_PROVIDER: 'mock' });
  assert.ok(testMock instanceof MockMalwareScanner);

  const defaultScanner = createMalwareScanner({ NODE_ENV: 'production' });
  assert.ok(defaultScanner instanceof ClamAVScanner);

  assert.throws(
    () => createMalwareScanner({ NODE_ENV: 'test', AV_SCANNER_PROVIDER: 'unknown-av' }),
    /Unsupported AV_SCANNER_PROVIDER/i,
  );
});

test('MockMalwareScanner detects EICAR marker and passes clean content', async () => {
  const scanner = new MockMalwareScanner();
  const clean = await scanner.scanBuffer(Buffer.from('%PDF-1.4 clean'));
  assert.deepEqual(clean, { status: 'CLEAN', engine: 'mock', signature: null, errorCode: null });

  const infected = await scanner.scanBuffer(Buffer.from(`%PDF-1.4 ${EICAR_MARKER}`));
  assert.equal(infected.status, 'INFECTED');
  assert.equal(infected.signature, 'Eicar-Test-Signature');
});

test('ClamAVScanner handles OK, FOUND, unexpected response, timeout, empty payload, and connection refused', async () => {
  // 1. Clean verdict
  const okSrv = await startMockClamd((socket) => socket.end('stream: OK\0'));
  try {
    const scanner = new ClamAVScanner({ host: '127.0.0.1', port: okSrv.port, timeoutMs: 2000 });
    const res = await scanner.scanBuffer(Buffer.from('%PDF-1.4 clean document'));
    assert.deepEqual(res, { status: 'CLEAN', engine: 'clamav', signature: null, errorCode: null });
  } finally {
    await okSrv.close();
  }

  // 2. Infected verdict
  const foundSrv = await startMockClamd((socket) => socket.end('stream: Win.Test.EICAR_HDB-1 FOUND\0'));
  try {
    const scanner = new ClamAVScanner({ host: '127.0.0.1', port: foundSrv.port, timeoutMs: 2000 });
    const res = await scanner.scanBuffer(Buffer.from(`%PDF-1.4 ${EICAR_MARKER}`));
    assert.equal(res.status, 'INFECTED');
    assert.equal(res.engine, 'clamav');
    assert.equal(res.signature, 'Win.Test.EICAR_HDB-1');
  } finally {
    await foundSrv.close();
  }

  // 3. Unexpected response fails closed to ERROR
  const weirdSrv = await startMockClamd((socket) => socket.end('GARBAGE_RESPONSE\0'));
  try {
    const scanner = new ClamAVScanner({ host: '127.0.0.1', port: weirdSrv.port, timeoutMs: 2000 });
    const res = await scanner.scanBuffer(Buffer.from('%PDF-1.4 unknown'));
    assert.equal(res.status, 'ERROR');
    assert.equal(res.errorCode, 'UNEXPECTED_SCANNER_RESPONSE');
  } finally {
    await weirdSrv.close();
  }

  // 4. Timeout fails closed to ERROR
  const slowSrv = await startMockClamd(() => { /* never replies */ });
  try {
    const scanner = new ClamAVScanner({ host: '127.0.0.1', port: slowSrv.port, timeoutMs: 500 });
    const res = await scanner.scanBuffer(Buffer.from('%PDF-1.4 slow'));
    assert.equal(res.status, 'ERROR');
    assert.equal(res.errorCode, 'SCAN_TIMEOUT');
  } finally {
    await slowSrv.close();
  }

  // 5. Connection refused fails closed to ERROR
  const closedPort = await new Promise((resolve) => {
    const tmp = net.createServer();
    tmp.listen(0, '127.0.0.1', () => {
      const { port } = tmp.address();
      tmp.close(() => resolve(port));
    });
  });
  const downScanner = new ClamAVScanner({ host: '127.0.0.1', port: closedPort, timeoutMs: 1000 });
  const downRes = await downScanner.scanBuffer(Buffer.from('%PDF-1.4 down'));
  assert.equal(downRes.status, 'ERROR');
  assert.ok(downRes.errorCode);

  // 6. Empty payload fails closed to ERROR
  const emptyRes = await downScanner.scanBuffer(Buffer.alloc(0));
  assert.equal(emptyRes.status, 'ERROR');
  assert.equal(emptyRes.errorCode, 'EMPTY_PAYLOAD');
});
