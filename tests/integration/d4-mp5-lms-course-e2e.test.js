'use strict';

/**
 * Developer 4 — D4-MP5: LMS Course, Module, Lesson, Material & Outcome E2E Test Suite.
 *
 * Strictly additive test file. Respects FILE_OWNERSHIP.md and never touches beaumont_dev.
 *
 * - Part A: Real createApp() + supertest HTTP RBAC & validation matrix for course management
 *           across super_admin, admin, consultant, trainer, and client roles.
 * - Part B: Full MySQL (`beaumont_test`) end-to-end course lifecycle (create -> duplicate 409 ->
 *           modules -> reorder -> lessons -> outcomes -> publish -> archive -> persisted DB checks),
 *           automatically skipped as BLOCKED when isolated `beaumont_test` is not provisioned.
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
  course1: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  mod1: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  lesson1: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
  superAdmin: '91000000-0000-4000-8000-000000000001',
  admin: '91000000-0000-4000-8000-000000000002',
  consultant: '91000000-0000-4000-8000-000000000003',
  trainer: '91000000-0000-4000-8000-000000000004',
  clientAdmin: '91000000-0000-4000-8000-000000000011',
  clientLearner: '91000000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa@mp5.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.admin, { id: IDS.admin, email: 'admin@mp5.test', full_name: 'Admin', user_type: 'staff', staff_role: 'admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'cons@mp5.test', full_name: 'Consultant', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'trainer@mp5.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca@mp5.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl@mp5.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB name "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_courses'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_courses table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP5 Course Management Part A: Real createApp() HTTP RBAC & Validation', () => {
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

  test('Course authoring endpoints deny consultant, trainer (lacking training.course.manage) and all client roles with 403', async () => {
    const req = request(app);
    const writeEndpoints = [
      ['post', '/api/consulting/admin/courses', { title: 'Unauth Course' }],
      ['patch', `/api/consulting/admin/courses/${IDS.course1}`, { title: 'Edit' }],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/publish`, {}],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/unpublish`, {}],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/archive`, {}],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/modules`, { title: 'Unit 1' }],
      ['put', `/api/consulting/admin/courses/${IDS.course1}/modules/reorder`, { moduleIds: [IDS.mod1] }],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/modules/${IDS.mod1}/lessons`, { title: 'Lesson 1', lessonType: 'text' }],
      ['post', `/api/consulting/admin/courses/${IDS.course1}/outcomes`, { title: 'Outcome 1' }],
    ];

    for (const actorId of [IDS.consultant, IDS.trainer, IDS.clientAdmin, IDS.clientLearner]) {
      for (const [method, url, body] of writeEndpoints) {
        const res = await req[method](url).set('Authorization', `Bearer ${tok(actorId)}`).send(body);
        assert.equal(res.status, 403, `Expected 403 for ${actorId} on ${method.toUpperCase()} ${url}, got ${res.status}`);
      }
    }
  });

  test('Course & module creation schemas reject empty titles, malformed UUIDs and unknown mass-assignment fields with 422', async () => {
    const req = request(app);
    const sa = tok(IDS.superAdmin);

    assert.equal((await req.post('/api/consulting/admin/courses').set('Authorization', `Bearer ${sa}`).send({})).status, 422);
    assert.equal((await req.post('/api/consulting/admin/courses').set('Authorization', `Bearer ${sa}`).send({ title: 'Valid', organisationId: IDS.orgA })).status, 422);
    assert.equal((await req.get('/api/consulting/admin/courses/not-a-uuid').set('Authorization', `Bearer ${sa}`)).status, 422);
    assert.equal((await req.post(`/api/consulting/admin/courses/${IDS.course1}/modules`).set('Authorization', `Bearer ${sa}`).send({ title: '' })).status, 422);
    assert.equal((await req.put(`/api/consulting/admin/courses/${IDS.course1}/modules/reorder`).set('Authorization', `Bearer ${sa}`).send({ moduleIds: ['bad-id'] })).status, 422);
    assert.equal((await req.post(`/api/consulting/admin/courses/${IDS.course1}/outcomes`).set('Authorization', `Bearer ${sa}`).send({ title: '', extraField: 1 })).status, 422);
  });
});

describe('D4-MP5 Course Management Part B: Full MySQL (beaumont_test) E2E Lifecycle', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: full course -> duplicate 409 -> modules -> reorder -> lesson -> outcome -> publish -> archive lifecycle with DB verification', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');

    const created = await admin.post('/admin/courses', {
      code: 'D4-MP5-001',
      title: 'Safeguarding Level 2',
      description: 'Mandatory safeguarding course',
      courseType: 'mandatory',
      isMandatory: true,
      durationMinutes: 60,
      status: 'draft',
    });
    assert.equal(created.status, 201);
    const courseId = created.body.data.id;

    // Duplicate code -> 409
    const dup = await admin.post('/admin/courses', { code: 'D4-MP5-001', title: 'Dup' });
    assert.equal(dup.status, 409);

    // Modules + reorder
    const m1 = await admin.post(`/admin/courses/${courseId}/modules`, { title: 'Module 1', isPublished: true });
    const m2 = await admin.post(`/admin/courses/${courseId}/modules`, { title: 'Module 2', isPublished: true });
    assert.equal(m1.status, 201);
    assert.equal(m2.status, 201);
    const reordered = await admin.put(`/admin/courses/${courseId}/modules/reorder`, { moduleIds: [m2.body.data.id, m1.body.data.id] });
    assert.equal(reordered.status, 200);

    // Lesson + outcome
    const lesson = await admin.post(`/admin/courses/${courseId}/modules/${m1.body.data.id}/lessons`, {
      title: 'Core Principles', contentType: 'text', textContent: 'Lesson body', isPublished: true,
    });
    assert.equal(lesson.status, 201);
    const outcome = await admin.post(`/admin/courses/${courseId}/outcomes`, {
      moduleId: m1.body.data.id, code: 'LO1', title: 'Recognise safeguarding risks',
    });
    assert.equal(outcome.status, 201);

    // Publish -> DB verified
    const pub = await admin.post(`/admin/courses/${courseId}/publish`);
    assert.equal(pub.status, 200);
    const dbRow = await ctx.db.findOne('ct_courses', { id: courseId });
    assert.equal(dbRow.status, 'active');

    // Archive -> inaccessible to clients
    const arch = await admin.post(`/admin/courses/${courseId}/archive`);
    assert.equal(arch.status, 200);
    assert.equal((await ctx.as('clientAdminA').get(`/client/training/courses/${courseId}`)).status, 404);
  });
});
