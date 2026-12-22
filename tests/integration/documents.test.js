'use strict';

// Integration tests for folder hierarchy, document uploads, metadata, rename/move,
// version history, authenticated downloads, audit trail and rollback cleanup.

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const storage = require('../../src/config/storage');
const docRepo = require('../../src/modules/consulting/documents/document.repository');
const docService = require('../../src/modules/consulting/documents/document.service');

let ctx;
let rootFolderId;
let subFolderId;
let otherFolderId;
let documentId;
let version1Id;
let version2Id;
const v1Bytes = fixtures.pdf('version-one-content');
const v2Bytes = fixtures.pdf('version-two-updated-content');

before(async () => { ctx = await setupDocuments(); });
after(async () => { await ctx.teardown(); });

test('folders: create root and nested subfolders, tree, breadcrumbs, duplicate rejection', async () => {
  const admin = ctx.as('admin');
  const root = await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Governance Policies',
    description: 'Core compliance policies',
  });
  assert.equal(root.status, 201, JSON.stringify(root.body));
  assert.equal(root.body.data.organisationId, ctx.orgs.A.id);
  assert.equal(root.body.data.createdByName, 'admin');
  rootFolderId = root.body.data.id;

  // Duplicate sibling name (case-insensitive) rejected.
  const dup = await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'governance policies' });
  assert.equal(dup.status, 409);

  // Nested subfolder.
  const child = await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: '2026 Audits',
    parentId: rootFolderId,
  });
  assert.equal(child.status, 201);
  subFolderId = child.body.data.id;

  // Second root folder for move tests.
  const other = await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'Deliverables Archive' });
  assert.equal(other.status, 201);
  otherFolderId = other.body.data.id;

  // Breadcrumbs and tree reflect hierarchy.
  const detail = await admin.get(`/admin/folders/${subFolderId}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.breadcrumbs, [{ id: rootFolderId, name: 'Governance Policies' }]);

  const tree = await admin.get(`/admin/organisations/${ctx.orgs.A.id}/folders/tree`);
  assert.equal(tree.status, 200);
  const gov = tree.body.data.find((n) => n.id === rootFolderId);
  assert.equal(gov.children.length, 1);
  assert.equal(gov.children[0].id, subFolderId);
});

test('folders: rename, move, cycle prevention and non-empty archive protection', async () => {
  const admin = ctx.as('admin');
  // Cannot move a folder into itself or its own descendant.
  assert.equal((await admin.patch(`/admin/folders/${rootFolderId}`, { parentId: rootFolderId })).status, 409);
  assert.equal((await admin.patch(`/admin/folders/${rootFolderId}`, { parentId: subFolderId })).status, 409);

  // Cannot delete a folder that has active subfolders.
  assert.equal((await admin.delete(`/admin/folders/${rootFolderId}`)).status, 409);

  // Rename subfolder.
  const renamed = await admin.patch(`/admin/folders/${subFolderId}`, { name: '2026 CQC Audits' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.data.name, '2026 CQC Audits');
});

test('documents: authenticated upload records metadata, uploader identity, dates and hides storage keys', async () => {
  const res = await ctx.as('consultantA').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: v1Bytes,
    filename: 'Safeguarding Policy v1.pdf',
    contentType: 'application/pdf',
    fields: {
      title: 'Safeguarding Policy',
      description: 'Annual safeguarding review',
      category: 'policy',
      folderId: subFolderId,
      projectId: ctx.projects.A1.id,
      deliverableId: ctx.deliverables.A1review.id,
      visibility: 'shared',
      changeNote: 'Initial draft',
    },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const doc = res.body.data;
  documentId = doc.id;
  version1Id = doc.currentVersionId;

  assert.equal(doc.organisationId, ctx.orgs.A.id);
  assert.equal(doc.folderId, subFolderId);
  assert.equal(doc.projectId, ctx.projects.A1.id);
  assert.equal(doc.deliverableId, ctx.deliverables.A1review.id);
  assert.equal(doc.title, 'Safeguarding Policy');
  assert.equal(doc.originalFilename, 'Safeguarding Policy v1.pdf');
  assert.equal(doc.mimeType, 'application/pdf');
  assert.equal(doc.sizeBytes, v1Bytes.length);
  assert.equal(doc.sha256Checksum, crypto.createHash('sha256').update(v1Bytes).digest('hex'));
  assert.equal(doc.currentVersionNumber, 1);
  assert.equal(doc.createdBy, ctx.users.consultantA.id);
  assert.equal(doc.lastUploadedBy, ctx.users.consultantA.id);
  assert.equal(doc.lastUploadedByName, 'consultantA');
  assert.match(doc.createdAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.match(doc.lastUploadedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);

  // Storage internals must never appear in API payloads.
  assert.equal(doc.storageKey, undefined);
  assert.equal(doc.storageDriver, undefined);
  assert.ok(!JSON.stringify(res.body).includes(ctx.storageDir));

  // Verify the actual file sits under private-storage/<orgId>/<uuid>.pdf with no original filename on disk.
  const versionRow = await ctx.db.findOne('ct_document_versions', { id: version1Id });
  assert.ok(versionRow.storage_key.startsWith(`${ctx.orgs.A.id}/`));
  assert.ok(!versionRow.storage_key.includes('Safeguarding'));
  assert.ok(fs.existsSync(path.join(ctx.storageDir, versionRow.storage_key)));
});

test('documents: upload new version keeps immutable version history and supports downloading older versions', async () => {
  const res = await ctx.as('clientAdminA').upload(`/client/documents/${documentId}/versions`, {
    buffer: v2Bytes,
    filename: 'Safeguarding Policy v2.pdf',
    contentType: 'application/pdf',
    fields: { changeNote: 'Incorporated director feedback' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.currentVersionNumber, 2);
  version2Id = res.body.data.currentVersionId;
  assert.notEqual(version2Id, version1Id);
  assert.equal(res.body.data.lastUploadedBy, ctx.users.clientAdminA.id);
  assert.equal(res.body.data.versions.length, 2);
  assert.deepEqual(res.body.data.versions.map((v) => v.versionNumber), [2, 1]);

  // Latest download returns v2 bytes with strict security headers.
  const dlCurrent = await ctx.as('clientAdminA').download(`/client/documents/${documentId}/download`);
  assert.equal(dlCurrent.status, 200);
  assert.deepEqual(dlCurrent.body, v2Bytes);
  assert.equal(dlCurrent.headers['content-type'], 'application/pdf');
  assert.match(dlCurrent.headers['content-disposition'], /^attachment;/);
  assert.equal(dlCurrent.headers['x-content-type-options'], 'nosniff');
  assert.equal(dlCurrent.headers['cache-control'], 'private, no-store');
  assert.match(dlCurrent.headers['content-security-policy'], /sandbox/);
  assert.equal(dlCurrent.headers['x-document-version'], '2');

  // Historical version download returns exact v1 bytes untouched.
  const dlV1 = await ctx.as('consultantA').download(`/admin/documents/${documentId}/versions/${version1Id}/download`);
  assert.equal(dlV1.status, 200);
  assert.deepEqual(dlV1.body, v1Bytes);
  assert.equal(dlV1.headers['x-document-version'], '1');
});

test('documents: supports multiple business file types (docx, xlsx, csv, png)', async () => {
  const client = ctx.as('clientAdminA');
  const types = [
    { filename: 'handbook.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: fixtures.officeZip('docx') },
    { filename: 'matrix.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: fixtures.officeZip('xlsx') },
    { filename: 'roster.csv', contentType: 'text/csv', buffer: fixtures.csv() },
    { filename: 'logo.png', contentType: 'image/png', buffer: fixtures.png() },
  ];
  for (const t of types) {
    const res = await client.upload('/client/documents', t);
    assert.equal(res.status, 201, `Upload failed for ${t.filename}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.data.originalFilename, t.filename);
    assert.equal(res.body.data.visibility, 'shared');
  }
});

