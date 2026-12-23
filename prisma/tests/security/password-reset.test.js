'use strict';

// Security & integration tests for invite mail delivery and password-reset flow.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb, PASSWORD } = require('../helpers/setup');
const mail = require('../../src/core/mail');
const { nowSql, sha256 } = require('../../src/core/utils');

let ctx;

before(async () => {
  ctx = await setup();
});

beforeEach(() => {
  mail.clearOutbox();
});

after(closeDb);

function extractToken(text) {
  const match = /[?&]token=([^&\s]+)/.exec(text || '');
  assert.ok(match, 'expected a token query parameter in email link');
  return decodeURIComponent(match[1]);
}

test('invite email is sent with generic content (no org or document data) and dev token outside prod', async () => {
  const res = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/users`, {
    email: 'invited-mail@test.example',
    fullName: 'Invited Mail User',
    role: 'client_manager',
  });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.invite.delivery, 'console');
  assert.ok(res.body.data.invite.devInviteToken);

  const outbox = mail.getOutbox();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'invited-mail@test.example');
  assert.ok(!outbox[0].text.includes(ctx.orgs.A.name));
  assert.ok(!outbox[0].text.includes('client_manager'));
  assert.equal(extractToken(outbox[0].text), res.body.data.invite.devInviteToken);
});

test('forgot-password returns identical generic 200 for known and unknown emails and stores hashed token', async () => {
  const known = await ctx.request().post('/api/consulting/auth/forgot-password').send({ email: ctx.users.directorA.email });
  const unknown = await ctx.request().post('/api/consulting/auth/forgot-password').send({ email: 'nobody@test.example' });
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(known.body, unknown.body);

  const outbox = mail.getOutbox();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, ctx.users.directorA.email);
  assert.ok(!outbox[0].text.includes(ctx.orgs.A.name));

  const rawToken = extractToken(outbox[0].text);
  const row = await ctx.db.findOne('ct_user_tokens', { user_id: ctx.users.directorA.id, purpose: 'password_reset' }, null, { orderBy: ctx.db.sql`created_at DESC` });
  assert.ok(row);
  assert.equal(row.token_hash, sha256(rawToken));
  assert.notEqual(row.token_hash, rawToken);
  assert.equal(row.used_at, null);
});

test('reset-password rejects weak password, expired token, reused token, and revokes old JWTs', async () => {
  // Login before reset to capture an active JWT.
  const loginBefore = await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.directorA.email, password: PASSWORD });
  assert.equal(loginBefore.status, 200);
  const oldJwt = loginBefore.body.token;
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${oldJwt}`)).status, 200);

  // Request reset token.
  mail.clearOutbox();
  const reqRes = await ctx.request().post('/api/consulting/auth/forgot-password').send({ email: ctx.users.directorA.email });
  assert.equal(reqRes.status, 200);
  const rawToken = extractToken(mail.getOutbox()[0].text);

  // Weak password rejected (422).
  assert.equal((await ctx.request().post('/api/consulting/auth/reset-password').send({ token: rawToken, password: 'short' })).status, 422);

  // Valid reset succeeds and revokes old JWT immediately.
  const newPassword = 'NewStrongPassword456';
  const resetRes = await ctx.request().post('/api/consulting/auth/reset-password').send({ token: rawToken, password: newPassword });
  assert.equal(resetRes.status, 200);
  assert.deepEqual(resetRes.body, { reset: true });

  // Old JWT is rejected immediately (401).
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${oldJwt}`)).status, 401);

  // Reusing the same token fails (400).
  assert.equal((await ctx.request().post('/api/consulting/auth/reset-password').send({ token: rawToken, password: 'AnotherPassword789' })).status, 400);

  // Old password fails, new password succeeds.
  assert.equal((await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.directorA.email, password: PASSWORD })).status, 401);
  assert.equal((await ctx.request().post('/api/consulting/auth/login').send({ email: ctx.users.directorA.email, password: newPassword })).status, 200);

  // Expired token fails (400).
  mail.clearOutbox();
  await ctx.request().post('/api/consulting/auth/forgot-password').send({ email: ctx.users.directorA.email });
  const expiredToken = extractToken(mail.getOutbox()[0].text);
  await ctx.db.update('ct_user_tokens', { token_hash: sha256(expiredToken) }, { expires_at: nowSql(new Date(Date.now() - 60 * 1000)) });
  assert.equal((await ctx.request().post('/api/consulting/auth/reset-password').send({ token: expiredToken, password: 'ExpiredTryPassword123' })).status, 400);

  // Audit logs exist and contain no raw tokens or passwords.
  const logs = JSON.stringify(await ctx.db.findMany('ct_audit_log', { action: ['auth.password_reset_requested', 'auth.password_reset_completed'] }));
  assert.ok(logs.includes('auth.password_reset_requested'));
  assert.ok(logs.includes('auth.password_reset_completed'));
  assert.ok(!logs.includes(rawToken));
  assert.ok(!logs.includes(newPassword));
});
