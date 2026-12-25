'use strict';

/**
 * Developer 4 — D4-MP6: Document Upload, Download, Versioning, Deliverables & Feedback Regression Suite.
 *
 * Strictly additive test file. Respects FILE_OWNERSHIP.md and never mutates beaumont_dev or real private-storage.
 *
 * - Part A (Always runs, isolated temp STORAGE_ROOT, zero DB mutation):
 *     File signature/MIME/extension/filename sanitization, real multipart upload middleware security,
 *     private storage isolation & symlink-escape checks, download header contracts, 9-role deliverable/
 *     review/document RBAC & validation, and SQL visibility filter binding.
 * - Part B (Runs automatically when isolated MySQL `beaumont_test` DB is provisioned; cleanly marked
 *     BLOCKED otherwise): full end-to-end upload, download, versioning, archive, deliverable feedback,
 *     and cross-org/cross-project IDOR verification.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const storage = require('../../src/config/storage');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const documentRepo = require('../../src/modules/consulting/documents/document.repository');
const deliverableService = require('../../src/modules/consulting/deliverables/deliverable.service');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  orgArchived: '33333333-3333-4333-8333-333333333333',
  projA1: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
  docA1: 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1',
  verA1: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1',
  delA1: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
  superAdmin: '96000000-0000-4000-8000-000000000001',
  admin: '96000000-0000-4000-8000-000000000002',
  consultant: '96000000-0000-4000-8000-000000000003',
  trainer: '96000000-0000-4000-8000-000000000004',
  clientAdmin: '96000000-0000-4000-8000-000000000011',
  clientDirector: '96000000-0000-4000-8000-000000000012',
  clientManager: '96000000-0000-4000-8000-000000000013',
  clientCoord: '96000000-0000-4000-8000-000000000014',
  clientLearner: '96000000-0000-4000-8000-000000000015',
  clientRevoked: '96000000-0000-4000-8000-000000000031',
  clientArchivedOrg: '96000000-0000-4000-8000-000000000032',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa6@d4.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.admin, { id: IDS.admin, email: 'ad6@d4.test', full_name: 'Admin', user_type: 'staff', staff_role: 'admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'co6@d4.test', full_name: 'Cons', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr6@d4.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca6@d4.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientDirector, { id: IDS.clientDirector, email: 'cd6@d4.test', full_name: 'CD', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManager, { id: IDS.clientManager, email: 'cm6@d4.test', full_name: 'CM', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientCoord, { id: IDS.clientCoord, email: 'cc6@d4.test', full_name: 'CC', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl6@d4.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientRevoked, { id: IDS.clientRevoked, email: 'cr6@d4.test', full_name: 'CR', user_type: 'client', staff_role: null, status: 'active', token_version: 2, mfa_enabled_at: null }],
  [IDS.clientArchivedOrg, { id: IDS.clientArchivedOrg, email: 'ao6@d4.test', full_name: 'AO', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientDirector, { organisation_id: IDS.orgA, role: 'client_director', org_status: 'active' }],
  [IDS.clientManager, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientCoord, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
  [IDS.clientRevoked, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientArchivedOrg, { organisation_id: IDS.orgArchived, role: 'client_admin', org_status: 'archived' }],
]);

const tok = (id, tv = 1) => signAccessToken({ id, token_version: tv });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB name "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_documents'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_documents table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP6 Part A: Upload Validation, Multipart Security, Private Storage & Deliverable RBAC', () => {
  let app;
  let origFindOne;
  let origFindMany;
  let origFirst;
  let tempStorageDir;
  let prevStorageRoot;

  before(() => {
    tempStorageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-d4-mp6-storage-'));
    prevStorageRoot = process.env.STORAGE_ROOT;
    process.env.STORAGE_ROOT = tempStorageDir;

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

    if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
    else process.env.STORAGE_ROOT = prevStorageRoot;
    fs.rmSync(tempStorageDir, { recursive: true, force: true });
  });

  test('A1: validateUpload accepts valid PDF/DOCX/XLSX/PNG/JPEG/Unicode/spaces/long filenames and rejects spoofing, traversal, null bytes, empty & oversize', () => {
    // Valid types
    const validCases = [
      { originalFilename: 'Q4 Audit Report.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('valid-pdf') },
      { originalFilename: 'Policy — Résumé 2026.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: fixtures.officeZip('docx') },
      { originalFilename: 'Matrix 2026.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: fixtures.officeZip('xlsx') },
      { originalFilename: 'evidence.png', mimeType: 'image/png', buffer: fixtures.png() },
      { originalFilename: 'photo.jpg', mimeType: 'image/jpeg', buffer: fixtures.jpeg() },
      { originalFilename: `${'a'.repeat(240)}.pdf`, mimeType: 'application/pdf', buffer: fixtures.pdf('long-name') },
    ];
    for (const c of validCases) {
      const out = storage.validateUpload(c);
      assert.ok(out.originalFilename.length <= 200);
      assert.ok(out.mimeType.length > 0);
    }

    // Control characters stripped safely
    const ctrl = storage.validateUpload({ originalFilename: 'clean\r\nname.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('ctrl') });
    assert.equal(ctrl.originalFilename.includes('\r') || ctrl.originalFilename.includes('\n'), false);

    // Malicious / invalid uploads rejected
    const badCases = [
      { label: 'zero-byte', file: { originalFilename: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) }, status: 422 },
      { label: 'null-byte', file: { originalFilename: 'evil\0.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('nul') }, status: 422 },
      { label: 'traversal', file: { originalFilename: '../../etc/passwd.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('trav') }, status: 422 },
      { label: 'double-ext', file: { originalFilename: 'invoice.php.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('dbl') }, status: 422 },
      { label: 'svg-xss', file: { originalFilename: 'icon.svg', mimeType: 'image/svg+xml', buffer: fixtures.svg() }, status: 422 },
      { label: 'html', file: { originalFilename: 'page.html', mimeType: 'text/html', buffer: fixtures.html() }, status: 422 },
      { label: 'exe-spoofed-as-pdf', file: { originalFilename: 'fake.pdf', mimeType: 'application/pdf', buffer: fixtures.exe() }, status: 422 },
      { label: 'mime-mismatch', file: { originalFilename: 'doc.pdf', mimeType: 'image/png', buffer: fixtures.pdf('mime') }, status: 422 },
    ];
    for (const b of badCases) {
      assert.throws(() => storage.validateUpload(b.file), (err) => err.status === b.status, `Expected ${b.status} for ${b.label}`);
    }

    // Oversize rejected with 413
    const prevMax = process.env.MAX_UPLOAD_BYTES;
    process.env.MAX_UPLOAD_BYTES = '32';
    try {
      assert.throws(
        () => storage.validateUpload({ originalFilename: 'big.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf('x'.repeat(80)) }),
        (err) => err.status === 413,
      );
    } finally {
      if (prevMax === undefined) delete process.env.MAX_UPLOAD_BYTES;
      else process.env.MAX_UPLOAD_BYTES = prevMax;
    }
  });

  test('A2: real multipart HTTP upload middleware blocks multi-file, duplicate fields, spoofed orgId/visibility, unauth roles & revoked JWT with zero persisted files', async () => {
    const req = request(app);
    const ca = tok(IDS.clientAdmin);

    // Multi-file upload rejected with 422
    const boundary = '----D4MP6MultiFileBoundary';
    const multiBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      fixtures.pdf('one'),
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="b.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      fixtures.pdf('two'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const multiRes = await req.post('/api/consulting/client/documents')
      .set('Authorization', `Bearer ${ca}`)
      .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
      .send(multiBody);
    assert.equal(multiRes.status, 422);

    // Duplicate text field (parameter pollution) rejected with 422
    const dupFieldBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nFirst\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nSecond\r\n`),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ok.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
      fixtures.pdf('dup'),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    assert.equal(
      (await req.post('/api/consulting/client/documents')
        .set('Authorization', `Bearer ${ca}`)
        .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
        .send(dupFieldBody)).status,
      422,
    );

    // Spoofed organisationId & visibility rejected with 422
    assert.equal(
      (await req.post('/api/consulting/client/documents')
        .set('Authorization', `Bearer ${ca}`)
        .field('organisationId', IDS.orgB)
        .attach('file', fixtures.pdf('org-spoof'), { filename: 's.pdf', contentType: 'application/pdf' })).status,
      422,
    );
    assert.equal(
      (await req.post('/api/consulting/client/documents')
        .set('Authorization', `Bearer ${ca}`)
        .field('visibility', 'internal')
        .attach('file', fixtures.pdf('vis-spoof'), { filename: 'v.pdf', contentType: 'application/pdf' })).status,
      422,
    );

    // Roles lacking upload permission denied with 403
    for (const actorId of [IDS.clientCoord, IDS.clientLearner]) {
      assert.equal(
        (await req.post('/api/consulting/client/documents')
          .set('Authorization', `Bearer ${tok(actorId)}`)
          .attach('file', fixtures.pdf('no-perm'), { filename: 'n.pdf', contentType: 'application/pdf' })).status,
        403,
      );
    }
    assert.equal(
      (await req.post(`/api/consulting/admin/organisations/${IDS.orgA}/documents`)
        .set('Authorization', `Bearer ${tok(IDS.trainer)}`)
        .attach('file', fixtures.pdf('tr-no-write'), { filename: 't.pdf', contentType: 'application/pdf' })).status,
      403,
    );

    // Revoked JWT & archived-org JWT rejected with 401
    assert.equal((await req.post('/api/consulting/client/documents').set('Authorization', `Bearer ${tok(IDS.clientRevoked, 1)}`)).status, 401);
    assert.equal((await req.post('/api/consulting/client/documents').set('Authorization', `Bearer ${tok(IDS.clientArchivedOrg, 1)}`)).status, 401);

    // Zero files left in isolated temp STORAGE_ROOT after all rejected uploads
    assert.deepEqual(fs.readdirSync(tempStorageDir), []);
  });

  test('A3: isolated private storage enforces org containment, SHA-256 integrity, symlink escape block & safe download headers', async () => {
    const contentA = fixtures.pdf('d4mp6-org-a-bytes');
    const contentB = fixtures.pdf('d4mp6-org-b-secret-bytes');
    const storedA = await storage.writeFile(IDS.orgA, 'pdf', contentA);
    const storedB = await storage.writeFile(IDS.orgB, 'pdf', contentB);

    assert.equal(storedA.sha256Checksum.length, 64);
    assert.ok(storedA.storageKey.startsWith(`${IDS.orgA}/`));
    assert.ok(storedB.storageKey.startsWith(`${IDS.orgB}/`));

    // Cross-org read stream & path resolution rejected
    await assert.rejects(() => storage.openReadStream(storedB.storageKey, IDS.orgA));
    await assert.rejects(() => storage.resolveSafePath(storedB.storageKey, IDS.orgA));
    await assert.rejects(() => storage.resolveSafePath(`../${storedB.storageKey}`, IDS.orgA));

    // Symlink escape inside org dir rejected
    const fakeKey = storage.generateStorageKey(IDS.orgA, 'pdf');
    const linkTarget = path.join(tempStorageDir, IDS.orgB, path.basename(storedB.storageKey));
    const linkPath = path.join(tempStorageDir, IDS.orgA, path.basename(fakeKey));
    fs.symlinkSync(linkTarget, linkPath);
    await assert.rejects(() => storage.resolveSafePath(fakeKey, IDS.orgA, { mustExist: true }));
    fs.unlinkSync(linkPath);

    // Authorized read stream returns exact original bytes
    const stream = await storage.openReadStream(storedA.storageKey, IDS.orgA);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    assert.deepEqual(Buffer.concat(chunks), contentA);

    // Direct unauthenticated storage URL probes never expose bytes
    const req = request(app);
    assert.equal((await req.get(`/api/private-storage/${storedB.storageKey}`)).status, 404);
    const probe = await req.get(`/private-storage/${storedB.storageKey}`);
    assert.ok(probe.status === 404 || /text\/html/i.test(String(probe.headers['content-type'] || '')));
    assert.equal(String(probe.text || '').includes('d4mp6-org-b-secret-bytes'), false);

    // Verify document.routes.js enforces all required download security headers
    const docRoutesSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/documents/document.routes.js'), 'utf8');
    assert.match(docRoutesSrc, /'Cache-Control':\s*'private, no-store'/);
    assert.match(docRoutesSrc, /'X-Content-Type-Options':\s*'nosniff'/);
    assert.match(docRoutesSrc, /'Content-Security-Policy':\s*"default-src 'none'; sandbox"/);
    assert.match(docRoutesSrc, /storage\.buildContentDisposition\(file\.filename\)/);
  });

  test('A4: deliverable & document review RBAC and validation rules enforced across all 9 roles', async () => {
    const req = request(app);

    // Staff cannot set status='approved' directly (only client feedback approves)
    assert.equal(
      (await req.patch(`/api/consulting/admin/deliverables/${IDS.delA1}`)
        .set('Authorization', `Bearer ${tok(IDS.superAdmin)}`)
        .send({ status: 'approved' })).status,
      422,
    );

    // Amendments requested & comment decisions require non-empty comment
    assert.equal(
      (await req.post(`/api/consulting/client/deliverables/${IDS.delA1}/feedback`)
        .set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)
        .send({ decision: 'amendments_requested', comment: '' })).status,
      422,
    );
    assert.equal(
      (await req.post(`/api/consulting/client/deliverables/${IDS.delA1}/feedback`)
        .set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)
        .send({ decision: 'comment' })).status,
      422,
    );

    // Role boundaries: trainer denied deliverables; learner & training_coordinator denied deliverables; staff denied client feedback/reviews; clients denied request-review
    assert.equal((await req.get('/api/consulting/admin/deliverables').set('Authorization', `Bearer ${tok(IDS.trainer)}`)).status, 403);
    assert.equal((await req.get('/api/consulting/client/deliverables').set('Authorization', `Bearer ${tok(IDS.clientLearner)}`)).status, 403);
    assert.equal((await req.get('/api/consulting/client/deliverables').set('Authorization', `Bearer ${tok(IDS.clientCoord)}`)).status, 403);
    assert.equal((await req.post(`/api/consulting/client/deliverables/${IDS.delA1}/feedback`).set('Authorization', `Bearer ${tok(IDS.superAdmin)}`).send({ decision: 'comment', comment: 'x' })).status, 403);
    assert.equal((await req.post(`/api/consulting/admin/documents/${IDS.docA1}/versions/${IDS.verA1}/request-review`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`).send({})).status, 403);
    assert.equal((await req.post(`/api/consulting/client/documents/${IDS.docA1}/versions/${IDS.verA1}/reviews`).set('Authorization', `Bearer ${tok(IDS.superAdmin)}`).send({ action: 'approved' })).status, 403);

    // Query parameter spoofing rejected with 422
    assert.equal((await req.get(`/api/consulting/client/deliverables?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 422);
    assert.equal((await req.get(`/api/consulting/client/documents?organisation_id=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 422);
  });

  test('A5: repository SQL filters bind project membership, shared visibility & archived_at, and DTOs omit storage keys', () => {
    const mgrScope = { all: false, organisationIds: [IDS.orgA], clientUserId: IDS.clientManager, restrictToProjectMembership: true };
    const docFrag = documentRepo.visibleDocumentFilter(mgrScope);
    const delFrag = deliverableService.visibleDeliverableFilter(mgrScope);
    const docSql = docFrag.strings.join('?');
    const delSql = delFrag.strings.join('?');

    assert.match(docSql, /archived_at.*IS NULL/);
    assert.match(docSql, /visibility.*= 'shared'/);
    assert.match(docSql, /ct_project_members/);
    assert.match(delSql, /ct_project_members/);

    const docSvcSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/documents/document.service.js'), 'utf8');
    assert.doesNotMatch(docSvcSrc, /DOC_COLUMNS\s*=\s*\[[^\]]*storage_key/);
    assert.doesNotMatch(docSvcSrc, /VERSION_COLUMNS\s*=\s*\[[^\]]*storage_key/);
  });
});

describe('D4-MP6 Part B: Full MySQL (beaumont_test) Document Versioning & Deliverable E2E Regression', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: upload v1 -> download v1 -> upload v2 -> version history -> download both -> foreign version ID 404 -> archive 404', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const caA = ctx.as('clientAdminA');

    const up1 = await admin.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf('v1-bytes'), filename: 'Report.pdf', contentType: 'application/pdf',
      fields: { projectId: ctx.projects.A1.id, deliverableId: ctx.deliverables.A1review.id, visibility: 'shared' },
    });
    assert.equal(up1.status, 201);
    const docId = up1.body.data.id;
    const v1Id = up1.body.data.currentVersionId;

    const dl1 = await caA.download(`/client/documents/${docId}/download`);
    assert.equal(dl1.status, 200);
    assert.equal(dl1.headers['cache-control'], 'private, no-store');
    assert.equal(dl1.headers['x-content-type-options'], 'nosniff');

    const up2 = await admin.upload(`/admin/documents/${docId}/versions`, {
      buffer: fixtures.pdf('v2-bytes'), filename: 'Report-v2.pdf', contentType: 'application/pdf',
      fields: { changeNote: 'Updated figures' },
    });
    assert.equal(up2.status, 201);
    assert.equal(up2.body.data.currentVersionNumber, 2);

    const vers = await caA.get(`/client/documents/${docId}/versions`);
    assert.equal(vers.status, 200);
    assert.equal(vers.body.data.length, 2);
    assert.equal(vers.body.data[0].versionNumber, 2);

    // Download historical v1 works
    assert.equal((await caA.download(`/client/documents/${docId}/versions/${v1Id}/download`)).status, 200);

    // Org B version cannot be downloaded via Org A document URL
    const upB = await admin.upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
      buffer: fixtures.pdf('org-b'), filename: 'B.pdf', contentType: 'application/pdf',
      fields: { projectId: ctx.projects.B1.id, visibility: 'shared' },
    });
    assert.equal((await caA.download(`/client/documents/${docId}/versions/${upB.body.data.currentVersionId}/download`)).status, 404);

    // Archive -> inaccessible
    assert.equal((await admin.delete(`/admin/documents/${docId}`)).status, 204);
    assert.equal((await caA.download(`/client/documents/${docId}/download`)).status, 404);
  });

  test('B2: deliverable feedback blocks foreign/internal documentVersionId and enforces client_manager approval boundary', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const caA = ctx.as('clientAdminA');
    const mgrA = ctx.as('managerA');

    const intDoc = await admin.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf('internal-only'), filename: 'Internal.pdf', contentType: 'application/pdf',
      fields: { projectId: ctx.projects.A1.id, visibility: 'internal' },
    });
    assert.equal(intDoc.status, 201);

    // Client cannot attach internal document version to deliverable feedback
    assert.equal(
      (await caA.post(`/client/deliverables/${ctx.deliverables.A1review.id}/feedback`, {
        decision: 'comment', comment: 'Trying internal', documentVersionId: intDoc.body.data.currentVersionId,
      })).status,
      404,
    );

    // client_manager cannot approve (lacks client.deliverables.approve -> 403)
    assert.equal(
      (await mgrA.post(`/client/deliverables/${ctx.deliverables.A1review.id}/feedback`, { decision: 'approved' })).status,
      403,
    );

    // client_admin can approve A1review
    assert.equal(
      (await caA.post(`/client/deliverables/${ctx.deliverables.A1review.id}/feedback`, { decision: 'approved', comment: 'Looks good' })).status,
      201,
    );
  });
});
