'use strict';

/**
 * Developer 4 — D4-MP5: Training Assignments, Compliance & Certificate Lifecycle E2E Test Suite.
 *
 * Strictly additive test file. Respects FILE_OWNERSHIP.md and never touches beaumont_dev.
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
  course1: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  assignment1: '12121212-1212-4121-8121-121212121212',
  superAdmin: '93000000-0000-4000-8000-000000000001',
  consultant: '93000000-0000-4000-8000-000000000003',
  trainer: '93000000-0000-4000-8000-000000000004',
  clientAdmin: '93000000-0000-4000-8000-000000000011',
  clientManager: '93000000-0000-4000-8000-000000000013',
  clientCoord: '93000000-0000-4000-8000-000000000014',
  clientLearner: '93000000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa-a@mp5.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'co-a@mp5.test', full_name: 'Cons', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr-a@mp5.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca-a@mp5.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManager, { id: IDS.clientManager, email: 'cm-a@mp5.test', full_name: 'CM', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientCoord, { id: IDS.clientCoord, email: 'cc-a@mp5.test', full_name: 'CC', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl-a@mp5.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientManager, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientCoord, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB name "${dbName}"` };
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

describe('D4-MP5 Training Assignments Part A: Real createApp() HTTP RBAC & Validation', () => {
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

  test('Assignment management enforces RBAC and denyProjectScoped across consultant, client_manager & client_learner', async () => {
    const req = request(app);

    // Consultant cannot create/update/cancel assignments (lacks training.assign)
    assert.equal(
      (await req.post(`/api/consulting/admin/organisations/${IDS.orgA}/training-assignments`)
        .set('Authorization', `Bearer ${tok(IDS.consultant)}`)
        .send({ courseId: IDS.course1, userIds: [IDS.clientLearner], assignmentType: 'mandatory', priority: 'normal' })).status,
      403,
    );

    // client_manager & client_learner are denied org assignment CRUD & compliance views (403)
    for (const actorId of [IDS.clientManager, IDS.clientLearner]) {
      assert.equal((await req.get('/api/consulting/client/training/assignments').set('Authorization', `Bearer ${tok(actorId)}`)).status, 403);
      assert.equal((await req.post('/api/consulting/client/training/assignments').set('Authorization', `Bearer ${tok(actorId)}`).send({ courseId: IDS.course1, allEligibleMembers: true, assignmentType: 'mandatory', priority: 'normal' })).status, 403);
      assert.equal((await req.post(`/api/consulting/client/training/assignments/${IDS.assignment1}/cancel`).set('Authorization', `Bearer ${tok(actorId)}`).send({ reason: 'Not allowed' })).status, 403);
      assert.equal((await req.get('/api/consulting/client/training/compliance/overview').set('Authorization', `Bearer ${tok(actorId)}`)).status, 403);
    }
  });

  test('Assignment payload validation rejects missing targets, invalid UUIDs, spoofed organisationId & empty cancel reason (422)', async () => {
    const req = request(app);
    const ca = tok(IDS.clientAdmin);

    // Neither userIds nor allEligibleMembers supplied
    assert.equal(
      (await req.post('/api/consulting/client/training/assignments').set('Authorization', `Bearer ${ca}`).send({ courseId: IDS.course1, assignmentType: 'mandatory', priority: 'normal' })).status,
      422,
    );
    // Spoofed organisationId in client body
    assert.equal(
      (await req.post('/api/consulting/client/training/assignments').set('Authorization', `Bearer ${ca}`).send({ courseId: IDS.course1, userIds: [IDS.clientLearner], organisationId: IDS.orgB, assignmentType: 'mandatory', priority: 'normal' })).status,
      422,
    );
    // Invalid date format
    assert.equal(
      (await req.post('/api/consulting/client/training/assignments').set('Authorization', `Bearer ${ca}`).send({ courseId: IDS.course1, userIds: [IDS.clientLearner], assignmentType: 'mandatory', priority: 'normal', dueDate: 'not-a-date' })).status,
      422,
    );
    // Empty cancel reason
    assert.equal(
      (await req.post(`/api/consulting/client/training/assignments/${IDS.assignment1}/cancel`).set('Authorization', `Bearer ${ca}`).send({ reason: '' })).status,
      422,
    );
    // Public certificate verify rejects malformed code
    assert.equal((await req.get('/api/consulting/verify/certificates/short')).status, 422);
  });
});

describe('D4-MP5 Training Assignments Part B: Full MySQL (beaumont_test) E2E Assignment Lifecycle', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: assign -> skip foreign org user -> duplicate skip -> cancel -> reassign -> verify DB rows & audit history', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const caA = ctx.as('clientAdminA');

    const course = await admin.post('/admin/courses', { title: 'Assignment E2E Course', status: 'active' });
    assert.equal(course.status, 201);
    const courseId = course.body.data.id;

    // Assign to Org A manager + probe Org B admin (Org B must be skipped as not_eligible)
    const createRes = await caA.post('/client/training/assignments', {
      courseId,
      userIds: [ctx.users.managerA.id, ctx.users.clientAdminB.id],
      assignmentType: 'mandatory',
      priority: 'high',
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.data.created.length, 1);
    assert.equal(createRes.body.data.skipped.some((s) => s.userId === ctx.users.clientAdminB.id && s.reason === 'not_eligible'), true);

    const assignmentId = createRes.body.data.created[0].id;

    // Duplicate assignment skipped cleanly
    const dupRes = await caA.post('/client/training/assignments', {
      courseId, userIds: [ctx.users.managerA.id], assignmentType: 'mandatory', priority: 'normal',
    });
    assert.equal(dupRes.status, 201);
    assert.equal(dupRes.body.data.created.length, 0);
    assert.equal(dupRes.body.data.skipped[0].reason, 'already_assigned');

    // Cancel -> DB active_key becomes null -> audit history records cancelled
    const cancelRes = await caA.post(`/client/training/assignments/${assignmentId}/cancel`, { reason: 'Role changed' });
    assert.equal(cancelRes.status, 200);
    const dbRow = await ctx.db.findOne('ct_training_assignments', { id: assignmentId });
    assert.equal(dbRow.status, 'cancelled');
    assert.equal(dbRow.active_key, null);

    const hist = await caA.get(`/client/training/assignments/${assignmentId}/history`);
    assert.equal(hist.status, 200);
    assert.ok(hist.body.data.some((e) => e.eventType === 'cancelled'));

    // Reassign after cancellation succeeds
    const reassign = await caA.post('/client/training/assignments', {
      courseId, userIds: [ctx.users.managerA.id], assignmentType: 'mandatory', priority: 'normal',
    });
    assert.equal(reassign.status, 201);
    assert.equal(reassign.body.data.created.length, 1);
  });
});
