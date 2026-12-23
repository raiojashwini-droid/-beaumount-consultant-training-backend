'use strict';

// Security & unit tests for strict CORS allow-list, pluggable rate-limit store, and retention logic.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { nowSql, newId } = require('../../src/core/utils');
const { configureRateLimitStore } = require('../../src/core/middleware/rateLimiter');
const { buildRetentionReport, applyUserAnonymisation } = require('../../src/scripts/retention-report');

let ctx;
let prevCorsOrigins;

before(async () => {
  prevCorsOrigins = process.env.CORS_ORIGINS;
  ctx = await setup();
});

afterEach(() => {
  if (prevCorsOrigins === undefined) delete process.env.CORS_ORIGINS;
  else process.env.CORS_ORIGINS = prevCorsOrigins;
  configureRateLimitStore(null);
});

after(closeDb);

test('CORS: allows nothing by default and grants credentials only to exact listed origins', async () => {
  delete process.env.CORS_ORIGINS;

  // Disallowed origin gets no CORS headers; preflight gets 403.
  const deniedGet = await ctx.request().get('/api/health').set('Origin', 'https://evil.example');
  assert.equal(deniedGet.status, 200);
  assert.equal(deniedGet.headers['access-control-allow-origin'], undefined);
  assert.equal(deniedGet.headers['access-control-allow-credentials'], undefined);

  const deniedPreflight = await ctx.request().options('/api/health').set('Origin', 'https://evil.example');
  assert.equal(deniedPreflight.status, 403);
  assert.equal(deniedPreflight.headers['access-control-allow-origin'], undefined);

  // Explicit allow-list grants exact origin + credentials only to listed origin.
  process.env.CORS_ORIGINS = 'https://portal.beaumont.example, https://admin.beaumont.example/';

  const allowedGet = await ctx.request().get('/api/health').set('Origin', 'https://portal.beaumont.example');
  assert.equal(allowedGet.status, 200);
  assert.equal(allowedGet.headers['access-control-allow-origin'], 'https://portal.beaumont.example');
  assert.equal(allowedGet.headers['access-control-allow-credentials'], 'true');
  assert.equal(allowedGet.headers.vary, 'Origin');

  const allowedPreflight = await ctx.request().options('/api/health').set('Origin', 'https://admin.beaumont.example');
  assert.equal(allowedPreflight.status, 204);
  assert.equal(allowedPreflight.headers['access-control-allow-origin'], 'https://admin.beaumont.example');
  assert.equal(allowedPreflight.headers['access-control-allow-credentials'], 'true');

  // Unlisted origin (including prefix lookalike) is rejected.
  const lookalike = await ctx.request().options('/api/health').set('Origin', 'https://portal.beaumont.example.evil.com');
  assert.equal(lookalike.status, 403);
  assert.equal(lookalike.headers['access-control-allow-origin'], undefined);
});

test('rate limiter accepts a pluggable custom store factory', async () => {
  const calls = [];
  configureRateLimitStore((name) => ({
    increment: async (key) => {
      calls.push(`${name}:${key}`);
      return { totalHits: 1, resetTime: new Date(Date.now() + 60_000) };
    },
    decrement: async () => {},
    resetKey: async () => {},
  }));

  const res = await ctx.request().get('/api/health');
  assert.equal(res.status, 200);
  assert.ok(calls.some((c) => c.startsWith('api:')));
});

test('retention: reports deactivated users past cutoff and archived orgs without deleting, then anonymises in transaction', async () => {
  const oldDate = nowSql(new Date(Date.now() - 400 * 24 * 60 * 60 * 1000));
  const recentDate = nowSql(new Date(Date.now() - 10 * 24 * 60 * 60 * 1000));

  const oldUserId = newId();
  const recentUserId = newId();
  await ctx.db.insert('ct_users', [
    {
      id: oldUserId, email: 'old-deactivated@test.example', full_name: 'Old Person',
      job_title: 'Manager', phone: '0123456789', password_hash: 'hash-value',
      mfa_secret_encrypted: 'v1:a:b:c', mfa_enabled_at: oldDate,
      user_type: 'client', staff_role: null, status: 'deactivated',
      token_version: 2, created_at: oldDate, updated_at: oldDate,
    },
    {
      id: recentUserId, email: 'recent-deactivated@test.example', full_name: 'Recent Person',
      user_type: 'client', staff_role: null, status: 'deactivated',
      token_version: 0, created_at: recentDate, updated_at: recentDate,
    },
  ]);
  await ctx.db.insert('ct_user_tokens', {
    id: newId(), user_id: oldUserId, purpose: 'password_reset', token_hash: 'a'.repeat(64),
    expires_at: nowSql(new Date(Date.now() + 3600_000)), created_at: oldDate,
  });
  await ctx.db.insert('ct_mfa_recovery_codes', {
    id: newId(), user_id: oldUserId, code_hash: 'b'.repeat(64), used_at: null,
  });

  // Archive Org B (must be listed for manual deletion, NEVER deleted).
  await ctx.db.update('ct_organisations', { id: ctx.orgs.B.id }, { status: 'archived', updated_at: oldDate });

  const report = await buildRetentionReport(null, { userDays: 365 });
  assert.deepEqual(report.deactivatedUsersEligible.map((u) => u.id), [oldUserId]);
  assert.equal(report.archivedOrganisations.length, 1);
  assert.equal(report.archivedOrganisations[0].id, ctx.orgs.B.id);
  assert.equal(report.archivedOrganisations[0].action, 'manual_review_for_deletion');

  // Report-only must NOT mutate data.
  assert.equal((await ctx.db.findOne('ct_users', { id: oldUserId })).email, 'old-deactivated@test.example');

  // Apply anonymisation -> old user anonymised, recent untouched, archived org still exists, audit written.
  const applied = await applyUserAnonymisation(null, { userDays: 365 });
  assert.equal(applied.anonymisedCount, 1);
  assert.deepEqual(applied.anonymisedIds, [oldUserId]);

  const oldAfter = await ctx.db.findOne('ct_users', { id: oldUserId });
  assert.equal(oldAfter.email, `anonymised-${oldUserId}@deleted.local`);
  assert.equal(oldAfter.full_name, 'Removed User');
  assert.equal(oldAfter.job_title, null);
  assert.equal(oldAfter.phone, null);
  assert.equal(oldAfter.password_hash, null);
  assert.equal(oldAfter.mfa_secret_encrypted, null);
  assert.equal(oldAfter.mfa_enabled_at, null);
  assert.equal(oldAfter.token_version, 3);

  const openTokens = await ctx.db.findMany('ct_user_tokens', { user_id: oldUserId, used_at: null });
  const openCodes = await ctx.db.findMany('ct_mfa_recovery_codes', { user_id: oldUserId, used_at: null });
  assert.equal(openTokens.length, 0);
  assert.equal(openCodes.length, 0);

  assert.equal((await ctx.db.findOne('ct_users', { id: recentUserId })).email, 'recent-deactivated@test.example');
  assert.ok(await ctx.db.findOne('ct_organisations', { id: ctx.orgs.B.id }));
  assert.ok(await ctx.db.findOne('ct_audit_log', { action: 'retention.user_anonymised', entity_id: oldUserId }));

  // Re-running report is idempotent (already-anonymised user no longer eligible).
  const reportAfter = await buildRetentionReport(null, { userDays: 365 });
  assert.equal(reportAfter.deactivatedUsersEligible.length, 0);
});
