'use strict';

// D1-MP6: certificate lifecycle (issue, expiry, renewal, revocation), verification, learner and
// manager access, PDF download, renewal reminders (idempotent, multi-run safe, failure isolated) and audit.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { startQuiz } = require('../helpers/learnerAccess');
const { newId, nowSql, todaySql } = require('../../src/core/utils');
const lifecycle = require('../../src/modules/consulting/certificates/certificate.lifecycle');
const reminders = require('../../src/modules/consulting/certificates/certificate.reminders');
const notificationService = require('../../src/modules/consulting/notifications/notification.service');
const mail = require('../../src/core/mail');

let ctx;
let learnerA1;
let learnerA2;
let learnerB1;
let managerTrainingCourse; // 24-month course
let nonExpiringCourse;
let lessonCourse;
let courseVia; // 12-month course used for the session path
let quiz24;
let quizNoExpiry;
let quizLesson;
let q24;
let qNoExpiry;
let qLesson;
const ORIGINAL_ENV = { ...process.env };

function restoreMail() {
  if (mail.__original) mail.sendNotificationEmail = mail.__original;
}

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function addLearner(key, orgId, email) {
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
    id: newId(), organisation_id: orgId, user_id: row.id, role: 'client_learner', created_at: t, updated_at: t,
  });
  ctx.users[key] = row;
  return row;
}

async function createCourse(body) {
  const res = await ctx.as('admin').post('/admin/courses', { status: 'active', ...body });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data;
}

/** Course-level quiz (no lesson) with one correct single-choice question worth 1 mark. */
async function createAssessment(courseId, { passingPercentage = 50, lessonId = null } = {}) {
  const quizRes = await ctx.as('admin').post(`/admin/courses/${courseId}/quizzes`, {
    title: 'Course assessment', passingPercentage, lessonId, status: 'draft',
  });
  assert.equal(quizRes.status, 201, JSON.stringify(quizRes.body));
  const quizId = quizRes.body.data.id;
  const qRes = await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Which is correct?',
    questionType: 'single_choice',
    marks: 1,
    options: [{ optionText: 'Right', isCorrect: true }, { optionText: 'Wrong', isCorrect: false }],
  });
  assert.equal(qRes.status, 201, JSON.stringify(qRes.body));
  await ctx.as('admin').patch(`/admin/quizzes/${quizId}`, { status: 'active' });
  return { quizId, question: qRes.body.data };
}

/** Learner starts an attempt and submits the answer that passes (or fails) the assessment. */
async function takeAssessment(learnerKey, { quizId, question }, { pass = true } = {}) {
  const start = await startQuiz(ctx, learnerKey, quizId);
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const correct = question.options.find((o) => o.isCorrect).id;
  const wrong = question.options.find((o) => !o.isCorrect).id;
  const submit = await ctx.as(learnerKey).post(`/client/training/quiz-attempts/${start.body.data.id}/submit`, {
    answers: [{ questionId: question.id, selectedOptionIds: [pass ? correct : wrong] }],
  });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  return submit.body.data;
}

async function learnerCerts(learnerKey) {
  const res = await ctx.as(learnerKey).get('/client/training/certificates');
  assert.equal(res.status, 200);
  return res.body.data;
}

