'use strict';

// Security & tenant isolation tests for documents and folders:
// 1. Organisation separation & cross-tenant access
// 2. Client role restrictions & internal visibility isolation
// 3. Unauthorised API requests & token revocation
// 4. Upload validation & attack payloads
// 5. No public/static exposure of private storage

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');

let ctx;
let folderA;
let folderA2; // linked to project A2 (managerA NOT a member)
let folderB;
let docA1Shared;
let docA1SharedV1;
let docA2Shared;
let docAInternal;
let docBShared;
let docBSharedV1;

before(async () => {
  ctx = await setupDocuments();

  folderA = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Org A Shared Folder',
  })).body.data.id;

  folderA2 = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Org A Project A2 Folder',
    projectId: ctx.projects.A2.id,
  })).body.data.id;

  folderB = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/folders`, {
    name: 'Org B Confidential Folder',
  })).body.data.id;

  const upA1 = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('org-a-project-a1'),
    filename: 'A1-Shared.pdf',
    contentType: 'application/pdf',
    fields: { folderId: folderA, projectId: ctx.projects.A1.id, visibility: 'shared' },
  });
  docA1Shared = upA1.body.data.id;
  docA1SharedV1 = upA1.body.data.currentVersionId;

  docA2Shared = (await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('org-a-project-a2'),
    filename: 'A2-Restricted.pdf',
    contentType: 'application/pdf',
    fields: { folderId: folderA2, projectId: ctx.projects.A2.id, visibility: 'shared' },
  })).body.data.id;

  docAInternal = (await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('staff-only-internal-notes'),
    filename: 'Internal-Consultant-Notes.pdf',
    contentType: 'application/pdf',
    fields: { folderId: folderA, visibility: 'internal' },
  })).body.data.id;

  const upB = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
    buffer: fixtures.pdf('org-b-secret-policy'),
    filename: 'B-Secret.pdf',
    contentType: 'application/pdf',
    fields: { folderId: folderB, projectId: ctx.projects.B1.id, visibility: 'shared' },
  });
  docBShared = upB.body.data.id;
  docBSharedV1 = upB.body.data.currentVersionId;
});

after(async () => { await ctx.teardown(); });

test('unauthenticated, forged and malformed tokens are rejected on document and folder routes', async () => {
  const req = ctx.request();
  assert.equal((await req.get('/api/consulting/client/documents')).status, 401);
  assert.equal((await req.get('/api/consulting/client/folders')).status, 401);
  assert.equal((await req.get(`/api/consulting/client/documents/${docA1Shared}/download`)).status, 401);
  assert.equal((await req.get('/api/consulting/admin/documents')).status, 401);

  // Explicit unauthenticated POST upload rejections on both client and admin routes.
  assert.equal(
    (await req.post('/api/consulting/client/documents')
      .attach('file', fixtures.pdf('unauth'), { filename: 'unauth.pdf', contentType: 'application/pdf' })).status,
    401,
  );
  assert.equal(
    (await req.post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
      .attach('file', fixtures.pdf('unauth-admin'), { filename: 'unauth.pdf', contentType: 'application/pdf' })).status,
    401,
  );

  const forged = jwt.sign({ tv: 0 }, 'wrong-secret-01234567890123456789012345', {
    subject: ctx.users.superAdmin.id, audience: 'beaumont-consulting', expiresIn: '1h',
  });
  assert.equal((await req.get(`/api/consulting/admin/documents/${docA1Shared}/download`).set('Authorization', `Bearer ${forged}`)).status, 401);
});

test('organisation separation: client A cannot list, read, download, modify or version org B documents or folders', async () => {
  const a = ctx.as('clientAdminA');

  const docs = await a.get('/client/documents');
  assert.equal(docs.status, 200);
  assert.ok(docs.body.data.every((d) => d.organisationId === ctx.orgs.A.id));
  assert.ok(!docs.body.data.some((d) => d.id === docBShared));

  const folders = await a.get('/client/folders');
  assert.equal(folders.status, 200);
  assert.ok(folders.body.data.every((f) => f.organisationId === ctx.orgs.A.id));
  assert.ok(!folders.body.data.some((f) => f.id === folderB));

  // Direct ID access returns 404 (never confirms existence of org B records).
  assert.equal((await a.get(`/client/folders/${folderB}`)).status, 404);
  assert.equal((await a.patch(`/client/folders/${folderB}`, { name: 'Hijack' })).status, 404);
  assert.equal((await a.get(`/client/documents/${docBShared}`)).status, 404);
  assert.equal((await a.get(`/client/documents/${docBShared}/versions`)).status, 404);
  assert.equal((await a.download(`/client/documents/${docBShared}/download`)).status, 404);
  assert.equal((await a.download(`/client/documents/${docBShared}/versions/${docBSharedV1}/download`)).status, 404);
  assert.equal((await a.patch(`/client/documents/${docBShared}`, { title: 'Tampered' })).status, 404);
  assert.equal((await a.upload(`/client/documents/${docBShared}/versions`, {
    buffer: fixtures.pdf('evil'), filename: 'evil.pdf', contentType: 'application/pdf',
  })).status, 404);

  // Version ID from org B cannot be downloaded through org A's document URL.
  assert.equal((await a.download(`/client/documents/${docA1Shared}/versions/${docBSharedV1}/download`)).status, 404);
});

test('client cannot spoof organisationId or link resources across tenants', async () => {
  const a = ctx.as('clientAdminA');
  // Query param rejected.
  assert.equal((await a.get(`/client/documents?organisationId=${ctx.orgs.B.id}`)).status, 422);
  // Multipart field rejected.
  const spoofUpload = await a.upload('/client/documents', {
    buffer: fixtures.pdf('spoof'),
    filename: 'spoof.pdf',
    contentType: 'application/pdf',
    fields: { organisationId: ctx.orgs.B.id },
  });
  assert.equal(spoofUpload.status, 422);

  // Uploading into org B folder, project or deliverable returns 404.
  for (const fields of [
    { folderId: folderB },
    { projectId: ctx.projects.B1.id },
    { deliverableId: ctx.deliverables.B1review.id },
  ]) {
    const res = await a.upload('/client/documents', {
      buffer: fixtures.pdf('cross-link'),
      filename: 'cross.pdf',
      contentType: 'application/pdf',
      fields,
    });
    assert.equal(res.status, 404, `Expected 404 for ${JSON.stringify(fields)}`);
  }

  // Moving org A doc into org B folder returns 404.
  assert.equal((await a.patch(`/client/documents/${docA1Shared}`, { folderId: folderB })).status, 404);
  // Moving org A folder into org B folder returns 404.
  assert.equal((await a.patch(`/client/folders/${folderA}`, { parentId: folderB })).status, 404);
  // Creating a subfolder inside org B folder returns 404.
  assert.equal((await a.post('/client/folders', { name: 'Sneaky', parentId: folderB })).status, 404);
});

test('internal documents are invisible to clients and clients cannot set visibility', async () => {
  const a = ctx.as('clientAdminA');
  const list = await a.get('/client/documents');
  assert.ok(!list.body.data.some((d) => d.id === docAInternal));
  assert.equal((await a.get(`/client/documents/${docAInternal}`)).status, 404);
  assert.equal((await a.download(`/client/documents/${docAInternal}/download`)).status, 404);
  assert.equal((await a.get(`/client/documents/${docAInternal}/versions`)).status, 404);
  assert.equal((await a.patch(`/client/documents/${docA1Shared}`, { visibility: 'internal' })).status, 422);
  assert.equal((await a.upload('/client/documents', {
    buffer: fixtures.pdf('vis'),
    filename: 'vis.pdf',
    contentType: 'application/pdf',
    fields: { visibility: 'internal' },
  })).status, 422);
});

test('client_manager cannot access documents or folders on non-member projects or detach project scope', async () => {
  const m = ctx.as('managerA');
  const docs = await m.get('/client/documents');
  assert.equal(docs.status, 200);
  assert.ok(docs.body.data.some((d) => d.id === docA1Shared));
  assert.ok(!docs.body.data.some((d) => d.id === docA2Shared));
  assert.equal((await m.get(`/client/documents/${docA2Shared}`)).status, 404);
  assert.equal((await m.download(`/client/documents/${docA2Shared}/download`)).status, 404);
  assert.equal((await m.get(`/client/folders/${folderA2}`)).status, 404);

  // client_manager must NOT be able to detach a member-project document into org-wide scope.
  assert.equal((await m.patch(`/client/documents/${docA1Shared}`, { projectId: null })).status, 403);

  // Create a member-project folder as admin and confirm client_manager cannot detach its projectId.
  const fA1 = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Org A Project A1 Folder',
    projectId: ctx.projects.A1.id,
  })).body.data.id;
  assert.equal((await m.patch(`/client/folders/${fA1}`, { projectId: null })).status, 403);

  // Documented pending business decision: under the current implemented policy, org-wide shared docs
  // (project_id IS NULL) are visible to client_manager unless Beaumont restricts them to member projects only.
  const orgWide = (await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('org-wide-shared'),
    filename: 'OrgWide.pdf',
    contentType: 'application/pdf',
    fields: { visibility: 'shared' },
  })).body.data.id;
  assert.equal((await m.get(`/client/documents/${orgWide}`)).status, 200);
});

test('role restrictions: training coordinator and trainer are read-only; staff/client areas stay separated', async () => {
  const tc = ctx.as('trainingCoordA');
  assert.equal((await tc.get('/client/documents')).status, 200);
  assert.equal((await tc.post('/client/folders', { name: 'Nope' })).status, 403);
  assert.equal((await tc.upload('/client/documents', {
    buffer: fixtures.pdf('no'), filename: 'no.pdf', contentType: 'application/pdf',
  })).status, 403);

  const trainer = ctx.as('trainer');
  assert.equal((await trainer.get('/admin/documents')).status, 200);
  assert.equal((await trainer.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'Nope' })).status, 403);

  // Consultant assigned to org A only cannot access org B docs/folders.
  const c = ctx.as('consultantA');
  assert.equal((await c.get(`/admin/documents/${docA1Shared}`)).status, 200);
  assert.equal((await c.get(`/admin/documents/${docBShared}`)).status, 404);
  assert.equal((await c.download(`/admin/documents/${docBShared}/download`)).status, 404);
  assert.equal((await c.get(`/admin/organisations/${ctx.orgs.B.id}/folders`)).status, 404);

  // Cross-area tokens rejected with 403.
  assert.equal((await ctx.as('clientAdminA').get('/admin/documents')).status, 403);
  assert.equal((await ctx.as('superAdmin').get('/client/documents')).status, 403);
});

test('upload endpoint rejects dangerous files, path traversal filenames, oversized files and malformed multipart', async () => {
  const a = ctx.as('clientAdminA');

  const attacks = [
    { filename: 'evil.php', contentType: 'application/pdf', buffer: fixtures.php() },
    { filename: 'xss.svg', contentType: 'image/svg+xml', buffer: fixtures.svg() },
    { filename: 'payload.exe.pdf', contentType: 'application/pdf', buffer: fixtures.pdf() },
    { filename: 'fake.pdf', contentType: 'application/pdf', buffer: fixtures.exe() },
    { filename: 'wrongmime.pdf', contentType: 'image/png', buffer: fixtures.pdf() },
    { filename: 'empty.pdf', contentType: 'application/pdf', buffer: Buffer.alloc(0) },
  ];
  for (const atk of attacks) {
    const res = await a.upload('/client/documents', atk);
    assert.equal(res.status, 422, `Expected 422 for ${atk.filename}`);
  }

  // Raw multipart request (bypasses form-data client basename stripping) with path traversal filename.
  const boundary = '----BeaumontTraversalTestBoundary';
  const rawTraversal = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../etc/passwd.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    fixtures.pdf('traversal'),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const traversalRes = await ctx.request()
    .post('/api/consulting/client/documents')
    .set('Authorization', `Bearer ${await ctx.token('clientAdminA')}`)
    .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
    .send(rawTraversal);
  assert.equal(traversalRes.status, 422);

  // Malformed multipart payload (missing closing boundary).
  const malformedRes = await ctx.request()
    .post('/api/consulting/client/documents')
    .set('Authorization', `Bearer ${await ctx.token('clientAdminA')}`)
    .set('Content-Type', `multipart/form-data; boundary=${boundary}`)
    .send(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n`));
  assert.equal(malformedRes.status, 400);

  // Missing file field.
  assert.equal((await a.upload('/client/documents', { fields: { title: 'No file' } })).status, 422);

  // Wrong file field name.
  assert.equal((await a.upload('/client/documents', {
    buffer: fixtures.pdf('wrong-field'), filename: 'ok.pdf', contentType: 'application/pdf', fieldName: 'document',
  })).status, 422);

  // Non-multipart JSON request rejected.
  const jsonRes = await ctx.request()
    .post('/api/consulting/client/documents')
    .set('Authorization', `Bearer ${await ctx.token('clientAdminA')}`)
    .send({ title: 'JSON attempt' });
  assert.equal(jsonRes.status, 400);

  // Oversized upload rejected with 413.
  const prevMax = process.env.MAX_UPLOAD_BYTES;
  process.env.MAX_UPLOAD_BYTES = '64';
  try {
    const big = await a.upload('/client/documents', {
      buffer: fixtures.txt('x'.repeat(200)), filename: 'big.txt', contentType: 'text/plain',
    });
    assert.equal(big.status, 413);
  } finally {
    if (prevMax === undefined) delete process.env.MAX_UPLOAD_BYTES;
    else process.env.MAX_UPLOAD_BYTES = prevMax;
  }
});

test('private storage is never exposed via public static URLs', async () => {
  const row = await ctx.db.findOne('ct_document_versions', { id: docA1SharedV1 });
  // API namespace probes must strictly 404.
  const apiProbe = await ctx.request().get(`/api/private-storage/${row.storage_key}`);
  assert.equal(apiProbe.status, 404, 'API storage probe must return 404');

  // Non-API probes must return 404, or (when frontend/dist SPA fallback is present) only the HTML shell — never PDF bytes.
  for (const probe of [
    `/private-storage/${row.storage_key}`,
    `/uploads/${row.storage_key}`,
    `/files/${row.storage_key}`,
  ]) {
    const res = await ctx.request().get(probe);
    if (res.status === 200) {
      assert.match(String(res.headers['content-type'] || ''), /text\/html/i, `Expected SPA HTML fallback, not file bytes on ${probe}`);
      assert.equal(String(res.text || '').includes('org-a-project-a1'), false, `Private file content leaked on ${probe}`);
      assert.equal(String(res.text || '').includes('%PDF-'), false, `PDF content leaked on ${probe}`);
    } else {
      assert.equal(res.status, 404, `Storage path should not be served: ${probe}`);
    }
  }
});
