'use strict';

// D3-MP5 integration tests against the real createApp() application:
// - Upload pipeline: stage -> AV scan -> promote -> DB txn -> audit
// - Infected (EICAR) rejection + quarantine + never in permanent storage + never downloadable
// - Scanner error/timeout/exception fail-closed (503) + temp file cleanup
// - Disabled scanner records PENDING (never CLEAN)
// - REQUIRE_CLEAN_SCAN=true blocks downloads of unscanned versions (403)
// - Upload rate limit (per-user & per-org) and concurrent upload cap (429)
// - Retention purge dry-run, confirmation phrase enforcement, storage delete failure,
//   referential retention safety, and confirmed purge.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const av = require('../../src/config/antivirus');
const { EICAR_MARKER } = require('../../src/config/antivirus/mockScanner');
const storage = require('../../src/config/storage');
const {
  setUploadLimitConfig,
  resetUploadLimits,
} = require('../../src/modules/consulting/documents/uploadRateLimit');
const { runRetentionPurge } = require('../../src/modules/consulting/documents/retention.service');

let ctx;
let prevAvEnabled;
let prevRequireClean;

before(async () => {
  prevAvEnabled = process.env.AV_SCANNER_ENABLED;
  prevRequireClean = process.env.REQUIRE_CLEAN_SCAN;
  ctx = await setupDocuments();
});

beforeEach(() => {
  delete process.env.AV_SCANNER_ENABLED;
  delete process.env.REQUIRE_CLEAN_SCAN;
  av.setMalwareScanner(null);
  storage.setStorageDriver(null);
  resetUploadLimits();
});

after(async () => {
  av.setMalwareScanner(null);
  storage.setStorageDriver(null);
  resetUploadLimits();
  if (prevAvEnabled === undefined) delete process.env.AV_SCANNER_ENABLED;
  else process.env.AV_SCANNER_ENABLED = prevAvEnabled;
  if (prevRequireClean === undefined) delete process.env.REQUIRE_CLEAN_SCAN;
  else process.env.REQUIRE_CLEAN_SCAN = prevRequireClean;
  await ctx.teardown();
});

function listFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...listFilesRecursive(full));
    else results.push(full);
  }
  return results;
}

async function latestAuditFor(orgId, action) {
  const row = await ctx.db.findOne('ct_audit_log', { organisation_id: orgId, action }, null, { orderBy: ctx.db.sql`created_at DESC` });
  return row ? { ...row, metadata: row.metadata ? JSON.parse(row.metadata) : null } : null;
}

test('upload pipeline: scanner enabled + CLEAN promotes file and records avScanStatus=CLEAN', async () => {
  process.env.AV_SCANNER_ENABLED = 'true';
  process.env.REQUIRE_CLEAN_SCAN = 'true';
  av.setMalwareScanner(new av.MockMalwareScanner());

  const res = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('clean-mp5'),
    filename: 'Clean-MP5.pdf',
    contentType: 'application/pdf',
    fields: { visibility: 'shared' },
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const docId = res.body.data.id;
  assert.equal(JSON.stringify(res.body).includes('storageKey'), false);
  assert.equal(JSON.stringify(res.body).includes('storage_key'), false);

  const auditRow = await latestAuditFor(ctx.orgs.A.id, 'document.uploaded');
  assert.equal(auditRow.entity_id, docId);
  assert.equal(auditRow.metadata.avScanStatus, 'CLEAN');
  assert.equal(auditRow.metadata.avEngine, 'mock');

  // With REQUIRE_CLEAN_SCAN=true, CLEAN version IS downloadable.
  const dl = await ctx.as('clientAdminA').download(`/client/documents/${docId}/download`);
  assert.equal(dl.status, 200);
  assert.deepEqual(dl.body, fixtures.pdf('clean-mp5'));
});

test('upload pipeline: infected EICAR file is rejected (422), quarantined, never stored permanently', async () => {
  process.env.AV_SCANNER_ENABLED = 'true';
  av.setMalwareScanner(new av.MockMalwareScanner());

  const beforeFiles = listFilesRecursive(path.join(ctx.storageDir, ctx.orgs.A.id));
  const beforeQuarantine = listFilesRecursive(path.join(ctx.storageDir, '.quarantine', ctx.orgs.A.id));

  const res = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf(`payload ${EICAR_MARKER}`),
    filename: 'Infected.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.match(JSON.stringify(res.body), /security scan/i);
  assert.equal(JSON.stringify(res.body).includes('Eicar-Test-Signature'), false, 'do not leak internal AV signature');
  assert.equal(JSON.stringify(res.body).includes('.quarantine'), false, 'do not leak internal quarantine path');

  const afterFiles = listFilesRecursive(path.join(ctx.storageDir, ctx.orgs.A.id));
  assert.equal(afterFiles.length, beforeFiles.length, 'no permanent or leftover staging file in tenant dir');

  const afterQuarantine = listFilesRecursive(path.join(ctx.storageDir, '.quarantine', ctx.orgs.A.id));
  assert.equal(afterQuarantine.length, beforeQuarantine.length + 1, 'infected payload moved to quarantine');

  const detected = await latestAuditFor(ctx.orgs.A.id, 'document.malware_detected');
  assert.equal(detected.metadata.avScanStatus, 'INFECTED');
  const quarantined = await latestAuditFor(ctx.orgs.A.id, 'document.quarantined');
  assert.equal(quarantined.metadata.avScanStatus, 'QUARANTINED');
});