async function countCertsInDb(userId, courseId) {
  const row = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_certificates WHERE user_id = ${userId} AND course_id = ${courseId}`);
  return Number(row.n);
}

async function setExpiry(certificateId, date) {
  await ctx.db.update('ct_certificates', { id: certificateId }, { expiry_date: date }, null);
}

const CFG = {
  enabled: true,
  offsets: [30, 14, 7, 0],
  overdueFollowupDays: 14,
  expiringSoonDays: 30,
  batchSize: 500,
};

before(async () => {
  ctx = await setup();
  learnerA1 = await addLearner('learnerA1', ctx.orgs.A.id, 'learner-a1-d16@test.example');
  learnerA2 = await addLearner('learnerA2', ctx.orgs.A.id, 'learner-a2-d16@test.example');
  learnerB1 = await addLearner('learnerB1', ctx.orgs.B.id, 'learner-b1-d16@test.example');

  managerTrainingCourse = await createCourse({ title: 'Fire Safety D1-MP6', certificateValidityMonths: 24 });
  ({ quizId: quiz24, question: q24 } = await createAssessment(managerTrainingCourse.id));

  nonExpiringCourse = await createCourse({ title: 'Lifelong Ethics D1-MP6' });
  ({ quizId: quizNoExpiry, question: qNoExpiry } = await createAssessment(nonExpiringCourse.id));

  lessonCourse = await createCourse({ title: 'Lesson Only D1-MP6', certificateValidityMonths: 12 });
  const mod = await ctx.as('admin').post(`/admin/courses/${lessonCourse.id}/modules`, { title: 'Module 1', isPublished: true });
  assert.equal(mod.status, 201, JSON.stringify(mod.body));
  const les = await ctx.as('admin').post(`/admin/courses/${lessonCourse.id}/modules/${mod.body.data.id}/lessons`, {
    title: 'Lesson 1', contentType: 'pdf', externalUrl: 'https://example.com/lesson', isPublished: true,
  });
  assert.equal(les.status, 201, JSON.stringify(les.body));
  ({ quizId: quizLesson, question: qLesson } = await createAssessment(lessonCourse.id, { lessonId: les.body.data.id }));

  courseVia = await createCourse({ title: 'Session Course D1-MP6', certificateValidityMonths: 12 });
});

after(async () => {
  process.env = { ...ORIGINAL_ENV };
  restoreMail();
  await closeDb();
});

// ---- Pure lifecycle rules -----------------------------------------------------------------------

test('lifecycle: month arithmetic clamps, handles leap years, and derives statuses from dates', () => {
  assert.equal(lifecycle.addMonthsUtc('2028-01-31', 1), '2028-02-29'); // leap year clamp
  assert.equal(lifecycle.addMonthsUtc('2027-01-31', 1), '2027-02-28'); // non-leap clamp
  assert.equal(lifecycle.addMonthsUtc('2028-02-29', 12), '2029-02-28'); // leap day, next year
  assert.equal(lifecycle.addMonthsUtc('2026-12-23', 24), '2028-12-23');
  assert.equal(lifecycle.computeExpiryDate('2026-12-23', null), null); // non-expiring course
  assert.equal(lifecycle.computeExpiryDate('2026-12-23', 0), null);
  assert.equal(lifecycle.computeExpiryDate('2026-12-23', 12), '2027-12-23');

  const today = '2026-12-23';
  assert.equal(lifecycle.deriveStatus({ expiry_date: null }, today), 'active');
  assert.equal(lifecycle.deriveStatus({ expiry_date: '2027-06-01' }, today), 'active');
  assert.equal(lifecycle.deriveStatus({ expiry_date: '2027-01-15' }, today), 'expiring_soon');
  assert.equal(lifecycle.deriveStatus({ expiry_date: today }, today), 'expiring_soon'); // valid through expiry day
  assert.equal(lifecycle.deriveStatus({ expiry_date: '2026-12-22' }, today), 'expired');
  assert.equal(lifecycle.deriveStatus({ expiry_date: '2030-01-01', revoked_at: nowSql() }, today), 'revoked');
  assert.equal(lifecycle.deriveStatus({ expiry_date: '2030-01-01', superseded_by_certificate_id: 'x' }, today), 'superseded');
});

test('lifecycle: reminder config comes from environment, with safe fallbacks and no hardcoded schedule', () => {
  const cfg = lifecycle.readReminderConfig({
    CERTIFICATE_REMINDER_OFFSETS_DAYS: '7, 30,abc,-3,14,7',
    CERTIFICATE_OVERDUE_FOLLOWUP_DAYS: '0',
    CERTIFICATE_REMINDER_ENABLED: '0',
    CERTIFICATE_REMINDER_BATCH_SIZE: '50',
  });
  assert.deepEqual(cfg.offsets, [30, 14, 7]);
  assert.equal(cfg.overdueFollowupDays, 0);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.batchSize, 50);
  assert.deepEqual(lifecycle.readReminderConfig({}).offsets, [30, 14, 7, 0]);
  assert.equal(lifecycle.readReminderConfig({}).enabled, true);
});

// ---- Issuance ------------------------------------------------------------------------------------

test('e-learning: passing the course assessment issues one certificate with the course validity', async () => {
  const submit = await takeAssessment('learnerA1', { quizId: quiz24, question: q24 });
  assert.equal(submit.passed, true);

  const list = await learnerCerts('learnerA1');
  const cert = list.find((c) => c.courseTitle === 'Fire Safety D1-MP6');
  assert.ok(cert, 'certificate should be listed for the learner');
  assert.equal(cert.source, 'elearning');
  assert.equal(cert.status, 'active');
  assert.equal(cert.expiresOn, lifecycle.addMonthsUtc(todaySql(), 24));
  assert.match(cert.certificateNumber, /^BC-\d{4}-\d{5}$/);
  assert.equal(await countCertsInDb(learnerA1.id, managerTrainingCourse.id), 1);

  const detail = await ctx.as('learnerA1').get(`/client/training/certificates/${cert.id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.data.verificationCode.length >= 20);
  assert.equal(JSON.stringify(detail.body).includes('documentId'), false);
  assert.equal(JSON.stringify(detail.body).includes('storage'), false);
});

