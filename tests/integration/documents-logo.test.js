'use strict';

// Organisation logo upload & private preview helper tests (Developer 3).
// Tests storage.validateLogoUpload(), parseLogoUpload() streaming byte enforcement,
// documentService.uploadLogo(), documentService.prepareLogoPreview(), AV fail-closed,
// tenant isolation, and cross-org safety without modifying Developer 1's organisations routes.

const express = require('express');
const request = require('supertest');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const storage = require('../../src/config/storage');
const av = require('../../src/config/antivirus');
const { EICAR_MARKER } = require('../../src/config/antivirus/mockScanner');
const { parseLogoUpload } = require('../../src/modules/consulting/documents/upload.middleware');
const docService = require('../../src/modules/consulting/documents/document.service');
const docRepo = require('../../src/modules/consulting/documents/document.repository');
const { authenticate } = require('../../src/core/middleware/authenticate');
const { requireUserType, attachScope } = require('../../src/core/middleware/authorize');
const { errorHandler } = require('../../src/core/errors/errorHandler');

function makePng(width = 256, height = 128, extra = Buffer.alloc(0)) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.alloc(4);
  ihdrLen.writeUInt32BE(13, 0);
  const ihdrType = Buffer.from('IHDR', 'ascii');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 6; // RGBA
  const crc = Buffer.alloc(4, 0);
  return Buffer.concat([sig, ihdrLen, ihdrType, ihdrData, crc, extra]);
}

function makeJpeg(width = 320, height = 200) {
  const soi = Buffer.from([0xff, 0xd8]);
  // APP0 JFIF segment
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  // SOF0 baseline DCT header
  const sof0 = Buffer.alloc(11);
  sof0[0] = 0xff; sof0[1] = 0xc0;
  sof0.writeUInt16BE(9, 2); // segment length (includes self 2 bytes)
  sof0[4] = 8; // precision
  sof0.writeUInt16BE(height, 5);
  sof0.writeUInt16BE(width, 7);
  sof0[9] = 3; // components
  sof0[10] = 0;
  const eoi = Buffer.from([0xff, 0xd9]);
  return Buffer.concat([soi, app0, sof0, eoi]);
}

function makeWebpVP8L(width = 200, height = 100) {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  const payload = Buffer.alloc(9);
  payload[0] = 0x2f; // VP8L signature
  payload.writeUInt32LE(bits >>> 0, 1);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8L', 0, 'ascii');
  chunkHeader.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, payload]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function makeWebpVP8X(width = 400, height = 300) {
  const payload = Buffer.alloc(10);
  payload.writeUIntLE(width - 1, 4, 3);
  payload.writeUIntLE(height - 1, 7, 3);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8X', 0, 'ascii');
  chunkHeader.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, payload]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function makeWebpVP8(width = 180, height = 90) {
  const payload = Buffer.alloc(10);
  payload[3] = 0x9d; payload[4] = 0x01; payload[5] = 0x2a;
  payload.writeUInt16LE(width & 0x3fff, 6);
  payload.writeUInt16LE(height & 0x3fff, 8);
  const chunkHeader = Buffer.alloc(8);
  chunkHeader.write('VP8 ', 0, 'ascii');
  chunkHeader.writeUInt32LE(payload.length, 4);
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), chunkHeader, payload]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

function buildLogoHarnessApp() {
  // Test-only harness exercising Developer 3's reusable helpers with real auth & scope middleware.
  const app = express();
  app.post('/admin/organisations/:orgId/logo', authenticate, requireUserType('staff'), attachScope, parseLogoUpload(), async (req, res) => {
    const doc = await docService.uploadLogo(req, req.params.orgId, req.uploadedFile, req.body);
    res.status(201).json({ data: doc });
  });
  app.post('/client/logo', authenticate, requireUserType('client'), attachScope, parseLogoUpload(), async (req, res) => {
    const doc = await docService.uploadLogo(req, req.principal.organisationId, req.uploadedFile, req.body);
    res.status(201).json({ data: doc });
  });
  app.get('/admin/logo/:documentId/preview', authenticate, requireUserType('staff'), attachScope, async (req, res, next) => {
    try {
      const file = await docService.prepareLogoPreview(req, req.params.documentId, { disposition: req.query.disposition || 'inline' });
      res.set({
        'Content-Type': file.mimeType,
        'Content-Length': String(file.sizeBytes),
        'Content-Disposition': file.contentDisposition,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
        ETag: `"${file.sha256Checksum}"`,
      });
      return file.stream.pipe(res);
    } catch (err) {
      return next(err);
    }
  });
  app.get('/client/logo/:documentId/preview', authenticate, requireUserType('client'), attachScope, async (req, res, next) => {
    try {
      const file = await docService.prepareLogoPreview(req, req.params.documentId, { disposition: req.query.disposition || 'inline' });
      res.set({
        'Content-Type': file.mimeType,
        'Content-Length': String(file.sizeBytes),
        'Content-Disposition': file.contentDisposition,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'private, no-store',
        ETag: `"${file.sha256Checksum}"`,
      });
      return file.stream.pipe(res);
    } catch (err) {
      return next(err);
    }
  });
  app.use(errorHandler);
  return app;
}

