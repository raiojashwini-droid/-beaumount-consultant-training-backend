'use strict';

// Security & integration tests for TOTP MFA, AES-256-GCM encryption at rest,
// 5-min mfa_pending token restriction, recovery codes, lockout, MFA_REQUIRED_FOR_STAFF, and audit trail.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb, PASSWORD } = require('../helpers/setup');
const mfa = require('../../src/core/security/mfa');

let ctx;

before(async () => {
  ctx = await setup();
});

after(async () => {
  delete process.env.MFA_REQUIRED_FOR_STAFF;
  await closeDb();
});

function secretFromUri(uri) {
  const match = /[?&]secret=([A-Z2-7]+)/.exec(uri || '');
  assert.ok(match, 'expected base32 secret in otpauth URI');
  return match[1];
}

test('MFA full lifecycle: encrypted setup, confirm, mfa_pending isolation, recovery codes, regenerate, disable, audit', async () => {
  const adminToken = await ctx.token('admin');

  // Setup returns otpauthUri once and stores AES-256-GCM ciphertext (never plaintext secret).
  const setupRes = await ctx.request()
    .post('/api/consulting/auth/mfa/setup')
    .set('Authorization', `Bearer ${adminToken}`);
  assert.equal(setupRes.status, 200);
  const secret = secretFromUri(setupRes.body.otpauthUri);

  const userRowAfterSetup = await ctx.db.findOne('ct_users', { id: ctx.users.admin.id });
  assert.ok(userRowAfterSetup.mfa_secret_encrypted.startsWith('v1:'));
  assert.ok(!userRowAfterSetup.mfa_secret_encrypted.includes(secret));
  assert.equal(userRowAfterSetup.mfa_enabled_at, null);

  // Wrong code rejected on confirm.
  const badConfirm = await ctx.request()
    .post('/api/consulting/auth/mfa/confirm')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ code: '000000' });
  assert.equal(badConfirm.status, 401);

  // Valid TOTP enables MFA and returns 10 single-use recovery codes (stored hashed only).
  const confirmRes = await ctx.request()
    .post('/api/consulting/auth/mfa/confirm')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ code: mfa.generateTotpCode(secret) });
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.mfaEnabled, true);
  assert.equal(confirmRes.body.recoveryCodes.length, 10);

  const firstRecovery = confirmRes.body.recoveryCodes[0];
  const storedCodes = await ctx.db.findMany('ct_mfa_recovery_codes', { user_id: ctx.users.admin.id, used_at: null });
  assert.equal(storedCodes.length, 10);
  assert.ok(storedCodes.every((c) => !confirmRes.body.recoveryCodes.includes(c.code_hash) && c.code_hash.length === 64));

  // Password login now returns 5-min mfa_pending token instead of access JWT.
  const loginRes = await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.admin.email, password: PASSWORD });
  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.mfaRequired, true);
  assert.equal(loginRes.body.token, undefined);
  assert.equal(loginRes.body.expiresIn, 300);
  const { mfaToken } = loginRes.body;

  // mfa_pending token CANNOT call any other API endpoint.
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${mfaToken}`)).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/admin/dashboard').set('Authorization', `Bearer ${mfaToken}`)).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/dashboard').set('Authorization', `Bearer ${mfaToken}`)).status, 401);

  // Verify with valid TOTP returns normal access JWT.
  const verifyRes = await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: mfa.generateTotpCode(secret) });
  assert.equal(verifyRes.status, 200);
  assert.ok(verifyRes.body.token);
  assert.equal(verifyRes.body.user.mfaEnabled, true);
  const accessToken = verifyRes.body.token;
  assert.equal((await ctx.request().get('/api/consulting/admin/dashboard').set('Authorization', `Bearer ${accessToken}`)).status, 200);

  // Recovery code works once; reusing it fails.
  const recVerify = await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: firstRecovery });
  assert.equal(recVerify.status, 200);
  assert.equal((await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: firstRecovery })).status, 401);

  // Regenerate recovery codes requires password + TOTP code and invalidates old codes.
  const oldCode = confirmRes.body.recoveryCodes[1];
  const regen = await ctx.request()
    .post('/api/consulting/auth/mfa/recovery-codes/regenerate')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ password: PASSWORD, code: mfa.generateTotpCode(secret) });
  assert.equal(regen.status, 200);
  assert.equal(regen.body.recoveryCodes.length, 10);
  assert.equal((await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: oldCode })).status, 401);

  // Disable requires password + code; wrong password fails.
  assert.equal((await ctx.request()
    .post('/api/consulting/auth/mfa/disable')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ password: 'WrongPassword999', code: mfa.generateTotpCode(secret) })).status, 401);

  const disabled = await ctx.request()
    .post('/api/consulting/auth/mfa/disable')
    .set('Authorization', `Bearer ${accessToken}`)
    .send({ password: PASSWORD, code: mfa.generateTotpCode(secret) });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.mfaEnabled, false);

  // Disabling revokes prior JWT immediately; next password login returns access JWT directly.
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${accessToken}`)).status, 401);
  const directLogin = await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.admin.email, password: PASSWORD });
  assert.equal(directLogin.status, 200);
  assert.ok(directLogin.body.token);
  assert.equal(directLogin.body.user.mfaEnabled, false);

  // Audit logs exist for every MFA change and never contain plaintext secrets or recovery codes.
  const auditRows = await ctx.db.findMany('ct_audit_log', { entity_id: ctx.users.admin.id });
  const actions = auditRows.map((r) => r.action);
  for (const a of ['auth.mfa_setup_started', 'auth.mfa_enabled', 'auth.mfa_challenge_issued', 'auth.mfa_verified', 'auth.mfa_recovery_codes_regenerated', 'auth.mfa_disabled']) {
    assert.ok(actions.includes(a), `missing audit action ${a}`);
  }
  const dump = JSON.stringify(auditRows);
  assert.ok(!dump.includes(secret));
  assert.ok(!dump.includes(firstRecovery));
});