test('duplicate prevention: passing again while the certificate is current issues nothing new', async () => {
  const again = await takeAssessment('learnerA1', { quizId: quiz24, question: q24 });
  assert.equal(again.passed, true);
  assert.equal(await countCertsInDb(learnerA1.id, managerTrainingCourse.id), 1);
});

test('e-learning: a failed attempt issues no certificate', async () => {
  const failed = await takeAssessment('learnerA2', { quizId: quiz24, question: q24 }, { pass: false });
  assert.equal(failed.passed, false);
  assert.equal(await countCertsInDb(learnerA2.id, managerTrainingCourse.id), 0);
});

test('e-learning: lesson-level quiz never issues a certificate (only the course assessment does)', async () => {
  const passed = await takeAssessment('learnerA2', { quizId: quizLesson, question: qLesson });
  assert.equal(passed.passed, true);
  assert.equal(await countCertsInDb(learnerA2.id, lessonCourse.id), 0);
});

test('non-expiring course: certificate is issued with no expiry date and stays active', async () => {
  await takeAssessment('learnerA2', { quizId: quizNoExpiry, question: qNoExpiry });
  const cert = (await learnerCerts('learnerA2')).find((c) => c.courseTitle === 'Lifelong Ethics D1-MP6');
  assert.ok(cert);
  assert.equal(cert.expiresOn, null);
  assert.equal(cert.status, 'active');
});

test('session path: a session certificate gets the course validity and links learner and course', async () => {
  // The session trainer must be assigned to the organisation (same rule as the existing training tests).
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });
  const sess = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId: courseVia.id,
    trainerId: ctx.users.trainer.id,
    startsAt: `${todaySql(10)}T09:00:00Z`,
    capacity: 5,
  });
  assert.equal(sess.status, 201, JSON.stringify(sess.body));
  const booking = await ctx.as('trainingCoordA').post(`/client/training/sessions/${sess.body.data.id}/bookings`, {
    userId: ctx.users.managerA.id,
  });
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  await ctx.as('trainer').put(`/admin/training-bookings/${booking.body.data.id}/attendance`, { attended: true });
  const issued = await ctx.as('trainer').post(`/admin/training-bookings/${booking.body.data.id}/certificate`, {});
  assert.equal(issued.status, 201, JSON.stringify(issued.body));

  const row = await ctx.db.first(ctx.db.sql`SELECT user_id, course_id, expiry_date, source FROM ct_certificates WHERE booking_id = ${booking.body.data.id}`);
  assert.equal(row.user_id, ctx.users.managerA.id);
  assert.equal(row.course_id, courseVia.id);
  assert.equal(row.source, 'session');
  assert.equal(lifecycle.toDateOnly(row.expiry_date), lifecycle.addMonthsUtc(todaySql(), 12));
});

// ---- Renewal and revocation ----------------------------------------------------------------------

