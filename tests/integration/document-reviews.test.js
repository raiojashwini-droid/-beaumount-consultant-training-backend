'use strict';

// Real createApp() tests for append-only document version reviews (ct_document_reviews)
// and deliverable feedback documentVersionId tenant validation.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');
const reviewService = require('../../src/modules/consulting/document-reviews/document-review.service');

let ctx;
let storageDir;
let prevStorageRoot;

let sharedDocA;
let sharedDocAV1;
let sharedDocAV2;
let internalDocA;
let internalDocAV1;
let sharedDocB;
let sharedDocBV1;

async function uploadDoc(asKey, routePath, { filename, contentType, buffer, fields = {} }) {
  const token = await ctx.token(asKey);
  const req = ctx.request()
    .post(`/api/consulting${routePath}`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', buffer, { filename, contentType });
  for (const [k, val] of Object.entries(fields)) req.field(k, String(val));
  return req;
}

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-doc-reviews-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  const resSharedA = await uploadDoc('consultantA', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'safeguarding-v1.pdf',
    contentType: 'application/pdf',
    buffer: fixtures.pdf('v1'),
    fields: { title: 'Safeguarding Policy', visibility: 'shared', projectId: ctx.projects.A1.id },
  });
  assert.equal(resSharedA.status, 201);
  sharedDocA = resSharedA.body.data;
  sharedDocAV1 = sharedDocA.currentVersionId;

  const resSharedAV2 = await uploadDoc('consultantA', `/admin/documents/${sharedDocA.id}/versions`, {
    filename: 'safeguarding-v2.pdf',
    contentType: 'application/pdf',
    buffer: fixtures.pdf('v2'),
    fields: { changeNote: 'Updated escalation path' },
  });
  assert.equal(resSharedAV2.status, 201);
  sharedDocAV2 = resSharedAV2.body.data.currentVersionId;

  const resInternalA = await uploadDoc('admin', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'internal-notes.pdf',
    contentType: 'application/pdf',
    buffer: fixtures.pdf('internal'),
    fields: { title: 'Internal Notes', visibility: 'internal' },
  });
  assert.equal(resInternalA.status, 201);
  internalDocA = resInternalA.body.data;
  internalDocAV1 = internalDocA.currentVersionId;

  const resSharedB = await uploadDoc('admin', `/admin/organisations/${ctx.orgs.B.id}/documents`, {
    filename: 'org-b-policy.pdf',
    contentType: 'application/pdf',
    buffer: fixtures.pdf('org-b'),
    fields: { title: 'Org B Policy', visibility: 'shared' },
  });
  assert.equal(resSharedB.status, 201);
  sharedDocB = resSharedB.body.data;
  sharedDocBV1 = sharedDocB.currentVersionId;
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('document reviews: unauthenticated requests return 401 and role boundaries hold', async () => {
  assert.equal((await ctx.request().get(`/api/consulting/admin/documents/${sharedDocA.id}/reviews`)).status, 401);
  assert.equal((await ctx.request().get(`/api/consulting/client/documents/${sharedDocA.id}/reviews`)).status, 401);
  assert.equal((await ctx.request().post(`/api/consulting/admin/documents/${sharedDocA.id}/versions/${sharedDocAV1}/request-review`).send({})).status, 401);
  assert.equal((await ctx.request().post(`/api/consulting/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`).send({ action: 'comment', comment: 'x' })).status, 401);

  assert.equal((await ctx.as('trainer').post(`/admin/documents/${sharedDocA.id}/versions/${sharedDocAV1}/request-review`, {})).status, 403);
  assert.equal((await ctx.as('trainingCoordA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'comment', comment: 'x' })).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get(`/client/documents/${sharedDocA.id}/reviews`)).status, 200);
});

test('document reviews: full lifecycle, version-scoped approval, and immutable version rows', async () => {
  const v1Before = await ctx.db.findOne('ct_document_versions', { id: sharedDocAV1 });
  const v2Before = await ctx.db.findOne('ct_document_versions', { id: sharedDocAV2 });

  // Internal documents cannot be sent for client review.
  const internalReq = await ctx.as('admin').post(`/admin/documents/${internalDocA.id}/versions/${internalDocAV1}/request-review`, { comment: 'Review?' });
  assert.equal(internalReq.status, 409);

  // Client cannot approve or request amendments before a review is requested.
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'approved' })).status, 409);
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'amendment_requested', comment: 'Need edit' })).status, 409);

  // Empty comment rejected on comment and amendment_requested.
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'comment', comment: '   ' })).status, 422);
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'amendment_requested' })).status, 422);

  // Staff requests review on v2 specifically.
  const reqRes = await ctx.as('consultantA').post(`/admin/documents/${sharedDocA.id}/versions/${sharedDocAV2}/request-review`, { comment: 'Please review v2' });
  assert.equal(reqRes.status, 201);
  assert.equal(reqRes.body.data.action, 'review_requested');
  assert.equal(reqRes.body.data.documentVersionId, sharedDocAV2);
  assert.equal(reqRes.body.data.versionNumber, 2);
  assert.equal(reqRes.body.data.storageKey, undefined);
  assert.equal(reqRes.body.data.storageDriver, undefined);
  assert.match(reqRes.body.data.createdAt, /Z$/);

  // Client manager can comment and request amendments, but CANNOT approve (403).
  const commentRes = await ctx.as('managerA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'comment', comment: 'Looks clear overall' });
  assert.equal(commentRes.status, 201);
  const amendRes = await ctx.as('managerA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'amendment_requested', comment: 'Fix footer date' });
  assert.equal(amendRes.status, 201);
  const mgrApprove = await ctx.as('managerA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'approved' });
  assert.equal(mgrApprove.status, 403);

  // Director approves v2; v1 remains unapproved and untouched.
  const approveRes = await ctx.as('directorA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'approved', comment: 'Approved for use' });
  assert.equal(approveRes.status, 201);
  assert.equal(approveRes.body.data.action, 'approved');
  assert.equal(approveRes.body.data.documentVersionId, sharedDocAV2);

  // Duplicate approval and re-request on already-approved v2 are rejected (409).
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV2}/reviews`, { action: 'approved' })).status, 409);
  assert.equal((await ctx.as('consultantA').post(`/admin/documents/${sharedDocA.id}/versions/${sharedDocAV2}/request-review`, {})).status, 409);

  // History lists all 4 append-only rows for v2, and 0 rows for v1.
  const staffHist = await ctx.as('consultantA').get(`/admin/documents/${sharedDocA.id}/reviews`);
  const clientHist = await ctx.as('clientAdminA').get(`/client/documents/${sharedDocA.id}/reviews`);
  assert.equal(staffHist.status, 200);
  assert.equal(clientHist.status, 200);
  assert.deepEqual(
    clientHist.body.data.map((r) => r.action),
    ['review_requested', 'comment', 'amendment_requested', 'approved'],
  );
  const v1Hist = await ctx.as('clientAdminA').get(`/client/documents/${sharedDocA.id}/reviews?versionId=${sharedDocAV1}`);
  assert.equal(v1Hist.status, 200);
  assert.equal(v1Hist.body.data.length, 0);

  // Version rows were never altered or overwritten.
  const v1After = await ctx.db.findOne('ct_document_versions', { id: sharedDocAV1 });
  const v2After = await ctx.db.findOne('ct_document_versions', { id: sharedDocAV2 });
  assert.deepEqual(v1After, v1Before);
  assert.deepEqual(v2After, v2Before);

  // Audit records exist for every write.
  const auditActions = (await ctx.db.findMany('ct_audit_log', { entity_id: sharedDocA.id })).map((r) => r.action);
  for (const a of ['document.review_requested', 'document.review_comment', 'document.review_amendment_requested', 'document.review_approved']) {
    assert.ok(auditActions.includes(a), `missing audit action ${a}`);
  }
});

test('document reviews: staff cannot approve on behalf of a client', async () => {
  // Staff token blocked from client review endpoint (403).
  assert.equal((await ctx.as('superAdmin').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'approved' })).status, 403);
  assert.equal((await ctx.as('admin').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'approved' })).status, 403);
  assert.equal((await ctx.as('consultantA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'approved' })).status, 403);

  // Admin has no approve route and strict validation rejects smuggling action into request-review.
  assert.equal((await ctx.as('admin').post(`/admin/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'approved' })).status, 404);
  assert.equal((await ctx.as('admin').post(`/admin/documents/${sharedDocA.id}/versions/${sharedDocAV1}/request-review`, { action: 'approved' })).status, 422);

  // Service-level defense in depth also rejects staff principals.
  await assert.rejects(
    () => reviewService.submitReview(
      { principal: { id: ctx.users.superAdmin.id, userType: 'staff', staffRole: 'super_admin' }, scope: { all: true } },
      sharedDocA.id,
      sharedDocAV1,
      { action: 'approved' },
    ),
    (err) => err.status === 403,
  );
});

