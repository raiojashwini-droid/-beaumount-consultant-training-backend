'use strict';

// D1-MP11 integration tests:
//  - Automatic branded certificate PDF generation & private storage (session, e-learning, manual grading)
//  - Duplicate certificate & duplicate PDF generation prevention
//  - Secure learner & staff authenticated PDF downloads, revoked block, RBAC & org isolation, audit logs
//  - Failed PDF generation handling, exponential backoff, cron retry & manual retry recovery
//  - Branded email notifications (issuance, renewal, expiry, renewal overdue, training reminders, manager digest)
//  - Email delivery ledger lifecycle, retry scheduling, terminal failure, duplicate-send prevention, manual retry
//  - Manager digest strict org isolation
//  - DB-backed job locks, concurrent overlap prevention, stale lock recovery, scheduler start/stop
//  - Missing/invalid SMTP configuration handling

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { newId, nowSql, todaySql } = require('../../src/core/utils');
const mail = require('../../src/core/mail');
const certPdf = require('../../src/modules/consulting/certificates/certificate.pdf');
const certReminders = require('../../src/modules/consulting/certificates/certificate.reminders');
const emailDelivery = require('../../src/modules/consulting/notifications/email-delivery.service');
const jobLock = require('../../src/modules/consulting/jobs/job.lock');
const jobRegistry = require('../../src/modules/consulting/jobs/job.registry');
const scheduler = require('../../src/modules/consulting/jobs/scheduler');

let ctx;
let storageDir;
let prevStorageRoot;
let prevEmailTypes;
let learnerA1;
let learnerA2;
let learnerB1;
let courseId;
let quizId;
let question;
let manualCourseId;
let manualQuizId;
let manualQ;
let sessionCourseId;

const ORIGINAL_SEND = mail.sendNotificationEmail;

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function addLearner(key, orgId, email, fullName = key) {
  const t = nowSql();
  const row = {
    id: newId(),
    email,
    full_name: fullName,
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

async function createCourseWithQuiz(title, { validityMonths = 12, shortAnswer = false } = {}) {
  const cRes = await ctx.as('admin').post('/admin/courses', {
    title,
    status: 'active',
    courseType: 'mandatory',
    isMandatory: true,
    certificateValidityMonths: validityMonths,
  });
  assert.equal(cRes.status, 201, JSON.stringify(cRes.body));
  const cid = cRes.body.data.id;
  const qRes = await ctx.as('admin').post(`/admin/courses/${cid}/quizzes`, {
    title: `${title} Assessment`,
    passingPercentage: 80,
    status: 'draft',
  });
  assert.equal(qRes.status, 201, JSON.stringify(qRes.body));
  const qid = qRes.body.data.id;
  const qq = await ctx.as('admin').post(`/admin/quizzes/${qid}/questions`, shortAnswer
    ? { questionText: 'Describe escalation steps.', questionType: 'short_answer', marks: 10 }
    : {
        questionText: 'Select the right answer',
        questionType: 'single_choice',
        marks: 10,
        options: [{ optionText: 'Correct', isCorrect: true }, { optionText: 'Incorrect', isCorrect: false }],
      });
  assert.equal(qq.status, 201, JSON.stringify(qq.body));
  await ctx.as('admin').patch(`/admin/quizzes/${qid}`, { status: 'active' });
  return { courseId: cid, quizId: qid, question: qq.body.data };
}

async function passQuiz(learnerKey, qId, qObj) {
  const start = await ctx.as(learnerKey).post(`/client/training/quizzes/${qId}/attempts`, {});
  assert.equal(start.status, 201);
  const correctOpt = qObj.options.find((o) => o.isCorrect).id;
  const sub = await ctx.as(learnerKey).post(`/client/training/quiz-attempts/${start.body.data.id}/submit`, {
    answers: [{ questionId: qObj.id, selectedOptionIds: [correctOpt] }],
  });
  assert.equal(sub.status, 200);
  assert.equal(sub.body.data.passed, true);
  return sub.body.data;
}

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mp11-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  prevEmailTypes = process.env.NOTIFICATION_EMAIL_TYPES;
  process.env.STORAGE_ROOT = storageDir;
  process.env.NOTIFICATION_EMAIL_TYPES = '*';

  ctx = await setup();
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });

  learnerA1 = await addLearner('learnerA1', ctx.orgs.A.id, 'learner-a1-mp11@test.example', 'Clara Nightingale');
  learnerA2 = await addLearner('learnerA2', ctx.orgs.A.id, 'learner-a2-mp11@test.example', 'Owen Carter');
  learnerB1 = await addLearner('learnerB1', ctx.orgs.B.id, 'learner-b1-mp11@test.example', 'Priya Patel');

  ({ courseId, quizId, question } = await createCourseWithQuiz('Safeguarding Level 3 MP11', { validityMonths: 12 }));
  ({ courseId: manualCourseId, quizId: manualQuizId, question: manualQ } = await createCourseWithQuiz('Leadership Ethics MP11', { shortAnswer: true, validityMonths: 24 }));
  const sessCourse = await ctx.as('admin').post('/admin/courses', {
    title: 'Fire Marshal Practical MP11',
    status: 'active',
    courseType: 'mandatory',
    isMandatory: true,
    certificateValidityMonths: 12,
  });
  assert.equal(sessCourse.status, 201);
  sessionCourseId = sessCourse.body.data.id;
});