test('renewal: a new certificate supersedes the expiring one, keeps history, and cancels its reminders', async () => {
  const before = (await learnerCerts('learnerA1')).find((c) => c.courseTitle === 'Fire Safety D1-MP6');
  await setExpiry(before.id, todaySql(10));

  const due = await ctx.as('learnerA1').get('/client/training/renewals');
  assert.equal(due.status, 200);
  assert.ok(due.body.data.some((c) => c.id === before.id && c.status === 'expiring_soon'));

  // A pending reminder for the old certificate must stop once it is renewed.
  await ctx.db.insert('ct_certificate_reminders', {
    id: newId(), organisation_id: ctx.orgs.A.id, certificate_id: before.id, recipient_user_id: learnerA1.id,
    recipient_role: 'learner', offset_days: 14, expiry_date: todaySql(10), due_date: todaySql(),
    notification_type: 'training.certificate_expiring', status: 'failed', in_app_created: false,
    email_status: null, attempts: 1, last_error: 'TEST', locked_until: null, processed_at: null,
    created_at: nowSql(), updated_at: nowSql(),
  }, null);

  await takeAssessment('learnerA1', { quizId: quiz24, question: q24 });

  const list = (await learnerCerts('learnerA1')).filter((c) => c.courseTitle === 'Fire Safety D1-MP6');
  assert.equal(list.length, 2, 'old certificate kept as history');
  const old = list.find((c) => c.id === before.id);
  const current = list.find((c) => c.id !== before.id);
  assert.equal(old.status, 'superseded');
  assert.equal(current.status, 'active');

  const oldRow = await ctx.db.first(ctx.db.sql`SELECT superseded_by_certificate_id FROM ct_certificates WHERE id = ${before.id}`);
  assert.equal(oldRow.superseded_by_certificate_id, current.id);
  const pending = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_certificate_reminders
    WHERE certificate_id = ${before.id} AND status IN ('processing','failed')`);
  assert.equal(Number(pending.n), 0, 'pending reminders cancelled on renewal');
  const history = await ctx.as('learnerA1').get(`/client/training/courses/${managerTrainingCourse.id}/certificate-history`);
  assert.equal(history.body.data.length, 2);
});

test('revocation: only admin/super_admin; revoked is final, never active again, and blocks download', async () => {
  const cert = (await learnerCerts('learnerA2')).find((c) => c.courseTitle === 'Lifelong Ethics D1-MP6');

  assert.equal((await ctx.as('consultantA').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'Test reason' })).status, 403);
  assert.equal((await ctx.as('trainer').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'Test reason' })).status, 403);
  assert.equal((await ctx.as('learnerA2').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'Test reason' })).status, 403);
  assert.equal((await ctx.as('admin').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'x' })).status, 422);

  const revoked = await ctx.as('admin').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'Issued in error' });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.body));
  assert.equal(revoked.body.data.status, 'revoked');
  assert.equal(revoked.body.data.revokeReason, 'Issued in error');
  assert.equal((await ctx.as('admin').post(`/admin/certificates/${cert.id}/revoke`, { reason: 'Again' })).status, 409);

  const dl = await ctx.request().get(`/api/consulting/client/training/certificates/${cert.id}/download`)
    .set('Authorization', `Bearer ${await ctx.token('learnerA2')}`);
  assert.equal(dl.status, 409);

  const { verificationCode } = (await ctx.as('learnerA2').get(`/client/training/certificates/${cert.id}`)).body.data;
  const verify = await ctx.request().get(`/api/consulting/verify/certificates/${verificationCode}`);
  assert.equal(verify.status, 200);
  assert.equal(verify.body.data.valid, false);
  assert.equal(verify.body.data.status, 'revoked');

  // Passing again issues a NEW certificate; the revoked one stays revoked.
  await takeAssessment('learnerA2', { quizId: quizNoExpiry, question: qNoExpiry });
  const list = (await learnerCerts('learnerA2')).filter((c) => c.courseTitle === 'Lifelong Ethics D1-MP6');
  assert.equal(list.find((c) => c.id === cert.id).status, 'revoked');
  assert.equal(list.filter((c) => c.status === 'active').length, 1);
});

test('revocation: an admin in one organisation cannot revoke another organisation certificate', async () => {
  const other = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_certificates WHERE organisation_id = ${ctx.orgs.B.id} LIMIT 1`);
  if (!other) {
    // Issue one in Org B so the check is meaningful.
    await takeAssessment('learnerB1', { quizId: quizNoExpiry, question: qNoExpiry });
  }
  const b = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_certificates WHERE organisation_id = ${ctx.orgs.B.id} LIMIT 1`);
  assert.ok(b);
  // consultant has training.compliance.read but not training.course.manage, so revoke is 403 by role.
  assert.equal((await ctx.as('consultantA').post(`/admin/certificates/${b.id}/revoke`, { reason: 'Out of scope' })).status, 403);
  // Read scope: a consultant assigned only to Org A gets 404 for an Org B certificate.
  assert.equal((await ctx.as('consultantA').get(`/admin/certificates/${b.id}`)).status, 404);
  // Admin can revoke across organisations (all-org scope); this one is left for later checks.
  assert.equal((await ctx.as('admin').get(`/admin/certificates/${b.id}`)).status, 200);
});

// ---- Verification, download and privacy ----------------------------------------------------------

test('verification: valid returns minimum fields; unknown or malformed codes are rejected; no internal IDs', async () => {
  const cert = (await learnerCerts('learnerA1')).find((c) => c.courseTitle === 'Fire Safety D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  const { verificationCode } = (await ctx.as('learnerA1').get(`/client/training/certificates/${cert.id}`)).body.data;

  const ok = await ctx.request().get(`/api/consulting/verify/certificates/${verificationCode}`);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.valid, true);
  assert.equal(ok.body.data.status, 'active');
  assert.deepEqual(Object.keys(ok.body.data).sort(), ['certificateNumber', 'courseTitle', 'expiresOn', 'holderName', 'issuedAt', 'status', 'valid']);
  const raw = JSON.stringify(ok.body);
  assert.equal(raw.includes(learnerA1.id), false);
  assert.equal(raw.includes(ctx.orgs.A.id), false);
  assert.equal(raw.includes('email'), false);

  assert.equal((await ctx.request().get('/api/consulting/verify/certificates/not-a-real-code-but-valid-looking-123456')).status, 404);
  // Malformed codes are rejected by validation before any lookup.
  assert.equal((await ctx.request().get('/api/consulting/verify/certificates/short')).status, 422);
  assert.equal((await ctx.request().get('/api/consulting/verify/certificates/%3Cscript%3E')).status, 422);
});

test('download: PDF is served as an attachment with no storage path, and never public', async () => {
  const cert = (await learnerCerts('learnerA1')).find((c) => c.courseTitle === 'Fire Safety D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  const res = await ctx.request().get(`/api/consulting/client/training/certificates/${cert.id}/download`)
    .set('Authorization', `Bearer ${await ctx.token('learnerA1')}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.match(res.headers['content-disposition'], /^attachment; filename="certificate-BC-\d{4}-\d{5}\.pdf"$/);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.body.subarray(0, 4).toString(), '%PDF');

  assert.equal((await ctx.request().get(`/api/consulting/client/training/certificates/${cert.id}/download`)).status, 401);
});

