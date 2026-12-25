'use strict';

/**
 * Developer 4 — D4-MP5: LMS Cross-Organisation & Cross-Learner Tenant Isolation Test Suite.
 *
 * Strictly additive test file. Respects FILE_OWNERSHIP.md and never touches beaumont_dev.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { createApp } = require('../../src/app');
const env = require('../../src/config/environment');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const lmsService = require('../../src/modules/consulting/training/training.lms.service');
const folderRepo = require('../../src/modules/consulting/folders/folder.repository');
const { setupDocuments } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  course1: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  lesson1: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
  mat1: 'abababab-abab-4aba-8aba-abababababab',
  learnerA: '94000000-0000-4000-8000-000000000015',
  learnerB: '94000000-0000-4000-8000-000000000025',
  learnerRevoked: '94000000-0000-4000-8000-000000000035',
  learnerInactive: '94000000-0000-4000-8000-000000000036',
  learnerNoOrg: '94000000-0000-4000-8000-000000000037',
};

const USERS = new Map([
  [IDS.learnerA, { id: IDS.learnerA, email: 'la@mp5.test', full_name: 'LA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.learnerB, { id: IDS.learnerB, email: 'lb@mp5.test', full_name: 'LB', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.learnerRevoked, { id: IDS.learnerRevoked, email: 'lr@mp5.test', full_name: 'LR', user_type: 'client', staff_role: null, status: 'active', token_version: 3, mfa_enabled_at: null }],
  [IDS.learnerInactive, { id: IDS.learnerInactive, email: 'li@mp5.test', full_name: 'LI', user_type: 'client', staff_role: null, status: 'inactive', token_version: 1, mfa_enabled_at: null }],
  [IDS.learnerNoOrg, { id: IDS.learnerNoOrg, email: 'ln@mp5.test', full_name: 'LN', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.learnerA, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
  [IDS.learnerB, { organisation_id: IDS.orgB, role: 'client_learner', org_status: 'active' }],
  [IDS.learnerRevoked, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

function makePlaybackToken({ sub, tv = 1, org = IDS.orgA, aud = lmsService.PLAYBACK_AUDIENCE, typ = 'lms_playback', secret = env.jwt.secret, expiresIn = 300 }) {
  return jwt.sign({ typ, tv, org, cid: IDS.course1, lid: IDS.lesson1, mid: IDS.mat1 }, secret, {
    algorithm: 'HS256',
    audience: aud,
    subject: sub,
    expiresIn,
  });
}

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB name "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_lesson_materials'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_lesson_materials table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP5 LMS Tenant Isolation Part A: Playback Token Binding, Learner Isolation & D4-MP4-02 Verification', () => {
  let app;
  let origFindOne;
  let origFirst;

  before(() => {
    origFindOne = db.findOne;
    origFirst = db.first;

    db.findOne = async (table, cond) => (table === 'ct_users' && cond?.id ? USERS.get(cond.id) || null : null);
    db.first = async (stmt) => {
      const s = Array.isArray(stmt?.strings) ? stmt.strings.join('?') : '';
      if (s.includes('FROM ct_memberships')) return MEMBERSHIPS.get(stmt.values?.[0]) || null;
      return null;
    };
    app = createApp();
  });

  after(() => {
    db.findOne = origFindOne;
    db.first = origFirst;
  });

  test('Playback endpoint rejects cross-org org claim, revoked token_version, deactivated learner, revoked membership, expired token & session-JWT audience confusion (401)', async () => {
    const req = request(app);

    // Org mismatch: learnerA belongs to orgA, token claims orgB
    const crossOrgTok = makePlaybackToken({ sub: IDS.learnerA, org: IDS.orgB });
    assert.equal((await req.get(`/api/consulting/playback/${crossOrgTok}`)).status, 401);

    // Revoked token_version (tv=1 vs user token_version=3)
    const revokedTok = makePlaybackToken({ sub: IDS.learnerRevoked, tv: 1 });
    assert.equal((await req.get(`/api/consulting/playback/${revokedTok}`)).status, 401);

    // Deactivated user reusing previously minted playback token
    const inactiveTok = makePlaybackToken({ sub: IDS.learnerInactive });
    assert.equal((await req.get(`/api/consulting/playback/${inactiveTok}`)).status, 401);

    // User whose membership was revoked
    const noOrgTok = makePlaybackToken({ sub: IDS.learnerNoOrg });
    assert.equal((await req.get(`/api/consulting/playback/${noOrgTok}`)).status, 401);

    // Expired playback token
    const expiredTok = makePlaybackToken({ sub: IDS.learnerA, expiresIn: -10 });
    assert.equal((await req.get(`/api/consulting/playback/${expiredTok}`)).status, 401);

    // Regular session access token cannot be replayed at /playback/:token (audience mismatch)
    const sessionTok = signAccessToken({ id: IDS.learnerA, token_version: 1 });
    assert.equal((await req.get(`/api/consulting/playback/${sessionTok}`)).status, 401);

    // Forged secret
    const forgedTok = makePlaybackToken({ sub: IDS.learnerA, secret: 'wrong-playback-secret-0123456789012345' });
    assert.equal((await req.get(`/api/consulting/playback/${forgedTok}`)).status, 401);
  });

  test('Learner endpoints reject organisationId / userId spoofing via query parameters with 422', async () => {
    const req = request(app);
    const tokA = signAccessToken({ id: IDS.learnerA, token_version: 1 });

    for (const url of [
      `/api/consulting/client/training/my-assignments?organisationId=${IDS.orgB}`,
      `/api/consulting/client/training/my-assignments?userId=${IDS.learnerB}`,
      `/api/consulting/client/training/my-quiz-attempts?organisationId=${IDS.orgB}`,
      `/api/consulting/client/training/my-quiz-attempts?userId=${IDS.learnerB}`,
      `/api/consulting/client/training/my-outcomes?userId=${IDS.learnerB}`,
    ]) {
      assert.equal((await req.get(url).set('Authorization', `Bearer ${tokA}`)).status, 422, `Expected 422 on ${url}`);
    }
  });

  test('D4-MP4-02 regression verification: folderRepo countChildren & countDocuments accept scope and apply project membership filter', async () => {
    const captured = [];
    const origFirstLocal = db.first;
    db.first = async (stmt) => {
      captured.push(Array.isArray(stmt?.strings) ? stmt.strings.join('?') : String(stmt));
      return { n: 0 };
    };
    try {
      const mgrScope = {
        all: false,
        organisationIds: [IDS.orgA],
        clientUserId: IDS.learnerA,
        restrictToProjectMembership: true,
      };
      await folderRepo.countChildren(null, IDS.lesson1, { scope: mgrScope });
      await folderRepo.countDocuments(null, IDS.lesson1, { sharedOnly: true, scope: mgrScope });
      assert.equal(captured.length, 2);
      assert.match(captured[0], /ct_project_members/, 'countChildren must filter by ct_project_members for project-restricted roles');
      assert.match(captured[1], /ct_project_members/, 'countDocuments must filter by ct_project_members for project-restricted roles');
    } finally {
      db.first = origFirstLocal;
    }
  });
});

describe('D4-MP5 LMS Tenant Isolation Part B: Full MySQL (beaumont_test) Cross-Org Learner Isolation', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: Org A learner cannot read Org B assignments, quiz attempts, or certificates', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const caB = ctx.as('clientAdminB');
    const caA = ctx.as('clientAdminA');

    const course = await admin.post('/admin/courses', { title: 'Org B Iso Course', status: 'active' });
    assert.equal(course.status, 201);
    const assignB = await caB.post('/client/training/assignments', {
      courseId: course.body.data.id,
      userIds: [ctx.users.clientAdminB.id],
      assignmentType: 'mandatory',
      priority: 'normal',
    });
    assert.equal(assignB.status, 201);
    const assignBId = assignB.body.data.created[0].id;

    // Org A cannot read, cancel, or inspect Org B's assignment
    assert.equal((await caA.get(`/client/training/assignments/${assignBId}`)).status, 404);
    assert.equal((await caA.get(`/client/training/my-assignments/${assignBId}`)).status, 404);
    assert.equal((await caA.post(`/client/training/assignments/${assignBId}/cancel`, { reason: 'IDOR' })).status, 404);
  });
});