test('upload pipeline: scanner ERROR, timeout, and thrown exception fail closed (503) and clean temp files', async () => {
  process.env.AV_SCANNER_ENABLED = 'true';
  const tenantDir = path.join(ctx.storageDir, ctx.orgs.A.id);

  // ERROR verdict
  av.setMalwareScanner(new av.MockMalwareScanner(async () => ({
    status: 'ERROR', engine: 'mock', signature: null, errorCode: 'SCAN_TIMEOUT',
  })));
  const beforeFiles = listFilesRecursive(tenantDir);
  const resErr = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('timeout-doc'),
    filename: 'Timeout.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(resErr.status, 503);
  assert.equal(resErr.body.error.code, 'SCANNER_UNAVAILABLE');
  assert.equal(listFilesRecursive(tenantDir).length, beforeFiles.length);

  // Thrown exception
  av.setMalwareScanner(new av.MockMalwareScanner(async () => {
    throw new Error('ECONNREFUSED 127.0.0.1:3310');
  }));
  const resThrow = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('crash-doc'),
    filename: 'Crash.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(resThrow.status, 503);
  assert.equal(JSON.stringify(resThrow.body).includes('3310'), false);
  assert.equal(listFilesRecursive(tenantDir).length, beforeFiles.length);

  const unavailableAudit = await latestAuditFor(ctx.orgs.A.id, 'document.scanner_unavailable');
  assert.equal(unavailableAudit.metadata.avScanStatus, 'ERROR');
  const rejectedAudit = await latestAuditFor(ctx.orgs.A.id, 'document.rejected');
  assert.equal(rejectedAudit.metadata.reason, 'scanner_unavailable');
});

test('upload pipeline: disabled scanner records PENDING (never CLEAN) and REQUIRE_CLEAN_SCAN blocks download', async () => {
  process.env.AV_SCANNER_ENABLED = 'false';

  const res = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('unscanned-doc'),
    filename: 'Unscanned.pdf',
    contentType: 'application/pdf',
    fields: { visibility: 'shared' },
  });
  assert.equal(res.status, 201);
  const docId = res.body.data.id;

  const auditRows = await ctx.db.findMany('ct_audit_log', { organisation_id: ctx.orgs.A.id, entity_id: docId, action: 'document.uploaded' });
  assert.equal(auditRows.length, 1);
  const meta = JSON.parse(auditRows[0].metadata);
  assert.equal(meta.avScanStatus, 'PENDING');
  assert.equal(meta.avEngine, null);

  // When REQUIRE_CLEAN_SCAN=true, PENDING document cannot be downloaded.
  process.env.REQUIRE_CLEAN_SCAN = 'true';
  const blocked = await ctx.as('clientAdminA').download(`/client/documents/${docId}/download`);
  assert.equal(blocked.status, 403);
  assert.equal(JSON.parse(blocked.body.toString('utf8')).error.code, 'SCAN_REQUIRED');

  const blockedStaff = await ctx.as('admin').download(`/admin/documents/${docId}/download`);
  assert.equal(blockedStaff.status, 403);

  // Unscanned upload version is also blocked when REQUIRE_CLEAN_SCAN=true.
  const v2Res = await ctx.as('admin').upload(`/admin/documents/${docId}/versions`, {
    buffer: fixtures.pdf('unscanned-v2'),
    filename: 'Unscanned-v2.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(v2Res.status, 201);
  assert.equal((await ctx.as('admin').download(`/admin/documents/${docId}/download`)).status, 403);

  // Now upload a CLEAN v3: v3 is downloadable while unscanned v1/v2 remain blocked.
  process.env.AV_SCANNER_ENABLED = 'true';
  av.setMalwareScanner(new av.MockMalwareScanner());
  const v3Res = await ctx.as('admin').upload(`/admin/documents/${docId}/versions`, {
    buffer: fixtures.pdf('clean-v3'),
    filename: 'Clean-v3.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(v3Res.status, 201);
  const dlV3 = await ctx.as('admin').download(`/admin/documents/${docId}/download`);
  assert.equal(dlV3.status, 200);
  assert.deepEqual(dlV3.body, fixtures.pdf('clean-v3'));
  assert.equal((await ctx.as('admin').download(`/admin/documents/${docId}/versions/${res.body.data.currentVersionId}/download`)).status, 403);
});

test('uploadRateLimit enforces per-user rate limit and concurrent upload cap', async () => {
  setUploadLimitConfig({ userMax: 2, orgMax: 10, windowMs: 60_000, maxConcurrent: 4 });

  const uploadOne = (label) => ctx.as('consultantA').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf(label),
    filename: `${label}.pdf`,
    contentType: 'application/pdf',
  });

  assert.equal((await uploadOne('rl-1')).status, 201);
  assert.equal((await uploadOne('rl-2')).status, 201);
  const rl3 = await uploadOne('rl-3');
  assert.equal(rl3.status, 429);
  assert.equal(rl3.body.error.code, 'RATE_LIMITED');

  // Test concurrent cap using a delayed scanner
  resetUploadLimits();
  process.env.AV_SCANNER_ENABLED = 'true';
  setUploadLimitConfig({ userMax: 10, orgMax: 20, windowMs: 60_000, maxConcurrent: 1 });
  let releaseFirst;
  const firstEntered = new Promise((resolve) => {
    av.setMalwareScanner(new av.MockMalwareScanner(async () => {
      resolve();
      await new Promise((r) => { releaseFirst = r; });
      return { status: 'CLEAN', engine: 'mock', signature: null, errorCode: null };
    }));
  });

  const p1 = ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('conc-1'),
    filename: 'conc-1.pdf',
    contentType: 'application/pdf',
  });
  await firstEntered;

  const p2 = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('conc-2'),
    filename: 'conc-2.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(p2.status, 429);
  assert.equal(p2.body.error.code, 'RATE_LIMITED');

  releaseFirst();
  assert.equal((await p1).status, 201);
});

