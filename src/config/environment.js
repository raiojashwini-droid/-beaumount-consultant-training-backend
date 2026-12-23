'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Load backend/.env when present (Node >= 20.12 has process.loadEnvFile; no dotenv dependency).
const envFile = path.resolve(__dirname, '../../.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const nodeEnv = process.env.NODE_ENV || 'development';
const isProduction = nodeEnv === 'production';
const isTest = nodeEnv === 'test';

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function isValid32ByteKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return false;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) return true;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return false;
  const buf = Buffer.from(trimmed, 'base64');
  return buf.length === 32;
}

function parseCorsOrigins(raw) {
  return Object.freeze(
    String(raw || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  );
}

function validateProductionConfig(rawEnv = process.env, { warn = console.warn } = {}) {
  const problems = [];

  const jwtSecret = String(rawEnv.JWT_SECRET || '');
  if (!jwtSecret) problems.push('JWT_SECRET is required in production.');
  else if (jwtSecret.length < 32) problems.push('JWT_SECRET must be at least 32 characters in production.');
  if (/replace-with/i.test(jwtSecret)) problems.push('JWT_SECRET must not contain the placeholder "replace-with".');

  const mailHost = String(rawEnv.MAIL_HOST || '').trim();
  const mailFrom = String(rawEnv.MAIL_FROM || '').trim();
  const appBaseUrl = String(rawEnv.APP_BASE_URL || '').trim();

  if (!mailHost) problems.push('MAIL_HOST is required in production (console mail transport is forbidden).');
  if (!mailFrom) problems.push('MAIL_FROM is required in production.');
  if (!appBaseUrl) problems.push('APP_BASE_URL is required in production.');
  else if (!appBaseUrl.toLowerCase().startsWith('https://')) {
    problems.push('APP_BASE_URL must start with https:// in production.');
  }

  const mfaKey = String(rawEnv.MFA_ENCRYPTION_KEY || '').trim();
  if (!mfaKey) problems.push('MFA_ENCRYPTION_KEY is required in production.');
  else if (/replace-with/i.test(mfaKey)) problems.push('MFA_ENCRYPTION_KEY must not contain the placeholder "replace-with".');
  else if (!isValid32ByteKey(mfaKey)) problems.push('MFA_ENCRYPTION_KEY must be exactly 32 bytes (64 hex chars or 32-byte base64).');

  const mfaRequired = ['1', 'true'].includes(String(rawEnv.MFA_REQUIRED_FOR_STAFF || '').trim().toLowerCase());
  const allowNoMfa = String(rawEnv.ALLOW_STAFF_WITHOUT_MFA || '').trim() === '1';
  if (!mfaRequired && !allowNoMfa) {
    problems.push('MFA_REQUIRED_FOR_STAFF must be 1 or true in production (or set ALLOW_STAFF_WITHOUT_MFA=1 to explicitly override).');
  }

  const corsOrigins = parseCorsOrigins(rawEnv.CORS_ORIGINS);
  if (corsOrigins.includes('*')) {
    problems.push('CORS_ORIGINS must not contain "*" in production.');
  }
  if (corsOrigins.some((origin) => origin.toLowerCase().startsWith('http://'))) {
    problems.push('CORS_ORIGINS must not contain http:// origins in production.');
  }

  const showMailBody = ['1', 'true'].includes(String(rawEnv.MAIL_CONSOLE_SHOW_BODY || '').trim().toLowerCase());
  if (showMailBody) {
    problems.push('MAIL_CONSOLE_SHOW_BODY must not be enabled in production.');
  }

  if (problems.length) {
    throw new Error(`Unsafe production configuration:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }

  if (!mfaRequired && allowNoMfa) {
    warn('[config] WARNING: ALLOW_STAFF_WITHOUT_MFA=1 is set in production; staff accounts are allowed without MFA.');
  }

  const rateLimitStore = String(rawEnv.RATE_LIMIT_STORE || 'memory').trim().toLowerCase();
  if (rateLimitStore === 'memory') {
    warn('[config] WARNING: RATE_LIMIT_STORE=memory in production is safe for a single server instance only. Configure a shared store before scaling horizontally.');
  }
}

function loadJwtSecret() {
  if (isTest) return process.env.JWT_SECRET || 'test-only-secret-not-for-real-use-0123456789';
  if (isProduction) return process.env.JWT_SECRET || '';
  const secret = required('JWT_SECRET');
  if (secret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  return secret;
}

function loadMfaKey() {
  if (process.env.MFA_ENCRYPTION_KEY) return process.env.MFA_ENCRYPTION_KEY.trim();
  if (isTest) return '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  return '';
}

if (isProduction) {
  validateProductionConfig(process.env);
}

const config = Object.freeze({
  nodeEnv,
  isProduction,
  isTest,
  port: Number(process.env.PORT || 4000),
  trustProxy: process.env.TRUST_PROXY === '1',
  corsOrigins: parseCorsOrigins(process.env.CORS_ORIGINS),
  rateLimitStore: (process.env.RATE_LIMIT_STORE || 'memory').trim().toLowerCase(),
  retentionUserDays: Math.max(1, Number.parseInt(process.env.RETENTION_USER_DAYS || '365', 10) || 365),
  appBaseUrl: (process.env.APP_BASE_URL || `http://localhost:${Number(process.env.PORT || 4000)}`).replace(/\/+$/, ''),
  jwt: Object.freeze({
    secret: loadJwtSecret(),
    expiresIn: process.env.JWT_EXPIRES_IN || '8h',
  }),
  mfa: Object.freeze({
    encryptionKey: loadMfaKey(),
    requiredForStaff: ['1', 'true'].includes(String(process.env.MFA_REQUIRED_FOR_STAFF || '').trim().toLowerCase()),
    allowStaffWithoutMfa: String(process.env.ALLOW_STAFF_WITHOUT_MFA || '').trim() === '1',
    issuer: process.env.MFA_ISSUER || 'Beaumont Consulting',
  }),
  db: Object.freeze({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  }),
  mail: Object.freeze({
    host: (process.env.MAIL_HOST || '').trim(),
    port: Number(process.env.MAIL_PORT || 587),
    secure: process.env.MAIL_SECURE === '1' || process.env.MAIL_SECURE === 'true' || Number(process.env.MAIL_PORT || 587) === 465,
    tlsRejectUnauthorized: !['0', 'false'].includes(String(process.env.MAIL_TLS_REJECT_UNAUTHORIZED ?? '1').trim().toLowerCase()),
    timeoutMs: Math.max(1000, Number.parseInt(process.env.MAIL_TIMEOUT_MS || '15000', 10) || 15000),
    user: process.env.MAIL_USER || '',
    pass: process.env.MAIL_PASS || '',
    from: (process.env.MAIL_FROM || 'no-reply@beaumont-consulting.example').trim(),
    replyTo: (process.env.MAIL_REPLY_TO || '').trim(),
    supportEmail: (process.env.SUPPORT_EMAIL || 'support@beaumont-consulting.example').trim(),
    consoleShowBody: ['1', 'true'].includes(String(process.env.MAIL_CONSOLE_SHOW_BODY || '').trim().toLowerCase()),
    notificationEmailTypes: Object.freeze(
      String(process.env.NOTIFICATION_EMAIL_TYPES || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  }),
  emailDelivery: Object.freeze({
    maxAttempts: Math.min(20, Math.max(1, Number.parseInt(process.env.EMAIL_RETRY_MAX_ATTEMPTS || '5', 10) || 5)),
    retryBaseMinutes: Math.min(1440, Math.max(1, Number.parseInt(process.env.EMAIL_RETRY_BASE_MINUTES || '5', 10) || 5)),
    retryMaxMinutes: Math.min(10080, Math.max(5, Number.parseInt(process.env.EMAIL_RETRY_MAX_MINUTES || '360', 10) || 360)),
    batchSize: Math.min(500, Math.max(1, Number.parseInt(process.env.EMAIL_RETRY_BATCH_SIZE || '100', 10) || 100)),
  }),
  certificatePdf: Object.freeze({
    autoGenerate: !['0', 'false', 'no'].includes(String(process.env.CERTIFICATE_PDF_AUTO_GENERATE ?? '1').trim().toLowerCase()),
    maxAttempts: Math.min(20, Math.max(1, Number.parseInt(process.env.CERTIFICATE_PDF_MAX_ATTEMPTS || '5', 10) || 5)),
    retryBaseMinutes: Math.min(1440, Math.max(1, Number.parseInt(process.env.CERTIFICATE_PDF_RETRY_BASE_MINUTES || '5', 10) || 5)),
    retryMaxMinutes: Math.min(10080, Math.max(5, Number.parseInt(process.env.CERTIFICATE_PDF_RETRY_MAX_MINUTES || '240', 10) || 240)),
    batchSize: Math.min(500, Math.max(1, Number.parseInt(process.env.CERTIFICATE_PDF_BATCH_SIZE || '50', 10) || 50)),
  }),
  cron: Object.freeze({
    enabled: ['1', 'true', 'yes'].includes(String(process.env.CRON_ENABLED || '0').trim().toLowerCase()),
    timezone: (process.env.CRON_TIMEZONE || 'UTC').trim() || 'UTC',
    lockTtlMinutes: Math.min(120, Math.max(1, Number.parseInt(process.env.CRON_LOCK_TTL_MINUTES || '30', 10) || 30)),
    managerDigestWindowDays: Math.min(365, Math.max(1, Number.parseInt(process.env.MANAGER_COMPLIANCE_DIGEST_WINDOW_DAYS || '30', 10) || 30)),
    schedules: Object.freeze({
      certificate_expiry_reminders: (process.env.CRON_SCHEDULE_CERT_EXPIRY || '0 7 * * *').trim(),
      certificate_renewal_reminders: (process.env.CRON_SCHEDULE_CERT_RENEWAL || '30 7 * * *').trim(),
      mandatory_training_reminders: (process.env.CRON_SCHEDULE_TRAINING_DUE || '0 8 * * *').trim(),
      overdue_training_notifications: (process.env.CRON_SCHEDULE_TRAINING_OVERDUE || '30 8 * * *').trim(),
      certificate_pdf_retry: (process.env.CRON_SCHEDULE_CERT_PDF_RETRY || '*/15 * * * *').trim(),
      email_delivery_retry: (process.env.CRON_SCHEDULE_EMAIL_RETRY || '*/5 * * * *').trim(),
    }),
  }),
  storageRoot: process.env.STORAGE_ROOT || './private-storage',
  validateProductionConfig,
  isValid32ByteKey,
});

module.exports = config;
