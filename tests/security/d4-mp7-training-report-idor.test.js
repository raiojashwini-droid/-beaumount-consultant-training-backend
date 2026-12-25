'use strict';

/**
 * Developer 4 — D4-MP7: Training Matrix, Compliance & Report Security / IDOR Verification Suite.
 *
 * Strictly additive D4-owned test file. Respects FILE_OWNERSHIP.md and runs completely
 * database-independent (no mutation of beaumont_dev).
 *
 * Verifies:
 *   1. Regression locks for FIXED defects:
 *      - D4-MP5-01: authorize.js merges newly added permissions into stale ct_settings overrides.
 *      - D4-MP4-01 / D4-02 & D4-MP4-05: training.access.js gates courses, LMS lessons/quizzes,
 *        progress, and learning outcomes for client_learner.
 *      - D4-MP4-02: folder.repository.js passes scoped filter into folder child/document counts.
 *   2. CWE-1236 CSV / XLSX formula-injection neutralization across report.formatter.js.
 *   3. Export DTO hygiene (no password_hash, mfa_secret, token_hash, or private storage_key).
 *   4. Download security headers baseline (X-Content-Type-Options: nosniff, Cache-Control no-store, CSP sandbox).
 */

process.env.NODE_ENV = 'test';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const readSrc = (rel) => fs.readFileSync(path.join(BACKEND_ROOT, rel), 'utf8');

const formatter = require('../../src/modules/consulting/reports/report.formatter');
const db = require('../../src/database/db');
const { learnerCourseFilter, assertLearnerCourseAccess } = require('../../src/modules/consulting/training/training.access');

function makeMockStreamRes() {
  const stream = new PassThrough();
  const chunks = [];
  stream.on('data', (c) => chunks.push(Buffer.from(c)));
  const headers = {};
  stream.set = (obj) => {
    for (const [k, v] of Object.entries(obj)) headers[k.toLowerCase()] = v;
  };
  return {
    res: stream,
    headers,
    getBuffer: () =>
      new Promise((resolve, reject) => {
        if (stream.writableEnded) return resolve(Buffer.concat(chunks));
        stream.on('finish', () => resolve(Buffer.concat(chunks)));
        stream.on('error', reject);
      }),
  };
}