test('retention purge: dry-run default, phrase guard, storage failure handling, and confirmed purge', async () => {
  const created = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
    buffer: fixtures.pdf('old-archived-doc'),
    filename: 'Old-Archived.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(created.status, 201);
  const oldDocId = created.body.data.id;

  const activeDoc = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
    buffer: fixtures.pdf('active-keep-doc'),
    filename: 'Active-Keep.pdf',
    contentType: 'application/pdf',
  });
  assert.equal(activeDoc.status, 201);

  // Archive old doc and backdate archived_at beyond retention cutoff
  assert.equal((await ctx.as('admin').delete(`/admin/documents/${oldDocId}`)).status, 204);
  const expiredDate = new Date(Date.now() - 3000 * 24 * 60 * 60 * 1000).toISOString().replace('T', ' ').replace('Z', '');
  await ctx.db.update('ct_documents', { id: oldDocId }, { archived_at: expiredDate });

  const versionRow = await ctx.db.findOne('ct_document_versions', { document_id: oldDocId });
  assert.equal(await storage.fileExists(versionRow.storage_key, ctx.orgs.B.id), true);

  // 1. Default dry-run never deletes
  const dry = await runRetentionPurge({ organisationId: ctx.orgs.B.id });
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.eligibleCount, 1);
  assert.equal(dry.purgedCount, 0);
  assert.equal(dry.confirmationRequired, 'PURGE 1 DOCUMENTS');
  assert.equal(await storage.fileExists(versionRow.storage_key, ctx.orgs.B.id), true);

  // 2. Wrong confirmation phrase throws without deleting
  await assert.rejects(
    () => runRetentionPurge({
      organisationId: ctx.orgs.B.id,
      apply: true,
      confirmPhrase: 'DELETE ALL',
    }),
    /Confirmation phrase mismatch/i,
  );
  assert.equal(await storage.fileExists(versionRow.storage_key, ctx.orgs.B.id), true);

  // 3. Storage deletion failure leaves DB rows intact and audits document.storage_failed
  const origDriver = storage.getStorageDriver();
  storage.setStorageDriver({
    remove: async () => ({ removed: false, errorCode: 'DISK_READONLY' }),
  });
  const failRes = await runRetentionPurge({
    organisationId: ctx.orgs.B.id,
    apply: true,
    confirmPhrase: 'PURGE 1 DOCUMENTS',
  });
  storage.setStorageDriver(null);
  assert.equal(failRes.failedCount, 1);
  assert.equal(failRes.purgedCount, 0);
  assert.ok(await ctx.db.findOne('ct_documents', { id: oldDocId }));
  assert.ok(await latestAuditFor(ctx.orgs.B.id, 'document.storage_failed'));

  // 4. Confirmed apply deletes file + metadata rows; active doc untouched
  assert.ok(origDriver);
  const applied = await runRetentionPurge({
    organisationId: ctx.orgs.B.id,
    apply: true,
    confirmPhrase: 'PURGE 1 DOCUMENTS',
  });
  assert.equal(applied.mode, 'apply');
  assert.equal(applied.purgedCount, 1);
  assert.equal(applied.failedCount, 0);
  assert.equal(await storage.fileExists(versionRow.storage_key, ctx.orgs.B.id), false);
  assert.equal(await ctx.db.findOne('ct_documents', { id: oldDocId }), undefined);
  assert.ok(await ctx.db.findOne('ct_documents', { id: activeDoc.body.data.id }));
  assert.ok(await latestAuditFor(ctx.orgs.B.id, 'document.retention_purged'));
});