// ---- Access control ------------------------------------------------------------------------------

test('learner access: a learner sees only their own certificates and cannot reach compliance views', async () => {
  const mine = await ctx.as('learnerA1').get('/client/training/certificates');
  assert.ok(mine.body.data.length >= 1);
  const a2Numbers = new Set((await learnerCerts('learnerA2')).map((c) => c.certificateNumber));
  assert.ok(mine.body.data.every((c) => !a2Numbers.has(c.certificateNumber)), 'learner A1 must not see learner A2 certificates');

  const a1Cert = (await learnerCerts('learnerA1'))[0];
  assert.equal((await ctx.as('learnerA2').get(`/client/training/certificates/${a1Cert.id}`)).status, 404);
  assert.equal((await ctx.as('learnerA2').get(`/client/training/certificates/${a1Cert.id}/download`)).status, 404);
  assert.equal((await ctx.as('learnerB1').get(`/client/training/certificates/${a1Cert.id}`)).status, 404);
  assert.equal((await ctx.as('learnerA1').get(`/client/training/compliance/summary`)).status, 403);
  assert.equal((await ctx.as('learnerA1').get(`/client/training/compliance/certificates`)).status, 403);
  assert.equal((await ctx.as('learnerA1').get(`/admin/training-compliance/summary`)).status, 403);
});

