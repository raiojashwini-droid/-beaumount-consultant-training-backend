'use strict';

/**
 * Pluggable MalwareScanner registry & explicit scan lifecycle states (Developer 3 — D3-MP5).
 */

const { ClamAVScanner } = require('./clamavScanner');
const { MockMalwareScanner } = require('./mockScanner');

const SCAN_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  SCANNING: 'SCANNING',
  CLEAN: 'CLEAN',
  INFECTED: 'INFECTED',
  ERROR: 'ERROR',
  QUARANTINED: 'QUARANTINED',
});

let overrideScanner = null;

function isScannerEnabled() {
  return ['1', 'true', 'yes'].includes(String(process.env.AV_SCANNER_ENABLED || 'false').trim().toLowerCase());
}

function isCleanScanRequiredForDownload() {
  return ['1', 'true', 'yes'].includes(String(process.env.REQUIRE_CLEAN_SCAN || 'false').trim().toLowerCase());
}

function createMalwareScanner(env = process.env) {
  const provider = String(env.AV_SCANNER_PROVIDER || 'clamav').trim().toLowerCase();
  if (provider === 'clamav') {
    return new ClamAVScanner({
      host: env.CLAMAV_HOST,
      port: env.CLAMAV_PORT,
      timeoutMs: env.AV_SCAN_TIMEOUT_MS,
    });
  }
  if (provider === 'mock') {
    if ((env.NODE_ENV || 'development') !== 'test') {
      throw new Error('AV_SCANNER_PROVIDER=mock is strictly forbidden outside NODE_ENV=test');
    }
    return new MockMalwareScanner();
  }
  throw new Error(`Unsupported AV_SCANNER_PROVIDER: "${provider}"`);
}

function getMalwareScanner() {
  if (overrideScanner) return overrideScanner;
  return createMalwareScanner(process.env);
}

/** Dependency injection hook strictly for tests. Pass null to reset. */
function setMalwareScanner(scanner) {
  overrideScanner = scanner || null;
}

module.exports = {
  SCAN_STATUSES,
  isScannerEnabled,
  isCleanScanRequiredForDownload,
  createMalwareScanner,
  getMalwareScanner,
  setMalwareScanner,
  ClamAVScanner,
  MockMalwareScanner,
};