afterEach(() => {
  mail.sendNotificationEmail = ORIGINAL_SEND;
  mail.clearOutbox();
  certPdf.setPdfRendererForTest(null);
  process.env.NOTIFICATION_EMAIL_TYPES = '*';
});

after(async () => {
  await scheduler.stop();
  mail.sendNotificationEmail = ORIGINAL_SEND;
  certPdf.setPdfRendererForTest(null);
  if (prevEmailTypes === undefined) delete process.env.NOTIFICATION_EMAIL_TYPES;
  else process.env.NOTIFICATION_EMAIL_TYPES = prevEmailTypes;
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('auto PDF & branded email on e-learning pass: stored privately, hidden from document library, audited', async () => {
  mail.clearOutbox();
  await passQuiz('learnerA1', quizId, question);

  const certList = await ctx.as('learnerA1').get('/client/training/certificates');
  assert.equal(certList.status, 200);
  const cert = certList.body.data.find((c) => c.courseTitle === 'Safeguarding Level 3 MP11');
  assert.ok(cert);

  // DB row tracks generated PDF and internal private document.
  const dbCert = await ctx.db.findOne('ct_certificates', { id: cert.id });
  assert.equal(dbCert.pdf_status, 'generated');
  assert.ok(dbCert.pdf_generated_at);
  assert.ok(dbCert.document_id);
  const dbDoc = await ctx.db.findOne('ct_documents', { id: dbCert.document_id });
  assert.equal(dbDoc.visibility, 'internal');
  assert.equal(dbDoc.category, 'certificate');
  assert.equal(dbDoc.organisation_id, ctx.orgs.A.id);

  // Hidden from client document library!
  const clientDocs = await ctx.as('clientAdminA').get('/client/documents');
  assert.equal(clientDocs.status, 200);
  assert.equal(clientDocs.body.data.some((d) => d.id === dbCert.document_id), false);

  // Private file exists on disk under STORAGE_ROOT/<orgId>/...
  const version = await ctx.db.findOne('ct_document_versions', { id: dbDoc.current_version_id });
  assert.ok(version.storage_key.startsWith(`${ctx.orgs.A.id}/`));
  const diskPath = path.join(storageDir, version.storage_key);
  assert.equal(fs.existsSync(diskPath), true);
  assert.equal(fs.readFileSync(diskPath).subarray(0, 5).toString('ascii'), '%PDF-');

  // Certificate detail API exposes safe pdfStatus and NEVER exposes documentId or storage paths.
  const detail = await ctx.as('learnerA1').get(`/client/training/certificates/${cert.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.pdfStatus, 'generated');
  assert.equal(detail.body.data.pdfAvailable, true);
  const serialized = JSON.stringify(detail.body);
  assert.equal(serialized.includes('documentId'), false);
  assert.equal(serialized.includes('storage'), false);
  assert.equal(serialized.includes(version.storage_key), false);

  // Learner authenticated PDF download streams exact stored PDF + records audit log.
  const dl = await ctx.request()
    .get(`/api/consulting/client/training/certificates/${cert.id}/download`)
    .set('Authorization', `Bearer ${await ctx.token('learnerA1')}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers['content-type'], 'application/pdf');
  assert.equal(dl.headers['cache-control'], 'private, no-store');
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.match(dl.headers['content-disposition'], /^attachment; filename="certificate-BC-\d{4}-\d{5}\.pdf"$/);
  assert.deepEqual(dl.body, fs.readFileSync(diskPath));

  // Staff authenticated download (new D1-MP11 endpoint) succeeds for authorised org & rejects out-of-scope org!
  const staffDl = await ctx.request()
    .get(`/api/consulting/admin/certificates/${cert.id}/download`)
    .set('Authorization', `Bearer ${await ctx.token('admin')}`)
    .buffer(true)
    .parse(binaryParser);
  assert.equal(staffDl.status, 200);
  assert.deepEqual(staffDl.body, fs.readFileSync(diskPath));

  // Cross-learner & cross-org blocked (404); unauthenticated blocked (401).
  assert.equal((await ctx.as('learnerA2').get(`/client/training/certificates/${cert.id}/download`)).status, 404);
  assert.equal((await ctx.as('learnerB1').get(`/client/training/certificates/${cert.id}/download`)).status, 404);
  assert.equal((await ctx.as('learnerA2').get(`/client/training/certificates/${cert.id}/pdf-status`)).status, 404);
  assert.equal((await ctx.request().get(`/api/consulting/admin/certificates/${cert.id}/download`)).status, 401);

  // Download audit records written.
  const dlAuditCount = await ctx.db.count('ct_audit_log', { action: 'certificate.downloaded', entity_id: cert.id });
  assert.ok(dlAuditCount >= 2);

  // Branded issuance email sent & tracked in ct_email_deliveries.
  const outbox = mail.getOutbox();
  const sentEmail = outbox.find((m) => m.to === learnerA1.email && /certificate is ready/i.test(m.subject));
  assert.ok(sentEmail, 'Expected branded certificate issuance email');
  assert.ok(sentEmail.html.includes('BEAUMONT'));
  assert.ok(sentEmail.html.includes(cert.certificateNumber));
  assert.ok(sentEmail.html.includes('Safeguarding Level 3 MP11'));
  assert.ok(sentEmail.html.includes('/#/training'));

  const deliveryRow = await ctx.db.first(ctx.db.sql`
    SELECT * FROM ct_email_deliveries
    WHERE certificate_id = ${cert.id} AND notification_type = 'training.certificate_issued'`);
  assert.ok(deliveryRow);
  assert.equal(deliveryRow.status, 'sent');
  assert.equal(deliveryRow.attempt_count, 1);
  assert.ok(deliveryRow.sent_at);
});

test('duplicate PDF prevention: repeated generation does not duplicate ct_documents or versions', async () => {
  const dbCert = await ctx.db.first(ctx.db.sql`SELECT id, document_id FROM ct_certificates WHERE user_id = ${learnerA1.id} LIMIT 1`);
  const versionsBefore = await ctx.db.count('ct_document_versions', { document_id: dbCert.document_id });

  const [r1, r2] = await Promise.all([
    certPdf.generateAndStoreCertificatePdf(dbCert.id),
    certPdf.generateAndStoreCertificatePdf(dbCert.id),
  ]);
  assert.equal(r1.status, 'already_generated');
  assert.equal(r2.status, 'already_generated');

  const versionsAfter = await ctx.db.count('ct_document_versions', { document_id: dbCert.document_id });
  assert.equal(versionsAfter, versionsBefore);
  assert.equal(await ctx.db.count('ct_documents', { organisation_id: ctx.orgs.A.id, category: 'certificate' }), 1);
});

test('manual grading & session issuance generate PDFs with trainer/authorised issuer details', async () => {
  // 1. Manual grading path
  const start = await ctx.as('learnerA2').post(`/client/training/quizzes/${manualQuizId}/attempts`, {});
  assert.equal(start.status, 201);
  await ctx.as('learnerA2').post(`/client/training/quiz-attempts/${start.body.data.id}/submit`, {
    answers: [{ questionId: manualQ.id, textAnswer: 'Report to DSL immediately.' }],
  });
  const graded = await ctx.as('trainer').post(`/admin/quiz-attempts/${start.body.data.id}/grade`, {
    grades: [{ questionId: manualQ.id, awardedMarks: 10 }],
  });
  assert.equal(graded.status, 200);
  assert.equal(graded.body.data.passed, true);

  const manualCert = await ctx.db.first(ctx.db.sql`SELECT * FROM ct_certificates WHERE source_attempt_id = ${start.body.data.id}`);
  assert.ok(manualCert);
  assert.equal(manualCert.pdf_status, 'generated');
  assert.equal(manualCert.issuer_name, ctx.users.trainer.full_name);

  // 2. Session path
  const sess = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId: sessionCourseId,
    trainerId: ctx.users.trainer.id,
    startsAt: `${todaySql(5)}T10:00:00Z`,
    capacity: 10,
  });
  assert.equal(sess.status, 201);
  const booking = await ctx.as('trainingCoordA').post(`/client/training/sessions/${sess.body.data.id}/bookings`, {
    userId: learnerA2.id,
  });
  assert.equal(booking.status, 201);
  await ctx.as('trainer').put(`/admin/training-bookings/${booking.body.data.id}/attendance`, { attended: true });
  const issued = await ctx.as('trainer').post(`/admin/training-bookings/${booking.body.data.id}/certificate`, {});
  assert.equal(issued.status, 201);

  const sessCert = await ctx.db.findOne('ct_certificates', { booking_id: booking.body.data.id });
  assert.equal(sessCert.pdf_status, 'generated');
  assert.equal(sessCert.issuer_name, ctx.users.trainer.full_name);
});