let ctx;
let logoApp;
let prevMaxLogo;
let prevAvEnabled;
let prevRequireClean;

before(async () => {
  prevMaxLogo = process.env.MAX_LOGO_UPLOAD_BYTES;
  prevAvEnabled = process.env.AV_SCANNER_ENABLED;
  prevRequireClean = process.env.REQUIRE_CLEAN_SCAN;
  ctx = await setupDocuments();
  logoApp = buildLogoHarnessApp();
});

beforeEach(() => {
  delete process.env.MAX_LOGO_UPLOAD_BYTES;
  delete process.env.AV_SCANNER_ENABLED;
  delete process.env.REQUIRE_CLEAN_SCAN;
  av.setMalwareScanner(null);
});

after(async () => {
  av.setMalwareScanner(null);
  if (prevMaxLogo === undefined) delete process.env.MAX_LOGO_UPLOAD_BYTES;
  else process.env.MAX_LOGO_UPLOAD_BYTES = prevMaxLogo;
  if (prevAvEnabled === undefined) delete process.env.AV_SCANNER_ENABLED;
  else process.env.AV_SCANNER_ENABLED = prevAvEnabled;
  if (prevRequireClean === undefined) delete process.env.REQUIRE_CLEAN_SCAN;
  else process.env.REQUIRE_CLEAN_SCAN = prevRequireClean;
  await ctx.teardown();
});

test('logo validator accepts valid PNG, JPEG, and WebP (VP8L/VP8X/VP8) and returns dimensions', () => {
  const png = storage.validateLogoUpload({ originalFilename: 'brand.png', mimeType: 'image/png', buffer: makePng(512, 256) });
  assert.equal(png.mimeType, 'image/png');
  assert.equal(png.width, 512);
  assert.equal(png.height, 256);

  const jpg = storage.validateLogoUpload({ originalFilename: 'brand.jpg', mimeType: 'image/jpeg', buffer: makeJpeg(320, 200) });
  assert.equal(jpg.mimeType, 'image/jpeg');
  assert.equal(jpg.width, 320);
  assert.equal(jpg.height, 200);

  const jpeg = storage.validateLogoUpload({ originalFilename: 'brand.jpeg', mimeType: 'image/pjpeg', buffer: makeJpeg(100, 100) });
  assert.equal(jpeg.mimeType, 'image/jpeg');

  for (const buf of [makeWebpVP8L(200, 100), makeWebpVP8X(400, 300), makeWebpVP8(180, 90)]) {
    const webp = storage.validateLogoUpload({ originalFilename: 'brand.webp', mimeType: 'image/webp', buffer: buf });
    assert.equal(webp.mimeType, 'image/webp');
    assert.ok(webp.width > 0 && webp.height > 0);
  }
});

