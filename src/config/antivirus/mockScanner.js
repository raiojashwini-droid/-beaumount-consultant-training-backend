'use strict';

/**
 * Test-only MockMalwareScanner (Developer 3 — D3-MP5).
 * NEVER enable in production; factory rejects provider="mock" outside NODE_ENV=test.
 */

const EICAR_MARKER = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

class MockMalwareScanner {
  constructor(handler = null) {
    this.name = 'mock';
    this._handler = handler;
  }

  async scanBuffer(buffer, meta = {}) {
    if (typeof this._handler === 'function') {
      return this._handler(buffer, meta);
    }
    const text = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : '';
    if (text.includes(EICAR_MARKER)) {
      return { status: 'INFECTED', engine: this.name, signature: 'Eicar-Test-Signature', errorCode: null };
    }
    return { status: 'CLEAN', engine: this.name, signature: null, errorCode: null };
  }
}

module.exports = { MockMalwareScanner, EICAR_MARKER };