test('documents: rename and move between folders and back to root', async () => {
  const client = ctx.as('clientAdminA');
  const moved = await client.patch(`/client/documents/${documentId}`, {
    title: 'Safeguarding Policy (Final)',
    folderId: otherFolderId,
  });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.title, 'Safeguarding Policy (Final)');
  assert.equal(moved.body.data.folderId, otherFolderId);

  const rootMove = await client.patch(`/client/documents/${documentId}`, { folderId: null });
  assert.equal(rootMove.status, 200);
  assert.equal(rootMove.body.data.folderId, null);

  // Search escapes LIKE wildcards safely.
  const pct = await client.get('/client/documents?search=%25');
  assert.equal(pct.status, 200);
  assert.equal(pct.body.data.length, 0);
});

test('documents: soft-archive hides document, keeps audit & version rows, and allows deleting empty folder', async () => {
  const admin = ctx.as('admin');
  // Cannot archive folder while active subfolder exists; archive subfolder first.
  const delSub = await admin.delete(`/admin/folders/${subFolderId}`);
  assert.equal(delSub.status, 204);
  assert.equal((await admin.get(`/admin/folders/${subFolderId}`)).status, 404);

  const delDoc = await admin.delete(`/admin/documents/${documentId}`);
  assert.equal(delDoc.status, 204);
  assert.equal((await admin.get(`/admin/documents/${documentId}`)).status, 404);
  assert.equal((await admin.download(`/admin/documents/${documentId}/download`)).status, 404);

  // Version rows preserved for retention/auditability.
  const versions = await ctx.db.findMany('ct_document_versions', { document_id: documentId });
  assert.equal(versions.length, 2);

  // Audit log captured full document lifecycle.
  const actions = (await ctx.db.findMany('ct_audit_log', { organisation_id: ctx.orgs.A.id }))
    .map((r) => r.action);
  for (const expected of [
    'folder.created', 'folder.renamed', 'folder.archived',
    'document.uploaded', 'document.version_uploaded', 'document.downloaded',
    'document.moved', 'document.archived',
  ]) {
    assert.ok(actions.includes(expected), `Missing audit action ${expected}`);
  }
});