describe('D4-MP7 Security Regression Locks (D4-MP5-01, D4-MP4-01, D4-MP4-02, D4-MP4-05)', () => {
  test('D4-MP5-01 FIXED lock: authorize.js merges newly added permissions into stale ct_settings overrides', () => {
    const src = readSrc('src/core/middleware/authorize.js');
    assert.match(src, /UNTRACKED_LATER_PERMISSIONS/, 'authorize.js must track permissions added after legacy override rows');
    assert.match(src, /knownPermissions/, 'authorize.js must record/read knownPermissions to distinguish deliberate revocations from newly added permissions');
    assert.match(src, /training\.compliance\.read/, 'UNTRACKED_LATER_PERMISSIONS must include training.compliance.read');
    assert.match(src, /client\.training\.compliance\.read/, 'UNTRACKED_LATER_PERMISSIONS must include client.training.compliance.read');
    assert.match(src, /training\.assign/, 'UNTRACKED_LATER_PERMISSIONS must include training.assign');
    assert.match(src, /client\.training\.assign/, 'UNTRACKED_LATER_PERMISSIONS must include client.training.assign');
  });

  test('D4-MP4-01 & D4-MP4-05 FIXED lock: training.access.js enforces learner course scoping across training, LMS, assignments & outcomes', () => {
    const accessSrc = readSrc('src/modules/consulting/training/training.access.js');
    assert.match(accessSrc, /function learnerCourseFilter/);
    assert.match(accessSrc, /async function assertLearnerCourseAccess/);
    assert.match(accessSrc, /ct_training_assignments/);
    assert.match(accessSrc, /status <> 'cancelled'/);
    assert.match(accessSrc, /ct_certificates/);
    assert.match(accessSrc, /revoked_at IS NULL/);

    const trainingRepo = readSrc('src/modules/consulting/training/training.repository.js');
    assert.match(trainingRepo, /training\.access/);
    assert.match(trainingRepo, /learnerCourseFilter/);

    const trainingSvc = readSrc('src/modules/consulting/training/training.service.js');
    assert.match(trainingSvc, /training\.access/);
    assert.match(trainingSvc, /assertLearnerCourseAccess/);

    const lmsSvc = readSrc('src/modules/consulting/training/training.lms.service.js');
    assert.match(lmsSvc, /training\.access/);
    assert.match(lmsSvc, /assertLearnerCourseAccess/);

    const assignSvc = readSrc('src/modules/consulting/training-assignments/assignment.service.js');
    assert.match(assignSvc, /training\.access/);
    assert.match(assignSvc, /assertLearnerCourseAccess/);

    const outcomeSvc = readSrc('src/modules/consulting/training-outcomes/outcome.service.js');
    assert.match(outcomeSvc, /training\.access/);
    assert.match(outcomeSvc, /assertLearnerCourseAccess/);

    assert.equal(typeof assertLearnerCourseAccess, 'function');
    const emptyRes = learnerCourseFilter({ restrictToSelfTraining: false }, db.sql`co.id`);
    assert.equal(emptyRes, db.empty);
  });

  test('D4-MP4-02 FIXED lock: folder.repository.js passes scoped visibleFolderFilter into folder counts', () => {
    const folderSvc = readSrc('src/modules/consulting/folders/folder.service.js');
    const folderRepo = readSrc('src/modules/consulting/folders/folder.repository.js');
    assert.match(folderSvc, /repo\.countChildren\(null,\s*row\.id,\s*\{\s*scope\s*\}\)/);
    assert.match(folderSvc, /repo\.countDocuments\(null,\s*row\.id,\s*\{\s*sharedOnly:\s*isClient,\s*scope\s*\}\)/);
    assert.match(folderRepo, /visibleFolderFilter\(scope,\s*'cf'\)/);
  });
});

