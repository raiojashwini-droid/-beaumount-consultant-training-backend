'use strict';

/**
 * Developer 4 — D4-MP4: Cross-Organisation, Cross-Project, Tenant Isolation & IDOR Security Suite.
 *
 * Strictly additive test file. Does not modify any D1/D2/D3 implementation file or shared DB.
 *
 * Architecture:
 *  - Part A (Always runs, zero DB mutation):
 *      Real createApp() + supertest HTTP execution against real authenticate, requireUserType,
 *      attachScope, requirePermission, denyProjectScoped, Zod .strict() validators, private-storage
 *      probes, isolated temp STORAGE_ROOT cross-tenant filesystem isolation, and repository SQL
 *      scope-binding assertions across all 9 roles.
 *  - Part B (Runs automatically when isolated MySQL `beaumont_test` DB is provisioned; otherwise
 *      explicitly skipped as BLOCKED without touching `beaumont_dev`):
 *      Full end-to-end persistence CRUD & IDOR attack matrix using setupDocuments() across
 *      Organisation A, Organisation B, project-scoped client_manager, consultant, trainer,
 *      and learner records.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const request = require('supertest');

const { createApp } = require('../../src/app');
const env = require('../../src/config/environment');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const storage = require('../../src/config/storage');
const db = require('../../src/database/db');
const { signAccessToken, signMfaPendingToken } = require('../../src/core/middleware/authenticate');
const {
  STAFF_PERMISSIONS,
  CLIENT_PERMISSIONS,
  assertOrgInScope,
  orgScope,
  scopeIncludes,
} = require('../../src/core/middleware/authorize');
const projectRepo = require('../../src/modules/consulting/projects/project.repository');
const documentRepo = require('../../src/modules/consulting/documents/document.repository');
const folderRepo = require('../../src/modules/consulting/folders/folder.repository');
const deliverableService = require('../../src/modules/consulting/deliverables/deliverable.service');
const actionRepo = require('../../src/modules/consulting/actions/action.repository');
const meetingRepo = require('../../src/modules/consulting/meetings/meeting.repository');
const messageRepo = require('../../src/modules/consulting/messages/message.repository');
const trainingRepo = require('../../src/modules/consulting/training/training.repository');
const supportRepo = require('../../src/modules/consulting/support/support.repository');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  orgArchived: '33333333-3333-4333-8333-333333333333',
  projA1: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  projA2: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
  projB1: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
  docA1: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  userSuperAdmin: '90000000-0000-4000-8000-000000000001',
  userAdmin: '90000000-0000-4000-8000-000000000002',
  userConsultantA: '90000000-0000-4000-8000-000000000003',
  userTrainerA: '90000000-0000-4000-8000-000000000004',
  userClientAdminA: '90000000-0000-4000-8000-000000000011',
  userClientDirectorA: '90000000-0000-4000-8000-000000000012',
  userClientManagerA: '90000000-0000-4000-8000-000000000013',
  userClientCoordA: '90000000-0000-4000-8000-000000000014',
  userClientLearnerA: '90000000-0000-4000-8000-000000000015',
  userClientAdminB: '90000000-0000-4000-8000-000000000021',
  userArchivedOrgClient: '90000000-0000-4000-8000-000000000031',
  userRevokedMembership: '90000000-0000-4000-8000-000000000032',
  userInactive: '90000000-0000-4000-8000-000000000033',
  userRevokedJwt: '90000000-0000-4000-8000-000000000034',
};

const FIXTURE_USERS = new Map([
  [IDS.userSuperAdmin, { id: IDS.userSuperAdmin, email: 'sa@d4.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userAdmin, { id: IDS.userAdmin, email: 'admin@d4.test', full_name: 'Admin', user_type: 'staff', staff_role: 'admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userConsultantA, { id: IDS.userConsultantA, email: 'cons@d4.test', full_name: 'Cons A', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userTrainerA, { id: IDS.userTrainerA, email: 'trainer@d4.test', full_name: 'Trainer A', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientAdminA, { id: IDS.userClientAdminA, email: 'ca-a@d4.test', full_name: 'Client Admin A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientDirectorA, { id: IDS.userClientDirectorA, email: 'dir-a@d4.test', full_name: 'Client Dir A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientManagerA, { id: IDS.userClientManagerA, email: 'mgr-a@d4.test', full_name: 'Client Mgr A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientCoordA, { id: IDS.userClientCoordA, email: 'coord-a@d4.test', full_name: 'Client Coord A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientLearnerA, { id: IDS.userClientLearnerA, email: 'learner-a@d4.test', full_name: 'Client Learner A', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userClientAdminB, { id: IDS.userClientAdminB, email: 'ca-b@d4.test', full_name: 'Client Admin B', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userArchivedOrgClient, { id: IDS.userArchivedOrgClient, email: 'arch@d4.test', full_name: 'Archived Org User', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userRevokedMembership, { id: IDS.userRevokedMembership, email: 'nomem@d4.test', full_name: 'No Membership User', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.userInactive, { id: IDS.userInactive, email: 'inactive@d4.test', full_name: 'Inactive User', user_type: 'client', staff_role: null, status: 'inactive', token_version: 1, mfa_enabled_at: null }],
  [IDS.userRevokedJwt, { id: IDS.userRevokedJwt, email: 'revoked@d4.test', full_name: 'Revoked JWT User', user_type: 'client', staff_role: null, status: 'active', token_version: 2, mfa_enabled_at: null }],
]);

const FIXTURE_MEMBERSHIPS = new Map([
  [IDS.userClientAdminA, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.userClientDirectorA, { organisation_id: IDS.orgA, role: 'client_director', org_status: 'active' }],
  [IDS.userClientManagerA, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.userClientCoordA, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.userClientLearnerA, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
  [IDS.userClientAdminB, { organisation_id: IDS.orgB, role: 'client_admin', org_status: 'active' }],
  [IDS.userArchivedOrgClient, { organisation_id: IDS.orgArchived, role: 'client_admin', org_status: 'archived' }],
  [IDS.userRevokedJwt, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
]);

const FIXTURE_STAFF_ASSIGNMENTS = new Map([
  [IDS.userConsultantA, [{ organisation_id: IDS.orgA }]],
  [IDS.userTrainerA, [{ organisation_id: IDS.orgA }]],
]);

function tokenFor(userId, overrideTv = null) {
  const u = FIXTURE_USERS.get(userId);
  return signAccessToken({ id: u.id, token_version: overrideTv ?? u.token_version });
}

function sqlString(fragment) {
  return Array.isArray(fragment?.strings) ? fragment.strings.join('?') : String(fragment || '');
}

function sqlValues(fragment) {
  return Array.isArray(fragment?.values) ? fragment.values : [];
}

// =================================================================================================
// PART A: Isolated HTTP Middleware, RBAC, Spoofing, Private Storage & SQL Scope-Binding Suite
// =================================================================================================

describe('D4-MP4 Part A: Real createApp() HTTP Isolation, Storage Security & SQL Scope Binding', () => {
  let app;
  let origFindOne;
  let origFindMany;
  let origFirst;
  let tempStorageDir;
  let prevStorageRoot;

  before(() => {
    tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-d4-mp4-storage-'));
    prevStorageRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tempStorageDir;

    origFindOne = db.findOne;
    origFindMany = db.findMany;
    origFirst = db.first;

    db.findOne = async (table, conditions) => {
      if (table === 'ct_users' && conditions?.id) return FIXTURE_USERS.get(conditions.id) || null;
      return null;
    };
    db.findMany = async (table, conditions) => {
      if (table === 'ct_staff_assignments' && conditions?.user_id) {
        return FIXTURE_STAFF_ASSIGNMENTS.get(conditions.user_id) || [];
      }
      return [];
    };
    db.first = async (statement) => {
      const text = sqlString(statement);
      if (text.includes('FROM ct_memberships')) {
        const userId = sqlValues(statement)[0];
        return FIXTURE_MEMBERSHIPS.get(userId) || null;
      }
      return null;
    };

    app = createApp();
  });

  after(() => {
    db.findOne = origFindOne;
    db.findMany = origFindMany;
    db.first = origFirst;

    if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
    else process.env.STORAGE_ROOT = prevStorageRoot;
    fs.rmSync(tempStorageDir, { recursive: true, force: true });
  });

  test('A1: revoked JWT, deleted/inactive user, archived org, revoked membership, MFA-pending & forged tokens all return 401', async () => {
    const req = request(app);

    // Revoked JWT (tokenVersion 1 vs DB token_version 2)
    const revokedRes = await req.get('/api/consulting/client/projects')
      .set('Authorization', `Bearer ${tokenFor(IDS.userRevokedJwt, 1)}`);
    assert.equal(revokedRes.status, 401);

    // Inactive / soft-disabled user reusing previously signed token
    const inactiveRes = await req.get('/api/consulting/client/projects')
      .set('Authorization', `Bearer ${tokenFor(IDS.userInactive)}`);
    assert.equal(inactiveRes.status, 401);

    // Client belonging to an archived organisation
    const archivedRes = await req.get('/api/consulting/client/projects')
      .set('Authorization', `Bearer ${tokenFor(IDS.userArchivedOrgClient)}`);
    assert.equal(archivedRes.status, 401);

    // Client whose organisation membership was revoked
    const noMemRes = await req.get('/api/consulting/client/projects')
      .set('Authorization', `Bearer ${tokenFor(IDS.userRevokedMembership)}`);
    assert.equal(noMemRes.status, 401);

    // MFA-pending token cannot authenticate normal routes
    const mfaTok = signMfaPendingToken(FIXTURE_USERS.get(IDS.userClientAdminA));
    const mfaRes = await req.get('/api/consulting/client/projects')
      .set('Authorization', `Bearer ${mfaTok}`);
    assert.equal(mfaRes.status, 401);

    // Wrong-secret forged JWT & unsigned alg:none JWT
    const forged = jwt.sign({ tv: 1, typ: 'access' }, 'forged-secret-012345678901234567890123456', {
      algorithm: 'HS256', audience: 'beaumont-consulting', subject: IDS.userSuperAdmin, expiresIn: '1h',
    });
    assert.equal((await req.get('/api/consulting/admin/organisations').set('Authorization', `Bearer ${forged}`)).status, 401);

    const unsignedHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const unsignedPayload = Buffer.from(JSON.stringify({ sub: IDS.userSuperAdmin, tv: 1, aud: 'beaumont-consulting' })).toString('base64url');
    assert.equal((await req.get('/api/consulting/admin/organisations').set('Authorization', `Bearer ${unsignedHeader}.${unsignedPayload}.`)).status, 401);
  });

  test('A2: strict staff/client namespace separation across all 9 repository roles', async () => {
    const req = request(app);

    // All 5 client roles must be denied every /admin/* endpoint with 403
    for (const clientId of [
      IDS.userClientAdminA,
      IDS.userClientDirectorA,
      IDS.userClientManagerA,
      IDS.userClientCoordA,
      IDS.userClientLearnerA,
    ]) {
      const tok = tokenFor(clientId);
      for (const adminPath of [
        '/api/consulting/admin/organisations',
        '/api/consulting/admin/projects',
        '/api/consulting/admin/documents',
        '/api/consulting/admin/staff',
        '/api/consulting/admin/audit-logs',
        '/api/consulting/admin/roles-permissions',
        '/api/consulting/admin/training-assignments',
      ]) {
        const res = await req.get(adminPath).set('Authorization', `Bearer ${tok}`);
        assert.equal(res.status, 403, `Expected 403 for client ${clientId} on ${adminPath}, got ${res.status}`);
      }
    }

    // All 4 staff roles must be denied every /client/* endpoint with 403
    for (const staffId of [
      IDS.userSuperAdmin,
      IDS.userAdmin,
      IDS.userConsultantA,
      IDS.userTrainerA,
    ]) {
      const tok = tokenFor(staffId);
      for (const clientPath of [
        '/api/consulting/client/organisation',
        '/api/consulting/client/projects',
        '/api/consulting/client/documents',
        '/api/consulting/client/training/courses',
        '/api/consulting/client/training/my-assignments',
      ]) {
        const res = await req.get(clientPath).set('Authorization', `Bearer ${tok}`);
        assert.equal(res.status, 403, `Expected 403 for staff ${staffId} on ${clientPath}, got ${res.status}`);
      }
    }
  });

  test('A3: vertical RBAC boundaries for admin, consultant, trainer, client_manager, and client_learner', async () => {
    const req = request(app);

    // Admin cannot manage RBAC (staff.manage is super_admin-only)
    assert.equal(
      (await req.get('/api/consulting/admin/roles-permissions').set('Authorization', `Bearer ${tokenFor(IDS.userAdmin)}`)).status,
      403,
    );

    // Consultant & Trainer cannot access staff management, settings, RBAC, or audit logs
    for (const staffId of [IDS.userConsultantA, IDS.userTrainerA]) {
      const tok = tokenFor(staffId);
      for (const p of ['/api/consulting/admin/staff', '/api/consulting/admin/settings', '/api/consulting/admin/roles-permissions', '/api/consulting/admin/audit-logs']) {
        assert.equal((await req.get(p).set('Authorization', `Bearer ${tok}`)).status, 403, `Expected 403 on ${p}`);
      }
    }

    // Project-restricted client_manager is denied all org-wide training compliance & assignment management routes
    const mgrTok = tokenFor(IDS.userClientManagerA);
    for (const p of [
      '/api/consulting/client/users',
      '/api/consulting/client/training/compliance/summary',
      '/api/consulting/client/training/compliance/certificates',
      '/api/consulting/client/training/compliance/overview',
      '/api/consulting/client/training/compliance/learners',
      `/api/consulting/client/training/compliance/learners/${IDS.userClientLearnerA}/outcomes`,
      '/api/consulting/client/training/assignments',
      '/api/consulting/client/reports/client-activity',
    ]) {
      assert.equal((await req.get(p).set('Authorization', `Bearer ${mgrTok}`)).status, 403, `Expected 403 for client_manager on ${p}`);
    }
    assert.equal(
      (await req.post('/api/consulting/client/training/assignments')
        .set('Authorization', `Bearer ${mgrTok}`)
        .send({ courseId: IDS.projA1, allEligibleMembers: true, assignmentType: 'mandatory', priority: 'normal' })).status,
      403,
    );

    // client_learner is denied consulting projects, deliverables, documents, users, actions, meetings, messages, reports & compliance
    const learnerTok = tokenFor(IDS.userClientLearnerA);
    for (const p of [
      '/api/consulting/client/users',
      '/api/consulting/client/projects',
      '/api/consulting/client/deliverables',
      '/api/consulting/client/documents',
      '/api/consulting/client/folders',
      '/api/consulting/client/actions',
      '/api/consulting/client/meetings',
      '/api/consulting/client/messages/threads',
      '/api/consulting/client/reports/project-progress',
      '/api/consulting/client/training/compliance/summary',
      '/api/consulting/client/training/assignments',
    ]) {
      assert.equal((await req.get(p).set('Authorization', `Bearer ${learnerTok}`)).status, 403, `Expected 403 for client_learner on ${p}`);
    }
  });

  test('A4: organisationId / organisation_id spoofing, staff role escalation, visibility tampering & malformed UUIDs rejected with 422', async () => {
    const req = request(app);
    const caTok = tokenFor(IDS.userClientAdminA);

    // Query parameter spoofing (camelCase and snake_case)
    for (const p of [
      `/api/consulting/client/projects?organisationId=${IDS.orgB}`,
      `/api/consulting/client/projects?organisation_id=${IDS.orgB}`,
      `/api/consulting/client/documents?organisationId=${IDS.orgB}`,
      `/api/consulting/client/documents?organisation_id=${IDS.orgB}`,
      `/api/consulting/client/deliverables?organisationId=${IDS.orgB}`,
      `/api/consulting/client/actions?organisationId=${IDS.orgB}`,
      `/api/consulting/client/meetings?organisationId=${IDS.orgB}`,
      `/api/consulting/client/messages/threads?organisationId=${IDS.orgB}`,
      `/api/consulting/client/reports/project-progress?organisationId=${IDS.orgB}`,
    ]) {
      assert.equal((await req.get(p).set('Authorization', `Bearer ${caTok}`)).status, 422, `Expected 422 on ${p}`);
    }

    // Staff role creation via client user invite endpoint must be rejected with 422
    const escalate = await req.post('/api/consulting/client/users')
      .set('Authorization', `Bearer ${caTok}`)
      .send({ email: 'evil@d4.test', fullName: 'Escalator', role: 'super_admin' });
    assert.equal(escalate.status, 422);

    // Client visibility tamper rejected with 422
    const visTamper = await req.patch(`/api/consulting/client/documents/${IDS.docA1}`)
      .set('Authorization', `Bearer ${caTok}`)
      .send({ visibility: 'internal' });
    assert.equal(visTamper.status, 422);

    // Malformed UUID rejected with 422
    assert.equal((await req.get('/api/consulting/client/projects/not-a-valid-uuid').set('Authorization', `Bearer ${caTok}`)).status, 422);

    // Multipart upload with spoofed organisationId rejected with 422 and writes zero files to temp storage
    const spoofUpload = await req.post('/api/consulting/client/documents')
      .set('Authorization', `Bearer ${caTok}`)
      .field('organisationId', IDS.orgB)
      .attach('file', fixtures.pdf('spoof-org'), { filename: 'spoof.pdf', contentType: 'application/pdf' });
    assert.equal(spoofUpload.status, 422);
    assert.deepEqual(fs.readdirSync(tempStorageDir), []);
  });

  test('A5: isolated private storage enforces cross-org isolation, traversal blocks, upload validation & zero static exposure', async () => {
    const payloadA = fixtures.pdf('org-a-private-content');
    const payloadB = fixtures.pdf('org-b-confidential-secret');

    const writtenA = await storage.writeFile(IDS.orgA, 'pdf', payloadA);
    const writtenB = await storage.writeFile(IDS.orgB, 'pdf', payloadB);
    const keyA = writtenA.storageKey;
    const keyB = writtenB.storageKey;
    assert.ok(keyA.startsWith(`${IDS.orgA}/`));
    assert.ok(keyB.startsWith(`${IDS.orgB}/`));

    // Cross-org key lookup MUST reject and never stream Org B bytes under Org A's organisationId
    await assert.rejects(() => storage.openReadStream(keyB, IDS.orgA));
    await assert.rejects(() => storage.resolveSafePath(keyB, IDS.orgA));
    await assert.rejects(() => storage.resolveSafePath(`../${keyB}`, IDS.orgA));
    await assert.rejects(() => storage.resolveSafePath(`${IDS.orgA}/../../etc/passwd`, IDS.orgA));

    // Safe RFC 5987 Content-Disposition always forces attachment and neutralises injection characters
    const cd = storage.buildContentDisposition('..\\..\\evil"\r\nreport.pdf');
    assert.match(cd, /^attachment;/);
    assert.ok(!cd.includes('\r') && !cd.includes('\n'));

    // Dangerous uploads blocked before touching storage
    for (const bad of [
      { originalFilename: 'shell.php', mimeType: 'application/pdf', buffer: fixtures.php() },
      { originalFilename: 'xss.svg', mimeType: 'image/svg+xml', buffer: fixtures.svg() },
      { originalFilename: 'double.exe.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() },
      { originalFilename: 'spoof.pdf', mimeType: 'application/pdf', buffer: fixtures.exe() },
      { originalFilename: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) },
    ]) {
      assert.throws(() => storage.validateUpload(bad), `Expected validateUpload to reject ${bad.originalFilename}`);
    }

    // Unauthenticated direct storage probes never expose private file bytes
    const req = request(app);
    assert.equal((await req.get(`/api/private-storage/${keyB}`)).status, 404);
    for (const probe of [`/private-storage/${keyB}`, `/uploads/${keyB}`, `/files/${keyB}`]) {
      const res = await req.get(probe);
      assert.ok(res.status === 404 || /text\/html/i.test(String(res.headers['content-type'] || '')));
      assert.equal(String(res.text || '').includes('org-b-confidential-secret'), false);
      assert.equal(String(res.text || '').includes('%PDF-'), false);
    }
  });

  test('A6: repository SQL visibility filters bind tenant/project/self scopes across all consulting modules', () => {
    const scopeAdminA = { all: false, organisationIds: [IDS.orgA], clientUserId: IDS.userClientAdminA, restrictToProjectMembership: false, restrictToSelfTraining: false };
    const scopeMgrA = { all: false, organisationIds: [IDS.orgA], clientUserId: IDS.userClientManagerA, restrictToProjectMembership: true, restrictToSelfTraining: false };
    const scopeLearnerA = { all: false, organisationIds: [IDS.orgA], clientUserId: IDS.userClientLearnerA, restrictToProjectMembership: false, restrictToSelfTraining: true };
    const scopeConsA = { all: false, organisationIds: [IDS.orgA] };
    const scopeEmpty = { all: false, organisationIds: [] };
    const trainerPrincipal = { id: IDS.userTrainerA, userType: 'staff', staffRole: 'trainer' };

    // Out-of-scope org throws 404 (not 403) so existence is never confirmed
    assert.throws(() => assertOrgInScope(scopeConsA, IDS.orgB), (err) => err.status === 404);
    assert.throws(() => assertOrgInScope(scopeAdminA, IDS.orgB), (err) => err.status === 404);
    assert.equal(scopeIncludes(scopeConsA, IDS.orgA), true);
    assert.equal(scopeIncludes(scopeConsA, IDS.orgB), false);

    // Empty org scope matches nothing (1 = 0), never everything
    assert.match(sqlString(orgScope(scopeEmpty)), /1 = 0/);

    // client_manager filters enforce ct_project_members membership across projects, deliverables, docs, folders, actions, meetings, threads
    for (const [name, frag] of [
      ['project', projectRepo.visibleProjectFilter(scopeMgrA)],
      ['deliverable', deliverableService.visibleDeliverableFilter(scopeMgrA)],
      ['document', documentRepo.visibleDocumentFilter(scopeMgrA)],
      ['folder', folderRepo.visibleFolderFilter(scopeMgrA)],
      ['action', actionRepo.visibleActionFilter(scopeMgrA)],
      ['meeting', meetingRepo.visibleMeetingFilter(scopeMgrA)],
      ['messageThread', messageRepo.visibleThreadFilter(scopeMgrA)],
    ]) {
      const s = sqlString(frag);
      const vals = sqlValues(frag);
      assert.match(s, /ct_project_members/, `${name} filter must enforce ct_project_members for client_manager`);
      assert.ok(vals.includes(IDS.orgA), `${name} filter must bind organisation A id`);
      assert.ok(vals.includes(IDS.userClientManagerA), `${name} filter must bind client_manager user id`);
      assert.ok(!vals.includes(IDS.orgB), `${name} filter must never bind org B id`);
    }

    // Clients are always restricted to visibility = 'shared' on documents
    assert.match(sqlString(documentRepo.visibleDocumentFilter(scopeAdminA)), /visibility.*= 'shared'/);
    assert.doesNotMatch(sqlString(documentRepo.visibleDocumentFilter(scopeConsA)), /visibility.*= 'shared'/);

    // Trainer training session/booking filters bind trainer_id = principal.id
    const trSess = trainingRepo.visibleSessionFilter(scopeConsA, trainerPrincipal);
    assert.match(sqlString(trSess), /trainer_id/);
    assert.ok(sqlValues(trSess).includes(IDS.userTrainerA));

    // Learner session/booking filters bind self user_id
    const learnerSess = trainingRepo.visibleSessionFilter(scopeLearnerA, { id: IDS.userClientLearnerA, userType: 'client', clientRole: 'client_learner' });
    assert.ok(sqlValues(learnerSess).includes(IDS.userClientLearnerA));

    // Support request filter binds orgScope
    const supFrag = supportRepo.visibleRequestFilter(scopeAdminA);
    assert.ok(sqlValues(supFrag).includes(IDS.orgA));
    assert.ok(!sqlValues(supFrag).includes(IDS.orgB));

    // Confirm exact 9 roles exist with zero staff/client permission overlap
    const staffSet = new Set(Object.values(STAFF_PERMISSIONS).flat());
    const clientSet = new Set(Object.values(CLIENT_PERMISSIONS).flat());
    assert.equal([...staffSet].filter((p) => clientSet.has(p)).length, 0);
  });
});

// =================================================================================================
// PART B: Full MySQL (`beaumont_test`) End-to-End Cross-Org, Project & Document IDOR Suite
// =================================================================================================

async function probeIsolatedTestDatabase() {
  const url = connectionUrl();
  const dbName = new URL(url).pathname.slice(1);
  if (!/_test$/i.test(dbName)) {
    return { ready: false, reason: `Refused unsafe database "${dbName}"` };
  }
  const prisma = getPrisma();
  try {
    const rows = await prisma.$queryRawUnsafe(
      "SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'ct\\_%'",
    );
    const count = Number(rows?.[0]?.cnt ?? 0);
    if (count === 0) {
      return { ready: false, reason: `Isolated test database "${dbName}" exists but has no migrated ct_* tables` };
    }
    return { ready: true, dbName, tableCount: count };
  } catch (err) {
    const cleanMsg = String(err?.message || '').replace(/\s+/g, ' ').trim();
    return { ready: false, reason: cleanMsg || 'Unable to connect to isolated _test database' };
  } finally {
    await closeDb();
  }
}

describe('D4-MP4 Part B: Full MySQL (beaumont_test) End-to-End Cross-Org & Project IDOR Matrix', () => {
  let dbProbe = { ready: false, reason: 'not probed' };
  let ctx = null;
  let seeded = {};

  before(async () => {
    dbProbe = await probeIsolatedTestDatabase();
    if (!dbProbe.ready) return;

    ctx = await setupDocuments();
    const sa = ctx.as('superAdmin');

    // Org A & Org B folders & documents
    const fA1 = await sa.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'D4-MP4 A1 Folder', projectId: ctx.projects.A1.id });
    const fA2 = await sa.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'D4-MP4 A2 Folder', projectId: ctx.projects.A2.id });
    const fB1 = await sa.post(`/admin/organisations/${ctx.orgs.B.id}/folders`, { name: 'D4-MP4 B1 Folder', projectId: ctx.projects.B1.id });
    seeded.folderA1 = fA1.body.data.id;
    seeded.folderA2 = fA2.body.data.id;
    seeded.folderB1 = fB1.body.data.id;

    const dA1 = await sa.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf('d4mp4-a1'), filename: 'A1.pdf', contentType: 'application/pdf',
      fields: { folderId: seeded.folderA1, projectId: ctx.projects.A1.id, visibility: 'shared' },
    });
    const dA2 = await sa.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf('d4mp4-a2'), filename: 'A2.pdf', contentType: 'application/pdf',
      fields: { folderId: seeded.folderA2, projectId: ctx.projects.A2.id, visibility: 'shared' },
    });
    const dB1 = await sa.upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
      buffer: fixtures.pdf('d4mp4-b1'), filename: 'B1.pdf', contentType: 'application/pdf',
      fields: { folderId: seeded.folderB1, projectId: ctx.projects.B1.id, visibility: 'shared' },
    });
    seeded.docA1 = dA1.body.data.id;
    seeded.docA2 = dA2.body.data.id;
    seeded.docB1 = dB1.body.data.id;
    seeded.docB1Version = dB1.body.data.currentVersionId;
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: Organisation A cannot read, download, version, move or link Organisation B projects, folders, deliverables or documents', async (t) => {
    if (!dbProbe.ready) return t.skip(`BLOCKED: ${dbProbe.reason}`);
    const a = ctx.as('clientAdminA');

    assert.equal((await a.get(`/client/projects/${ctx.projects.B1.id}`)).status, 404);
    assert.equal((await a.get(`/client/deliverables/${ctx.deliverables.B1review.id}`)).status, 404);
    assert.equal((await a.get(`/client/folders/${seeded.folderB1}`)).status, 404);
    assert.equal((await a.get(`/client/documents/${seeded.docB1}`)).status, 404);
    const dl = await a.download(`/client/documents/${seeded.docB1}/download`);
    assert.equal(dl.status, 404);
    assert.equal((await a.download(`/client/documents/${seeded.docA1}/versions/${seeded.docB1Version}/download`)).status, 404);
    assert.equal((await a.patch(`/client/documents/${seeded.docA1}`, { folderId: seeded.folderB1 })).status, 404);
    assert.equal((await a.patch(`/client/folders/${seeded.folderA1}`, { parentId: seeded.folderB1 })).status, 404);
  });

  test('B2: client_manager is isolated to assigned project A1 and cannot access A2, B1, or detach projectId', async (t) => {
    if (!dbProbe.ready) return t.skip(`BLOCKED: ${dbProbe.reason}`);
    const m = ctx.as('managerA');

    assert.equal((await m.get(`/client/projects/${ctx.projects.A1.id}`)).status, 200);
    assert.equal((await m.get(`/client/projects/${ctx.projects.A2.id}`)).status, 404);
    assert.equal((await m.get(`/client/projects/${ctx.projects.B1.id}`)).status, 404);
    assert.equal((await m.get(`/client/documents/${seeded.docA2}`)).status, 404);
    assert.equal((await m.download(`/client/documents/${seeded.docA2}/download`)).status, 404);
    assert.equal((await m.get(`/client/folders/${seeded.folderA2}`)).status, 404);
    assert.equal((await m.patch(`/client/documents/${seeded.docA1}`, { projectId: null })).status, 403);
    assert.equal((await m.patch(`/client/folders/${seeded.folderA1}`, { projectId: null })).status, 403);
  });

  test('B3: authorized document download returns private/no-store, attachment disposition & nosniff headers', async (t) => {
    if (!dbProbe.ready) return t.skip(`BLOCKED: ${dbProbe.reason}`);
    const dl = await ctx.as('clientAdminA').download(`/client/documents/${seeded.docA1}/download`);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers['cache-control'], 'private, no-store');
    assert.equal(dl.headers['x-content-type-options'], 'nosniff');
    assert.match(String(dl.headers['content-disposition'] || ''), /^attachment;/);
  });
});