test('logo validator rejects SVG, GIF, HTML, PDF, executables, double ext, spoofed MIME, corrupt headers, traversal, and extreme dimensions', () => {
  const cases = [
    ['SVG', { originalFilename: 'logo.svg', mimeType: 'image/svg+xml', buffer: fixtures.svg() }],
    ['GIF', { originalFilename: 'logo.gif', mimeType: 'image/gif', buffer: fixtures.gif() }],
    ['HTML', { originalFilename: 'logo.html', mimeType: 'text/html', buffer: fixtures.html() }],
    ['PDF', { originalFilename: 'logo.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() }],
    ['EXE', { originalFilename: 'logo.exe', mimeType: 'application/octet-stream', buffer: fixtures.exe() }],
    ['Double ext php.png', { originalFilename: 'logo.php.png', mimeType: 'image/png', buffer: makePng() }],
    ['Double ext svg.webp', { originalFilename: 'logo.svg.webp', mimeType: 'image/webp', buffer: makeWebpVP8L() }],
    ['Generic octet-stream MIME', { originalFilename: 'logo.png', mimeType: 'application/octet-stream', buffer: makePng() }],
    ['PNG bytes spoofed as JPEG', { originalFilename: 'logo.jpg', mimeType: 'image/jpeg', buffer: makePng() }],
    ['JPEG bytes spoofed as PNG', { originalFilename: 'logo.png', mimeType: 'image/png', buffer: makeJpeg() }],
    ['SVG bytes spoofed as PNG', { originalFilename: 'logo.png', mimeType: 'image/png', buffer: fixtures.svg() }],
    ['Empty buffer', { originalFilename: 'logo.png', mimeType: 'image/png', buffer: Buffer.alloc(0) }],
    ['Truncated PNG', { originalFilename: 'logo.png', mimeType: 'image/png', buffer: fixtures.png() }],
    ['Truncated JPEG', { originalFilename: 'logo.jpg', mimeType: 'image/jpeg', buffer: fixtures.jpeg() }],
    ['Truncated WebP', { originalFilename: 'logo.webp', mimeType: 'image/webp', buffer: fixtures.webp() }],
    ['Path traversal filename', { originalFilename: '../../etc/passwd.png', mimeType: 'image/png', buffer: makePng() }],
    ['Null byte filename', { originalFilename: 'logo\0.png', mimeType: 'image/png', buffer: makePng() }],
    ['Oversized width > 4096', { originalFilename: 'bomb.png', mimeType: 'image/png', buffer: makePng(5000, 100) }],
    ['Oversized pixels > 16MP', { originalFilename: 'bomb.png', mimeType: 'image/png', buffer: makePng(4096, 4096) }],
  ];
  for (const [label, payload] of cases) {
    assert.throws(
      () => storage.validateLogoUpload(payload),
      (err) => err.status === 422,
      `Expected 422 for ${label}`,
    );
  }
  // 4096 x 4096 = 16,777,216 > 16,000,000 fails; 4000 x 4000 = 16,000,000 passes.
  assert.equal(storage.validateLogoUpload({ originalFilename: 'max.png', mimeType: 'image/png', buffer: makePng(4000, 4000) }).width, 4000);
});

test('MAX_LOGO_UPLOAD_BYTES defaults to 5 MB and enforces 413 during streaming upload', async () => {
  assert.equal(storage.getMaxLogoUploadBytes(), 5 * 1024 * 1024);

  // Set small logo cap (1024 bytes) while general MAX_UPLOAD_BYTES remains 20 MB.
  process.env.MAX_LOGO_UPLOAD_BYTES = '1024';
  assert.equal(storage.getMaxLogoUploadBytes(), 1024);
  assert.equal(storage.getMaxUploadBytes(), 20 * 1024 * 1024);

  assert.throws(
    () => storage.validateLogoUpload({ originalFilename: 'big.png', mimeType: 'image/png', buffer: makePng(100, 100, Buffer.alloc(1100)) }),
    (err) => err.status === 413 && err.code === 'PAYLOAD_TOO_LARGE',
  );

  // Streaming upload exceeding MAX_LOGO_UPLOAD_BYTES + overhead must abort with 413.
  const token = await ctx.token('admin');
  const hugePng = makePng(100, 100, Buffer.alloc(200 * 1024));
  const res = await request(logoApp)
    .post(`/admin/organisations/${ctx.orgs.A.id}/logo`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', hugePng, { filename: 'huge.png', contentType: 'image/png' });
  assert.equal(res.status, 413);
  assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');

  // Hard cap: setting MAX_LOGO_UPLOAD_BYTES above 10 MB clamps to 10 MB.
  process.env.MAX_LOGO_UPLOAD_BYTES = String(50 * 1024 * 1024);
  assert.equal(storage.getMaxLogoUploadBytes(), storage.ABSOLUTE_MAX_LOGO_UPLOAD_BYTES);
});

test('uploadLogo + prepareLogoPreview enforce auth, tenant isolation, private headers, AV scan, and non-image rejection', async () => {
  process.env.AV_SCANNER_ENABLED = 'true';
  process.env.REQUIRE_CLEAN_SCAN = 'true';
  av.setMalwareScanner(new av.MockMalwareScanner());

  const adminToken = await ctx.token('admin');
  const clientAToken = await ctx.token('clientAdminA');
  const clientBToken = await ctx.token('clientAdminB');
  const pngBytes = makePng(256, 128);

  // Unauthenticated upload/preview rejected (401)
  assert.equal(
    (await request(logoApp)
      .post(`/admin/organisations/${ctx.orgs.A.id}/logo`)
      .attach('file', pngBytes, { filename: 'logo.png', contentType: 'image/png' })).status,
    401,
  );

  // Infected EICAR inside valid PNG rejected (422) and quarantined
  const infectedPng = makePng(128, 128, Buffer.from(EICAR_MARKER, 'utf8'));
  const infectedRes = await request(logoApp)
    .post(`/admin/organisations/${ctx.orgs.A.id}/logo`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', infectedPng, { filename: 'evil.png', contentType: 'image/png' });
  assert.equal(infectedRes.status, 422);
  assert.match(JSON.stringify(infectedRes.body), /security scan/i);

  // Valid clean logo upload for Org A
  const uploadRes = await request(logoApp)
    .post(`/admin/organisations/${ctx.orgs.A.id}/logo`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', pngBytes, { filename: 'org-a-logo.png', contentType: 'image/png' });
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadRes.body));
  const logoDocId = uploadRes.body.data.id;
  assert.equal(uploadRes.body.data.organisationId, ctx.orgs.A.id);
  assert.equal(uploadRes.body.data.mimeType, 'image/png');
  assert.equal(JSON.stringify(uploadRes.body).includes('storageKey'), false);
  assert.equal(await docRepo.existsInOrg(null, ctx.orgs.A.id, logoDocId), true);
  assert.equal(await docRepo.existsInOrg(null, ctx.orgs.B.id, logoDocId), false);

  // Unauthenticated preview rejected (401)
  assert.equal((await request(logoApp).get(`/client/logo/${logoDocId}/preview`)).status, 401);

  // Cross-tenant preview rejected (404)
  assert.equal(
    (await request(logoApp).get(`/client/logo/${logoDocId}/preview`).set('Authorization', `Bearer ${clientBToken}`)).status,
    404,
  );

  // Authorized inline preview succeeds with strict security headers
  const preview = await request(logoApp)
    .get(`/client/logo/${logoDocId}/preview`)
    .set('Authorization', `Bearer ${clientAToken}`)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers['content-type'], 'image/png');
  assert.match(preview.headers['content-disposition'], /^inline;/);
  assert.equal(preview.headers['x-content-type-options'], 'nosniff');
  assert.equal(preview.headers['content-security-policy'], "default-src 'none'; sandbox");
  assert.equal(preview.headers['cache-control'], 'private, no-store');
  assert.deepEqual(preview.body, pngBytes);

  // Non-image PDF document rejected by prepareLogoPreview (422)
  const pdfUpload = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('not-a-logo'),
    filename: 'policy.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(pdfUpload.status, 201);
  const badPreview = await request(logoApp)
    .get(`/admin/logo/${pdfUpload.body.data.id}/preview`)
    .set('Authorization', `Bearer ${adminToken}`);
  assert.equal(badPreview.status, 422);

  // Unscanned logo cannot be previewed when REQUIRE_CLEAN_SCAN=true (403)
  process.env.AV_SCANNER_ENABLED = 'false';
  const unscannedLogo = await request(logoApp)
    .post('/client/logo')
    .set('Authorization', `Bearer ${clientAToken}`)
    .attach('file', makeJpeg(200, 100), { filename: 'unscanned.jpg', contentType: 'image/jpeg' });
  assert.equal(unscannedLogo.status, 201);
  const blockedPreview = await request(logoApp)
    .get(`/client/logo/${unscannedLogo.body.data.id}/preview`)
    .set('Authorization', `Bearer ${clientAToken}`);
  assert.equal(blockedPreview.status, 403);
  assert.equal(blockedPreview.body.error.code, 'SCAN_REQUIRED');
});
