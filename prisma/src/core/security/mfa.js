'use strict';

/**
 * Pure Node.js RFC 6238 TOTP, recovery codes, and AES-256-GCM encryption for MFA secrets.
 * Avoids adding a third-party TOTP dependency by using built-in node:crypto only.
 */

const crypto = require('node:crypto');
const env = require('../../config/environment');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
const RECOVERY_CODE_COUNT = 10;

function parseEncryptionKey(rawKey = env.mfa.encryptionKey) {
  if (!rawKey) throw new Error('MFA_ENCRYPTION_KEY is required to encrypt or decrypt MFA secrets');
  if (/^[0-9a-f]{64}$/i.test(rawKey)) return Buffer.from(rawKey, 'hex');
  const buf = Buffer.from(rawKey, 'base64');
  if (buf.length === 32) return buf;
  throw new Error('MFA_ENCRYPTION_KEY must be a 32-byte key (64 hex chars or base64)');
}

function encryptSecret(plaintext) {
  const key = parseEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `v1:${iv.toString('base64')}:${authTag.toString('base64')}:${ciphertext.toString('base64')}`;
}

function decryptSecret(encoded) {
  const parts = String(encoded || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('Unsupported encrypted MFA secret format');
  const key = parseEncryptionKey();
  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid Base32 secret');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function buildOtpauthUri({ secret, email, issuer = env.mfa.issuer }) {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

function generateTotpCode(secret, timeMs = Date.now(), stepOffset = 0) {
  const key = base32Decode(secret);
  const counter = Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS) + stepOffset;
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(codeInt % (10 ** TOTP_DIGITS)).padStart(TOTP_DIGITS, '0');
}

function verifyTotpCode(secret, code, { window = 1, timeMs = Date.now() } = {}) {
  const clean = String(code || '').trim();
  if (!/^\d{6}$/.test(clean)) return false;
  const candidate = Buffer.from(clean, 'utf8');
  let matched = false;
  for (let offset = -window; offset <= window; offset += 1) {
    const expected = Buffer.from(generateTotpCode(secret, timeMs, offset), 'utf8');
    if (expected.length === candidate.length && crypto.timingSafeEqual(expected, candidate)) {
      matched = true;
    }
  }
  return matched;
}

function normalizeRecoveryCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

function generateRecoveryCodes(count = RECOVERY_CODE_COUNT) {
  const codes = [];
  for (let i = 0; i < count; i += 1) {
    const hex = crypto.randomBytes(5).toString('hex').toUpperCase(); // 10 hex chars = 40 bits entropy
    codes.push(`${hex.slice(0, 5)}-${hex.slice(5)}`);
  }
  return codes;
}

module.exports = {
  encryptSecret,
  decryptSecret,
  generateTotpSecret,
  buildOtpauthUri,
  generateTotpCode,
  verifyTotpCode,
  normalizeRecoveryCode,
  hashRecoveryCode,
  generateRecoveryCodes,
  RECOVERY_CODE_COUNT,
};