test('document reviews: cross-tenant isolation (client B gets 404 on everything in A)', async () => {
  const b = ctx.as('clientAdminB');
  assert.equal((await b.get(`/client/documents/${sharedDocA.id}/reviews`)).status, 404);
  assert.equal((await b.get(`/client/documents/${sharedDocA.id}/reviews?versionId=${sharedDocAV1}`)).status, 404);
  assert.equal((await b.post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'comment', comment: 'nope' })).status, 404);
  assert.equal((await b.post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'amendment_requested', comment: 'nope' })).status, 404);
  assert.equal((await b.post(`/client/documents/${sharedDocA.id}/versions/${sharedDocAV1}/reviews`, { action: 'approved' })).status, 404);

  // Cross-document / cross-tenant versionId mismatch returns 404.
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${sharedDocA.id}/versions/${sharedDocBV1}/reviews`, { action: 'comment', comment: 'mismatch' })).status, 404);
  assert.equal((await ctx.as('clientAdminA').get(`/client/documents/${sharedDocA.id}/reviews?versionId=${sharedDocBV1}`)).status, 404);

  // Internal doc in own org returns 404 for clients.
  assert.equal((await ctx.as('clientAdminA').get(`/client/documents/${internalDocA.id}/reviews`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${internalDocA.id}/versions/${internalDocAV1}/reviews`, { action: 'comment', comment: 'internal' })).status, 404);

  // Spoofing organisationId rejected by strict validation (422).
  assert.equal((await b.post(`/client/documents/${sharedDocB.id}/versions/${sharedDocBV1}/reviews`, { action: 'comment', comment: 'x', organisationId: ctx.orgs.A.id })).status, 422);

  // Unassigned consultant gets 404 on Org B review routes.
  assert.equal((await ctx.as('consultantA').get(`/admin/documents/${sharedDocB.id}/reviews`)).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/documents/${sharedDocB.id}/versions/${sharedDocBV1}/request-review`, {})).status, 404);
});

test('deliverable feedback links documentVersionId with tenant and visibility enforcement', async () => {
  const deliverableId = ctx.deliverables.A1review.id;
  const a = ctx.as('clientAdminA');

  // Cannot link Org B version or Org A internal version (404).
  assert.equal((await a.post(`/client/deliverables/${deliverableId}/feedback`, {
    decision: 'comment', comment: 'cross-tenant', documentVersionId: sharedDocBV1,
  })).status, 404);
  assert.equal((await a.post(`/client/deliverables/${deliverableId}/feedback`, {
    decision: 'comment', comment: 'internal-link', documentVersionId: internalDocAV1,
  })).status, 404);

  // Can link shared Org A version and it is returned on deliverable detail.
  const ok = await a.post(`/client/deliverables/${deliverableId}/feedback`, {
    decision: 'comment', comment: 'Reviewed against v2', documentVersionId: sharedDocAV2,
  });
  assert.equal(ok.status, 201);
  assert.ok(ok.body.data.feedback.some((f) => f.documentVersionId === sharedDocAV2));

  // Client B still gets 404 on Org A deliverable feedback.
  assert.equal((await ctx.as('clientAdminB').post(`/client/deliverables/${deliverableId}/feedback`, {
    decision: 'comment', comment: 'cross-tenant', documentVersionId: sharedDocBV1,
  })).status, 404);
});
