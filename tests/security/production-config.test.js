'use strict';

// Security tests for fail-fast production environment validation, SMTP requirement in production,
// and console mail transport masking/redaction outside test mode.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const crypto = require('node:crypto');

const BACKEND_DIR = path.resolve(__dirname, '../..');
const VALID_PROD_KEY = crypto.randomBytes(32).toString('hex');
const VALID_PROD_JWT = crypto.randomBytes(32).toString('hex');

function validProdEnv(overrides = {}) {
  return {
    PATH: process.env.PATH,
    NODE_ENV: 'production',
    PORT: '4100',
    DB_HOST: '127.0.0.1',
    DB_PORT: '3306',
    DB_USER: 'beaumont_prod',
    DB_PASSWORD: 'prod-test-password-placeholder',
    DB_NAME: 'beaumont_prod',
    JWT_SECRET: VALID_PROD_JWT,
    MFA_ENCRYPTION_KEY: VALID_PROD_KEY,
    MFA_REQUIRED_FOR_STAFF: '1',
    ALLOW_STAFF_WITHOUT_MFA: '',
    MAIL_HOST: 'smtp.example.org',
    MAIL_PORT: '587',
    MAIL_FROM: 'no-reply@example.org',
    MAIL_CONSOLE_SHOW_BODY: '',
    APP_BASE_URL: 'https://portal.example.org',
    CORS_ORIGINS: 'https://portal.example.org',
    RATE_LIMIT_STORE: 'memory',
    ...overrides,
  };
}

function runNodeWithEnv(code, envOverrides = {}) {
  return spawnSync(process.execPath, ['-e', code], {
    cwd: BACKEND_DIR,
    env: validProdEnv(envOverrides),
    encoding: 'utf8',
  });
}

