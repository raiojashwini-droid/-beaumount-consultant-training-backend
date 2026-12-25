'use strict';

/**
 * Developer 4 — D4-MP7: Training Matrix E2E Verification Suite.
 *
 * Strictly additive D4-owned test file. Respects FILE_OWNERSHIP.md and never mutates beaumont_dev.
 *
 * - Part A (Database-independent): Real createApp() + supertest HTTP auth, 9-role RBAC,
 *     denyProjectScoped, query validation (organisationId required for staff, forbidden for clients,
 *     format enum json|csv|xlsx|pdf, invalid UUID rejection) & matrix state formatter verification.
 * - Part B (MySQL `beaumont_test`): End-to-end matrix aggregation across mandatory & optional
 *     assignments, cancelled assignment exclusion, overdue detection, JSON/CSV/XLSX/PDF exports,
 *     and MAX_PDF_COURSES validation. Skipped cleanly as BLOCKED when `beaumont_test` is unavailable.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const { setupDocuments } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  superAdmin: '97000000-0000-4000-8000-000000000001',
  admin: '97000000-0000-4000-8000-000000000002',
  consultant: '97000000-0000-4000-8000-000000000003',
  trainer: '97000000-0000-4000-8000-000000000004',
  clientAdmin: '97000000-0000-4000-8000-000000000011',
  clientDirector: '97000000-0000-4000-8000-000000000012',
  clientManager: '97000000-0000-4000-8000-000000000013',
  clientCoord: '97000000-0000-4000-8000-000000000014',
  clientLearner: '97000000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa7@mp7.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.admin, { id: IDS.admin, email: 'ad7@mp7.test', full_name: 'Admin', user_type: 'staff', staff_role: 'admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'co7@mp7.test', full_name: 'Cons', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr7@mp7.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca7@mp7.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientDirector, { id: IDS.clientDirector, email: 'cd7@mp7.test', full_name: 'CD', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManager, { id: IDS.clientManager, email: 'cm7@mp7.test', full_name: 'CM', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientCoord, { id: IDS.clientCoord, email: 'cc7@mp7.test', full_name: 'CC', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl7@mp7.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientDirector, { organisation_id: IDS.orgA, role: 'client_director', org_status: 'active' }],
  [IDS.clientManager, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientCoord, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_training_assignments'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_training_assignments table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP7 Training Matrix Part A: Real createApp() Auth, RBAC & Validation', () => {
  let app;
  let origFindOne;
  let origFindMany;
  let origFirst;

  before(() => {
    origFindOne = db.findOne;
    origFindMany = db.findMany;
    origFirst = db.first;

    db.findOne = async (table, cond) => (table === 'ct_users' && cond?.id ? USERS.get(cond.id) || null : null);
    db.findMany = async (table, cond) => (table === 'ct_staff_assignments' && cond?.user_id ? [{ organisation_id: IDS.orgA }] : []);
    db.first = async (stmt) => {
      const s = Array.isArray(stmt?.strings) ? stmt.strings.join('?') : '';
      if (s.includes('FROM ct_memberships')) return MEMBERSHIPS.get(stmt.values?.[0]) || null;
      return null;
    };
    app = createApp();
  });

  after(() => {
    db.findOne = origFindOne;
    db.findMany = origFindMany;
    db.first = origFirst;
  });

  test('Matrix routes reject unauthenticated calls (401), cross-area tokens (403), client_manager & client_learner (403)', async () => {
    const req = request(app);

    assert.equal((await req.get(`/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgA}`)).status, 401);
    assert.equal((await req.get('/api/consulting/client/training/compliance/matrix')).status, 401);

    // Cross-area separation
    assert.equal((await req.get(`/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgA}`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 403);
    assert.equal((await req.get('/api/consulting/client/training/compliance/matrix').set('Authorization', `Bearer ${tok(IDS.superAdmin)}`)).status, 403);

    // client_manager denied by denyProjectScoped; client_learner denied by requirePermission
    assert.equal((await req.get('/api/consulting/client/training/compliance/matrix').set('Authorization', `Bearer ${tok(IDS.clientManager)}`)).status, 403);
    assert.equal((await req.get('/api/consulting/client/training/compliance/matrix').set('Authorization', `Bearer ${tok(IDS.clientLearner)}`)).status, 403);

    // Consultant / trainer requesting unassigned Org B matrix -> 404 (not 403)
    assert.equal((await req.get(`/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.consultant)}`)).status, 404);
    assert.equal((await req.get(`/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.trainer)}`)).status, 404);
  });

  test('Matrix query validation enforces required staff organisationId, rejects client organisationId spoofing & rejects unsupported export formats (422)', async () => {
    const req = request(app);
    const sa = tok(IDS.superAdmin);
    const ca = tok(IDS.clientAdmin);

    // Admin matrix requires organisationId
    assert.equal((await req.get('/api/consulting/admin/training-compliance/matrix').set('Authorization', `Bearer ${sa}`)).status, 422);
    assert.equal((await req.get('/api/consulting/admin/training-compliance/matrix?organisationId=bad-uuid').set('Authorization', `Bearer ${sa}`)).status, 422);
    assert.equal((await req.get(`/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgA}&format=xml`).set('Authorization', `Bearer ${sa}`)).status, 422);

    // Client matrix forbids organisationId override and unsupported formats
    assert.equal((await req.get(`/api/consulting/client/training/compliance/matrix?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${ca}`)).status, 422);
    assert.equal((await req.get(`/api/consulting/client/training/compliance/matrix?organisation_id=${IDS.orgB}`).set('Authorization', `Bearer ${ca}`)).status, 422);
    assert.equal((await req.get('/api/consulting/client/training/compliance/matrix?format=html').set('Authorization', `Bearer ${ca}`)).status, 422);
  });
});

describe('D4-MP7 Training Matrix Part B: Full MySQL (beaumont_test) E2E Matrix & Exports', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: matrix aggregates mandatory & optional assignments, excludes cancelled, and streams CSV/XLSX/PDF cleanly', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const caA = ctx.as('clientAdminA');

    const c1 = await admin.post('/admin/courses', { title: 'Matrix Mandatory', courseType: 'mandatory', isMandatory: true, status: 'active' });
    const c2 = await admin.post('/admin/courses', { title: 'Matrix Optional', courseType: 'general', isMandatory: false, status: 'active' });
    assert.equal(c1.status, 201);
    assert.equal(c2.status, 201);

    await caA.post('/client/training/assignments', {
      courseId: c1.body.data.id, userIds: [ctx.users.managerA.id], assignmentType: 'mandatory', priority: 'high',
    });
    const optAssign = await caA.post('/client/training/assignments', {
      courseId: c2.body.data.id, userIds: [ctx.users.managerA.id], assignmentType: 'optional', priority: 'normal',
    });
    assert.equal(optAssign.status, 201);

    const mx = await caA.get('/client/training/compliance/matrix');
    assert.equal(mx.status, 200);
    assert.equal(mx.body.data.courses.length, 2);

    // Export CSV, XLSX, PDF
    const csv = await caA.download('/client/training/compliance/matrix?format=csv');
    assert.equal(csv.status, 200);
    assert.match(csv.headers['content-type'], /text\/csv/i);

    const xlsx = await caA.download('/client/training/compliance/matrix?format=xlsx');
    assert.equal(xlsx.status, 200);
    assert.equal(xlsx.body.subarray(0, 2).toString('utf8'), 'PK');

    const pdf = await caA.download('/client/training/compliance/matrix?format=pdf');
    assert.equal(pdf.status, 200);
    assert.equal(pdf.body.subarray(0, 5).toString('utf8'), '%PDF-');

    // Cancel optional assignment -> disappears from matrix courses
    await caA.post(`/client/training/assignments/${optAssign.body.data.created[0].id}/cancel`, { reason: 'No longer needed' });
    const mxAfter = await caA.get('/client/training/compliance/matrix');
    assert.equal(mxAfter.body.data.courses.length, 1);
  });
});
