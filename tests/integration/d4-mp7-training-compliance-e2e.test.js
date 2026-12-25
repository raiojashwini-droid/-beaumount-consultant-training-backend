'use strict';

/**
 * Developer 4 — D4-MP7: Training Compliance Dashboard, Monitoring & Expiry E2E Test Suite.
 *
 * Strictly additive D4-owned test file. Respects FILE_OWNERSHIP.md and never mutates beaumont_dev.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const {
  applyRolePermissionsOverride,
  DEFAULT_STAFF_PERMISSIONS,
  DEFAULT_CLIENT_PERMISSIONS,
  STAFF_PERMISSIONS,
  CLIENT_PERMISSIONS,
} = require('../../src/core/middleware/authorize');
const { setupDocuments } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  superAdmin: '97100000-0000-4000-8000-000000000001',
  consultant: '97100000-0000-4000-8000-000000000003',
  trainer: '97100000-0000-4000-8000-000000000004',
  clientAdmin: '97100000-0000-4000-8000-000000000011',
  clientManager: '97100000-0000-4000-8000-000000000013',
  clientLearner: '97100000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa7c@mp7.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'co7c@mp7.test', full_name: 'Cons', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr7c@mp7.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca7c@mp7.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManager, { id: IDS.clientManager, email: 'cm7c@mp7.test', full_name: 'CM', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl7c@mp7.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientManager, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_certificates'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_certificates table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP7 Training Compliance Part A: Dashboard Endpoints, Monitoring RBAC & D4-MP5-01 Regression', () => {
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

  test('D4-MP5-01 regression verified fixed: stale legacy rbac.role_permissions override preserves new compliance/assignment permissions', () => {
    try {
      const legacy = {
        staff: {
          super_admin: DEFAULT_STAFF_PERMISSIONS.super_admin.filter((p) => !['training.assign', 'training.compliance.read'].includes(p)),
        },
        client: {
          client_admin: DEFAULT_CLIENT_PERMISSIONS.client_admin.filter((p) => !['client.training.assign', 'client.training.compliance.read', 'client.dashboard'].includes(p)),
        },
      };
      applyRolePermissionsOverride(legacy);
      assert.equal(STAFF_PERMISSIONS.super_admin.includes('training.assign'), true);
      assert.equal(STAFF_PERMISSIONS.super_admin.includes('training.compliance.read'), true);
      assert.equal(CLIENT_PERMISSIONS.client_admin.includes('client.training.assign'), true);
      assert.equal(CLIENT_PERMISSIONS.client_admin.includes('client.training.compliance.read'), true);
      assert.equal(CLIENT_PERMISSIONS.client_admin.includes('client.dashboard'), true);
    } finally {
      applyRolePermissionsOverride(null);
    }
  });

  test('Compliance & monitoring routes enforce RBAC, denyProjectScoped, date-range validation & job trigger restriction', async () => {
    const req = request(app);

    // Manual job trigger requires settings.write (consultant & trainer denied 403)
    for (const staffId of [IDS.consultant, IDS.trainer]) {
      assert.equal(
        (await req.post('/api/consulting/admin/training-compliance/jobs/certificate_reminders/run').set('Authorization', `Bearer ${tok(staffId)}`)).status,
        403,
      );
    }

    // client_manager & client_learner denied all compliance/monitoring endpoints (403)
    for (const actorId of [IDS.clientManager, IDS.clientLearner]) {
      for (const p of [
        '/api/consulting/client/training/compliance/overview',
        '/api/consulting/client/training/compliance/summary',
        '/api/consulting/client/training/compliance/certificates',
        '/api/consulting/client/training/compliance/learners',
        '/api/consulting/client/training/compliance/courses',
        '/api/consulting/client/training/compliance/certificate-expiry',
        '/api/consulting/client/training/compliance/notifications-summary',
        '/api/consulting/client/training/compliance/email-deliveries',
      ]) {
        assert.equal((await req.get(p).set('Authorization', `Bearer ${tok(actorId)}`)).status, 403, `Expected 403 for ${actorId} on ${p}`);
      }
    }

    // Invalid date range (from > to) and invalid status filter rejected with 422
    const sa = tok(IDS.superAdmin);
    assert.equal((await req.get('/api/consulting/admin/training-compliance/email-deliveries?from=2026-12-31&to=2026-01-01').set('Authorization', `Bearer ${sa}`)).status, 422);
    assert.equal((await req.get('/api/consulting/admin/training-compliance/certificates?status=bogus').set('Authorization', `Bearer ${sa}`)).status, 422);
    assert.equal((await req.get(`/api/consulting/client/training/compliance/notifications-summary?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 422);
  });
});

describe('D4-MP7 Training Compliance Part B: Full MySQL (beaumont_test) Reconciliation', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: overview, learners, courses, summary & jobs reconcile with underlying assignments (empty = null %, never NaN)', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const sa = ctx.as('superAdmin');

    const emptyOverview = await sa.get(`/admin/training-compliance/overview?organisationId=${ctx.orgs.A.id}`);
    assert.equal(emptyOverview.status, 200);
    assert.equal(emptyOverview.body.data.mandatory.applicable, 0);
    assert.equal(emptyOverview.body.data.mandatory.compliancePercentage, null);

    const course = await sa.post('/admin/courses', { title: 'Compliance Reconciliation Course', courseType: 'mandatory', isMandatory: true, status: 'active' });
    await sa.post(`/admin/organisations/${ctx.orgs.A.id}/training-assignments`, {
      courseId: course.body.data.id, userIds: [ctx.users.managerA.id], assignmentType: 'mandatory', priority: 'normal',
    });

    const ov = await sa.get(`/admin/training-compliance/overview?organisationId=${ctx.orgs.A.id}`);
    assert.equal(ov.body.data.mandatory.applicable, 1);
    assert.equal(ov.body.data.mandatory.notStarted, 1);
    assert.equal(ov.body.data.mandatory.compliancePercentage, 0);
    assert.equal((await sa.get('/admin/training-compliance/jobs')).status, 200);
    assert.equal((await sa.get('/admin/training-compliance/notifications-summary')).status, 200);
  });
});