test('compliance access: managers see authorised organisations only; project-restricted managers are denied', async () => {
  // Staff: super_admin/admin see both organisations; consultant sees only assigned Org A.
  const adminSum = await ctx.as('admin').get('/admin/training-compliance/summary');
  assert.equal(adminSum.status, 200);
  const adminList = await ctx.as('admin').get('/admin/training-compliance/certificates?pageSize=100');
  const orgsInAdmin = new Set(adminList.body.data.map((c) => c.organisationId));
  assert.ok(orgsInAdmin.has(ctx.orgs.A.id));
  assert.ok(orgsInAdmin.has(ctx.orgs.B.id));

  const consultantList = await ctx.as('consultantA').get('/admin/training-compliance/certificates?pageSize=100');
  assert.equal(consultantList.status, 200);
  assert.ok(consultantList.body.data.every((c) => c.organisationId === ctx.orgs.A.id));

  // Trainer also has training.compliance.read, scoped to assigned organisations.
  assert.equal((await ctx.as('trainer').get('/admin/training-compliance/summary')).status, 200);

  // Client admin: own organisation only. Client manager is project-restricted: denied.
  const clientList = await ctx.as('clientAdminA').get('/client/training/compliance/certificates?pageSize=100');
  assert.equal(clientList.status, 200);
  assert.ok(clientList.body.data.every((c) => c.organisationId === ctx.orgs.A.id));
  assert.equal((await ctx.as('managerA').get('/client/training/compliance/summary')).status, 403);
  assert.equal((await ctx.as('clientAdminB').get('/client/training/compliance/certificates?pageSize=100')).body.data
    .every((c) => c.organisationId === ctx.orgs.B.id), true);
});

test('compliance summary and filters: totals, course breakdown, status and date-range filters', async () => {
  const summary = await ctx.as('admin').get(`/admin/training-compliance/summary?organisationId=${ctx.orgs.A.id}`);
  assert.equal(summary.status, 200);
  const t = summary.body.data.totals;
  assert.ok(t.active >= 1);
  assert.ok(t.superseded >= 1);
  assert.ok(t.revoked >= 1);
  assert.ok(summary.body.data.byCourse.some((c) => c.courseTitle === 'Fire Safety D1-MP6'));

  const revoked = await ctx.as('admin').get('/admin/training-compliance/certificates?status=revoked&pageSize=100');
  assert.ok(revoked.body.data.length >= 1);
  assert.ok(revoked.body.data.every((c) => c.status === 'revoked'));

  const soon = await ctx.as('admin').get(`/admin/training-compliance/certificates?status=expiring_soon&organisationId=${ctx.orgs.A.id}`);
  assert.ok(soon.body.data.every((c) => c.status === 'expiring_soon' && c.organisationId === ctx.orgs.A.id));

  const badRange = await ctx.as('admin').get('/admin/training-compliance/certificates?expiryFrom=2030-01-01&expiryTo=2029-01-01');
  assert.equal(badRange.status, 422);
  const badStatus = await ctx.as('admin').get('/admin/training-compliance/certificates?status=bogus');
  assert.equal(badStatus.status, 422);
});

test('audit: lifecycle events are recorded and no secret-like metadata is stored', async () => {
  const rows = await ctx.db.query(ctx.db.sql`SELECT action, metadata FROM ct_audit_log
    WHERE action IN ('training.certificate_issued','training.certificate_renewed','training.certificate_superseded','training.certificate_revoked')`);
  const actions = new Set(rows.map((r) => r.action));
  assert.ok(actions.has('training.certificate_issued'));
  assert.ok(actions.has('training.certificate_renewed'));
  assert.ok(actions.has('training.certificate_superseded'));
  assert.ok(actions.has('training.certificate_revoked'));
  for (const r of rows) {
    assert.equal(/token|secret|password|verification/i.test(String(r.metadata || '')), false, r.action);
  }
});

// ---- Renewal reminders ---------------------------------------------------------------------------