test('MFA locks out after 5 wrong codes even with the right code next', async () => {
  const token = await ctx.token('consultantA');
  const setupRes = await ctx.request().post('/api/consulting/auth/mfa/setup').set('Authorization', `Bearer ${token}`);
  const secret = secretFromUri(setupRes.body.otpauthUri);
  await ctx.request().post('/api/consulting/auth/mfa/confirm').set('Authorization', `Bearer ${token}`).send({ code: mfa.generateTotpCode(secret) });

  const loginRes = await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.consultantA.email, password: PASSWORD });
  const { mfaToken } = loginRes.body;

  for (let i = 0; i < 5; i += 1) {
    const wrong = await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: '000000' });
    assert.equal(wrong.status, 401);
  }
  const locked = await ctx.request().post('/api/consulting/auth/mfa/verify').send({ mfaToken, code: mfa.generateTotpCode(secret) });
  assert.equal(locked.status, 401);
  assert.match(locked.body.error.message, /locked/i);
});

test('MFA_REQUIRED_FOR_STAFF blocks staff without MFA except setup endpoints; clients remain optional', async () => {
  process.env.MFA_REQUIRED_FOR_STAFF = '1';
  const trainerToken = await ctx.token('trainer');
  const clientToken = await ctx.token('clientAdminA');

  // Client without MFA is NOT blocked.
  assert.equal((await ctx.request().get('/api/consulting/client/dashboard').set('Authorization', `Bearer ${clientToken}`)).status, 200);

  // Staff without MFA is blocked from /admin/* with 403 MFA_REQUIRED, but can check /auth/me and enroll.
  const blocked = await ctx.request().get('/api/consulting/admin/dashboard').set('Authorization', `Bearer ${trainerToken}`);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'MFA_REQUIRED');

  const me = await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${trainerToken}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.mfaEnrollmentRequired, true);

  const setupRes = await ctx.request().post('/api/consulting/auth/mfa/setup').set('Authorization', `Bearer ${trainerToken}`);
  assert.equal(setupRes.status, 200);
  const secret = secretFromUri(setupRes.body.otpauthUri);
  const confirmRes = await ctx.request().post('/api/consulting/auth/mfa/confirm').set('Authorization', `Bearer ${trainerToken}`).send({ code: mfa.generateTotpCode(secret) });
  assert.equal(confirmRes.status, 200);

  // Once enrolled, staff can access /admin/dashboard again.
  assert.equal((await ctx.request().get('/api/consulting/admin/dashboard').set('Authorization', `Bearer ${trainerToken}`)).status, 200);
  delete process.env.MFA_REQUIRED_FOR_STAFF;
});