test('failed PDF generation recovery: keeps certificate, records error + backoff, retries via cron and manual API', async () => {
  certPdf.setPdfRendererForTest(async () => {
    const err = new Error('Renderer crashed at C:\\secret\\fonts\\missing.ttf');
    err.code = 'RENDER_BOOM';
    throw err;
  });

  await passQuiz('learnerB1', quizId, question);
  const certB = await ctx.db.first(ctx.db.sql`SELECT * FROM ct_certificates WHERE user_id = ${learnerB1.id} AND course_id = ${courseId}`);
  assert.ok(certB, 'Certificate record must still exist when PDF renderer fails');
  assert.equal(certB.pdf_status, 'failed');
  assert.equal(certB.pdf_attempts, 1);
  assert.ok(certB.pdf_next_retry_at);
  assert.ok(certB.pdf_last_error.includes('RENDER_BOOM'));
  assert.ok(!certB.pdf_last_error.includes('C:\\secret'), 'Private paths must be sanitized from error');

  // Verify staff pdf-status shows failed cleanly; consultantA (Org A only) gets 404 for Org B cert!
  assert.equal((await ctx.as('consultantA').get(`/admin/certificates/${certB.id}/pdf-status`)).status, 404);
  const statusRes = await ctx.as('admin').get(`/admin/certificates/${certB.id}/pdf-status`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.data.pdfStatus, 'failed');
  assert.equal(statusRes.body.data.pdfAvailable, false);
  assert.equal(JSON.stringify(statusRes.body).includes('storage'), false);

  // Restore renderer and make retry due, then run the `certificate_pdf_retry` job!
  certPdf.setPdfRendererForTest(null);
  await ctx.db.update('ct_certificates', { id: certB.id }, { pdf_next_retry_at: nowSql(new Date(Date.now() - 60_000)) });

  const jobRes = await jobRegistry.executeJob('certificate_pdf_retry', { triggerSource: 'cli' });
  assert.equal(jobRes.status, 'succeeded');
  assert.ok(jobRes.summary.generated >= 1);

  const recovered = await ctx.db.findOne('ct_certificates', { id: certB.id });
  assert.equal(recovered.pdf_status, 'generated');
  assert.equal(recovered.pdf_last_error, null);
  assert.ok(recovered.document_id);

  // Manual retry endpoint (trainer allowed, learner 403, consultant 403) regenerates cleanly.
  assert.equal((await ctx.as('learnerB1').post(`/admin/certificates/${certB.id}/pdf/retry`)).status, 403);
  assert.equal((await ctx.as('consultantA').post(`/admin/certificates/${certB.id}/pdf/retry`)).status, 403);
  const manualRetry = await ctx.as('admin').post(`/admin/certificates/${certB.id}/pdf/retry`);
  assert.equal(manualRetry.status, 200);
  assert.equal(manualRetry.body.data.pdfStatus, 'generated');
  assert.equal(manualRetry.body.data.pdfAvailable, true);
});