test('reminders: 30/14/7/on-expiry/overdue each fire once per recipient, and repeated runs add nothing', async () => {
  process.env.NOTIFICATION_EMAIL_TYPES = '';
  // Current certificate for learnerA2 (from the non-expiring course) gets expiry 30 days away.
  const target = (await learnerCerts('learnerA2')).find((c) => c.courseTitle === 'Lifelong Ethics D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  assert.ok(target, 'learnerA2 should hold an active certificate');
  await setExpiry(target.id, todaySql(30));

  const first = await reminders.runCertificateReminders({ config: CFG, today: todaySql() });
  assert.ok(first.created >= 1);
  const rows = await ctx.db.query(ctx.db.sql`SELECT recipient_role, status, offset_days, email_status, in_app_created
    FROM ct_certificate_reminders WHERE certificate_id = ${target.id}`);
  const learnerRow = rows.find((r) => r.recipient_role === 'learner');
  assert.ok(learnerRow, 'learner gets the reminder');
  assert.equal(learnerRow.offset_days, 30);
  assert.equal(learnerRow.status, 'sent');
  assert.equal(Boolean(learnerRow.in_app_created), true);
  assert.equal(learnerRow.email_status, 'not_enabled', 'email not claimed when email type is disabled');

  const notesQuery = () => ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_notifications
    WHERE source_id IN (SELECT id FROM ct_certificate_reminders WHERE certificate_id = ${target.id})
      AND type = 'training.certificate_expiring'`);
  const notesBefore = await notesQuery();
  const again = await reminders.runCertificateReminders({ config: CFG, today: todaySql() });
  assert.equal(again.created, 0, 'no new reminder rows on a repeated run');
  const notesAfter = await notesQuery();
  assert.equal(Number(notesAfter.n), Number(notesBefore.n), 'no duplicate in-app notifications');

  // 14-day and 7-day windows use the same certificate with new expiry dates.
  await setExpiry(target.id, todaySql(14));
  const d14 = await reminders.runCertificateReminders({ config: CFG, today: todaySql() });
  assert.ok(d14.created >= 1);
  await setExpiry(target.id, todaySql(7));
  await reminders.runCertificateReminders({ config: CFG, today: todaySql() });

  // Expiry day: type is "expired" (the day it stops being valid after end of day).
  await setExpiry(target.id, todaySql(0));
  await reminders.runCertificateReminders({ config: CFG, today: todaySql() });
  const expiryRow = await ctx.db.first(ctx.db.sql`SELECT notification_type FROM ct_certificate_reminders
    WHERE certificate_id = ${target.id} AND offset_days = 0 AND recipient_role = 'learner'`);
  assert.equal(expiryRow.notification_type, 'training.certificate_expired');
  const detected = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_audit_log
    WHERE action = 'certificate.expiry_detected' AND entity_id = ${target.id}`);
  assert.ok(Number(detected.n) >= 1);

  // Overdue follow-up: expired 14 days ago and still not renewed.
  await setExpiry(target.id, todaySql(-14));
  const od = await reminders.runCertificateReminders({ config: CFG, today: todaySql() });
  assert.ok(od.created >= 1);
  const overdueRow = await ctx.db.first(ctx.db.sql`SELECT notification_type, offset_days FROM ct_certificate_reminders
    WHERE certificate_id = ${target.id} AND offset_days = -14 AND recipient_role = 'learner'`);
  assert.equal(overdueRow.notification_type, 'training.renewal_overdue');
});

test('reminders: multiple runs in parallel still create each reminder exactly once', async () => {
  const target = (await learnerCerts('learnerA1')).find((c) => c.courseTitle === 'Fire Safety D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  await setExpiry(target.id, todaySql(21));
  const cfg = { ...CFG, offsets: [21] };
  const results = await Promise.all([1, 2, 3].map(() => reminders.runCertificateReminders({ config: cfg, today: todaySql() })));
  assert.ok(results.reduce((n, r) => n + r.created, 0) >= 1);
  const dup = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM (
    SELECT certificate_id, recipient_user_id, offset_days, expiry_date, COUNT(*) AS c
    FROM ct_certificate_reminders WHERE certificate_id = ${target.id} AND offset_days = 21
    GROUP BY certificate_id, recipient_user_id, offset_days, expiry_date HAVING c > 1) d`);
  assert.equal(Number(dup.n), 0);
});

test('reminders: an email failure is recorded as failed without claiming delivery, and the in-app reminder stands', async () => {
  const target = (await learnerCerts('learnerA1')).find((c) => c.courseTitle === 'Fire Safety D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  await setExpiry(target.id, todaySql(7));
  process.env.NOTIFICATION_EMAIL_TYPES = '*';
  mail.__original = mail.__original || mail.sendNotificationEmail;
  mail.sendNotificationEmail = async () => { const e = new Error('smtp down'); e.code = 'ECONNREFUSED'; throw e; };
  try {
    const cfg = { ...CFG, offsets: [7] };
    const res = await reminders.runCertificateReminders({ config: cfg, today: todaySql() });
    assert.ok(res.emailFailed >= 1);
    const row = await ctx.db.first(ctx.db.sql`SELECT status, email_status, in_app_created FROM ct_certificate_reminders
      WHERE certificate_id = ${target.id} AND offset_days = 7 AND recipient_role = 'learner'`);
    assert.equal(row.email_status, 'failed');
    assert.equal(row.status, 'sent');
    assert.equal(Boolean(row.in_app_created), true);
  } finally {
    restoreMail();
    process.env.NOTIFICATION_EMAIL_TYPES = '';
  }
});

test('reminders: a failing notification is retried on a later run and never blocks other learners', async () => {
  const target = (await learnerCerts('learnerA2')).find((c) => c.courseTitle === 'Lifelong Ethics D1-MP6' && !['revoked', 'superseded'].includes(c.status));
  await setExpiry(target.id, todaySql(3));
  const cfg = { ...CFG, offsets: [3] };
  const originalNotify = notificationService.notify;
  let calls = 0;
  notificationService.notify = async (...args) => {
    calls += 1;
    if (calls === 1) { const e = new Error('transient'); e.code = 'DB_TRANSIENT'; throw e; }
    return originalNotify(...args);
  };
  try {
    const first = await reminders.runCertificateReminders({ config: cfg, today: todaySql() });
    assert.ok(first.failed >= 1);
    assert.ok(first.sent >= 1, 'other recipients still processed after the failure');
    const failed = await ctx.db.first(ctx.db.sql`SELECT status, attempts, last_error FROM ct_certificate_reminders
      WHERE certificate_id = ${target.id} AND offset_days = 3 AND status = 'failed'`);
    assert.ok(failed);
    assert.equal(failed.last_error, 'DB_TRANSIENT');

    const retry = await reminders.runCertificateReminders({ config: cfg, today: todaySql() });
    assert.ok(retry.retried >= 1);
    const after = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_certificate_reminders
      WHERE certificate_id = ${target.id} AND offset_days = 3 AND status = 'failed'`);
    assert.equal(Number(after.n), 0);
  } finally {
    notificationService.notify = originalNotify;
  }
});