test('search escaping: normal, %, _, !, backslash and case-insensitive queries match literally', async () => {
  const admin = ctx.as('admin');
  const specialFolderNames = [
    'Budget 100% Plan',
    'Audit_Report_2026',
    'Urgent! Review',
  ];
  for (const name of specialFolderNames) {
    const res = await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name });
    assert.equal(res.status, 201, `Folder create failed for ${name}: ${JSON.stringify(res.body)}`);
  }

  for (const [term, expected] of [
    ['budget 100%', 'Budget 100% Plan'],
    ['%', 'Budget 100% Plan'],
    ['audit_report', 'Audit_Report_2026'],
    ['_', 'Audit_Report_2026'],
    ['!', 'Urgent! Review'],
  ]) {
    const res = await admin.get(`/admin/organisations/${ctx.orgs.A.id}/folders?search=${encodeURIComponent(term)}`);
    assert.equal(res.status, 200);
    const names = res.body.data.map((f) => f.name);
    assert.ok(names.includes(expected), `Expected "${expected}" when searching "${term}", got ${JSON.stringify(names)}`);
    if (term === '%') assert.ok(!names.includes('Urgent! Review'), '% must not act as a wildcard');
    if (term === '_') assert.ok(!names.includes('Urgent! Review'), '_ must not act as a wildcard');
  }

  // Folder names disallow backslashes (422), and searching for backslash returns 200 safely with no matches.
  assert.equal((await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'Path\\Literal Folder' })).status, 422);
  const bsFolder = await admin.get(`/admin/organisations/${ctx.orgs.A.id}/folders?search=${encodeURIComponent('\\')}`);
  assert.equal(bsFolder.status, 200);
  assert.equal(bsFolder.body.data.length, 0);

  // Document literal search with %, _, !, and backslash.
  const specialDocs = [
    { title: 'KPI 95% Target', filename: 'kpi_95.pdf' },
    { title: 'SOP_v1_Draft', filename: 'sop_v1.pdf' },
    { title: 'Alert! Action', filename: 'alert!.pdf' },
    { title: 'Ref\\2026\\Note', filename: 'ref-note.pdf' },
  ];
  for (const d of specialDocs) {
    const res = await admin.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf(d.title),
      filename: d.filename,
      contentType: 'application/pdf',
      fields: { title: d.title },
    });
    assert.equal(res.status, 201);
  }

  for (const [term, expected] of [
    ['95%', 'KPI 95% Target'],
    ['sop_v1', 'SOP_v1_Draft'],
    ['alert!', 'Alert! Action'],
    ['ref\\2026', 'Ref\\2026\\Note'],
  ]) {
    const res = await admin.get(`/admin/documents?organisationId=${ctx.orgs.A.id}&search=${encodeURIComponent(term)}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.data.some((d) => d.title === expected), `Doc search "${term}" missed "${expected}"`);
  }

  // Verify the portable ESCAPE '!' appears in generated SQL and uses bindings (no string interpolation).
  const captured = [];
  const listener = (query) => captured.push(query);
  const stopListening = ctx.onQuery(listener);
  try {
    await admin.get(`/admin/documents?organisationId=${ctx.orgs.A.id}&search=${encodeURIComponent("a'b%c_d!e")}`);
  } finally {
    stopListening();
  }
  const searchSql = captured.find((q) => /LIKE/i.test(q.query));
  assert.ok(searchSql, 'Expected a parameterized LIKE query');
  assert.match(searchSql.query, /ESCAPE '!'/i);
  assert.ok(!searchSql.query.includes("a'b"), 'Untrusted search input must never be concatenated into SQL');
});

test('documents: duplicate original filenames produce separate opaque storage keys without overwrite', async () => {
  const client = ctx.as('clientAdminA');
  const first = await client.upload('/client/documents', {
    buffer: fixtures.pdf('duplicate-one'),
    filename: 'SameName.pdf',
    contentType: 'application/pdf',
  });
  const second = await client.upload('/client/documents', {
    buffer: fixtures.pdf('duplicate-two'),
    filename: 'SameName.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.data.id, second.body.data.id);

  const v1 = await ctx.db.findOne('ct_document_versions', { id: first.body.data.currentVersionId });
  const v2 = await ctx.db.findOne('ct_document_versions', { id: second.body.data.currentVersionId });
  assert.notEqual(v1.storage_key, v2.storage_key);

  assert.deepEqual((await client.download(`/client/documents/${first.body.data.id}/download`)).body, fixtures.pdf('duplicate-one'));
  assert.deepEqual((await client.download(`/client/documents/${second.body.data.id}/download`)).body, fixtures.pdf('duplicate-two'));
});

test('documents: concurrent uploadVersion requests keep unique append-only versions and clean errors', async () => {
  const client = ctx.as('clientAdminA');
  const created = await client.upload('/client/documents', {
    buffer: fixtures.pdf('concurrency-v1'),
    filename: 'Concurrent.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(created.status, 201);
  const docId = created.body.data.id;

  const [r1, r2] = await Promise.all([
    client.upload(`/client/documents/${docId}/versions`, {
      buffer: fixtures.pdf('concurrency-a'),
      filename: 'Concurrent-a.pdf',
      contentType: 'application/pdf',
    }),
    client.upload(`/client/documents/${docId}/versions`, {
      buffer: fixtures.pdf('concurrency-b'),
      filename: 'Concurrent-b.pdf',
      contentType: 'application/pdf',
    }),
  ]);
  const statuses = [r1.status, r2.status];
  assert.ok(statuses.every((s) => s === 201 || s === 409), `Unexpected statuses: ${statuses}`);
  assert.ok(statuses.includes(201));

  const versions = await ctx.db.findMany('ct_document_versions', { document_id: docId }, null, { orderBy: ctx.db.sql`version_number ASC` });
  const nums = versions.map((v) => v.version_number);
  assert.equal(new Set(nums).size, nums.length, 'Version numbers must remain unique');
  const keys = versions.map((v) => v.storage_key);
  assert.equal(new Set(keys).size, keys.length, 'Storage keys must never collide');

  // Verify MariaDB ER_DUP_ENTRY maps cleanly to 409 and removes orphaned file.
  const origInsert = docRepo.insertVersion;
  const dupErr = Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY', errno: 1062 });
  docRepo.insertVersion = async () => { throw dupErr; };
  const tenantFilesBefore = fs.readdirSync(path.join(ctx.storageDir, ctx.orgs.A.id)).length;
  try {
    const raceRes = await client.upload(`/client/documents/${docId}/versions`, {
      buffer: fixtures.pdf('simulated-mariadb-dup'),
      filename: 'Race.pdf',
      contentType: 'application/pdf',
    });
    assert.equal(raceRes.status, 409);
  } finally {
    docRepo.insertVersion = origInsert;
  }
  const tenantFilesAfter = fs.readdirSync(path.join(ctx.storageDir, ctx.orgs.A.id)).length;
  assert.equal(tenantFilesAfter, tenantFilesBefore, 'Orphaned file must be removed after version conflict');
});

test('documents: DB failure after file write rolls back transaction, cleans file, and handles cleanup failure safely', async () => {
  const client = ctx.as('clientAdminA');
  const docsBefore = await ctx.db.count('ct_documents', {});
  const tenantDir = path.join(ctx.storageDir, ctx.orgs.A.id);
  const filesBefore = fs.existsSync(tenantDir) ? fs.readdirSync(tenantDir).length : 0;

  const origInsert = docRepo.insertVersion;
  docRepo.insertVersion = async () => { throw new Error('Simulated DB write failure'); };
  try {
    const res = await client.upload('/client/documents', {
      buffer: fixtures.pdf('rollback-target'),
      filename: 'Rollback.pdf',
      contentType: 'application/pdf',
    });
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes(ctx.storageDir));
  } finally {
    docRepo.insertVersion = origInsert;
  }

  const docsAfter = await ctx.db.count('ct_documents', {});
  const filesAfter = fs.existsSync(tenantDir) ? fs.readdirSync(tenantDir).length : 0;
  assert.equal(docsAfter, docsBefore, 'DB transaction must roll back on failure');
  assert.equal(filesAfter, filesBefore, 'Newly written private file must be deleted on rollback');

  // Simulate cleanup failure: logs safely, returns generic 500 without exposing paths.
  const logged = [];
  const origError = console.error;
  const origRemove = storage.removeFile;
  docRepo.insertVersion = async () => { throw new Error('Simulated DB write failure 2'); };
  storage.removeFile = async () => ({ removed: false, errorCode: 'EACCES' });
  console.error = (...args) => logged.push(args);
  try {
    const res = await client.upload('/client/documents', {
      buffer: fixtures.pdf('cleanup-fail-target'),
      filename: 'CleanupFail.pdf',
      contentType: 'application/pdf',
    });
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes(ctx.storageDir));
    assert.ok(logged.some((entry) => entry[0] === '[documents] orphaned_file_cleanup_failed'));
    assert.ok(!JSON.stringify(logged).includes(ctx.storageDir));
  } finally {
    docRepo.insertVersion = origInsert;
    storage.removeFile = origRemove;
    console.error = origError;
  }
});

test('documents: client abort during download destroys stream cleanly and keeps server healthy', async () => {
  const client = ctx.as('clientAdminA');
  const largePdf = Buffer.concat([fixtures.pdf('abort-header'), Buffer.alloc(256 * 1024, 0x41)]);
  const created = await client.upload('/client/documents', {
    buffer: largePdf,
    filename: 'AbortTest.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(created.status, 201);
  const docId = created.body.data.id;
  const token = await ctx.token('clientAdminA');

  const server = http.createServer(ctx.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const origPrepare = docService.prepareDownload;
  let capturedStream = null;
  docService.prepareDownload = async (...args) => {
    const result = await origPrepare(...args);
    capturedStream = result.stream;
    return result;
  };

  try {
    await new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: `/api/consulting/client/documents/${docId}/download`,
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-disposition'], /^attachment;/);
        assert.equal(res.headers['x-content-type-options'], 'nosniff');
        assert.match(res.headers['content-security-policy'], /sandbox/);
        res.once('data', () => {
          req.destroy();
          resolve();
        });
      });
      req.on('error', () => resolve());
      req.end();
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(capturedStream, 'Download stream should have been created');
    assert.equal(capturedStream.destroyed, true, 'Stream must be destroyed after client abort');

    // Confirm server still responds normally after aborted download.
    const health = await client.get(`/client/documents/${docId}`);
    assert.equal(health.status, 200);
  } finally {
    docService.prepareDownload = origPrepare;
    await new Promise((resolve) => server.close(resolve));
  }
});

test('folders: concurrent duplicate root folder creation and project-mismatch move are handled safely', async () => {
  const admin = ctx.as('admin');
  const [c1, c2] = await Promise.all([
    admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'Concurrent Root' }),
    admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, { name: 'concurrent root' }),
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [201, 409]);

  const projA1Folder = (await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Project A1 Docs',
    projectId: ctx.projects.A1.id,
  })).body.data.id;
  const projA2Folder = (await admin.post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Project A2 Docs',
    projectId: ctx.projects.A2.id,
  })).body.data.id;

  // Moving A2 folder under A1 folder with mismatched projectId must be rejected.
  const mismatchMove = await admin.patch(`/admin/folders/${projA2Folder}`, { parentId: projA1Folder });
  assert.equal(mismatchMove.status, 422);
});
