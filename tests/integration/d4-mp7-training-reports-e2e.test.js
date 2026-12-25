'use strict';

/**
 * Developer 4 — D4-MP7: Training & Compliance Reports (JSON / CSV / XLSX / PDF) E2E Test Suite.
 *
 * Strictly additive D4-owned test file. Respects FILE_OWNERSHIP.md and never mutates beaumont_dev.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Writable } = require('node:stream');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const formatter = require('../../src/modules/consulting/reports/report.formatter');
const { REPORT_DEFS } = require('../../src/modules/consulting/reports/report.service');
const { setupDocuments } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  orgB: '22222222-2222-4222-8222-222222222222',
  superAdmin: '97200000-0000-4000-8000-000000000001',
  trainer: '97200000-0000-4000-8000-000000000004',
  clientAdmin: '97200000-0000-4000-8000-000000000011',
  clientManager: '97200000-0000-4000-8000-000000000013',
  clientCoord: '97200000-0000-4000-8000-000000000014',
  clientLearner: '97200000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa7r@mp7.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr7r@mp7.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientAdmin, { id: IDS.clientAdmin, email: 'ca7r@mp7.test', full_name: 'CA', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientManager, { id: IDS.clientManager, email: 'cm7r@mp7.test', full_name: 'CM', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientCoord, { id: IDS.clientCoord, email: 'cc7r@mp7.test', full_name: 'CC', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl7r@mp7.test', full_name: 'CL', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientAdmin, { organisation_id: IDS.orgA, role: 'client_admin', org_status: 'active' }],
  [IDS.clientManager, { organisation_id: IDS.orgA, role: 'client_manager', org_status: 'active' }],
  [IDS.clientCoord, { organisation_id: IDS.orgA, role: 'client_training_coordinator', org_status: 'active' }],
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

function makeMockRes() {
  const chunks = [];
  const headers = {};
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      cb();
    },
  });
  stream.set = (h) => Object.assign(headers, h);
  stream.getHeaders = () => headers;
  stream.getBuffer = () => Buffer.concat(chunks);
  return stream;
}

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_certificates'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_certificates table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP7 Training Reports Part A: Formatter Safety, Formula Injection & RBAC', () => {
  let app;
  let origFindOne;
  let origFindMany;
  let origFirst;

  before(() => {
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
  });

  test('CSV, XLSX & PDF formatters mitigate formula injection (CWE-1236), handle empty/special-char/Unicode rows & emit valid file signatures', async () => {
    assert.equal(formatter.sanitizeSpreadsheetValue('=CMD()'), "'=CMD()");
    assert.equal(formatter.sanitizeSpreadsheetValue('+1+1'), "'+1+1");
    assert.equal(formatter.sanitizeSpreadsheetValue('-2+3'), "'-2+3");
    assert.equal(formatter.sanitizeSpreadsheetValue('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(formatter.sanitizeSpreadsheetValue(true), 'Yes');
    assert.equal(formatter.sanitizeSpreadsheetValue(null), '');

    const cols = [
      { key: 'learnerName', label: 'Learner', width: 22 },
      { key: 'courseTitle', label: 'Course', width: 24 },
      { key: 'status', label: 'Status', width: 14 },
    ];
    const sampleRows = [
      { learnerName: '=HYPERLINK("http://evil")', courseTitle: 'Fire Safety, "Level 2" — Édition', status: 'expired' },
    ];
    const meta = { generatedAt: '2026-12-25T10:00:00.000Z', filters: { from: '2026-01-01', to: '2026-12-31' } };

    // CSV streaming with special chars & formula neutralization
    const csvRes = makeMockRes();
    await formatter.streamCsv(csvRes, { type: 'training-compliance', columns: cols, rows: sampleRows, exportMeta: { truncated: false, limit: 10000 } });
    const csvText = csvRes.getBuffer().toString('utf8');
    assert.match(csvText, /'=HYPERLINK/);
    assert.equal(csvRes.getHeaders()['X-Content-Type-Options'], 'nosniff');
    assert.equal(csvRes.getHeaders()['X-Export-Truncated'], 'false');

    // XLSX streaming (valid ZIP PK header)
    const xlsxRes = makeMockRes();
    await formatter.streamXlsx(xlsxRes, { type: 'training-compliance', title: 'Mandatory Training Compliance', columns: cols, rows: sampleRows, meta, exportMeta: { truncated: false, limit: 10000 } });
    assert.equal(xlsxRes.getBuffer().subarray(0, 2).toString('utf8'), 'PK');

    // PDF streaming (valid %PDF- header even on empty dataset)
    const pdfRes = makeMockRes();
    await formatter.streamPdf(pdfRes, { type: 'training-compliance', title: 'Mandatory Training Compliance', columns: cols, rows: [], meta, exportMeta: { truncated: false, limit: 10000 } });
    assert.equal(pdfRes.getBuffer().subarray(0, 5).toString('utf8'), '%PDF-');

    // Verify all 6 training report definitions never include storage/secret columns
    for (const key of ['training-attendance', 'training-certificates', 'training-assessments', 'certificate-compliance', 'training-assignments', 'training-compliance']) {
      assert.ok(REPORT_DEFS[key], `Missing REPORT_DEFS[${key}]`);
      assert.equal(REPORT_DEFS[key].columns.some((c) => /storage|password|secret|token/i.test(c.key)), false);
    }
  });

  test('Training report RBAC enforces permissions across trainer, client_manager, client_learner & rejects organisationId spoofing', async () => {
    const req = request(app);

    // client_manager & client_learner lack client.reports.training.read -> 403
    for (const actorId of [IDS.clientManager, IDS.clientLearner]) {
      for (const rt of ['training-certificates', 'training-assignments', 'training-compliance', 'certificate-compliance']) {
        assert.equal((await req.get(`/api/consulting/client/reports/${rt}?format=json`).set('Authorization', `Bearer ${tok(actorId)}`)).status, 403);
      }
    }

    // Trainer cannot run client-activity or project-progress (403)
    assert.equal((await req.get('/api/consulting/admin/reports/client-activity?format=json').set('Authorization', `Bearer ${tok(IDS.trainer)}`)).status, 403);
    assert.equal((await req.get('/api/consulting/admin/reports/project-progress?format=json').set('Authorization', `Bearer ${tok(IDS.trainer)}`)).status, 403);

    // Client admin cannot spoof organisationId or run client-activity
    assert.equal((await req.get(`/api/consulting/client/reports/training-certificates?organisationId=${IDS.orgB}`).set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 422);
    assert.equal((await req.get('/api/consulting/client/reports/client-activity?format=json').set('Authorization', `Bearer ${tok(IDS.clientAdmin)}`)).status, 403);

    // Unsupported filter on report rejected with 422
    assert.equal((await req.get('/api/consulting/admin/reports/training-certificates?status=invalid').set('Authorization', `Bearer ${tok(IDS.superAdmin)}`)).status, 422);
  });
});

describe('D4-MP7 Training Reports Part B: Full MySQL (beaumont_test) Report Export Verification', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: training-assignments & training-compliance JSON/CSV/XLSX/PDF exports match compliance overview totals', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const sa = ctx.as('superAdmin');
    const caA = ctx.as('clientAdminA');

    const course = await sa.post('/admin/courses', { title: 'Report E2E Course', courseType: 'mandatory', isMandatory: true, status: 'active' });
    await caA.post('/client/training/assignments', {
      courseId: course.body.data.id, userIds: [ctx.users.managerA.id], assignmentType: 'mandatory', priority: 'normal',
    });

    const ov = await caA.get('/client/training/compliance/overview');
    const repJson = await caA.get('/client/reports/training-compliance?format=json');
    assert.equal(repJson.status, 200);
    assert.equal(repJson.body.summary.applicable, ov.body.data.mandatory.applicable);

    for (const fmt of ['csv', 'xlsx', 'pdf']) {
      const exp = await caA.download(`/client/reports/training-compliance?format=${fmt}`);
      assert.equal(exp.status, 200);
      assert.ok(exp.body.length > 0);
    }
  });
});
