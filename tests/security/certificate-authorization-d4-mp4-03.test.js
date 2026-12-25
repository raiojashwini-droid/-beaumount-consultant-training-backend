'use strict';

/**
 * Security Regression Suite — D4-MP4-03: Client Certificate Authorization Policy.
 *
 * Proves against real MySQL (`beaumont_test`) and mounted Express app:
 *  - Unauthenticated requests -> 401
 *  - Staff hitting client certificate route -> 403; hitting admin compliance certificates -> 200
 *  - Client Manager (project-scoped, default permissions):
 *      * NEVER sees colleagues' or anonymous guest certificates (returns [] when manager has none,
 *        returns ONLY manager's own certificate when manager holds one)
 *      * Receives 404 on colleague certificate detail/download
 *      * Continues receiving 403 on org-wide compliance matrix & compliance certificates
 *  - Unauthorized Client Manager (with client.training.certificates.self.read revoked) -> 403
 *  - Client Admin / Director / Training Coordinator -> sees all Org A certificates, ZERO Org B certificates
 *  - Client Learner -> sees ONLY own certificate, 404 on colleagues' certificates
 *  - Cross-organisation Org B users -> ZERO Org A certificates, 404 on Org A IDs
 *  - Query-parameter spoofing (?organisationId=, ?userId=) -> 422
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { newId, nowSql, todaySql } = require('../../src/core/utils');
const {
  applyRolePermissionsOverride,
  DEFAULT_CLIENT_PERMISSIONS,
} = require('../../src/core/middleware/authorize');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
let learnerA1;
let learnerA2;
let learnerB1;
let directorA;
let courseId;
let certLearnerA1Id;
let certLearnerA2Id;
let certGuestAId;
let certManagerAId;
let certLearnerB1Id;

async function addClientUser(key, orgId, role) {
  const t = nowSql();
  const row = {
    id: newId(),
    email: `${key.toLowerCase()}-mp403@test.example`,
    full_name: `${key} User`,
    password_hash: ctx.users.clientAdminA.password_hash,
    user_type: 'client',
    staff_role: null,
    status: 'active',
    created_at: t,
    updated_at: t,
  };
  await ctx.db.insert('ct_users', row);
  await ctx.db.insert('ct_memberships', {
    id: newId(),
    organisation_id: orgId,
    user_id: row.id,
    role,
    created_at: t,
    updated_at: t,
  });
  ctx.users[key] = row;
  return row;
}

async function seedCert({ orgId, userId, num }) {
  const id = newId();
  const now = nowSql();
  await ctx.db.insert('ct_certificates', {
    id,
    organisation_id: orgId,
    booking_id: null,
    certificate_number: num,
    issued_at: now,
    document_id: null,
    user_id: userId,
    course_id: courseId,
    source: 'elearning',
    source_attempt_id: null,
    completed_at: now,
    expiry_date: todaySql(365),
    verification_code: `verify_${id.replace(/-/g, '')}`,
    pdf_status: 'pending',
    pdf_attempts: 0,
  });
  return id;
}

describe('D4-MP4-03 Certificate Authorization Policy & Role/Permission Matrix', () => {
  before(async () => {
    ctx = await setup();
    learnerA1 = await addClientUser('certLearnerA1', ctx.orgs.A.id, 'client_learner');
    learnerA2 = await addClientUser('certLearnerA2', ctx.orgs.A.id, 'client_learner');
    learnerB1 = await addClientUser('certLearnerB1', ctx.orgs.B.id, 'client_learner');
    directorA = await addClientUser('certDirectorA', ctx.orgs.A.id, 'client_director');

    const cRes = await ctx.as('admin').post('/admin/courses', {
      title: 'MP4-03 Safeguarding Compliance',
      status: 'active',
      isMandatory: true,
    });
    assert.equal(cRes.status, 201, JSON.stringify(cRes.body));
    courseId = cRes.body.data.id;

    // Seed colleague + guest certificates in Org A, and 1 certificate in Org B.
    // Intentionally do NOT give managerA a certificate yet so we prove [] first.
    certLearnerA1Id = await seedCert({ orgId: ctx.orgs.A.id, userId: learnerA1.id, num: 'BC-2026-90001' });
    certLearnerA2Id = await seedCert({ orgId: ctx.orgs.A.id, userId: learnerA2.id, num: 'BC-2026-90002' });
    certGuestAId = await seedCert({ orgId: ctx.orgs.A.id, userId: null, num: 'BC-2026-90003' });
    certLearnerB1Id = await seedCert({ orgId: ctx.orgs.B.id, userId: learnerB1.id, num: 'BC-2026-90004' });
  });

  after(async () => {
    applyRolePermissionsOverride(null);
    await closeDb();
  });

  test('1. Unauthenticated caller receives 401; staff caller on client endpoint receives 403', async () => {
    const unauth = await ctx.request().get('/api/consulting/client/training/certificates');
    assert.equal(unauth.status, 401);

    const staffOnClient = await ctx.as('superAdmin').get('/client/training/certificates');
    assert.equal(staffOnClient.status, 403);

    const adminAuthorized = await ctx.as('superAdmin').get(`/admin/training-compliance/certificates?organisationId=${ctx.orgs.A.id}`);
    assert.equal(adminAuthorized.status, 200);
    assert.equal(adminAuthorized.body.data.length, 3);
  });

  test('2. Client Manager with NO own certificates receives empty [] — NEVER sees colleagues or guest certificates', async () => {
    const res = await ctx.as('managerA').get('/client/training/certificates');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data, []);

    // Compliance matrix & compliance certificates remain strictly 403 for client_manager
    assert.equal((await ctx.as('managerA').get('/client/training/compliance/matrix')).status, 403);
    assert.equal((await ctx.as('managerA').get('/client/training/compliance/certificates')).status, 403);

    // Direct IDOR probes on colleagues' certificates return 404
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certLearnerA1Id}`)).status, 404);
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certLearnerA1Id}/download`)).status, 404);
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certGuestAId}`)).status, 404);
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certLearnerB1Id}`)).status, 404);
  });

  test('3. Client Manager WITH own certificate sees ONLY their own certificate — zero colleague leakage', async () => {
    certManagerAId = await seedCert({ orgId: ctx.orgs.A.id, userId: ctx.users.managerA.id, num: 'BC-2026-90005' });

    const res = await ctx.as('managerA').get('/client/training/certificates');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.data.map((c) => c.id), [certManagerAId]);

    // Own certificate detail succeeds (200), colleague still 404
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certManagerAId}`)).status, 200);
    assert.equal((await ctx.as('managerA').get(`/client/training/certificates/${certLearnerA1Id}`)).status, 404);
  });

  test('4. Unauthorized Client Manager (lacking client.training.certificates.self.read) receives 403', async () => {
    try {
      applyRolePermissionsOverride({
        client: {
          client_manager: DEFAULT_CLIENT_PERMISSIONS.client_manager.filter(
            (p) => p !== 'client.training.certificates.self.read',
          ),
        },
        knownPermissions: {
          staff: [],
          client: Object.values(DEFAULT_CLIENT_PERMISSIONS).flat(),
        },
      });
      const res = await ctx.as('managerA').get('/client/training/certificates');
      assert.equal(res.status, 403);
    } finally {
      applyRolePermissionsOverride(null);
    }
  });

  test('5. Authorized org-wide client roles (client_admin, client_director, client_training_coordinator) see all Org A certs and ZERO Org B certs', async () => {
    const expectedOrgAIds = [certLearnerA1Id, certLearnerA2Id, certGuestAId, certManagerAId].sort();
    for (const key of ['clientAdminA', 'certDirectorA', 'trainingCoordA']) {
      const res = await ctx.as(key).get('/client/training/certificates');
      assert.equal(res.status, 200, key);
      const gotIds = res.body.data.map((c) => c.id).sort();
      assert.deepEqual(gotIds, expectedOrgAIds, `${key} must see all 4 Org A certs and none from Org B`);
      assert.ok(!gotIds.includes(certLearnerB1Id), `${key} must never see Org B certificates`);
    }
  });

  test('6. Authorized learner sees ONLY own certificate; Org B users see ZERO Org A certificates', async () => {
    const l1 = await ctx.as('certLearnerA1').get('/client/training/certificates');
    assert.equal(l1.status, 200);
    assert.deepEqual(l1.body.data.map((c) => c.id), [certLearnerA1Id]);
    assert.equal((await ctx.as('certLearnerA1').get(`/client/training/certificates/${certLearnerA2Id}`)).status, 404);

    // Org B admin sees ONLY Org B cert (1), never Org A
    const orgBAdmin = await ctx.as('clientAdminB').get('/client/training/certificates');
    assert.equal(orgBAdmin.status, 200);
    assert.deepEqual(orgBAdmin.body.data.map((c) => c.id), [certLearnerB1Id]);

    // Org B learner sees ONLY Org B learner's cert, 404 on Org A
    const orgBLearner = await ctx.as('certLearnerB1').get('/client/training/certificates');
    assert.equal(orgBLearner.status, 200);
    assert.deepEqual(orgBLearner.body.data.map((c) => c.id), [certLearnerB1Id]);
    assert.equal((await ctx.as('certLearnerB1').get(`/client/training/certificates/${certLearnerA1Id}`)).status, 404);
  });

  test('7. Query-parameter spoofing (?organisationId=, ?userId=) is strictly rejected with 422', async () => {
    for (const key of ['managerA', 'certLearnerA1', 'clientAdminA']) {
      assert.equal(
        (await ctx.as(key).get(`/client/training/certificates?organisationId=${ctx.orgs.B.id}`)).status,
        422,
        `${key} spoofing organisationId must be 422`,
      );
      assert.equal(
        (await ctx.as(key).get(`/client/training/certificates?userId=${learnerA1.id}`)).status,
        422,
        `${key} spoofing userId must be 422`,
      );
    }
  });
});