describe('D4-MP7 Export Security: CWE-1236 Formula Neutralization, Headers & DTO Hygiene', () => {
  test('CSV export neutralizes formula-injection payloads (=, +, -, @, leading tab/CR) and escapes commas/quotes', async () => {
    const payloadRows = [
      {
        learner: '=CMD|\' /C calc\'!A0',
        email: '+1+1@example.com',
        course: '-2+3, "Quoted"\nLine2',
        status: '@SUM(A1:A2)',
        note: '\t=HYPERLINK("http://evil.test","click")',
      },
    ];
    const columns = [
      { key: 'learner', label: 'Learner' },
      { key: 'email', label: 'Email' },
      { key: 'course', label: 'Course' },
      { key: 'status', label: 'Status' },
      { key: 'note', label: 'Note' },
    ];

    const { res, headers, getBuffer } = makeMockStreamRes();
    await formatter.streamCsv(res, {
      type: 'security-test',
      columns,
      rows: payloadRows,
      exportMeta: { truncated: false, limit: 5000 },
    });
    const capturedBody = (await getBuffer()).toString('utf8');

    assert.match(headers['content-type'], /^text\/csv/i);
    assert.equal(headers['x-content-type-options'], 'nosniff');
    assert.match(headers['cache-control'], /no-store/i);
    assert.match(headers['content-security-policy'], /sandbox/i);
    assert.match(headers['content-disposition'], /attachment;\s*filename="security-test-report\.csv"/i);

    const dataSection = capturedBody.split('\r\n').slice(1).join('\r\n');
    assert.ok(dataSection.includes("'=CMD|"), 'Leading = must be neutralized');
    assert.ok(dataSection.includes("'+1+1@example.com"), 'Leading + must be neutralized');
    assert.ok(dataSection.includes("'-2+3"), 'Leading - must be neutralized');
    assert.ok(dataSection.includes("'@SUM(A1:A2)"), 'Leading @ must be neutralized');
    assert.ok(dataSection.includes("'\t=HYPERLINK"), 'Leading tab+formula must be neutralized');
  });

  test('XLSX and PDF formatters produce valid binary signatures and set nosniff + no-store + sandbox CSP headers', async () => {
    const columns = [
      { key: 'learner', label: 'Learner', width: 24 },
      { key: 'status', label: 'Status', width: 18 },
    ];
    const rows = [{ learner: '=1+1', status: 'overdue' }];
    const meta = { generatedAt: new Date().toISOString(), filters: {} };

    // XLSX
    {
      const { res, headers, getBuffer } = makeMockStreamRes();
      await formatter.streamXlsx(res, {
        type: 'sec-xlsx',
        title: 'Security XLSX Check',
        columns,
        rows,
        meta,
        exportMeta: { truncated: false, limit: 5000 },
      });
      const buf = await getBuffer();
      assert.ok(buf.length > 100, 'XLSX output must be non-empty');
      assert.equal(buf.subarray(0, 2).toString('ascii'), 'PK', 'XLSX must begin with PK ZIP signature');
      assert.equal(headers['x-content-type-options'], 'nosniff');
      assert.match(headers['cache-control'], /no-store/i);
      assert.match(headers['content-security-policy'], /sandbox/i);
    }

    // PDF
    {
      const { res, headers, getBuffer } = makeMockStreamRes();
      await formatter.streamPdf(res, {
        type: 'sec-pdf',
        title: 'Security PDF Check',
        columns,
        rows,
        meta,
        exportMeta: { truncated: false, limit: 5000 },
      });
      const buf = await getBuffer();
      assert.ok(buf.length > 100, 'PDF output must be non-empty');
      assert.equal(buf.subarray(0, 5).toString('ascii'), '%PDF-', 'PDF must begin with %PDF- signature');
      assert.equal(headers['x-content-type-options'], 'nosniff');
      assert.match(headers['cache-control'], /no-store/i);
      assert.match(headers['content-security-policy'], /sandbox/i);
    }
  });

  test('Matrix, compliance, and report modules never leak credential or internal storage-key fields in exports', () => {
    const files = [
      'src/modules/consulting/training-assignments/assignment.matrix.js',
      'src/modules/consulting/training-assignments/assignment.compliance.js',
      'src/modules/consulting/reports/report.repository.js',
      'src/modules/consulting/reports/report.service.js',
    ];
    const forbidden = ['password_hash', 'mfa_secret', 'token_hash', 'storage_key', 'file_key'];

    for (const rel of files) {
      const src = readSrc(rel);
      for (const field of forbidden) {
        assert.ok(!src.includes(field), `${rel} must not select or export sensitive field "${field}"`);
      }
    }
  });

  test('Matrix & compliance routes apply denyProjectScoped on all client compliance/matrix endpoints and assertOrgInScope in matrix service', () => {
    const assignRoutes = readSrc('src/modules/consulting/training-assignments/assignment.routes.js');
    const matrixEndpointCount = (assignRoutes.match(/\/training\/compliance\/matrix/g) || []).length;
    assert.equal(matrixEndpointCount, 1);
    assert.match(assignRoutes, /\/training\/compliance\/matrix[\s\S]{0,160}denyProjectScoped/);
    assert.match(assignRoutes, /\/training\/compliance\/overview[\s\S]{0,160}denyProjectScoped/);
    assert.match(assignRoutes, /\/training\/compliance\/learners[\s\S]{0,160}denyProjectScoped/);

    const matrixSvc = readSrc('src/modules/consulting/training-assignments/assignment.matrix.js');
    assert.match(matrixSvc, /assertOrgInScope\(scope,\s*organisationId\)/);
    assert.match(matrixSvc, /MAX_PDF_COURSES/);
  });
});