test('production config validation rejects every missing or unsafe setting', () => {
  const cases = [
    [{ MAIL_HOST: '' }, /MAIL_HOST is required in production/],
    [{ MAIL_FROM: '' }, /MAIL_FROM is required in production/],
    [{ APP_BASE_URL: '' }, /APP_BASE_URL is required in production/],
    [{ APP_BASE_URL: 'http://portal.example.org' }, /APP_BASE_URL must start with https:\/\//],
    [{ MFA_ENCRYPTION_KEY: '' }, /MFA_ENCRYPTION_KEY is required in production/],
    [{ MFA_ENCRYPTION_KEY: 'replace-with-64-hex-chars-generated-from-crypto-randomBytes-32' }, /placeholder "replace-with"/],
    [{ MFA_ENCRYPTION_KEY: '0123456789abcdef' }, /MFA_ENCRYPTION_KEY must be exactly 32 bytes/],
    [{ MFA_REQUIRED_FOR_STAFF: '0' }, /MFA_REQUIRED_FOR_STAFF must be 1 or true/],
    [{ CORS_ORIGINS: '*' }, /CORS_ORIGINS must not contain "\*"/],
    [{ CORS_ORIGINS: 'http://portal.example.org' }, /CORS_ORIGINS must not contain http:\/\//],
    [{ JWT_SECRET: 'replace-with-a-long-random-secret-of-at-least-32-chars' }, /JWT_SECRET must not contain the placeholder "replace-with"/],
    [{ MAIL_CONSOLE_SHOW_BODY: '1' }, /MAIL_CONSOLE_SHOW_BODY must not be enabled in production/],
  ];

  for (const [overrides, expected] of cases) {
    const res = runNodeWithEnv("require('./src/config/environment');", overrides);
    assert.notEqual(res.status, 0, `Expected failure for ${JSON.stringify(overrides)}`);
    assert.match(`${res.stdout}\n${res.stderr}`, expected);
  }
});

test('production config loads with safe settings, warns on memory rate-limit store and ALLOW_STAFF_WITHOUT_MFA=1', () => {
  const ok = runNodeWithEnv(
    "const env = require('./src/config/environment'); const mail = require('./src/core/mail'); console.log('LOADED:' + env.isProduction + ':' + mail.activeTransportName());",
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /LOADED:true:smtp/);
  assert.match(ok.stderr, /RATE_LIMIT_STORE=memory/);

  const override = runNodeWithEnv(
    "require('./src/config/environment'); console.log('OK');",
    { MFA_REQUIRED_FOR_STAFF: '0', ALLOW_STAFF_WITHOUT_MFA: '1' },
  );
  assert.equal(override.status, 0, override.stderr);
  assert.match(override.stderr, /ALLOW_STAFF_WITHOUT_MFA=1/);
});

test('mail interface throws in production if SMTP is missing and never falls back to console', () => {
  const { validateProductionConfig } = require('../../src/config/environment');
  assert.throws(() => validateProductionConfig(validProdEnv({ MAIL_HOST: '' })), /MAIL_HOST/);

  // Force cached environment to production with missing MAIL_HOST to prove mail/index.js and console.transport.js refuse fallback.
  const prodNoSmtp = spawnSync(
    process.execPath,
    [
      '-e',
      [
        "const envPath = require.resolve('./src/config/environment');",
        "require.cache[envPath] = { id: envPath, filename: envPath, loaded: true, exports: { isProduction: true, isTest: false, appBaseUrl: 'https://portal.example.org', mail: { host: '', port: 587, user: '', pass: '', from: 'no-reply@example.org', consoleShowBody: false } } };",
        "const mail = require('./src/core/mail');",
        "const ct = require('./src/core/mail/console.transport');",
        "let blockedMail = false; try { mail.activeTransportName(); } catch (e) { blockedMail = /SMTP mail transport is required/.test(e.message); }",
        "if (!blockedMail) { console.error('mail fallback not blocked'); process.exit(1); }",
        "(async () => { let blockedCt = false; try { await ct.send({ to: 'a@example.org', subject: 'x', text: 'secret' }); } catch (e) { blockedCt = /disabled in production/.test(e.message); } if (!blockedCt) { console.error('console transport not blocked'); process.exit(1); } console.log('BOTH_BLOCKED'); })();",
      ].join(' '),
    ],
    {
      cwd: BACKEND_DIR,
      env: { PATH: process.env.PATH, NODE_ENV: 'production' },
      encoding: 'utf8',
    },
  );
  assert.equal(prodNoSmtp.status, 0, prodNoSmtp.stderr);
  assert.match(prodNoSmtp.stdout, /BOTH_BLOCKED/);

  // Also test console.transport.js directly outside test mode (development): masks recipient & hides body/token/link.
  const devHidden = spawnSync(
    process.execPath,
    [
      '-e',
      "const ct = require('./src/core/mail/console.transport'); (async () => { await ct.send({ to: 'john.doe@example.org', subject: 'Reset password', text: 'Reset: https://portal.example.org/#/reset-password?token=SECRET_TOKEN_XYZ' }); })();",
    ],
    {
      cwd: BACKEND_DIR,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        JWT_SECRET: VALID_PROD_JWT,
        MAIL_CONSOLE_SHOW_BODY: '',
      },
      encoding: 'utf8',
    },
  );
  assert.equal(devHidden.status, 0, devHidden.stderr);
  assert.match(devHidden.stdout, /to=j\*\*\*@example\.org/);
  assert.match(devHidden.stdout, /subject="Reset password"/);
  assert.match(devHidden.stdout, /\(body hidden\)/);
  assert.ok(!devHidden.stdout.includes('SECRET_TOKEN_XYZ'), 'Token must NOT appear in console logs');
  assert.ok(!devHidden.stdout.includes('https://'), 'Link must NOT appear in console logs');

  // Opt-in MAIL_CONSOLE_SHOW_BODY=1 works ONLY in development.
  const devShown = spawnSync(
    process.execPath,
    [
      '-e',
      "const ct = require('./src/core/mail/console.transport'); (async () => { await ct.send({ to: 'john.doe@example.org', subject: 'Reset password', text: 'DEV_ONLY_BODY_LINK' }); })();",
    ],
    {
      cwd: BACKEND_DIR,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'development',
        JWT_SECRET: VALID_PROD_JWT,
        MAIL_CONSOLE_SHOW_BODY: '1',
      },
      encoding: 'utf8',
    },
  );
  assert.equal(devShown.status, 0, devShown.stderr);
  assert.match(devShown.stdout, /DEV_ONLY_BODY_LINK/);
});