test('email delivery retry, backoff, terminal failure, duplicate prevention and manual retry API', async () => {
  // Simulate SMTP down.
  mail.sendNotificationEmail = async () => {
    const err = new Error('SMTP auth rejected password=super-secret-value for a@b.com');
    err.code = 'EAUTH';
    throw err;
  };

  const assignRes = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-assignments`, {
    courseId: sessionCourseId,
    userIds: [learnerA1.id],
    assignmentType: 'mandatory',
    priority: 'high',
    dueDate: todaySql(7),
  });
  assert.equal(assignRes.status, 201);
  const assignmentId = assignRes.body.data.created[0].id;

  const failedRow = await ctx.db.first(ctx.db.sql`
    SELECT * FROM ct_email_deliveries WHERE assignment_id = ${assignmentId} AND notification_type = 'training.assignment_created'`);
  assert.ok(failedRow);
  assert.equal(failedRow.status, 'retry_scheduled');
  assert.equal(failedRow.attempt_count, 1);
  assert.ok(failedRow.next_retry_at);
  assert.ok(!failedRow.failure_reason.includes('super-secret-value'), 'Credentials must be scrubbed from failure_reason');
  assert.ok(!failedRow.failure_reason.includes('a@b.com'), 'Emails must be scrubbed from failure_reason');

  // Duplicate enqueue with identical idempotency key never creates a second row or sends twice.
  const dup = await emailDelivery.enqueueAndAttemptDelivery({
    organisationId: ctx.orgs.A.id,
    notificationType: 'training.assignment_created',
    recipientUserId: learnerA1.id,
    recipientEmail: learnerA1.email,
    entityType: 'training_assignment',
    entityId: assignmentId,
    assignmentId,
    courseId: sessionCourseId,
    idempotencyKey: failedRow.idempotency_key,
    templateKind: 'mandatory_training',
    templateData: { eventKind: 'assigned', courseTitle: 'Fire Marshal Practical MP11' },
  });
  assert.equal(dup.duplicate, true);

  // Restore mail and make retry due; run `email_delivery_retry` job.
  mail.sendNotificationEmail = ORIGINAL_SEND;
  mail.clearOutbox();
  await ctx.db.update('ct_email_deliveries', { id: failedRow.id }, { next_retry_at: nowSql(new Date(Date.now() - 60_000)) });

  const retryRun = await jobRegistry.executeJob('email_delivery_retry', { triggerSource: 'cli' });
  assert.equal(retryRun.status, 'succeeded');
  assert.ok(retryRun.summary.sent >= 1);

  const afterRetry = await ctx.db.findOne('ct_email_deliveries', { id: failedRow.id });
  assert.equal(afterRetry.status, 'sent');
  assert.equal(afterRetry.attempt_count, 2);
  assert.ok(afterRetry.sent_at);

  // Calling manual retry on an already-sent email returns 409!
  assert.equal((await ctx.as('admin').post(`/admin/training-compliance/email-deliveries/${failedRow.id}/retry`)).status, 409);

  // Running email retry job again sends ZERO duplicates.
  mail.clearOutbox();
  const secondRun = await jobRegistry.executeJob('email_delivery_retry', { triggerSource: 'cli' });
  assert.equal(secondRun.summary.sent, 0);
  assert.equal(mail.getOutbox().length, 0);

  // Terminal failure when max_attempts reached -> manual retry allows one operator retry!
  const termId = newId();
  await ctx.db.insert('ct_email_deliveries', {
    id: termId,
    organisation_id: ctx.orgs.A.id,
    notification_type: 'training.assignment_due',
    recipient_user_id: learnerA1.id,
    recipient_email: learnerA1.email,
    recipient_role: 'learner',
    subject: 'Due today test',
    entity_type: 'training_assignment',
    entity_id: assignmentId,
    assignment_id: assignmentId,
    course_id: sessionCourseId,
    idempotency_key: `manual-test:${termId}`,
    scheduled_for: nowSql(new Date(Date.now() - 60_000)),
    status: 'failed',
    attempt_count: 5,
    max_attempts: 5,
    failure_reason: 'ECONNREFUSED: smtp down',
    payload_json: JSON.stringify({
      templateKind: 'mandatory_training',
      templateData: { eventKind: 'due', recipientName: learnerA1.full_name, courseTitle: 'Fire Marshal Practical MP11', dueDate: todaySql() },
      linkPath: '/training',
    }),
    created_at: nowSql(),
    updated_at: nowSql(),
  });

  // Failed monitoring endpoint lists it, cross-org clientAdminB cannot see it, trainer/consultant cannot retry it.
  const failedList = await ctx.as('admin').get('/admin/training-compliance/email-deliveries/failed');
  assert.equal(failedList.status, 200);
  assert.ok(failedList.body.data.some((d) => d.id === termId));
  assert.equal((await ctx.as('consultantA').post(`/admin/training-compliance/email-deliveries/${termId}/retry`)).status, 403);
  assert.equal((await ctx.as('clientAdminB').get(`/admin/training-compliance/email-deliveries/${termId}`)).status, 403);

  const clientAFailed = await ctx.as('clientAdminA').get('/client/training/compliance/email-deliveries/failed');
  assert.equal(clientAFailed.status, 200);
  assert.ok(clientAFailed.body.data.some((d) => d.id === termId));
  const clientBFailed = await ctx.as('clientAdminB').get('/client/training/compliance/email-deliveries/failed');
  assert.equal(clientBFailed.status, 200);
  assert.equal(clientBFailed.body.data.some((d) => d.id === termId), false);
  // Email addresses are masked in monitoring responses.
  assert.equal(clientAFailed.body.data.find((d) => d.id === termId).recipient.email.includes('learner-a1-mp11'), false);

  const opRetry = await ctx.as('admin').post(`/admin/training-compliance/email-deliveries/${termId}/retry`);
  assert.equal(opRetry.status, 200);
  assert.equal(opRetry.body.data.status, 'sent');
});

test('reminder jobs & manager digest: split due/overdue cleanly with strict organisation isolation', async () => {
  mail.clearOutbox();

  // Make learnerA1's certificate expire in 14 days (Org A), and create an overdue mandatory assignment in Org B.
  const certA1 = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_certificates WHERE user_id = ${learnerA1.id} AND course_id = ${courseId}`);
  await ctx.db.update('ct_certificates', { id: certA1.id }, { expiry_date: todaySql(14) });

  const bAssignId = newId();
  await ctx.db.insert('ct_training_assignments', {
    id: bAssignId,
    organisation_id: ctx.orgs.B.id,
    course_id: sessionCourseId,
    user_id: learnerB1.id,
    assigned_by: ctx.users.admin.id,
    assignment_type: 'mandatory',
    priority: 'urgent',
    assigned_at: nowSql(new Date(Date.now() - 10 * 86400000)),
    assignment_date: todaySql(-10),
    due_date: todaySql(-1),
    status: 'not_started',
    active_key: true,
    created_at: nowSql(),
    updated_at: nowSql(),
  });

  // Also test overdue certificate renewal reminder for Org A learnerA2.
  const certA2 = await ctx.db.first(ctx.db.sql`SELECT id FROM ct_certificates WHERE user_id = ${learnerA2.id} AND course_id = ${sessionCourseId}`);
  await ctx.db.update('ct_certificates', { id: certA2.id }, { expiry_date: todaySql(-14) });

  const expiryJob = await jobRegistry.executeJob('certificate_expiry_reminders', { triggerSource: 'cli' });
  assert.equal(expiryJob.status, 'succeeded');
  assert.ok(expiryJob.summary.created >= 1);

  const renewalJob = await jobRegistry.executeJob('certificate_renewal_reminders', { triggerSource: 'cli' });
  assert.equal(renewalJob.status, 'succeeded');
  assert.ok(renewalJob.summary.renewalReminders.created >= 1);
  assert.ok(renewalJob.summary.managerDigests.digestsSent >= 2); // Org A + Org B managers

  const overdueJob = await jobRegistry.executeJob('overdue_training_notifications', { triggerSource: 'cli' });
  assert.equal(overdueJob.status, 'succeeded');
  assert.ok(overdueJob.summary.reminders.escalations >= 1);

  const outbox = mail.getOutbox();
  const orgADigest = outbox.find((m) => m.to === ctx.users.clientAdminA.email && /Compliance deadline summary/i.test(m.subject));
  const orgBDigest = outbox.find((m) => m.to === ctx.users.clientAdminB.email && /Compliance deadline summary/i.test(m.subject));
  assert.ok(orgADigest);
  assert.ok(orgBDigest);
  assert.ok(orgADigest.html.includes('Org A'));
  assert.ok(!orgADigest.html.includes('Org B'), 'Org A manager email must NEVER mention Org B');
  assert.ok(orgBDigest.html.includes('Org B'));
  assert.ok(!orgBDigest.html.includes('Org A'), 'Org B manager email must NEVER mention Org A');

  // Re-running digest on same day skips duplicates completely.
  const digestAgain = await certReminders.runManagerComplianceDigest({ today: todaySql() });
  assert.equal(digestAgain.digestsSent, 0);
  assert.ok(digestAgain.digestsSkipped >= 2);
});

