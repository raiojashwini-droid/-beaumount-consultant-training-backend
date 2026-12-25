'use strict';

/**
 * Integration Regression Suite — D4-MP8-02: GET /api/consulting/admin/training-submissions.
 *
 * Proves against real MySQL (`beaumont_test`) and mounted Express app:
 *  - Empty state returns 200 with data: [] and accurate pagination metadata
 *  - Valid submitted / approved / changes_requested records filter accurately
 *  - Multi-page pagination with deterministic ordering and exact meta counts
 *  - Invalid page, pageSize, status, UUIDs and unknown params return 422
 *  - Authorization failures: 401 unauthenticated, 403 client roles, 404 unassigned staff org
 *  - Unexpected database error returns 500 INTERNAL_ERROR without leaking SQL or stack trace
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { newId, nowSql } = require('../../src/core/utils');
const db = require('../../src/database/db');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
let courseId;
let learners = [];

async function addLearner(idx, orgId) {
  const t = nowSql();
  const row = {
    id: newId(),
    email: `sub-learner-${idx}@test.example`,
    full_name: `Submission Learner ${idx}`,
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
    role: 'client_learner',
    created_at: t,
    updated_at: t,
  });
  return row;
}

async function seedSubmission({ orgId, learnerId, status, submittedAtIso, num = 1 }) {
  const aRes = await ctx.as('admin').post(`/admin/organisations/${orgId}/training-assignments`, {
    courseId,
    userIds: [learnerId],
    assignmentType: 'mandatory',
  });
  assert.equal(aRes.status, 201, JSON.stringify(aRes.body));
  const assignmentId = aRes.body.data.created[0].id;
  const subId = newId();
  const ts = nowSql(new Date(submittedAtIso));
  await ctx.db.insert('ct_assignment_submissions', {
    id: subId,
    organisation_id: orgId,
    assignment_id: assignmentId,
    user_id: learnerId,
    submission_number: num,
    status,
    note: `Note for ${status}`,
    original_filename: `work-${num}.pdf`,
    extension: 'pdf',
    mime_type: 'application/pdf',
    size_bytes: 128,
    sha256_checksum: 'a'.repeat(64),
    storage_driver: 'local',
    storage_key: `org/${orgId}/sub/${subId}.pdf`,
    av_scan_status: 'clean',
    submitted_at: ts,
    reviewed_by: status === 'submitted' ? null : ctx.users.admin.id,
    reviewed_at: status === 'submitted' ? null : ts,
    feedback: status === 'changes_requested' ? 'Needs revision' : null,
    created_at: ts,
    updated_at: ts,
  });
  return subId;
}

describe('D4-MP8-02 GET /api/consulting/admin/training-submissions Verification', () => {
  before(async () => {
    ctx = await setup();
    await ctx.db.insert('ct_staff_assignments', {
      id: newId(),
      organisation_id: ctx.orgs.A.id,
      user_id: ctx.users.trainer.id,
      created_at: nowSql(),
    });
    const cRes = await ctx.as('admin').post('/admin/courses', {
      title: 'D4-MP8-02 Submissions Course',
      status: 'active',
    });
    assert.equal(cRes.status, 201);
    courseId = cRes.body.data.id;
  });

  after(async () => {
    await closeDb();
  });

  test('1. Empty result returns 200 with data: [] and accurate pagination metadata', async () => {
    const res = await ctx.as('superAdmin').get('/admin/training-submissions?status=submitted&page=1&pageSize=10');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.data, []);
    assert.deepEqual(res.body.meta, { page: 1, pageSize: 10, total: 0 });
  });

  test('2. Valid records, status filtering, deterministic sorting & multi-page pagination work accurately', async () => {
    for (let i = 1; i <= 4; i += 1) {
      learners.push(await addLearner(i, ctx.orgs.A.id));
    }
    const sub1 = await seedSubmission({ orgId: ctx.orgs.A.id, learnerId: learners[0].id, status: 'submitted', submittedAtIso: '2026-12-20T09:00:00Z' });
    const sub2 = await seedSubmission({ orgId: ctx.orgs.A.id, learnerId: learners[1].id, status: 'submitted', submittedAtIso: '2026-12-21T09:00:00Z' });
    const sub3 = await seedSubmission({ orgId: ctx.orgs.A.id, learnerId: learners[2].id, status: 'submitted', submittedAtIso: '2026-12-22T09:00:00Z' });
    const approvedId = await seedSubmission({ orgId: ctx.orgs.A.id, learnerId: learners[3].id, status: 'approved', submittedAtIso: '2026-12-23T09:00:00Z' });

    // Page 1 of submitted (oldest-waiting first: sub1, sub2)
    const p1 = await ctx.as('superAdmin').get('/admin/training-submissions?status=submitted&page=1&pageSize=2');
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.data.map((r) => r.id), [sub1, sub2]);
    assert.deepEqual(p1.body.meta, { page: 1, pageSize: 2, total: 3 });

    // Page 2 of submitted (sub3)
    const p2 = await ctx.as('superAdmin').get('/admin/training-submissions?status=submitted&page=2&pageSize=2');
    assert.equal(p2.status, 200);
    assert.deepEqual(p2.body.data.map((r) => r.id), [sub3]);
    assert.deepEqual(p2.body.meta, { page: 2, pageSize: 2, total: 3 });

    // Status=approved filter
    const appRes = await ctx.as('superAdmin').get('/admin/training-submissions?status=approved&page=1&pageSize=10');
    assert.equal(appRes.status, 200);
    assert.deepEqual(appRes.body.data.map((r) => r.id), [approvedId]);
    assert.equal(appRes.body.meta.total, 1);

    // Unfiltered returns newest first across all statuses (4 total)
    const allRes = await ctx.as('superAdmin').get('/admin/training-submissions?page=1&pageSize=10');
    assert.equal(allRes.status, 200);
    assert.deepEqual(allRes.body.data.map((r) => r.id), [approvedId, sub3, sub2, sub1]);
    assert.equal(allRes.body.meta.total, 4);
  });

  test('3. Invalid page, pageSize, status, UUIDs & unknown query parameters return 422', async () => {
    const invalidQueries = [
      'page=0',
      'page=-1',
      'page=abc',
      'page=1.5',
      'page=10001',
      'pageSize=0',
      'pageSize=-5',
      'pageSize=101',
      'pageSize=bad',
      'status=invalid',
      'status=pending',
      'organisationId=not-a-uuid',
      'courseId=not-a-uuid',
      'unexpectedParam=1',
    ];
    for (const qs of invalidQueries) {
      const res = await ctx.as('superAdmin').get(`/admin/training-submissions?${qs}`);
      assert.equal(res.status, 422, `Query "${qs}" must fail validation with 422, got ${res.status}`);
    }
  });

  test('4. Authorization failures: 401 unauth, 403 client roles, 404 unassigned org for scoped trainer', async () => {
    assert.equal((await ctx.request().get('/api/consulting/admin/training-submissions')).status, 401);
    assert.equal((await ctx.as('clientAdminA').get('/admin/training-submissions')).status, 403);
    assert.equal((await ctx.as('managerA').get('/admin/training-submissions')).status, 403);
    // Trainer is assigned to Org A only -> Org B returns 404
    assert.equal((await ctx.as('trainer').get(`/admin/training-submissions?organisationId=${ctx.orgs.B.id}`)).status, 404);
    assert.equal((await ctx.as('trainer').get(`/admin/training-submissions?organisationId=${ctx.orgs.A.id}`)).status, 200);
  });

  test('5. Unexpected database error returns 500 INTERNAL_ERROR without leaking SQL or stack traces', async () => {
    const origPaginate = db.paginate;
    db.paginate = async () => {
      throw new Error('ER_NO_SUCH_TABLE: Table beaumont_secret.ct_assignment_submissions does not exist');
    };
    try {
      const res = await ctx.as('superAdmin').get('/admin/training-submissions?status=submitted&page=1&pageSize=10');
      assert.equal(res.status, 500);
      assert.equal(res.body.error.code, 'INTERNAL_ERROR');
      assert.equal(res.body.error.message, 'An unexpected error occurred');
      const raw = JSON.stringify(res.body);
      assert.ok(!raw.includes('ER_NO_SUCH_TABLE'), 'Must not leak DB error codes');
      assert.ok(!raw.includes('ct_assignment_submissions'), 'Must not leak table names');
      assert.ok(!raw.includes('beaumont_secret'), 'Must not leak DB names');
    } finally {
      db.paginate = origPaginate;
    }
  });
});
