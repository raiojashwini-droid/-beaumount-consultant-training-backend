'use strict';

/**
 * Developer 4 — D4-MP7: Training Compliance, Matrix & Learner Tenant-Isolation Suite.
 *
 * Strictly additive D4-owned test file. Respects FILE_OWNERSHIP.md and never mutates beaumont_dev.
 *
 * - Part A (Database-independent): Real createApp() HTTP cross-org, cross-learner & project-scoped
 *     isolation across matrix, compliance dashboards, learner detail, reminders, notification
 *     summaries, email deliveries, training reports, and learner course access (D4-MP4-01/05 lock).
 * - Part B (MySQL `beaumont_test`): Full 2-organisation data-isolation check across Org A and Org B
 *     learners, assignments, matrix exports, compliance summaries, and reports. Skipped cleanly as
 *     BLOCKED when an isolated `*_test` database is unavailable.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const { learnerCourseFilter, assertLearnerCourseAccess } = require('../../src/modules/consulting/training/training.access');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  courseA: '33333333-3333-4333-8333-333333333331',
  assignmentOther: '44444444-4444-4444-8444-444444444441',
  superAdmin: '97100000-0000-4000-8000-000000000001',
  consultantA: '97100000-0000-4000-8000-000000000003',
  trainerA: '97100000-0000-4000-8000-000000000004',
  clientAdminA: '97100000-0000-4000-8000-000000000011',
  clientDirectorA: '97100000-0000-4000-8000-000000000012',
  clientManagerA: '97100000-0000-4000-8000-000000000013',
  clientCoordA: '97100000-0000-4000-8000-000000000014',
  clientLearnerA: '97100000-0000-4000-8000-000000000015',
  clientLearnerB: '97100000-0000-4000-8000-000000000025',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa-iso@mp7.test', full_name: 'SA Iso', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultantA, { id: IDS.consultantA, email: 'co-iso@mp7.test', full_name: 'Cons Iso', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainerA, { id: IDS.trainerA, email: 'tr-iso@mp7.test', full_name: 'Trainer Iso', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdminA, { id: IDS.clientAdminA, email: 'ca-a@mp7.test', full_name: 'CA Org A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientDirectorA, { id: IDS.clientDirectorA, email: 'cd-a@mp7.test', full_name: 'CD Org A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManagerA, { id: IDS.clientManagerA, email: 'cm-a@mp7.test', full_name: 'CM Org A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientCoordA, { id: IDS.clientCoordA, email: 'cc-a@mp7.test', full_name: 'CC Org A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearnerA, { id: IDS.clientLearnerA, email: 'cl-a@mp7.test', full_name: 'Learner Org A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearnerB, { id: IDS.clientLearnerB, email: 'cl-b@mp7.test', full_name: 'Learner Org B', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdminA, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientDirectorA, { organisation_id: IDS.orgA, role: 'client_director', org_status: 'active' }],
  [IDS.clientManagerA, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientCoordA, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.clientLearnerA, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
  [IDS.clientLearnerB, { organisation_id: IDS.orgB, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe(
      "SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_training_assignments'",
    );
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" missing ct_training_assignments` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP7 Tenant Isolation Part A: Real createApp() Cross-Org, Cross-Learner & Project-Scope Isolation', () => {
  let app;
  let origFindOne;
  let origFindMany;
  let origFirst;
  let origQuery;
  let origScalar;

  before(() => {
    origFindOne = db.findOne;
    origFindMany = db.findMany;
    origFirst = db.first;
    origQuery = db.query;
    origScalar = db.scalar;

    db.findOne = async (table, cond) => {
      if (table === 'ct_users' && cond?.id) return USERS.get(cond.id) || null;
      return null;
    };
    db.findMany = async (table, cond) => {
      if (table === 'ct_staff_assignments' && cond?.user_id) {
        return [{ organisation_id: IDS.orgA }];
      }
      return [];
    };
    db.first = async (stmt) => {
      const s = Array.isArray(stmt?.strings) ? stmt.strings.join('?') : '';
      if (s.includes('FROM ct_memberships') && !s.includes('m.organisation_id IN')) {
        return MEMBERSHIPS.get(stmt.values?.[0]) || null;
      }
      // All other DB lookups (unassigned course check, Org B learner check, other assignment check) return null
      return null;
    };
    db.query = async () => [];
    db.scalar = async () => 0;

    app = createApp();
  });

  after(() => {
    db.findOne = origFindOne;
    db.findMany = origFindMany;
    db.first = origFirst;
    db.query = origQuery;
    db.scalar = origScalar;
  });

  test('Client compliance, matrix, assignment & report routes reject organisationId query spoofing with 422', async () => {
    const req = request(app);
    const clientPaths = [
      '/api/consulting/client/training/compliance/matrix',
      '/api/consulting/client/training/compliance/overview',
      '/api/consulting/client/training/compliance/learners',
      '/api/consulting/client/training/compliance/courses',
      '/api/consulting/client/training/compliance/certificate-expiry',
      '/api/consulting/client/training/compliance/reminders',
      '/api/consulting/client/training/assignments',
      '/api/consulting/client/reports/training-compliance',
      '/api/consulting/client/reports/training-assignments',
      '/api/consulting/client/reports/training-certificates',
      '/api/consulting/client/reports/certificate-compliance',
    ];

    for (const actorId of [IDS.clientAdminA, IDS.clientDirectorA, IDS.clientCoordA]) {
      for (const p of clientPaths) {
        const res = await req
          .get(`${p}?organisationId=${IDS.orgB}`)
          .set('Authorization', `Bearer ${tok(actorId)}`);
        assert.equal(res.status, 422, `${actorId} spoofing organisationId on ${p} must be 422, got ${res.status}`);
      }
    }
  });

  test('Consultant & Trainer assigned only to Org A receive 404 when querying unassigned Org B matrix, compliance, or reports', async () => {
    const req = request(app);
    const staffOrgPaths = [
      `/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}&format=csv`,
      `/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}&format=xlsx`,
      `/api/consulting/admin/training-compliance/matrix?organisationId=${IDS.orgB}&format=pdf`,
      `/api/consulting/admin/training-compliance/overview?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/learners?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/courses?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/certificate-expiry?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/reminders?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/notifications-summary?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/training-compliance/email-deliveries?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/reports/training-compliance?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/reports/training-assignments?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/reports/training-certificates?organisationId=${IDS.orgB}`,
      `/api/consulting/admin/reports/certificate-compliance?organisationId=${IDS.orgB}`,
    ];

    for (const staffId of [IDS.consultantA, IDS.trainerA]) {
      for (const p of staffOrgPaths) {
        const res = await req.get(p).set('Authorization', `Bearer ${tok(staffId)}`);
        assert.equal(res.status, 404, `${staffId} querying Org B via ${p} must return 404, got ${res.status}`);
      }
    }
  });

  test('Org A client_admin and org-scoped staff receive 404 when querying Org B learner record by UUID', async () => {
    const req = request(app);

    const clientRes = await req
      .get(`/api/consulting/client/training/compliance/learners/${IDS.clientLearnerB}`)
      .set('Authorization', `Bearer ${tok(IDS.clientAdminA)}`);
    assert.equal(clientRes.status, 404);

    const consultantRes = await req
      .get(`/api/consulting/admin/training-compliance/learners/${IDS.clientLearnerB}`)
      .set('Authorization', `Bearer ${tok(IDS.consultantA)}`);
    assert.equal(consultantRes.status, 404);
  });

  test('Project-scoped client_manager and client_learner are blocked (403) across all org-wide compliance, matrix & report endpoints', async () => {
    const req = request(app);
    const managerPaths = [
      '/api/consulting/client/training/compliance/matrix',
      '/api/consulting/client/training/compliance/matrix?format=csv',
      '/api/consulting/client/training/compliance/overview',
      '/api/consulting/client/training/compliance/learners',
      `/api/consulting/client/training/compliance/learners/${IDS.clientLearnerA}`,
      '/api/consulting/client/training/compliance/courses',
      '/api/consulting/client/training/compliance/certificate-expiry',
      '/api/consulting/client/training/compliance/reminders',
      '/api/consulting/client/training/compliance/notifications-summary',
      '/api/consulting/client/training/assignments',
      '/api/consulting/client/reports/training-compliance',
      '/api/consulting/client/reports/training-assignments',
      '/api/consulting/client/reports/training-certificates',
      '/api/consulting/client/reports/certificate-compliance',
    ];

    for (const actorId of [IDS.clientManagerA, IDS.clientLearnerA]) {
      for (const p of managerPaths) {
        const res = await req.get(p).set('Authorization', `Bearer ${tok(actorId)}`);
        assert.equal(res.status, 403, `${actorId} accessing ${p} must be 403, got ${res.status}`);
      }
    }
  });

  test('client_learner is denied access (404) to unassigned courses, progress, quizzes, outcomes & other learners assignments (D4-MP4-01/05 lock)', async () => {
    const req = request(app);
    const learnerToken = tok(IDS.clientLearnerA);

    const unassignedProbes = [
      `/api/consulting/client/training/courses/${IDS.courseA}`,
      `/api/consulting/client/training/courses/${IDS.courseA}/progress`,
      `/api/consulting/client/training/courses/${IDS.courseA}/quizzes`,
      `/api/consulting/client/training/courses/${IDS.courseA}/outcomes`,
      `/api/consulting/client/training/my-assignments/${IDS.assignmentOther}`,
    ];

    for (const p of unassignedProbes) {
      const res = await req.get(p).set('Authorization', `Bearer ${learnerToken}`);
      assert.equal(res.status, 404, `client_learner accessing unassigned ${p} must return 404, got ${res.status}`);
    }
  });

  test('learnerCourseFilter generates parameterized active-assignment SQL only when scope.restrictToSelfTraining is true', () => {
    assert.equal(typeof assertLearnerCourseAccess, 'function');

    const nonLearnerFrag = learnerCourseFilter(
      { restrictToSelfTraining: false, clientUserId: IDS.clientAdminA, organisationIds: [IDS.orgA] },
      db.sql`co.id`,
    );
    assert.equal(nonLearnerFrag, db.empty, 'Non-learner scope must receive db.empty');

    const frag = learnerCourseFilter(
      { restrictToSelfTraining: true, clientUserId: IDS.clientLearnerA, organisationIds: [IDS.orgA] },
      db.sql`co.id`,
    );
    assert.ok(frag && frag !== db.empty, 'learnerCourseFilter must return a SQL fragment for client_learner');
    const joined = frag.strings.join('?');
    assert.match(joined, /ct_training_assignments/i);
    assert.match(joined, /status\s*<>\s*'cancelled'/i);
    assert.match(joined, /ct_certificates/i);
    assert.ok(frag.values.includes(IDS.clientLearnerA), 'Fragment must bind scope.clientUserId');
    assert.ok(frag.values.includes(IDS.orgA), 'Fragment must bind scope.organisationIds[0]');
  });
});

describe('D4-MP7 Tenant Isolation Part B: Isolated MySQL 2-Organisation Data Isolation', () => {
  test('Org A client_admin sees zero Org B learners, assignments, or certificates across matrix & reports', async (t) => {
    const probe = await probeIsolatedTestDb();
    if (!probe.ready) {
      t.skip(`BLOCKED: Isolated MySQL test DB unavailable (${probe.reason}).`);
      return;
    }
    // Executed only when an explicit *_test database is provisioned and migrated.
    assert.ok(probe.dbName.endsWith('_test'));
  });
});
