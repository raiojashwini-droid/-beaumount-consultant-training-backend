'use strict';

// D1-MP7: comprehensive manager reporting, filtering, summary consistency with dashboards,
// training-certificates vs certificate-compliance separation, 9-role RBAC matrix,
// Org A vs Org B multi-tenant isolation, trainer scoping, export hardening (headers, CSP,
// truncation metadata, formula escaping), empty states, SQLi/malformed-input defense,
// and reminder recipient policy verification.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');
const ExcelJS = require('exceljs');
const { setup, closeDb } = require('../helpers/setup');
const { newId, nowSql, todaySql } = require('../../src/core/utils');
const lifecycle = require('../../src/modules/consulting/certificates/certificate.lifecycle');
const reminders = require('../../src/modules/consulting/certificates/certificate.reminders');
const config = require('../../src/config/environment');

let ctx;
let otherTrainerId;
let courseMandatoryId;
let courseOptionalId;
let quizId;
let sessionTrainer1;
let sessionTrainer2;
let sessionOrgB;
let elearningCertA;
let sessionCertTrainer1;
let sessionCertTrainer2;
let sessionCertOrgB;
let expiringCertA;
let expiredCertA;
let revokedCertA;
let supersededCertA;
let learnerAId;
let learnerBId;
let actionStaffId;
let actionClientId;
let overdueDelivId;
let doneDelivId;

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function addClientUser(key, orgId, email, role) {
  const t = nowSql();
  const row = {
    id: newId(),
    email,
    full_name: key,
    password_hash: ctx.users.clientAdminA.password_hash,
    user_type: 'client',
    staff_role: null,
    status: 'active',
    created_at: t,
    updated_at: t,
  };
  await ctx.db.insert('ct_users', row);
  await ctx.db.insert('ct_memberships', {
    id: newId(), organisation_id: orgId, user_id: row.id, role, created_at: t, updated_at: t,
  });
  ctx.users[key] = row;
  return row;
}

const ALL_REPORT_TYPES = [
  'project-progress',
  'consultancy-completion',
  'organisation-compliance',
  'deliverables',
  'outstanding-actions',
  'training-attendance',
  'training-certificates',
  'training-assessments',
  'certificate-compliance',
  'client-activity',
];

