'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');

// Valid 1x1 PNG buffer (PNG magic + IHDR + IDAT + IEND).
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'ascii');

let ctx;
let tmpDir;
let origStorageRoot;
let origAvEnabled;
let origRequireClean;

before(async () => {
  origStorageRoot = process.env.STORAGE_ROOT;
  origAvEnabled = process.env.AV_SCAN_ENABLED;
  origRequireClean = process.env.AV_REQUIRE_CLEAN_SCAN_FOR_DOWNLOAD;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-org-logo-'));
  process.env.STORAGE_ROOT = tmpDir;
  process.env.AV_SCAN_ENABLED = 'false';
  process.env.AV_REQUIRE_CLEAN_SCAN_FOR_DOWNLOAD = 'false';
  ctx = await setup();
});

after(async () => {
  await closeDb();
  if (origStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = origStorageRoot;
  if (origAvEnabled === undefined) delete process.env.AV_SCAN_ENABLED;
  else process.env.AV_SCAN_ENABLED = origAvEnabled;
  if (origRequireClean === undefined) delete process.env.AV_REQUIRE_CLEAN_SCAN_FOR_DOWNLOAD;
  else process.env.AV_REQUIRE_CLEAN_SCAN_FOR_DOWNLOAD = origRequireClean;
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function authHeader(userKey) {
  return { Authorization: `Bearer ${await ctx.token(userKey)}` };
}

test('upload, preview/download (staff + client), remove, and re-link via PUT/PATCH', async () => {
  const orgAId = ctx.orgs.A.id;
  const orgBId = ctx.orgs.B.id;

  // Initially no logo -> 404 for both staff and client.
  assert.equal((await ctx.as('admin').get(`/admin/organisations/${orgAId}/logo`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').get('/client/organisation/logo')).status, 404);

  // Non-image upload is rejected with 422.
  const pdfRes = await ctx.request()
    .post(`/api/consulting/admin/organisations/${orgAId}/logo`)
    .set(await authHeader('admin'))
    .attach('file', VALID_PDF, { filename: 'not-an-image.pdf', contentType: 'application/pdf' });
  assert.equal(pdfRes.status, 422, JSON.stringify(pdfRes.body));

  // Upload valid PNG logo for org A.
  const uploadRes = await ctx.request()
    .post(`/api/consulting/admin/organisations/${orgAId}/logo`)
    .set(await authHeader('admin'))
    .attach('file', VALID_PNG, { filename: 'logo.png', contentType: 'image/png' });
  assert.equal(uploadRes.status, 200, JSON.stringify(uploadRes.body));
  const logoDocId = uploadRes.body.data.logoDocumentId;
  assert.ok(logoDocId);

  // Staff can preview/download with safe inline headers.
  const staffDl = await ctx.request()
    .get(`/api/consulting/admin/organisations/${orgAId}/logo`)
    .set(await authHeader('admin'))
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(staffDl.status, 200);
  assert.equal(staffDl.headers['content-type'], 'image/png');
  assert.match(staffDl.headers['content-disposition'], /^inline;/i);
  assert.equal(staffDl.headers['x-content-type-options'], 'nosniff');
  assert.equal(staffDl.headers['cache-control'], 'private, no-store');
  assert.match(staffDl.headers['content-security-policy'], /sandbox/i);
  assert.deepEqual(staffDl.body, VALID_PNG);

  // Every client role in org A can download org A's logo.
  for (const role of ['clientAdminA', 'directorA', 'managerA', 'trainingCoordA']) {
    const clientDl = await ctx.as(role).get('/client/organisation/logo');
    assert.equal(clientDl.status, 200, `${role} should read org logo`);
    assert.equal(clientDl.headers['content-type'], 'image/png');
  }

  // Cross-tenant: org B client has no logo (404) and org B cannot link org A's document.
  assert.equal((await ctx.as('clientAdminB').get('/client/organisation/logo')).status, 404);
  const crossPut = await ctx.as('admin').put(`/admin/organisations/${orgBId}/logo`, { logoDocumentId: logoDocId });
  assert.equal(crossPut.status, 422, JSON.stringify(crossPut.body));
  const crossPatch = await ctx.as('admin').patch(`/admin/organisations/${orgBId}`, { logoDocumentId: logoDocId });
  assert.equal(crossPatch.status, 422, JSON.stringify(crossPatch.body));

  // Upload an internal image in org A -> rejected as logo because clients cannot view internal docs.
  const internalDoc = await ctx.request()
    .post(`/api/consulting/admin/organisations/${orgAId}/documents`)
    .set(await authHeader('admin'))
    .field('visibility', 'internal')
    .attach('file', VALID_PNG, { filename: 'internal.png', contentType: 'image/png' });
  assert.equal(internalDoc.status, 201, JSON.stringify(internalDoc.body));
  const internalPut = await ctx.as('admin').put(`/admin/organisations/${orgAId}/logo`, {
    logoDocumentId: internalDoc.body.data.id,
  });
  assert.equal(internalPut.status, 422);

  // Delete logo clears logoDocumentId; subsequent GET returns 404.
  const delRes = await ctx.as('admin').delete(`/admin/organisations/${orgAId}/logo`);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.data.logoDocumentId, null);
  assert.equal((await ctx.as('clientAdminA').get('/client/organisation/logo')).status, 404);

  // Re-link via PUT and via PATCH both succeed.
  const putRes = await ctx.as('admin').put(`/admin/organisations/${orgAId}/logo`, { logoDocumentId: logoDocId });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.data.logoDocumentId, logoDocId);

  const patchNull = await ctx.as('admin').patch(`/admin/organisations/${orgAId}`, { logoDocumentId: null });
  assert.equal(patchNull.status, 200);
  assert.equal(patchNull.body.data.logoDocumentId, null);

  const patchSet = await ctx.as('admin').patch(`/admin/organisations/${orgAId}`, { logoDocumentId: logoDocId });
  assert.equal(patchSet.status, 200);
  assert.equal(patchSet.body.data.logoDocumentId, logoDocId);

  // Client cannot call admin logo endpoints.
  assert.equal((await ctx.as('clientAdminA').delete(`/admin/organisations/${orgAId}/logo`)).status, 403);
});
