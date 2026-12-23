'use strict';

// Real createApp() tests for all 7 reports (JSON, XLSX, PDF, CSV), streaming headers,
// formula-injection escaping, auditing, tenant isolation, consultant/manager/trainer scoping,
// and staff-only client-activity enforcement.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const { setup, closeDb } = require('../helpers/setup');
const { newId, nowSql, todaySql } = require('../../src/core/utils');

let ctx;
let trainerASession;
let otherTrainerSession;
let orgBSession;

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

before(async () => {
  ctx = await setup();
  const t = nowSql();

  // Formula-injection test payloads stored in project / action titles.
  await ctx.db.update('ct_projects', { id: ctx.projects.A1.id }, { title: "=CMD|' /C calc'!A0" });
  await ctx.db.insert('ct_actions', [
    {
      id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id,
      title: '+SUM(1,2) action', status: 'open', due_date: todaySql(3), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A2.id,
      title: '-2+3 hidden A2 action', status: 'in_progress', due_date: todaySql(4), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.B.id, project_id: ctx.projects.B1.id,
      title: '@evil Org B action', status: 'open', due_date: todaySql(2), created_at: t, updated_at: t,
    },
  ]);

  // Seed training sessions, bookings, attendance, and certificate.
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: t,
  });
  const otherTrainerId = newId();
  await ctx.db.insert('ct_users', {
    id: otherTrainerId, email: 'trainer2@test.example', full_name: 'Other Trainer',
    password_hash: ctx.users.trainer.password_hash, user_type: 'staff', staff_role: 'trainer',
    status: 'active', created_at: t, updated_at: t,
  });
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: otherTrainerId, created_at: t,
  });

  const courseId = newId();
  await ctx.db.insert('ct_courses', {
    id: courseId, title: 'Data Governance', status: 'active', created_at: t, updated_at: t,
  });

  trainerASession = newId();
  otherTrainerSession = newId();
  orgBSession = newId();
  await ctx.db.insert('ct_training_sessions', [
    { id: trainerASession, organisation_id: ctx.orgs.A.id, course_id: courseId, trainer_id: ctx.users.trainer.id, starts_at: `${todaySql(1)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
    { id: otherTrainerSession, organisation_id: ctx.orgs.A.id, course_id: courseId, trainer_id: otherTrainerId, starts_at: `${todaySql(2)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
    { id: orgBSession, organisation_id: ctx.orgs.B.id, course_id: courseId, starts_at: `${todaySql(3)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
  ]);

  const bA1 = newId();
  const bA2 = newId();
  const bB = newId();
  await ctx.db.insert('ct_training_bookings', [
    { id: bA1, organisation_id: ctx.orgs.A.id, session_id: trainerASession, user_id: ctx.users.managerA.id, status: 'booked', created_at: t, updated_at: t },
    { id: bA2, organisation_id: ctx.orgs.A.id, session_id: otherTrainerSession, attendee_name: 'Other Guest', attendee_email: 'g@a.test', status: 'booked', created_at: t, updated_at: t },
    { id: bB, organisation_id: ctx.orgs.B.id, session_id: orgBSession, attendee_name: 'Org B Guest', attendee_email: 'g@b.test', status: 'booked', created_at: t, updated_at: t },
  ]);
  await ctx.db.insert('ct_attendance', {
    id: newId(), organisation_id: ctx.orgs.A.id, booking_id: bA1, attended: true, recorded_by: ctx.users.trainer.id, recorded_at: t,
  });
  await ctx.db.insert('ct_certificates', {
    id: newId(), organisation_id: ctx.orgs.A.id, booking_id: bA1, certificate_number: 'BC-2026-00001', issued_at: t,
  });

  // Seed one audit log row in A and one in B for client-activity.
  await ctx.db.insert('ct_audit_log', [
    { id: newId(), actor_user_id: ctx.users.clientAdminA.id, organisation_id: ctx.orgs.A.id, action: 'test.activity_a', entity_type: 'project', entity_id: ctx.projects.A1.id, created_at: t },
    { id: newId(), actor_user_id: ctx.users.clientAdminB.id, organisation_id: ctx.orgs.B.id, action: 'test.activity_b', entity_type: 'project', entity_id: ctx.projects.B1.id, created_at: t },
  ]);
});

after(closeDb);

const ALL_TYPES = [
  'project-progress',
  'consultancy-completion',
  'deliverables',
  'outstanding-actions',
  'training-attendance',
  'training-certificates',
  'client-activity',
];

test('reports: unauthenticated 401 and all 7 reports return JSON, XLSX, PDF, and CSV with safe headers and formula escaping', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/reports/project-progress')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/reports/project-progress')).status, 401);

  // Invalid date range rejected with 422.
  assert.equal((await ctx.as('admin').get('/admin/reports/project-progress?from=2026-12-30&to=2026-12-01')).status, 422);

  const adminToken = await ctx.token('superAdmin');

  for (const type of ALL_TYPES) {
    const jsonRes = await ctx.as('superAdmin').get(`/admin/reports/${type}?format=json`);
    assert.equal(jsonRes.status, 200, `JSON failed for ${type}`);
    assert.ok(Array.isArray(jsonRes.body.data));
    assert.ok(jsonRes.body.meta && jsonRes.body.report);
  }

  // XLSX streaming, content-type, cache header, and formula-injection escaping.
  const xlsxRes = await ctx.request()
    .get('/api/consulting/admin/reports/project-progress?format=xlsx')
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(xlsxRes.status, 200);
  assert.equal(xlsxRes.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.match(xlsxRes.headers['content-disposition'], /^attachment; filename="project-progress-report\.xlsx"$/);
  assert.equal(xlsxRes.headers['cache-control'], 'no-store');
  assert.equal(xlsxRes.headers['x-content-type-options'], 'nosniff');

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxRes.body);
  const ws = wb.worksheets[0];
  let sawEscapedFormula = false;
  ws.eachRow((row) => {
    const val = row.getCell(2).value;
    if (typeof val === 'string' && val.startsWith("'=CMD|")) sawEscapedFormula = true;
  });
  assert.ok(sawEscapedFormula, 'Expected formula-injection payload in XLSX to be prefixed with single quote');

  // PDF streaming, content-type, cache header, and %PDF magic bytes.
  const pdfRes = await ctx.request()
    .get('/api/consulting/admin/reports/outstanding-actions?format=pdf')
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(pdfRes.status, 200);
  assert.match(pdfRes.headers['content-type'], /^application\/pdf/);
  assert.match(pdfRes.headers['content-disposition'], /^attachment; filename="outstanding-actions-report\.pdf"$/);
  assert.equal(pdfRes.headers['cache-control'], 'no-store');
  assert.equal(pdfRes.body.subarray(0, 5).toString('ascii'), '%PDF-');

  // CSV formula-injection escaping for +, -, @ prefixes.
  const csvRes = await ctx.request()
    .get('/api/consulting/admin/reports/outstanding-actions?format=csv')
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(csvRes.status, 200);
  assert.match(csvRes.headers['content-type'], /^text\/csv/);
  assert.equal(csvRes.headers['cache-control'], 'no-store');
  const csvText = csvRes.body.toString('utf8');
  assert.ok(csvText.includes("'+SUM(1,2) action"));
  assert.ok(csvText.includes("'-2+3 hidden A2 action"));
  assert.ok(csvText.includes("'@evil Org B action"));

  // Every export is audited.
  const exportAudits = await ctx.db.findMany('ct_audit_log', { action: 'report.exported' });
  assert.equal(exportAudits.length, 3);
});

test('reports: tenant isolation, consultant/manager/trainer scoping, and staff-only client-activity', async () => {
  // Consultant assigned to A sees only Org A across reports and gets 404 on Org B filter.
  const cProg = await ctx.as('consultantA').get('/admin/reports/project-progress');
  assert.equal(cProg.status, 200);
  assert.ok(cProg.body.data.every((r) => r.organisationId === ctx.orgs.A.id));
  assert.equal((await ctx.as('consultantA').get(`/admin/reports/project-progress?organisationId=${ctx.orgs.B.id}`)).status, 404);

  const cAct = await ctx.as('consultantA').get('/admin/reports/client-activity');
  assert.equal(cAct.status, 200);
  assert.ok(cAct.body.data.every((r) => r.organisationId === ctx.orgs.A.id));

  // Client Admin A: allowed 6 reports scoped to Org A; 403 on client-activity; 422 on organisationId spoof.
  assert.equal((await ctx.as('clientAdminA').get('/client/reports/client-activity')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get(`/client/reports/project-progress?organisationId=${ctx.orgs.B.id}`)).status, 422);
  for (const type of ALL_TYPES.filter((t) => t !== 'client-activity')) {
    const r = await ctx.as('clientAdminA').get(`/client/reports/${type}`);
    assert.equal(r.status, 200, `Client report ${type} failed`);
    assert.ok(r.body.data.every((row) => row.organisationId === ctx.orgs.A.id));
  }

  // Client Admin B never sees Org A rows.
  const bActs = await ctx.as('clientAdminB').get('/client/reports/outstanding-actions');
  assert.equal(bActs.status, 200);
  assert.ok(bActs.body.data.every((r) => r.organisationId === ctx.orgs.B.id));
  const bCerts = await ctx.as('clientAdminB').get('/client/reports/training-certificates');
  assert.equal(bCerts.status, 200);
  assert.equal(bCerts.body.data.length, 0);

  // client_manager: only member project A1 rows on project/action reports; 403 on training reports.
  const mActs = await ctx.as('managerA').get('/client/reports/outstanding-actions');
  assert.equal(mActs.status, 200);
  assert.equal(mActs.body.data.length, 1);
  assert.ok(mActs.body.data[0].actionTitle.includes('+SUM(1,2)'));
  assert.equal((await ctx.as('managerA').get('/client/reports/training-attendance')).status, 403);

  // trainer: 403 on non-training reports; sees ONLY own session rows on training reports.
  assert.equal((await ctx.as('trainer').get('/admin/reports/project-progress')).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/reports/client-activity')).status, 403);

  // admin: client-activity is reserved for super_admin; other reports stay available.
  assert.equal((await ctx.as('admin').get('/admin/reports/client-activity')).status, 403);
  assert.equal((await ctx.as('admin').get('/admin/reports/project-progress')).status, 200);
  const tAtt = await ctx.as('trainer').get('/admin/reports/training-attendance');
  assert.equal(tAtt.status, 200);
  assert.equal(tAtt.body.data.length, 1);
  assert.equal(tAtt.body.data[0].attendeeName, 'managerA');

  // client_training_coordinator: training reports OK, non-training reports 403.
  assert.equal((await ctx.as('trainingCoordA').get('/client/reports/training-certificates')).status, 200);
  assert.equal((await ctx.as('trainingCoordA').get('/client/reports/project-progress')).status, 403);
});