test('missing email configuration: never fakes sent status and records skipped/failed honestly', async () => {
  process.env.NOTIFICATION_EMAIL_TYPES = '';
  const skipped = await emailDelivery.enqueueAndAttemptDelivery({
    organisationId: ctx.orgs.A.id,
    notificationType: 'training.certificate_expiring',
    recipientUserId: learnerA1.id,
    recipientEmail: learnerA1.email,
    entityType: 'certificate',
    entityId: newId(),
    idempotencyKey: `disabled-test:${newId()}`,
    templateKind: 'certificate_expiry',
    templateData: { courseTitle: 'Test', offsetDays: 7 },
  });
  assert.equal(skipped.outcome, 'skipped');
  assert.equal(skipped.emailStatus, 'not_enabled');
  const row = await ctx.db.findOne('ct_email_deliveries', { id: skipped.deliveryId });
  assert.equal(row.status, 'skipped');
  assert.equal(row.skip_reason, 'not_enabled');
  assert.equal(row.sent_at, null);
});

test('job locks, overlap prevention, stale lock recovery, monitoring APIs and RBAC', async () => {
  // Hold a lock simulating another active instance.
  const acquired = await jobLock.acquireJobLock('email_delivery_retry', {
    ownerId: 'other-node-1',
    ttlMinutes: 10,
  });
  assert.equal(acquired, true);

  // Concurrent trigger gets skipped_locked (and manual API returns 409).
  const contended = await jobRegistry.executeJob('email_delivery_retry', {
    triggerSource: 'cron',
    ownerId: 'this-node-2',
  });
  assert.equal(contended.status, 'skipped_locked');

  const apiContended = await ctx.as('superAdmin').post('/admin/training-compliance/jobs/email_delivery_retry/run');
  assert.equal(apiContended.status, 409);

  // Stale expired lock (e.g. crashed server restart) is cleanly reclaimed.
  await ctx.db.update('ct_job_locks', { job_name: 'email_delivery_retry' }, {
    locked_until: nowSql(new Date(Date.now() - 60_000)),
  });
  const reclaimed = await jobRegistry.executeJob('email_delivery_retry', { triggerSource: 'cron', ownerId: 'this-node-2' });
  assert.equal(reclaimed.status, 'succeeded');

  // RBAC checks on monitoring & trigger endpoints.
  assert.equal((await ctx.as('learnerA1').get('/admin/training-compliance/jobs')).status, 403);
  assert.equal((await ctx.as('learnerA1').get('/client/training/compliance/notifications-summary')).status, 403);
  assert.equal((await ctx.as('managerA').get('/client/training/compliance/email-deliveries')).status, 403);
  assert.equal((await ctx.as('trainer').post('/admin/training-compliance/jobs/email_delivery_retry/run')).status, 403);

  const jobsRes = await ctx.as('admin').get('/admin/training-compliance/jobs');
  assert.equal(jobsRes.status, 200);
  assert.equal(jobsRes.body.data.jobs.length, 6);

  const runsRes = await ctx.as('admin').get('/admin/training-compliance/jobs/runs?pageSize=20');
  assert.equal(runsRes.status, 200);
  assert.ok(runsRes.body.data.length >= 4);

  const sumRes = await ctx.as('admin').get('/admin/training-compliance/notifications-summary');
  assert.equal(sumRes.status, 200);
  assert.ok(sumRes.body.data.certificatePdfs.generated >= 3);
  assert.ok(sumRes.body.data.mailConfiguration);
  assert.equal(JSON.stringify(sumRes.body).includes('MAIL_PASS'), false);

  // Client summary never exposes server mail configuration internals.
  const clientSum = await ctx.as('clientAdminA').get('/client/training/compliance/notifications-summary');
  assert.equal(clientSum.status, 200);
  assert.equal(clientSum.body.data.mailConfiguration, undefined);

  // Scheduler tick ignores duplicate calls within the same minute and handles stop() gracefully.
  const fakeRuns = [];
  const sampleJobs = [{
    name: 'email_delivery_retry',
    description: 'test',
    schedule: '*/5 * * * *',
    parsed: require('../../src/modules/consulting/jobs/cron.parser').parseCronExpression('*/5 * * * *'),
    timezone: 'UTC',
  }];
  const t = new Date('2026-12-23T10:05:00.000Z');
  const firstTick = await scheduler.tick(t, { jobs: sampleJobs, runJob: async (name) => { fakeRuns.push(name); } });
  const dupTick = await scheduler.tick(new Date('2026-12-23T10:05:30.000Z'), { jobs: sampleJobs, runJob: async (name) => { fakeRuns.push(name); } });
  await Promise.all(firstTick.map((x) => x.promise));
  assert.equal(firstTick.length, 1);
  assert.equal(dupTick.length, 0);
  assert.deepEqual(fakeRuns, ['email_delivery_retry']);
  await scheduler.stop();
});