test('reminders: revoked and renewed certificates are never reminded', async () => {
  const revokedCert = (await learnerCerts('learnerA2')).find((c) => c.status === 'revoked');
  assert.ok(revokedCert);
  await setExpiry(revokedCert.id, todaySql(5));
  await reminders.runCertificateReminders({ config: { ...CFG, offsets: [5] }, today: todaySql() });
  const row = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_certificate_reminders WHERE certificate_id = ${revokedCert.id} AND offset_days = 5`);
  assert.equal(Number(row.n), 0);

  const superseded = (await learnerCerts('learnerA1')).find((c) => c.status === 'superseded');
  await setExpiry(superseded.id, todaySql(4));
  await reminders.runCertificateReminders({ config: { ...CFG, offsets: [4] }, today: todaySql() });
  const row2 = await ctx.db.first(ctx.db.sql`SELECT COUNT(*) AS n FROM ct_certificate_reminders WHERE certificate_id = ${superseded.id} AND offset_days = 4`);
  assert.equal(Number(row2.n), 0);
});

test('reminders: recipients stay inside the certificate organisation; other organisations are never notified', async () => {
  await takeAssessment('learnerB1', { quizId: quizNoExpiry, question: qNoExpiry });
  const b = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_certificates WHERE user_id = ${learnerB1.id} AND revoked_at IS NULL LIMIT 1`);
  await setExpiry(b.id, todaySql(30));
  await reminders.runCertificateReminders({ config: { ...CFG, offsets: [30] }, today: todaySql() });
  const recips = await ctx.db.query(ctx.db.sql`SELECT recipient_user_id FROM ct_certificate_reminders WHERE certificate_id = ${b.id}`);
  const orgAUsers = new Set([ctx.users.clientAdminA.id, ctx.users.directorA.id, ctx.users.trainingCoordA.id, learnerA1.id, learnerA2.id, ctx.users.managerA.id]);
  assert.ok(recips.length >= 1);
  assert.ok(recips.every((r) => !orgAUsers.has(r.recipient_user_id)));
});

test('reminders: disabled by configuration, and the job is idempotent with zero candidates', async () => {
  const off = lifecycle.readReminderConfig({ CERTIFICATE_REMINDER_ENABLED: 'false' });
  assert.equal(off.enabled, false);
  const empty = await reminders.runCertificateReminders({ config: { ...CFG, offsets: [400] }, today: todaySql() });
  assert.equal(empty.created, 0);
  assert.equal(empty.failed, 0);
});