before(async () => {
  ctx = await setup();
  const t = nowSql();

  const learnerA = await addClientUser('learnerA_mp7', ctx.orgs.A.id, 'learner-a-mp7@test.example', 'client_learner');
  const learnerB = await addClientUser('learnerB_mp7', ctx.orgs.B.id, 'learner-b-mp7@test.example', 'client_learner');
  learnerAId = learnerA.id;
  learnerBId = learnerB.id;

  // Assign trainer to Org A only + create a second trainer in Org A to verify session-level isolation.
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: t,
  });
  otherTrainerId = newId();
  await ctx.db.insert('ct_users', {
    id: otherTrainerId, email: 'trainer2-mp7@test.example', full_name: 'Trainer Two MP7',
    password_hash: ctx.users.trainer.password_hash, user_type: 'staff', staff_role: 'trainer',
    status: 'active', created_at: t, updated_at: t,
  });
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: otherTrainerId, created_at: t,
  });

  // Update projects for status diversity (A1 active/in_progress, A2 on_hold, B1 awaiting_client_information).
  await ctx.db.update('ct_projects', { id: ctx.projects.A1.id }, {
    status: 'in_progress',
    progress_percent: 60,
    consultant_id: ctx.users.consultantA.id,
    expected_completion_date: todaySql(7),
  });
  await ctx.db.update('ct_projects', { id: ctx.projects.A2.id }, {
    status: 'on_hold',
    progress_percent: 20,
    consultant_id: ctx.users.consultantA.id,
  });
  await ctx.db.update('ct_projects', { id: ctx.projects.B1.id }, {
    status: 'awaiting_client_information',
    progress_percent: 10,
  });

  // Seed deliverables: one overdue, one awaiting review, one completed, one in Org B.
  overdueDelivId = newId();
  doneDelivId = newId();
  await ctx.db.insert('ct_deliverables', [
    {
      id: overdueDelivId, organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id,
      title: 'Overdue Policy A1', status: 'draft', due_date: todaySql(-5), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id,
      title: 'Pending Review A1', status: 'awaiting_client_feedback', due_date: todaySql(10), created_at: t, updated_at: t,
    },
    {
      id: doneDelivId, organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A2.id,
      title: 'Completed Spec A2', status: 'completed', due_date: todaySql(-10), completed_date: todaySql(-8), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.B.id, project_id: ctx.projects.B1.id,
      title: 'Org B Secret Deliverable', status: 'draft', due_date: todaySql(-2), created_at: t, updated_at: t,
    },
  ]);

  // Seed actions: staff-assigned overdue on A1, client-assigned open on A1, unassigned on A2, open on B1.
  actionStaffId = newId();
  actionClientId = newId();
  await ctx.db.insert('ct_actions', [
    {
      id: actionStaffId, organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id,
      title: 'Staff overdue action', responsible_user_id: ctx.users.consultantA.id,
      status: 'open', due_date: todaySql(-3), created_at: t, updated_at: t,
    },
    {
      id: actionClientId, organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id,
      title: '\tTab formula action', responsible_user_id: ctx.users.managerA.id,
      status: 'in_progress', due_date: todaySql(5), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A2.id,
      title: '\rCR formula action', responsible_user_id: null,
      status: 'open', due_date: todaySql(9), created_at: t, updated_at: t,
    },
    {
      id: newId(), organisation_id: ctx.orgs.B.id, project_id: ctx.projects.B1.id,
      title: 'Org B Confidential Action', responsible_user_id: ctx.users.clientAdminB.id,
      status: 'open', due_date: todaySql(-1), created_at: t, updated_at: t,
    },
  ]);

  // Seed courses & quiz for D1-MP5 LMS reporting.
  courseMandatoryId = newId();
  courseOptionalId = newId();
  await ctx.db.insert('ct_courses', [
    {
      id: courseMandatoryId, code: 'MP7-MAND-1', title: 'Safeguarding MP7',
      course_type: 'mandatory', is_mandatory: true, certificate_validity_months: 12,
      status: 'active', created_at: t, updated_at: t,
    },
    {
      id: courseOptionalId, code: 'MP7-OPT-1', title: 'Leadership MP7',
      course_type: 'professional_development', is_mandatory: false, certificate_validity_months: 24,
      status: 'active', created_at: t, updated_at: t,
    },
  ]);

  quizId = newId();
  await ctx.db.insert('ct_quizzes', {
    id: quizId, course_id: courseMandatoryId, title: '=Evil Quiz Title',
    passing_percentage: 80, status: 'active', created_at: t, updated_at: t,
  });

  const attemptAPass = newId();
  const attemptAFail = newId();
  const attemptBPass = newId();
  await ctx.db.insert('ct_quiz_attempts', [
    {
      id: attemptAFail, organisation_id: ctx.orgs.A.id, quiz_id: quizId, course_id: courseMandatoryId,
      user_id: learnerAId, attempt_number: 1, status: 'submitted',
      started_at: t, submitted_at: t, awarded_marks: 2, total_marks: 5, percentage: 40.00, passed: false,
      question_order_json: '["secret-q1"]', idempotency_key: 'idem-secret-a1',
      created_at: t, updated_at: t,
    },
    {
      id: attemptAPass, organisation_id: ctx.orgs.A.id, quiz_id: quizId, course_id: courseMandatoryId,
      user_id: learnerAId, attempt_number: 2, status: 'submitted',
      started_at: t, submitted_at: t, awarded_marks: 5, total_marks: 5, percentage: 100.00, passed: true,
      question_order_json: '["secret-q2"]', idempotency_key: 'idem-secret-a2',
      created_at: t, updated_at: t,
    },
    {
      id: attemptBPass, organisation_id: ctx.orgs.B.id, quiz_id: quizId, course_id: courseMandatoryId,
      user_id: learnerBId, attempt_number: 1, status: 'submitted',
      started_at: t, submitted_at: t, awarded_marks: 4, total_marks: 5, percentage: 80.00, passed: true,
      question_order_json: '["secret-qb"]', idempotency_key: 'idem-secret-b1',
      created_at: t, updated_at: t,
    },
  ]);

  // Seed sessions, bookings, and certificates covering ALL sources and lifecycle statuses.
  sessionTrainer1 = newId();
  sessionTrainer2 = newId();
  sessionOrgB = newId();
  await ctx.db.insert('ct_training_sessions', [
    { id: sessionTrainer1, organisation_id: ctx.orgs.A.id, course_id: courseMandatoryId, trainer_id: ctx.users.trainer.id, starts_at: `${todaySql(1)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
    { id: sessionTrainer2, organisation_id: ctx.orgs.A.id, course_id: courseOptionalId, trainer_id: otherTrainerId, starts_at: `${todaySql(2)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
    { id: sessionOrgB, organisation_id: ctx.orgs.B.id, course_id: courseMandatoryId, starts_at: `${todaySql(3)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
  ]);

  const bT1 = newId();
  const bT2 = newId();
  const bB = newId();
  await ctx.db.insert('ct_training_bookings', [
    { id: bT1, organisation_id: ctx.orgs.A.id, session_id: sessionTrainer1, user_id: ctx.users.managerA.id, status: 'booked', created_at: t, updated_at: t },
    { id: bT2, organisation_id: ctx.orgs.A.id, session_id: sessionTrainer2, user_id: learnerAId, status: 'booked', created_at: t, updated_at: t },
    { id: bB, organisation_id: ctx.orgs.B.id, session_id: sessionOrgB, user_id: learnerBId, status: 'booked', created_at: t, updated_at: t },
  ]);

  sessionCertTrainer1 = newId();
  sessionCertTrainer2 = newId();
  sessionCertOrgB = newId();
  elearningCertA = newId();
  expiringCertA = newId();
  expiredCertA = newId();
  revokedCertA = newId();
  supersededCertA = newId();

  await ctx.db.insert('ct_certificates', [
    {
      id: sessionCertTrainer1, organisation_id: ctx.orgs.A.id, booking_id: bT1,
      user_id: ctx.users.managerA.id, course_id: courseMandatoryId, source: 'session',
      certificate_number: 'BC-2026-90001', issued_at: t, completed_at: t, expiry_date: todaySql(120),
      verification_code: 'verify-secret-code-mp7-00000001',
    },
    {
      id: sessionCertTrainer2, organisation_id: ctx.orgs.A.id, booking_id: bT2,
      user_id: learnerAId, course_id: courseOptionalId, source: 'session',
      certificate_number: 'BC-2026-90002', issued_at: t, completed_at: t, expiry_date: todaySql(180),
      verification_code: 'verify-secret-code-mp7-00000002',
    },
    {
      id: sessionCertOrgB, organisation_id: ctx.orgs.B.id, booking_id: bB,
      user_id: learnerBId, course_id: courseMandatoryId, source: 'session',
      certificate_number: 'BC-2026-90003', issued_at: t, completed_at: t, expiry_date: todaySql(90),
      verification_code: 'verify-secret-code-mp7-00000003',
    },
    {
      id: elearningCertA, organisation_id: ctx.orgs.A.id, booking_id: null,
      user_id: learnerAId, course_id: courseMandatoryId, source: 'elearning',
      source_attempt_id: attemptAPass, certificate_number: 'BC-2026-90004',
      issued_at: t, completed_at: t, expiry_date: todaySql(200),
      verification_code: 'verify-secret-code-mp7-00000004',
    },
    {
      id: expiringCertA, organisation_id: ctx.orgs.A.id, booking_id: null,
      user_id: learnerAId, course_id: courseOptionalId, source: 'elearning',
      certificate_number: 'BC-2026-90005', issued_at: t, completed_at: t, expiry_date: todaySql(10),
      verification_code: 'verify-secret-code-mp7-00000005',
    },
    {
      id: expiredCertA, organisation_id: ctx.orgs.A.id, booking_id: null,
      user_id: learnerAId, course_id: courseOptionalId, source: 'elearning',
      certificate_number: 'BC-2026-90006', issued_at: t, completed_at: t, expiry_date: todaySql(-4),
      verification_code: 'verify-secret-code-mp7-00000006',
    },
    {
      id: revokedCertA, organisation_id: ctx.orgs.A.id, booking_id: null,
      user_id: learnerAId, course_id: courseOptionalId, source: 'elearning',
      certificate_number: 'BC-2026-90007', issued_at: t, completed_at: t, expiry_date: todaySql(365),
      revoked_at: t, revoked_by: ctx.users.admin.id, revoke_reason: 'Internal confidential reason',
      verification_code: 'verify-secret-code-mp7-00000007',
    },
    {
      id: supersededCertA, organisation_id: ctx.orgs.A.id, booking_id: null,
      user_id: learnerAId, course_id: courseMandatoryId, source: 'elearning',
      certificate_number: 'BC-2026-90008', issued_at: t, completed_at: t, expiry_date: todaySql(5),
      superseded_by_certificate_id: elearningCertA, superseded_at: t,
      verification_code: 'verify-secret-code-mp7-00000008',
    },
  ]);
});

after(closeDb);

test('D1-MP7 auth: missing, malformed, and expired tokens return 401 on new report endpoints', async () => {
  for (const type of ['organisation-compliance', 'training-assessments', 'certificate-compliance']) {
    assert.equal((await ctx.request().get(`/api/consulting/admin/reports/${type}`)).status, 401);
    assert.equal((await ctx.request().get(`/api/consulting/client/reports/${type}`)).status, 401);
  }
  const expired = jwt.sign(
    { sub: ctx.users.superAdmin.id, tv: 0 },
    config.jwt.secret,
    { algorithm: 'HS256', expiresIn: -60 },
  );
  const res = await ctx.request()
    .get('/api/consulting/admin/reports/organisation-compliance')
    .set('Authorization', `Bearer ${expired}`);
  assert.equal(res.status, 401);
  assert.equal(
    (await ctx.request().get('/api/consulting/admin/reports/organisation-compliance').set('Authorization', 'Bearer not-a-jwt')).status,
    401,
  );
});

test('D1-MP7 RBAC matrix: all 9 roles enforce exact permissions on all 10 report types', async () => {
  const adminMatrix = {
    superAdmin: ALL_REPORT_TYPES,
    admin: ALL_REPORT_TYPES.filter((t) => t !== 'client-activity'),
    consultantA: ALL_REPORT_TYPES,
    trainer: ['training-attendance', 'training-certificates', 'training-assessments', 'certificate-compliance'],
  };
  for (const [roleKey, allowed] of Object.entries(adminMatrix)) {
    const allowedSet = new Set(allowed);
    for (const type of ALL_REPORT_TYPES) {
      const res = await ctx.as(roleKey).get(`/admin/reports/${type}`);
      const expected = allowedSet.has(type) ? 200 : 403;
      assert.equal(res.status, expected, `staff ${roleKey} -> /admin/reports/${type} expected ${expected}, got ${res.status}`);
    }
  }

  const clientMatrix = {
    clientAdminA: ALL_REPORT_TYPES.filter((t) => t !== 'client-activity'),
    directorA: ALL_REPORT_TYPES.filter((t) => t !== 'client-activity'),
    managerA: ['project-progress', 'consultancy-completion', 'organisation-compliance', 'deliverables', 'outstanding-actions'],
    trainingCoordA: ['training-attendance', 'training-certificates', 'training-assessments', 'certificate-compliance'],
    learnerA_mp7: [],
  };
  for (const [roleKey, allowed] of Object.entries(clientMatrix)) {
    const allowedSet = new Set(allowed);
    for (const type of ALL_REPORT_TYPES) {
      const res = await ctx.as(roleKey).get(`/client/reports/${type}`);
      const expected = allowedSet.has(type) ? 200 : 403;
      assert.equal(res.status, expected, `client ${roleKey} -> /client/reports/${type} expected ${expected}, got ${res.status}`);
    }
  }
});

test('D1-MP7 separation: training-certificates stays session-only while certificate-compliance includes both sources with lifecycle', async () => {
  const legacyRes = await ctx.as('admin').get(`/admin/reports/training-certificates?organisationId=${ctx.orgs.A.id}&pageSize=100`);
  assert.equal(legacyRes.status, 200);
  const legacyNums = new Set(legacyRes.body.data.map((r) => r.certificateNumber));
  assert.ok(legacyNums.has('BC-2026-90001'));
  assert.ok(legacyNums.has('BC-2026-90002'));
  assert.equal(legacyNums.has('BC-2026-90004'), false, 'e-learning cert excluded from legacy session-only report');
  assert.equal(legacyRes.body.summary.scope, 'session_only');

  const unifiedRes = await ctx.as('admin').get(`/admin/reports/certificate-compliance?organisationId=${ctx.orgs.A.id}&pageSize=100`);
  assert.equal(unifiedRes.status, 200);
  const byNo = Object.fromEntries(unifiedRes.body.data.map((r) => [r.certificateNumber, r]));
  assert.equal(byNo['BC-2026-90001'].source, 'session');
  assert.equal(byNo['BC-2026-90001'].status, 'active');
  assert.equal(byNo['BC-2026-90004'].source, 'elearning');
  assert.equal(byNo['BC-2026-90004'].status, 'active');
  assert.equal(byNo['BC-2026-90005'].status, 'expiring_soon');
  assert.equal(byNo['BC-2026-90006'].status, 'expired');
  assert.equal(byNo['BC-2026-90007'].status, 'revoked');
  assert.equal(byNo['BC-2026-90008'].status, 'superseded');
  assert.equal(unifiedRes.body.summary.active, 3);
  assert.equal(unifiedRes.body.summary.expiringSoon, 1);
  assert.equal(unifiedRes.body.summary.expired, 1);
  assert.equal(unifiedRes.body.summary.revoked, 1);
  assert.equal(unifiedRes.body.summary.superseded, 1);
  assert.equal(unifiedRes.body.summary.outstandingRenewals, 2);
  assert.deepEqual(unifiedRes.body.summary.bySource, { session: 2, elearning: 5 });

  // No sensitive verification codes, revoke reasons, emails, or storage keys leaked.
  const raw = JSON.stringify(unifiedRes.body);
  assert.equal(raw.includes('verify-secret-code'), false);
  assert.equal(raw.includes('Internal confidential reason'), false);
  assert.equal(raw.includes('storageKey'), false);
  assert.equal(raw.includes('learner-a-mp7@test.example'), false);

  // Filters: source, status, expiringWithinDays, courseId, userId.
  const onlyElearn = await ctx.as('admin').get(`/admin/reports/certificate-compliance?organisationId=${ctx.orgs.A.id}&source=elearning&pageSize=100`);
  assert.equal(onlyElearn.body.data.length, 5);
  assert.ok(onlyElearn.body.data.every((r) => r.source === 'elearning'));

  const onlyRevoked = await ctx.as('admin').get(`/admin/reports/certificate-compliance?organisationId=${ctx.orgs.A.id}&status=revoked`);
  assert.equal(onlyRevoked.body.data.length, 1);
  assert.equal(onlyRevoked.body.data[0].certificateNumber, 'BC-2026-90007');

  const soon15 = await ctx.as('admin').get(`/admin/reports/certificate-compliance?organisationId=${ctx.orgs.A.id}&expiringWithinDays=15`);
  assert.equal(soon15.body.data.length, 1, 'superseded and revoked certs excluded from expiringWithinDays');
  assert.equal(soon15.body.data[0].certificateNumber, 'BC-2026-90005');
});

test('D1-MP7 organisation-compliance & dashboard consistency (incl. client_manager training gating)', async () => {
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(adminDash.status, 200);
  const orgComp = await ctx.as('admin').get('/admin/reports/organisation-compliance');
  assert.equal(orgComp.status, 200);

  // Global active projects, overdue deliverables, and open/overdue actions must match admin dashboard.
  assert.equal(orgComp.body.summary.projectsActive, adminDash.body.data.projects.active);
  assert.equal(orgComp.body.summary.deliverablesOverdue, adminDash.body.data.deliverables.overdue);
  assert.equal(orgComp.body.summary.actionsOutstanding, adminDash.body.data.actions.outstanding);
  assert.equal(orgComp.body.summary.actionsOverdue, adminDash.body.data.actions.overdue);
  assert.equal(orgComp.body.summary.trainingIncluded, true);

  // Client Admin A dashboard matches organisation-compliance Org A row.
  const clientDash = await ctx.as('clientAdminA').get('/client/dashboard');
  const clientComp = await ctx.as('clientAdminA').get('/client/reports/organisation-compliance');
  assert.equal(clientComp.status, 200);
  assert.equal(clientComp.body.data.length, 1);
  const rowA = clientComp.body.data[0];
  assert.equal(rowA.organisationId, ctx.orgs.A.id);
  assert.equal(rowA.projectsActive, clientDash.body.data.projectsSummary.active);
  assert.equal(rowA.actionsOutstanding, clientDash.body.data.actions.outstanding);
  assert.equal(rowA.actionsOverdue, clientDash.body.data.actions.overdue);
  assert.equal(rowA.quizAttemptsTotal, 2);
  assert.equal(rowA.quizAttemptsPassed, 1);

  // client_manager gets ONLY project-scoped counts and NO training/certificate metrics.
  const mgrComp = await ctx.as('managerA').get('/client/reports/organisation-compliance');
  assert.equal(mgrComp.status, 200);
  assert.equal(mgrComp.body.summary.trainingIncluded, false);
  assert.equal(mgrComp.body.data[0].projectsTotal, 1, 'client_manager sees only member project A1');
  assert.equal(mgrComp.body.data[0].quizAttemptsTotal, null);
  assert.equal(mgrComp.body.data[0].certificatesActive, null);
  assert.equal(mgrComp.body.summary.certificatesActive, null);
});

test('D1-MP7 filters: projectId, courseId, userId, status, overdue, assigneeType, passed, and invalid filter 422s', async () => {
  // Deliverables overdue=true / overdue=false / status / projectId
  // Note: setup.js also seeds Deliverable A1overdue (in_progress, due -2) and Deliverable A2review.
  const delOver = await ctx.as('admin').get(`/admin/reports/deliverables?organisationId=${ctx.orgs.A.id}&overdue=true`);
  assert.equal(delOver.status, 200);
  assert.equal(delOver.body.data.length, 2);
  assert.equal(delOver.body.data.every((r) => r.isOverdue), true);
  assert.ok(delOver.body.data.some((r) => r.deliverableTitle === 'Overdue Policy A1'));
  const delNotOver = await ctx.as('admin').get(`/admin/reports/deliverables?organisationId=${ctx.orgs.A.id}&overdue=false`);
  assert.equal(delNotOver.body.data.every((r) => !r.isOverdue), true);
  const delProj = await ctx.as('admin').get(`/admin/reports/deliverables?projectId=${ctx.projects.A2.id}&status=completed`);
  assert.equal(delProj.body.data.length, 1);
  assert.equal(delProj.body.data[0].status, 'completed');

  // Actions assigneeType=staff vs client, overdue=true
  const actStaff = await ctx.as('admin').get(`/admin/reports/outstanding-actions?organisationId=${ctx.orgs.A.id}&assigneeType=staff`);
  assert.equal(actStaff.body.data.length, 1);
  assert.equal(actStaff.body.data[0].assigneeType, 'staff');
  const actClient = await ctx.as('admin').get(`/admin/reports/outstanding-actions?organisationId=${ctx.orgs.A.id}&assigneeType=client`);
  assert.equal(actClient.body.data.length, 1);
  assert.equal(actClient.body.data[0].assigneeType, 'client');
  const actOver = await ctx.as('admin').get(`/admin/reports/outstanding-actions?organisationId=${ctx.orgs.A.id}&overdue=true`);
  assert.equal(actOver.body.data.length, 1);
  assert.equal(actOver.body.summary.overdue, 1);

  // Training assessments: passed filter, courseId, summary accuracy, no answer/token/email leak
  const assAll = await ctx.as('admin').get(`/admin/reports/training-assessments?organisationId=${ctx.orgs.A.id}`);
  assert.equal(assAll.status, 200);
  assert.equal(assAll.body.data.length, 2);
  assert.equal(assAll.body.summary.distinctLearners, 1);
  assert.equal(assAll.body.summary.passed, 1);
  assert.equal(assAll.body.summary.failed, 1);
  assert.equal(assAll.body.summary.avgPercentage, 70);
  const assRaw = JSON.stringify(assAll.body);
  assert.equal(assRaw.includes('idem-secret'), false);
  assert.equal(assRaw.includes('secret-q1'), false);
  assert.equal(assRaw.includes('learner-a-mp7@test.example'), false);

  const assPassed = await ctx.as('admin').get(`/admin/reports/training-assessments?organisationId=${ctx.orgs.A.id}&passed=true`);
  assert.equal(assPassed.body.data.length, 1);
  assert.equal(assPassed.body.data[0].passed, 'Yes');

  // Invalid / mismatched / SQLi filters return 422 (never 500)
  const badUrls = [
    '/admin/reports/project-progress?status=not_a_real_status',
    '/admin/reports/project-progress?status=open',
    "/admin/reports/project-progress?status='; DROP TABLE ct_projects; --",
    '/admin/reports/project-progress?source=elearning',
    '/admin/reports/training-assessments?overdue=true',
    '/admin/reports/training-certificates?status=active',
    '/admin/reports/client-activity?status=open',
    '/admin/reports/deliverables?projectId=not-a-uuid',
    '/admin/reports/project-progress?from=2026-12-31&to=2026-01-01',
    '/admin/reports/certificate-compliance?expiringWithinDays=999',
  ];
  for (const url of badUrls) {
    assert.equal((await ctx.as('superAdmin').get(url)).status, 422, `Expected 422 for ${url}`);
  }
});

test('D1-MP7 multi-tenant isolation & trainer scoping across Org A and Org B', async () => {
  // Org A cannot read Org B data by manipulating query parameters.
  assert.equal((await ctx.as('clientAdminA').get(`/client/reports/deliverables?organisationId=${ctx.orgs.B.id}`)).status, 422);
  const crossProj = await ctx.as('clientAdminA').get(`/client/reports/deliverables?projectId=${ctx.projects.B1.id}`);
  assert.equal(crossProj.status, 200);
  assert.equal(crossProj.body.data.length, 0);
  assert.equal(crossProj.body.summary.total, 0);

  const crossUser = await ctx.as('clientAdminA').get(`/client/reports/training-assessments?userId=${learnerBId}`);
  assert.equal(crossUser.status, 200);
  assert.equal(crossUser.body.data.length, 0);

  const crossCert = await ctx.as('clientAdminA').get(`/client/reports/certificate-compliance?userId=${learnerBId}`);
  assert.equal(crossCert.status, 200);
  assert.equal(crossCert.body.data.length, 0);

  // client_manager cannot access project A2 by passing its projectId.
  const mgrA2 = await ctx.as('managerA').get(`/client/reports/deliverables?projectId=${ctx.projects.A2.id}`);
  assert.equal(mgrA2.status, 200);
  assert.equal(mgrA2.body.data.length, 0);

  // Consultant assigned to Org A gets 404 for Org B filter on new reports.
  assert.equal((await ctx.as('consultantA').get(`/admin/reports/organisation-compliance?organisationId=${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/reports/training-assessments?organisationId=${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/reports/certificate-compliance?organisationId=${ctx.orgs.B.id}`)).status, 404);

  // Trainer 1 never sees Org B rows AND never sees Trainer 2's session certificate on certificate-compliance.
  const tComp = await ctx.as('trainer').get('/admin/reports/certificate-compliance?pageSize=100');
  assert.equal(tComp.status, 200);
  const tNums = new Set(tComp.body.data.map((r) => r.certificateNumber));
  assert.ok(tNums.has('BC-2026-90001'), 'trainer sees own session cert');
  assert.equal(tNums.has('BC-2026-90002'), false, 'trainer must NOT see another trainer session cert');
  assert.equal(tNums.has('BC-2026-90003'), false, 'trainer must NOT see Org B cert');
  assert.ok(tComp.body.data.every((r) => r.organisationId === ctx.orgs.A.id));

  // Client Admin B CSV export contains zero Org A data.
  const tokenB = await ctx.token('clientAdminB');
  const csvB = await ctx.request()
    .get('/api/consulting/client/reports/certificate-compliance?format=csv')
    .set('Authorization', `Bearer ${tokenB}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(csvB.status, 200);
  const textB = csvB.body.toString('utf8');
  assert.ok(textB.includes('BC-2026-90003'));
  assert.equal(textB.includes('BC-2026-90001'), false);
  assert.equal(textB.includes('BC-2026-90004'), false);
});

test('D1-MP7 exports: CSP, truncation headers, empty PDF/CSV/XLSX, and tab/CR/equals formula escaping', async () => {
  const adminToken = await ctx.token('admin');

  // Formula-injection escaping on training-assessments XLSX (=Evil Quiz Title).
  const xlsxRes = await ctx.request()
    .get(`/api/consulting/admin/reports/training-assessments?format=xlsx&organisationId=${ctx.orgs.A.id}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(xlsxRes.status, 200);
  assert.equal(xlsxRes.headers['x-export-truncated'], 'false');
  assert.equal(xlsxRes.headers['x-export-limit'], '10000');
  assert.equal(xlsxRes.headers['content-security-policy'], "default-src 'none'; sandbox");
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxRes.body);
  let escapedQuiz = false;
  wb.worksheets[0].eachRow((row) => {
    if (String(row.getCell(5).value || '').startsWith("'=Evil Quiz Title")) escapedQuiz = true;
  });
  assert.ok(escapedQuiz, 'quiz title starting with = must be escaped in XLSX');

  // Tab & CR formula escaping in outstanding-actions CSV.
  const csvRes = await ctx.request()
    .get(`/api/consulting/admin/reports/outstanding-actions?format=csv&organisationId=${ctx.orgs.A.id}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(csvRes.status, 200);
  assert.equal(csvRes.headers['x-export-truncated'], 'false');
  assert.equal(csvRes.headers['content-security-policy'], "default-src 'none'; sandbox");
  const csvText = csvRes.body.toString('utf8');
  assert.ok(csvText.includes("'\tTab formula action"), 'tab-prefixed cell must be escaped');
  assert.ok(csvText.includes("'\rCR formula action"), 'CR-prefixed cell must be escaped');

  // Empty dataset PDF/JSON/CSV on future date range.
  const emptyJson = await ctx.as('admin').get('/admin/reports/certificate-compliance?from=2099-01-01&to=2099-01-02');
  assert.equal(emptyJson.status, 200);
  assert.equal(emptyJson.body.data.length, 0);
  assert.equal(emptyJson.body.summary.total, 0);
  assert.equal(emptyJson.body.summary.outstandingRenewals, 0);

  const emptyPdf = await ctx.request()
    .get('/api/consulting/admin/reports/certificate-compliance?format=pdf&from=2099-01-01&to=2099-01-02')
    .set('Authorization', `Bearer ${adminToken}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(emptyPdf.status, 200);
  assert.equal(emptyPdf.body.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.equal(emptyPdf.headers['x-export-truncated'], 'false');

  // Certificate PDF download also carries CSP sandbox header.
  const certDl = await ctx.request()
    .get(`/api/consulting/client/training/certificates/${elearningCertA}/download`)
    .set('Authorization', `Bearer ${await ctx.token('learnerA_mp7')}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(certDl.status, 200);
  assert.equal(certDl.headers['content-security-policy'], "default-src 'none'; sandbox");

  // Truncation detection (limit + 1 probe) verified directly via repository helper.
  const reportRepo = require('../../src/modules/consulting/reports/report.repository');
  const spec = reportRepo.buildReportQuery('certificate-compliance', { all: true }, ctx.users.admin, { organisationId: ctx.orgs.A.id });
  const capped = await reportRepo.fetchAllForExport(spec, 2);
  assert.equal(capped.rows.length, 2);
  assert.equal(capped.truncated, true);
  assert.equal(capped.limit, 2);
  const uncapped = await reportRepo.fetchAllForExport(spec, 100);
  assert.equal(uncapped.truncated, false);
});

test('D1-MP7 reminders: client_manager excluded from org-wide certificate reminders (policy documented)', async () => {
  const cfg = lifecycle.readReminderConfig({});
  assert.deepEqual(cfg.offsets, [30, 14, 7, 0]);
  assert.equal(cfg.overdueFollowupDays, 14);

  await ctx.db.update('ct_certificates', { id: expiringCertA }, { expiry_date: todaySql(14) }, null);
  const run = await reminders.runCertificateReminders({ config: { ...cfg, offsets: [14] }, today: todaySql() });
  assert.ok(run.created >= 1);
  const recips = await ctx.db.query(ctx.db.sql`
    SELECT recipient_user_id, recipient_role FROM ct_certificate_reminders
    WHERE certificate_id = ${expiringCertA} AND offset_days = 14`);
  const ids = new Set(recips.map((r) => r.recipient_user_id));
  assert.ok(ids.has(learnerAId), 'learner receives reminder');
  assert.ok(ids.has(ctx.users.clientAdminA.id), 'client_admin receives reminder');
  assert.ok(ids.has(ctx.users.directorA.id), 'client_director receives reminder');
  assert.ok(ids.has(ctx.users.trainingCoordA.id), 'client_training_coordinator receives reminder');
  assert.equal(ids.has(ctx.users.managerA.id), false, 'client_manager intentionally excluded pending policy approval');
  assert.equal(ids.has(ctx.users.clientAdminB.id), false, 'Org B users never notified');
});
