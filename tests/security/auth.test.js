'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { setup, closeDb, PASSWORD } = require('../helpers/setup');

let ctx;
before(async () => { ctx = await setup(); });
after(closeDb);

const login = (email, password) => ctx.request().post('/api/consulting/auth/login').send({ email, password });
const me = (token) => ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${token}`);

test('missing, malformed and forged tokens are rejected', async () => {
  assert.equal((await ctx.request().get('/api/consulting/client/projects')).status, 401);
  assert.equal((await me('not-a-jwt')).status, 401);

  const forged = jwt.sign({ tv: 0 }, 'a-different-secret-entirely-000000000000', {
    subject: ctx.users.superAdmin.id, audience: 'beaumont-consulting', expiresIn: '1h',
  });
  assert.equal((await me(forged)).status, 401);

  const unsigned = jwt.sign({ tv: 0, sub: ctx.users.superAdmin.id, aud: 'beaumont-consulting' }, null, { algorithm: 'none' });
  assert.equal((await me(unsigned)).status, 401);
});

test('wrong password and unknown email give the same response', async () => {
  const wrong = await login(ctx.users.directorA.email, 'WrongPassword999');
  const unknown = await login('nobody@test.example', 'WrongPassword999');
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(wrong.body, unknown.body);
});

test('login is case-insensitive on email and returns session summary', async () => {
  const res = await login(ctx.users.clientAdminA.email.toUpperCase(), PASSWORD);
  assert.equal(res.status, 200);
  assert.equal(res.body.user.organisation.id, ctx.orgs.A.id);
  assert.equal(res.body.user.clientRole, 'client_admin');
  assert.ok(res.body.user.permissions.includes('client.users.manage'));
  assert.equal(res.body.user.passwordHash, undefined);
});

test('account locks after 5 failed attempts, even with the right password', async () => {
  const email = ctx.users.trainingCoordA.email;
  for (let i = 0; i < 5; i += 1) assert.equal((await login(email, 'WrongPassword999')).status, 401);
  const res = await login(email, PASSWORD);
  assert.equal(res.status, 401);
  assert.match(res.body.error.message, /locked/i);
});

test('deactivating a user revokes their existing token immediately', async () => {
  const token = (await login(ctx.users.directorA.email, PASSWORD)).body.token;
  assert.equal((await me(token)).status, 200);
  const res = await ctx.as('admin').patch(`/admin/organisations/${ctx.orgs.A.id}/users/${ctx.users.directorA.id}`, { status: 'deactivated' });
  assert.equal(res.status, 200);
  assert.equal((await me(token)).status, 401);
  assert.equal((await login(ctx.users.directorA.email, PASSWORD)).status, 401);
});

test('logout revokes the token', async () => {
  const token = (await login(ctx.users.managerA.email, PASSWORD)).body.token;
  const out = await ctx.request().post('/api/consulting/auth/logout').set('Authorization', `Bearer ${token}`);
  assert.equal(out.status, 204);
  assert.equal((await me(token)).status, 401);
});

test('archiving an organisation blocks its users', async () => {
  const token = (await login(ctx.users.clientAdminB.email, PASSWORD)).body.token;
  const res = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/archive`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.status, 'archived');
  assert.equal((await me(token)).status, 401);
  assert.equal((await login(ctx.users.clientAdminB.email, PASSWORD)).status, 401);
});

test('errors do not leak internals', async () => {
  const bad = await ctx.request().post('/api/consulting/auth/login').set('Content-Type', 'application/json').send('{"email":');
  assert.equal(bad.status, 400);
  assert.doesNotMatch(JSON.stringify(bad.body), /at |\\src\\|\/src\/|SyntaxError/);
  const missing = await ctx.request().get('/api/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers['x-powered-by'], undefined);
});

test('failed and successful logins are audit-logged without secrets', async () => {
  const rows = await ctx.db.findMany('ct_audit_log', { action: ['auth.login', 'auth.login_failed'] });
  assert.ok(rows.some((r) => r.action === 'auth.login'));
  assert.ok(rows.some((r) => r.action === 'auth.login_failed'));
  const all = JSON.stringify(await ctx.db.findMany('ct_audit_log', {}));
  assert.ok(!all.includes(PASSWORD) && !all.includes('WrongPassword999'), 'a password value was written to the audit log');
  assert.doesNotMatch(all, /\$2[aby]\$/); // no bcrypt hashes
  assert.doesNotMatch(all, /eyJ[A-Za-z0-9_-]+\./); // no JWTs
});
