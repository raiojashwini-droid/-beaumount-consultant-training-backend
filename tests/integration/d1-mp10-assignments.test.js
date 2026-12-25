'use strict';

// D1-MP10: mandatory training assignments (individual, bulk, all eligible members), progress derived from
// persisted evidence (lessons, assessments, sessions, certificates), the MP10 certificate expiry vocabulary,
// deadline reminders with overdue escalation, the compliance engine and dashboards, compliance reports,
// RBAC, tenant isolation and audit.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { startQuiz } = require('../helpers/learnerAccess');
const { newId, nowSql, todaySql } = require('../../src/core/utils');
const lifecycle = require('../../src/modules/consulting/certificates/certificate.lifecycle');
const certReminders = require('../../src/modules/consulting/certificates/certificate.reminders');
const reminders = require('../../src/modules/consulting/training-assignments/assignment.reminders');
const progress = require('../../src/modules/consulting/training-assignments/assignment.progress');
const mail = require('../../src/core/mail');
const emailDelivery = require('../../src/modules/consulting/notifications/email-delivery.service');

let ctx;
let sql;
const ORIGINAL_ENV = { ...process.env };
const C = {}; // courses
const L = {}; // lesson ids
const Q = {}; // course assessments: { quizId, question }
const A = {}; // assignment ids
const TODAY = () => todaySql();
const IN = (days) => todaySql(days);
const STAFF = new Set(['superAdmin', 'admin', 'consultantA', 'trainer']);
const CFG = { enabled: true, offsets: [14, 7, 1, 0], overdueEscalationDays: [1, 7, 14], batchSize: 200, reconcileBatchSize: 500 };

function restoreMail() {
  if (mail.__original) mail.sendNotificationEmail = mail.__original;
}

function binaryParser(res, callback) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}

async function addLearner(key, orgId) {
  const t = nowSql();
  const row = {
    id: newId(),
    email: `${key.toLowerCase()}-mp10@test.example`,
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

/** One published module holding one published lesson per title; returns the lesson ids in order. */
async function addLessons(courseId, titles) {
  const mod = await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, { title: 'Module 1', isPublished: true });
  assert.equal(mod.status, 201, JSON.stringify(mod.body));
  const ids = [];
  for (const [i, title] of titles.entries()) {
    const les = await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${mod.body.data.id}/lessons`, {
      title, contentType: 'pdf', externalUrl: `https://example.com/lesson-${i}`, isPublished: true, sortOrder: i,
    });
    assert.equal(les.status, 201, JSON.stringify(les.body));
    ids.push(les.body.data.id);
  }
  return ids;
}

/** Course-level assessment (no lesson) with one correct single-choice question worth 1 mark. */
async function createAssessment(courseId) {
  const quizRes = await ctx.as('admin').post(`/admin/courses/${courseId}/quizzes`, {
    title: 'Course assessment', passingPercentage: 50, lessonId: null, status: 'draft',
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
  const act = await ctx.as('admin').patch(`/admin/quizzes/${quizId}`, { status: 'active' });
  assert.equal(act.status, 200, JSON.stringify(act.body));
  return { quizId, question: qRes.body.data };
}

async function takeAssessment(learnerKey, { quizId, question }, { pass = true } = {}) {
  const start = await startQuiz(ctx, learnerKey, quizId);
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const correct = question.options.find((o) => o.isCorrect).id;
  const wrong = question.options.find((o) => !o.isCorrect).id;
  const submit = await ctx.as(learnerKey).post(`/client/training/quiz-attempts/${start.body.data.id}/submit`, {
    answers: [{ questionId: question.id, selectedOptionIds: [pass ? correct : wrong] }],
  });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  assert.equal(submit.body.data.passed, pass);
  return submit.body.data;
}

/** Create assignments as `actorKey`: staff for organisation `orgKey`, clients for their own organisation. */
function assign(actorKey, body, orgKey = 'A') {
  if (STAFF.has(actorKey)) {
    return ctx.as(actorKey).post(`/admin/organisations/${ctx.orgs[orgKey].id}/training-assignments`, body);
  }
  return ctx.as(actorKey).post('/client/training/assignments', body);
}

async function assignOne(actorKey, body, orgKey = 'A') {
  const res = await assign(actorKey, body, orgKey);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.created.length, 1, JSON.stringify(res.body));
  return res.body.data.created[0];
}

async function detail(id, actorKey = 'admin') {
  const res = await ctx.as(actorKey).get(`/admin/training-assignments/${id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
}

async function lessonProgress(learnerKey, courseId, lessonId, status = 'completed') {
  const res = await ctx.as(learnerKey).post(`/client/training/courses/${courseId}/lessons/${lessonId}/progress`, { status });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.data;
}

const setDue = (id, date) => ctx.db.update('ct_training_assignments', { id }, { due_date: date }, null);

async function count(query) {
  const row = await ctx.db.first(query);
  return Number(row.n);
}

function currentCert(userKey, courseId) {
  return ctx.db.first(sql`SELECT * FROM ct_certificates WHERE user_id = ${ctx.users[userKey].id} AND course_id = ${courseId}
    AND revoked_at IS NULL AND superseded_by_certificate_id IS NULL ORDER BY issued_at DESC LIMIT 1`);
}

function reminderRows(assignmentId) {
  return ctx.db.query(sql`SELECT * FROM ct_training_assignment_reminders WHERE assignment_id = ${assignmentId}
    ORDER BY created_at ASC, id ASC`);
}

async function getData(actorKey, path) {
  const res = await ctx.as(actorKey).get(path);
  assert.equal(res.status, 200, `${path} -> ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

before(async () => {
  ctx = await setup();
  sql = ctx.db.sql;
  process.env.NOTIFICATION_EMAIL_TYPES = '';
  for (const key of ['learnerA1', 'learnerA2', 'learnerA3', 'learnerA4']) await addLearner(key, ctx.orgs.A.id);
  await addLearner('learnerB1', ctx.orgs.B.id);

  C.elearn = await createCourse({ title: 'Fire Safety MP10', certificateValidityMonths: 12, isMandatory: true, courseType: 'mandatory' });
  [L.e1, L.e2] = await addLessons(C.elearn.id, ['Fire basics', 'Evacuation']);
  Q.elearn = await createAssessment(C.elearn.id);
  C.session = await createCourse({ title: 'First Aid Classroom MP10', certificateValidityMonths: 24 });
  C.cert = await createCourse({ title: 'Data Protection MP10', certificateValidityMonths: 12 });
  Q.cert = await createAssessment(C.cert.id);
  C.noExpiry = await createCourse({ title: 'Code of Conduct MP10' });
  Q.noExpiry = await createAssessment(C.noExpiry.id);
  C.draft = await createCourse({ title: 'Draft Course MP10', status: 'draft' });
  C.comp = await createCourse({ title: 'Compliance Basics MP10', certificateValidityMonths: 12 });
  [L.comp] = await addLessons(C.comp.id, ['Compliance lesson']);
  C.ops = await createCourse({ title: 'Manual Handling MP10' });
  [L.ops] = await addLessons(C.ops.id, ['Lifting safely']);
  C.rem = await createCourse({ title: 'Reminder Course MP10' });
  [L.rem] = await addLessons(C.rem.id, ['Reminder lesson']);
  C.optional = await createCourse({ title: 'Leadership MP10' });
  [L.opt] = await addLessons(C.optional.id, ['Leading teams']);
});

after(async () => {
  process.env = { ...ORIGINAL_ENV };
  restoreMail();
  await closeDb();
});

// ---- Configuration --------------------------------------------------------------------------------

test('config: reminder offsets and overdue escalation come from the environment with safe fallbacks', () => {
  const d = reminders.readAssignmentReminderConfig({});
  assert.equal(d.enabled, true);
  assert.deepEqual(d.offsets, [14, 7, 1, 0]);
  assert.deepEqual(d.overdueEscalationDays, [1, 7, 14]);
  const custom = reminders.readAssignmentReminderConfig({
    TRAINING_ASSIGNMENT_REMINDERS_ENABLED: 'false',
    TRAINING_ASSIGNMENT_REMINDER_OFFSETS_DAYS: '0, 7,abc,-3,90,30,60,7',
    TRAINING_ASSIGNMENT_OVERDUE_ESCALATION_DAYS: '0',
    TRAINING_ASSIGNMENT_REMINDER_BATCH_SIZE: '25',
  });
  assert.equal(custom.enabled, false);
  assert.deepEqual(custom.offsets, [90, 60, 30, 7, 0]);
  assert.deepEqual(custom.overdueEscalationDays, [], '"0" disables the escalation');
  assert.equal(custom.batchSize, 25);
  assert.equal(reminders.learnerTypeForOffset(7), 'training.assignment_due_soon');
  assert.equal(reminders.learnerTypeForOffset(0), 'training.assignment_due');
  assert.equal(reminders.learnerTypeForOffset(-1), 'training.assignment_overdue');
});

// ---- Create -----------------------------------------------------------------------------------------

test('compliance: with no applicable mandatory assignments the percentage is null (no division by zero)', async () => {
  const ov = await getData('admin', `/admin/training-compliance/overview?courseId=${C.comp.id}`);
  assert.equal(ov.mandatory.applicable, 0);
  assert.equal(ov.mandatory.compliancePercentage, null);
  assert.equal(ov.mandatory.currentCompliancePercentage, null);
  assert.deepEqual(ov.learners, { withMandatoryTraining: 0, fullyCompliant: 0, outstanding: 0 });
});

test('create: an admin assigns a mandatory course to one learner with dates, priority and instructions', async () => {
  const due = IN(30);
  const res = await assign('admin', {
    courseId: C.elearn.id,
    userIds: [ctx.users.learnerA1.id],
    dueDate: due,
    priority: 'high',
    instructions: 'Complete before the audit.',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { created, skipped, summary } = res.body.data;
  assert.deepEqual(skipped, []);
  assert.deepEqual(summary, { requested: 1, created: 1, skipped: 0, alreadyCompleted: 0 });
  const a = created[0];
  A.e1 = a.id;
  assert.equal(a.status, 'not_started');
  assert.equal(a.assignmentType, 'mandatory');
  assert.equal(a.priority, 'high');
  assert.equal(a.assignmentDate, TODAY());
  assert.equal(a.dueDate, due);
  assert.equal(a.daysUntilDue, 30);
  assert.equal(a.isOverdue, false);
  assert.equal(a.progressPercent, 0);
  assert.equal(a.course.id, C.elearn.id);
  assert.equal(a.learner.id, ctx.users.learnerA1.id);
  assert.equal(a.assignedBy.id, ctx.users.admin.id);
  assert.equal(a.instructions, 'Complete before the audit.');

  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_notifications WHERE user_id = ${ctx.users.learnerA1.id}
    AND type = 'training.assignment_created' AND source_id = ${a.id}`), 1, 'learner notified in-app');
  const hist = await ctx.as('admin').get(`/admin/training-assignments/${a.id}/history`);
  assert.equal(hist.status, 200);
  assert.deepEqual(hist.body.data.map((e) => e.eventType), ['created']);
  assert.equal(hist.body.data[0].actor.id, ctx.users.admin.id);
  const auditRow = await ctx.db.first(sql`SELECT metadata FROM ct_audit_log
    WHERE action = 'training.assignment_created' AND entity_id = ${a.id}`);
  assert.ok(auditRow, 'creation is audited');
  assert.ok(!String(auditRow.metadata).includes('Complete before the audit'), 'instructions are not copied into the audit log');
});

test('create: an open assignment is never duplicated, also under concurrent requests', async () => {
  const again = await assign('clientAdminA', { courseId: C.elearn.id, userIds: [ctx.users.learnerA1.id] });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.equal(again.body.data.created.length, 0);
  assert.deepEqual(again.body.data.skipped, [{ userId: ctx.users.learnerA1.id, reason: 'already_assigned' }]);

  const results = await Promise.all([1, 2, 3].map(() => assign('admin', { courseId: C.elearn.id, userIds: [ctx.users.learnerA4.id] })));
  results.forEach((r) => assert.equal(r.status, 201, JSON.stringify(r.body)));
  const createdAll = results.flatMap((r) => r.body.data.created);
  assert.equal(createdAll.length, 1, 'exactly one of the concurrent requests creates the assignment');
  A.e4 = createdAll[0].id;
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_training_assignments WHERE user_id = ${ctx.users.learnerA4.id}
    AND course_id = ${C.elearn.id} AND status IN ('not_started', 'in_progress')`), 1);
});

test('create: bulk assignment by user ids skips anyone who is not an eligible member of the organisation', async () => {
  const unknown = newId();
  const res = await assign('clientAdminA', {
    courseId: C.optional.id,
    userIds: [ctx.users.learnerA2.id, ctx.users.learnerA3.id, ctx.users.learnerB1.id, unknown, ctx.users.admin.id],
    assignmentType: 'optional',
    priority: 'low',
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const { created, skipped, summary } = res.body.data;
  assert.deepEqual(created.map((a) => a.learner.id).sort(), [ctx.users.learnerA2.id, ctx.users.learnerA3.id].sort());
  assert.ok(created.every((a) => a.assignmentType === 'optional' && a.priority === 'low' && a.organisationId === ctx.orgs.A.id));
  assert.deepEqual(skipped.map((s) => s.reason), ['not_eligible', 'not_eligible', 'not_eligible']);
  assert.deepEqual(skipped.map((s) => s.userId).sort(), [ctx.users.learnerB1.id, unknown, ctx.users.admin.id].sort());
  assert.deepEqual(summary, { requested: 5, created: 2, skipped: 3, alreadyCompleted: 0 });
  const hist = await ctx.as('clientAdminA').get(`/client/training/assignments/${created[0].id}/history`);
  assert.equal(hist.status, 200);
  assert.equal(hist.body.data[0].details.bulk, true);
});

test('create: all eligible members of an organisation, optionally limited to some roles', async () => {
  const res = await assign('trainingCoordA', {
    courseId: C.comp.id, allEligibleMembers: true, memberRoles: ['client_learner'], dueDate: IN(20),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const learners = ['learnerA1', 'learnerA2', 'learnerA3', 'learnerA4'];
  assert.deepEqual(res.body.data.created.map((a) => a.learner.id).sort(), learners.map((k) => ctx.users[k].id).sort());
  assert.equal(res.body.data.summary.requested, 4);
  A.comp = {};
  for (const a of res.body.data.created) A.comp[learners.find((k) => ctx.users[k].id === a.learner.id)] = a.id;

  // Without memberRoles every member who can complete training is included, client admins too.
  const orgB = await assign('admin', { courseId: C.noExpiry.id, allEligibleMembers: true }, 'B');
  assert.equal(orgB.status, 201, JSON.stringify(orgB.body));
  assert.deepEqual(orgB.body.data.created.map((a) => a.learner.id).sort(),
    [ctx.users.clientAdminB.id, ctx.users.learnerB1.id].sort());
  A.orgB = orgB.body.data.created[0].id;
});

test('create: invalid requests are refused and nothing is created', async () => {
  const learner = ctx.users.learnerA2.id;
  const expectStatus = async (body, status) => {
    const res = await assign('admin', body);
    assert.equal(res.status, status, `${JSON.stringify(body)} -> ${res.status} ${JSON.stringify(res.body)}`);
  };
  await expectStatus({ courseId: C.ops.id, userIds: [learner], allEligibleMembers: true }, 422);
  await expectStatus({ courseId: C.ops.id }, 422);
  await expectStatus({ courseId: C.ops.id, userIds: [learner], memberRoles: ['client_learner'] }, 422);
  await expectStatus({ courseId: C.ops.id, userIds: [learner], dueDate: IN(-1) }, 422);
  await expectStatus({ courseId: C.ops.id, userIds: [learner], assignmentDate: IN(10), dueDate: IN(5) }, 422);
  await expectStatus({ courseId: C.ops.id, userIds: [learner], assignmentDate: IN(400) }, 422);
  await expectStatus({ courseId: C.ops.id, userIds: [learner], priority: 'critical' }, 422);
  await expectStatus({ courseId: C.draft.id, userIds: [learner] }, 409);
  await expectStatus({ courseId: newId(), userIds: [learner] }, 422);
  const unknownOrg = await ctx.as('admin').post(`/admin/organisations/${newId()}/training-assignments`, {
    courseId: C.ops.id, userIds: [learner],
  });
  assert.equal(unknownOrg.status, 404);
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_training_assignments WHERE course_id = ${C.ops.id}`), 0);
});

// ---- RBAC and tenant isolation ------------------------------------------------------------------------

test('rbac: only holders of the assign permission can create, update or cancel assignments', async () => {
  const body = { courseId: C.ops.id, userIds: [ctx.users.learnerA2.id] };
  assert.equal((await assign('consultantA', body)).status, 403, 'consultant has read access only');
  assert.equal((await assign('trainer', body)).status, 404, 'trainer is not assigned to the organisation');
  assert.equal((await assign('managerA', body)).status, 403, 'project-restricted client manager');
  assert.equal((await assign('learnerA1', body)).status, 403, 'learner');
  assert.equal((await ctx.as('consultantA').get('/admin/training-assignments')).status, 200, 'consultant can read');
  assert.equal((await ctx.as('consultantA').patch(`/admin/training-assignments/${A.e1}`, { priority: 'low' })).status, 403);
  assert.equal((await ctx.as('consultantA').post(`/admin/training-assignments/${A.e1}/cancel`, { reason: 'Not needed' })).status, 403);
  assert.equal((await ctx.as('learnerA1').patch(`/client/training/assignments/${A.e1}`, { priority: 'low' })).status, 403);
  assert.equal((await ctx.as('learnerA1').get('/client/training/assignments')).status, 403);
  assert.equal((await ctx.as('learnerA1').get('/client/training/compliance/overview')).status, 403);
  assert.equal((await ctx.as('managerA').get('/client/training/compliance/overview')).status, 403);
  assert.equal((await ctx.as('managerA').get('/client/training/assignments')).status, 403);
  assert.equal((await ctx.request().get('/api/consulting/client/training/my-assignments')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/admin/training-compliance/overview')).status, 401);
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_training_assignments WHERE course_id = ${C.ops.id}`), 0);
});

test('tenant isolation: organisations never see each other and learners see only their own assignments', async () => {
  const listB = await ctx.as('clientAdminB').get('/client/training/assignments?pageSize=100');
  assert.equal(listB.status, 200);
  assert.ok(listB.body.data.length >= 2);
  assert.ok(listB.body.data.every((a) => a.organisationId === ctx.orgs.B.id));
  for (const [method, path, body] of [
    ['get', `/client/training/assignments/${A.e1}`],
    ['get', `/client/training/assignments/${A.e1}/history`],
    ['patch', `/client/training/assignments/${A.e1}`, { priority: 'low' }],
    ['post', `/client/training/assignments/${A.e1}/cancel`, { reason: 'Cross-tenant attempt' }],
  ]) {
    const res = await ctx.as('clientAdminB')[method](path, body);
    assert.equal(res.status, 404, `${method} ${path}`);
  }
  const crossAssign = await assign('clientAdminB', { courseId: C.elearn.id, userIds: [ctx.users.learnerA1.id] });
  assert.equal(crossAssign.status, 201);
  assert.equal(crossAssign.body.data.created.length, 0);
  assert.deepEqual(crossAssign.body.data.skipped, [{ userId: ctx.users.learnerA1.id, reason: 'not_eligible' }]);

  const consultant = await ctx.as('consultantA').get('/admin/training-assignments?pageSize=100');
  assert.ok(consultant.body.data.length >= 1);
  assert.ok(consultant.body.data.every((a) => a.organisationId === ctx.orgs.A.id));
  assert.equal((await ctx.as('consultantA').get(`/admin/training-assignments?organisationId=${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/training-assignments/${A.orgB}`)).status, 404);
  const trainerList = await ctx.as('trainer').get('/admin/training-assignments');
  assert.equal(trainerList.status, 200);
  assert.deepEqual(trainerList.body.data, [], 'an unassigned trainer sees nothing');

  assert.equal((await ctx.as('learnerA2').get(`/client/training/my-assignments/${A.e1}`)).status, 404);
  const mine = await ctx.as('learnerA1').get('/client/training/my-assignments?pageSize=100');
  assert.equal(mine.status, 200);
  assert.ok(mine.body.data.length >= 2);
  for (const a of mine.body.data) {
    assert.equal(a.learner.id, ctx.users.learnerA1.id);
    assert.equal(a.learner.email, undefined, 'the learner view carries no email');
    assert.equal('cancelReason' in a, false);
  }
  const own = await ctx.as('learnerA1').get(`/client/training/my-assignments/${A.e1}`);
  assert.equal(own.status, 200);
  assert.equal(own.body.data.reminders, undefined, 'the reminder log is a manager view');
});

// ---- Progress -----------------------------------------------------------------------------------------

test('progress: opening a course changes nothing; every lesson and the assessment are required', async () => {
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${C.elearn.id}`)).status, 200);
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${C.elearn.id}/lessons/${L.e1}`)).status, 200);
  let a = await detail(A.e1);
  assert.equal(a.status, 'not_started', 'viewing is not progress');
  assert.equal(a.progressPercent, 0);
  assert.equal(a.progress.requiredItems, 3);
  assert.equal(a.progress.lessons.required, 2);
  assert.equal(a.progress.assessments.required, 1);

  let p = await lessonProgress('learnerA1', C.elearn.id, L.e1, 'in_progress');
  assert.equal(p.assignmentId, A.e1);
  assert.equal(p.progressPercent, 0);
  assert.equal(p.started, true);
  a = await detail(A.e1);
  assert.equal(a.status, 'in_progress');
  assert.ok(a.startedAt);

  p = await lessonProgress('learnerA1', C.elearn.id, L.e1);
  assert.equal(p.progressPercent, 33);
  assert.equal(p.lessons.completed, 1);
  p = await lessonProgress('learnerA1', C.elearn.id, L.e1, 'in_progress');
  assert.equal(p.lessons.completed, 1, 'a completed lesson is never downgraded');
  p = await lessonProgress('learnerA1', C.elearn.id, L.e2);
  assert.equal(p.progressPercent, 66);

  await takeAssessment('learnerA1', Q.elearn, { pass: false });
  a = await detail(A.e1);
  assert.equal(a.status, 'in_progress', 'a failed assessment does not complete the course');
  assert.equal(a.progressPercent, 66);

  await takeAssessment('learnerA1', Q.elearn, { pass: true });
  a = await detail(A.e1);
  const cert = await currentCert('learnerA1', C.elearn.id);
  assert.equal(a.status, 'completed');
  assert.equal(a.completionSource, 'elearning');
  assert.equal(a.progressPercent, 100);
  assert.equal(a.completionCertificateId, cert.id);
  assert.equal(a.validUntil, lifecycle.addMonthsUtc(TODAY(), 12));
  assert.ok(a.completedAt);
  assert.deepEqual(a.history.map((e) => e.eventType), ['created', 'started', 'completed']);
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_audit_log
    WHERE action = 'training.assignment_completed' AND entity_id = ${A.e1}`), 1);
  assert.ok(await count(sql`SELECT COUNT(*) AS n FROM ct_audit_log
    WHERE action = 'training.lesson_completed' AND entity_id = ${L.e1}`) >= 1);

  const own = await ctx.as('learnerA1').get(`/client/training/courses/${C.elearn.id}/progress`);
  assert.equal(own.status, 200);
  assert.equal(own.body.data.complete, true);
  assert.equal(own.body.data.assignmentId, null, 'no open assignment left');
});

test('progress: an assessment certificate alone does not complete an e-learning assignment; the lessons do', async () => {
  await takeAssessment('learnerA4', Q.elearn, { pass: true });
  let a = await detail(A.e4);
  assert.equal(a.status, 'in_progress');
  assert.equal(a.progressPercent, 33);
  await lessonProgress('learnerA4', C.elearn.id, L.e1);
  await lessonProgress('learnerA4', C.elearn.id, L.e2);
  a = await detail(A.e4);
  const cert = await currentCert('learnerA4', C.elearn.id);
  assert.equal(a.status, 'completed');
  assert.equal(a.completionSource, 'elearning');
  assert.equal(a.completionCertificateId, cert.id, 'the certificate earned during the assignment is linked');
  assert.equal(a.validUntil, cert.expiry_date);
});

test('credit: a learner who already holds a valid certificate is completed on assignment', async () => {
  await takeAssessment('learnerA3', Q.cert, { pass: true });
  const res = await assign('admin', { courseId: C.cert.id, userIds: [ctx.users.learnerA3.id], dueDate: IN(30) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const a = res.body.data.created[0];
  const cert = await currentCert('learnerA3', C.cert.id);
  assert.equal(a.status, 'completed');
  assert.equal(a.completionSource, 'existing_certificate');
  assert.equal(a.completionCertificateId, cert.id);
  assert.equal(a.validUntil, lifecycle.addMonthsUtc(TODAY(), 12));
  assert.equal(res.body.data.summary.alreadyCompleted, 1);
  A.cert3a = a.id;
});

test('renewal: an expiring certificate is not credited; renewing it completes the new assignment', async () => {
  const old = await currentCert('learnerA3', C.cert.id);
  await ctx.db.update('ct_certificates', { id: old.id }, { expiry_date: IN(10) }, null);
  const a = await assignOne('admin', { courseId: C.cert.id, userIds: [ctx.users.learnerA3.id], dueDate: IN(9) });
  A.cert3b = a.id;
  assert.equal(a.status, 'not_started', 'the pass behind the old certificate is not fresh evidence');
  assert.equal(a.progressPercent, 0);

  const path = `/client/training/compliance/certificate-expiry?userId=${ctx.users.learnerA3.id}&courseId=${C.cert.id}`;
  const pending = await ctx.as('clientAdminA').get(path);
  assert.equal(pending.status, 200, JSON.stringify(pending.body));
  const window = pending.body.meta.expiringSoonDays;
  const due = pending.body.data.find((c) => c.id === old.id);
  assert.equal(due.expiryStatus, 'renewal_pending');
  assert.equal(due.renewalAssignmentId, A.cert3b);
  assert.equal(due.daysUntilExpiry, 10);
  assert.equal(due.renewalDueOn, IN(10));
  assert.equal(due.renewalOpensOn, lifecycle.addDaysUtc(IN(10), -window));
  assert.equal(due.renewalRequirement, 'pass_course_assessment');

  await takeAssessment('learnerA3', Q.cert, { pass: true });
  const done = await detail(A.cert3b);
  const renewed = await currentCert('learnerA3', C.cert.id);
  assert.notEqual(renewed.id, old.id);
  assert.equal(done.status, 'completed');
  assert.equal(done.completionSource, 'elearning');
  assert.equal(done.completionCertificateId, renewed.id);
  assert.equal(done.validUntil, renewed.expiry_date);

  const afterList = await ctx.as('clientAdminA').get(path);
  const byId = Object.fromEntries(afterList.body.data.map((c) => [c.id, c]));
  assert.equal(byId[old.id].expiryStatus, 'renewed');
  assert.equal(byId[old.id].renewedByCertificateId, renewed.id);
  assert.equal(byId[renewed.id].expiryStatus, 'valid');
  assert.equal(byId[renewed.id].validityMonths, 12);
  const currentOnly = await ctx.as('clientAdminA').get(`${path}&currentOnly=true`);
  assert.deepEqual(currentOnly.body.data.map((c) => c.id), [renewed.id]);
});

test('progress: a classroom course is completed by recorded attendance', async () => {
  const a = await assignOne('admin', { courseId: C.session.id, userIds: [ctx.users.learnerA2.id], dueDate: IN(40) });
  A.sess2 = a.id;
  assert.equal(a.status, 'not_started');
  // The session trainer must be assigned to the organisation (same rule as the existing training tests).
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });
  const sess = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId: C.session.id, trainerId: ctx.users.trainer.id, startsAt: `${IN(10)}T09:00:00Z`, capacity: 5,
  });
  assert.equal(sess.status, 201, JSON.stringify(sess.body));
  const booking = await ctx.as('trainingCoordA').post(`/client/training/sessions/${sess.body.data.id}/bookings`, {
    userId: ctx.users.learnerA2.id,
  });
  assert.equal(booking.status, 201, JSON.stringify(booking.body));
  let d = await detail(A.sess2);
  assert.equal(d.status, 'in_progress', 'a booked session counts as started');
  assert.equal(d.progressPercent, 0);
  assert.equal(d.progress.completionMethod, 'session');

  const att = await ctx.as('trainer').put(`/admin/training-bookings/${booking.body.data.id}/attendance`, { attended: true });
  assert.ok(att.status < 300, JSON.stringify(att.body));
  d = await detail(A.sess2);
  assert.equal(d.status, 'completed');
  assert.equal(d.completionSource, 'session');
  assert.equal(d.validUntil, lifecycle.addMonthsUtc(TODAY(), 24));

  const issued = await ctx.as('trainer').post(`/admin/training-bookings/${booking.body.data.id}/certificate`, {});
  assert.equal(issued.status, 201, JSON.stringify(issued.body));
  d = await detail(A.sess2);
  assert.equal(d.completionSource, 'session', 'a completed assignment is final');
});

// ---- Status, update, cancel ---------------------------------------------------------------------------

test('status: overdue is derived from the due date and is filterable for managers and learners', async () => {
  const a = await assignOne('clientAdminA', { courseId: C.ops.id, userIds: [ctx.users.learnerA2.id], dueDate: IN(5) });
  A.ops2 = a.id;
  await setDue(A.ops2, IN(-1));
  const overdue = await ctx.as('clientAdminA').get(`/client/training/assignments?status=overdue&courseId=${C.ops.id}`);
  assert.equal(overdue.status, 200);
  assert.deepEqual(overdue.body.data.map((x) => x.id), [A.ops2]);
  const row = overdue.body.data[0];
  assert.equal(row.status, 'overdue');
  assert.equal(row.progressStatus, 'not_started');
  assert.equal(row.isOverdue, true);
  assert.equal(row.daysUntilDue, -1);
  assert.equal(overdue.body.meta.total, 1);
  assert.equal(overdue.body.meta.asOf, TODAY());
  const notStarted = await ctx.as('clientAdminA').get(`/client/training/assignments?status=not_started&courseId=${C.ops.id}`);
  assert.equal(notStarted.body.data.length, 0);
  const open = await ctx.as('clientAdminA').get(`/client/training/assignments?status=open&courseId=${C.ops.id}`);
  assert.equal(open.body.data.length, 1);
  const mine = await ctx.as('learnerA2').get('/client/training/my-assignments?status=overdue');
  assert.ok(mine.body.data.some((x) => x.id === A.ops2));
  for (const sort of ['due_date', 'assigned_at', 'learner', 'course', 'priority']) {
    assert.equal((await ctx.as('admin').get(`/admin/training-assignments?sort=${sort}&order=desc&pageSize=5`)).status, 200, sort);
  }
  assert.equal((await ctx.as('admin').get('/admin/training-assignments?dueFrom=2027-02-01&dueTo=2027-01-01')).status, 422);
});

test('update: a manager changes the deadline; history, learner notification and stale reminders follow', async () => {
  const t = nowSql();
  const staleId = newId();
  await ctx.db.insert('ct_training_assignment_reminders', {
    id: staleId, organisation_id: ctx.orgs.A.id, assignment_id: A.ops2, recipient_user_id: ctx.users.learnerA2.id,
    recipient_role: 'learner', offset_days: 7, due_date: IN(-1), run_date: IN(-8),
    notification_type: 'training.assignment_due_soon', status: 'failed', in_app_created: false, email_status: null,
    attempts: 1, last_error: 'TEST', locked_until: null, processed_at: null, created_at: t, updated_at: t,
  }, null);
  const newDue = IN(21);
  const res = await ctx.as('clientAdminA').patch(`/client/training/assignments/${A.ops2}`, {
    dueDate: newDue, priority: 'urgent', instructions: 'Read the updated guidance first.',
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const d = res.body.data;
  assert.equal(d.dueDate, newDue);
  assert.equal(d.status, 'not_started');
  assert.equal(d.priority, 'urgent');
  const ev = d.history.find((e) => e.eventType === 'updated');
  assert.ok(ev);
  assert.deepEqual(ev.details.changes.dueDate, { from: IN(-1), to: newDue });
  assert.deepEqual(ev.details.changes.priority, { from: 'normal', to: 'urgent' });
  assert.deepEqual(ev.details.changes.instructions, { changed: true });
  assert.equal(ev.actor.id, ctx.users.clientAdminA.id);
  assert.equal((await ctx.db.findOne('ct_training_assignment_reminders', { id: staleId })).status, 'cancelled',
    'a pending reminder for the old due date is cancelled');
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_notifications WHERE user_id = ${ctx.users.learnerA2.id}
    AND type = 'training.assignment_updated' AND source_id = ${A.ops2}`), 1);

  const path = `/client/training/assignments/${A.ops2}`;
  assert.equal((await ctx.as('clientAdminA').patch(path, {})).status, 422);
  assert.equal((await ctx.as('clientAdminA').patch(path, { dueDate: IN(-3) })).status, 422);
  const same = await ctx.as('clientAdminA').patch(path, { priority: 'urgent' });
  assert.equal(same.status, 200);
  assert.equal(same.body.data.history.filter((e) => e.eventType === 'updated').length, 1, 'no change, no new event');
  assert.equal((await ctx.as('admin').patch(`/admin/training-assignments/${A.e1}`, { priority: 'low' })).status, 409,
    'a completed assignment is final');
});

test('cancel: history is kept, repeated and completed cancels are refused, and the learner can be re-assigned', async () => {
  const path = `/client/training/assignments/${A.ops2}`;
  assert.equal((await ctx.as('clientAdminA').post(`${path}/cancel`, { reason: 'x' })).status, 422);
  const res = await ctx.as('clientAdminA').post(`${path}/cancel`, { reason: 'Learner moved to another team' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.status, 'cancelled');
  assert.equal(res.body.data.cancelReason, 'Learner moved to another team');
  assert.equal(res.body.data.cancelledBy.id, ctx.users.clientAdminA.id);
  assert.ok(res.body.data.cancelledAt);
  assert.deepEqual(res.body.data.history.map((e) => e.eventType), ['created', 'updated', 'cancelled']);
  assert.equal((await ctx.as('clientAdminA').post(`${path}/cancel`, { reason: 'Again please' })).status, 409);
  assert.equal((await ctx.as('clientAdminA').patch(path, { priority: 'low' })).status, 409);
  assert.equal((await ctx.as('admin').post(`/admin/training-assignments/${A.e1}/cancel`, { reason: 'Too late now' })).status, 409);
  const learnerView = await ctx.as('learnerA2').get(`/client/training/my-assignments/${A.ops2}`);
  assert.equal(learnerView.status, 200);
  assert.equal(learnerView.body.data.status, 'cancelled');
  assert.equal('cancelReason' in learnerView.body.data, false, 'the reason is a manager note');
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_notifications WHERE user_id = ${ctx.users.learnerA2.id}
    AND type = 'training.assignment_cancelled' AND source_id = ${A.ops2}`), 1);
  const again = await assignOne('clientAdminA', { courseId: C.ops.id, userIds: [ctx.users.learnerA2.id] });
  assert.equal(again.status, 'not_started', 'a cancelled assignment does not block a new one');
  A.ops2b = again.id;
});

// ---- Compliance engine --------------------------------------------------------------------------------

test('compliance: totals and percentages follow the MP10 formula; cancelled and superseded rows are excluded', async () => {
  await lessonProgress('learnerA1', C.comp.id, L.comp);
  await lessonProgress('learnerA4', C.comp.id, L.comp, 'in_progress');
  const cancel = await ctx.as('admin').post(`/admin/training-assignments/${A.comp.learnerA3}/cancel`, {
    reason: 'Not required for this role',
  });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const a1 = await detail(A.comp.learnerA1);
  assert.equal(a1.status, 'completed');
  assert.equal(a1.completionCertificateId, null, 'no certificate: the validity comes from the course');
  assert.equal(a1.validUntil, lifecycle.addMonthsUtc(TODAY(), 12));

  const path = `/client/training/compliance/overview?courseId=${C.comp.id}`;
  let ov = await getData('clientAdminA', path);
  assert.deepEqual(ov.mandatory, {
    applicable: 3,
    completed: 1,
    completedValid: 1,
    expired: 0,
    pending: 2,
    inProgress: 1,
    notStarted: 1,
    overdue: 0,
    compliancePercentage: 33.33,
    currentCompliancePercentage: 33.33,
  });
  assert.deepEqual(ov.learners, { withMandatoryTraining: 3, fullyCompliant: 1, outstanding: 2 });
  const staff = await getData('admin', `/admin/training-compliance/overview?organisationId=${ctx.orgs.A.id}&courseId=${C.comp.id}`);
  assert.deepEqual(staff.mandatory, ov.mandatory);
  const consultant = await getData('consultantA', `/admin/training-compliance/overview?courseId=${C.comp.id}`);
  assert.deepEqual(consultant.mandatory, ov.mandatory);
  const orgB = await getData('clientAdminB', path);
  assert.equal(orgB.mandatory.applicable, 0);
  assert.equal(orgB.mandatory.compliancePercentage, null);

  await setDue(A.comp.learnerA2, IN(-2));
  ov = await getData('clientAdminA', path);
  assert.equal(ov.mandatory.overdue, 1);
  assert.equal(ov.mandatory.notStarted, 0);
  assert.equal(ov.mandatory.pending, 1);

  await ctx.db.update('ct_training_assignments', { id: A.comp.learnerA1 }, { valid_until_date: IN(-1) }, null);
  ov = await getData('clientAdminA', path);
  assert.equal(ov.mandatory.completed, 1, 'an expired completion still counts in the MP10 completion formula');
  assert.equal(ov.mandatory.completedValid, 0);
  assert.equal(ov.mandatory.expired, 1);
  assert.equal(ov.mandatory.compliancePercentage, 33.33);
  assert.equal(ov.mandatory.currentCompliancePercentage, 0);
  assert.deepEqual(ov.learners, { withMandatoryTraining: 3, fullyCompliant: 0, outstanding: 3 });

  // A new assignment supersedes the expired one: only the latest per learner and course counts. The lesson was
  // completed inside the course's 12-month validity period, so the new assignment is credited at once.
  const renewed = await assignOne('admin', { courseId: C.comp.id, userIds: [ctx.users.learnerA1.id] });
  A.comp.learnerA1b = renewed.id;
  assert.equal(renewed.status, 'completed');
  ov = await getData('clientAdminA', path);
  assert.equal(ov.mandatory.applicable, 3);
  assert.equal(ov.mandatory.completedValid, 1);
  assert.equal(ov.mandatory.expired, 0);
  assert.equal(ov.mandatory.currentCompliancePercentage, 33.33);
  assert.deepEqual(ov.learners, { withMandatoryTraining: 3, fullyCompliant: 1, outstanding: 2 });

  const all = await getData('clientAdminA', '/client/training/compliance/overview');
  assert.ok(all.optional.open >= 2, 'optional assignments are reported separately');
  assert.ok(all.mandatory.applicable >= 3);
});

test('compliance: learner list, individual training record and course breakdown', async () => {
  const base = `/client/training/compliance/learners?courseId=${C.comp.id}`;
  const outstanding = await getData('clientAdminA', `${base}&status=outstanding`);
  assert.deepEqual(outstanding.map((r) => r.learner.id).sort(), [ctx.users.learnerA2.id, ctx.users.learnerA4.id].sort());
  const compliant = await getData('clientAdminA', `${base}&status=compliant`);
  assert.deepEqual(compliant.map((r) => r.learner.id), [ctx.users.learnerA1.id]);
  const none = await getData('clientAdminA', `${base}&status=no_mandatory_training&pageSize=100`);
  const noneIds = none.map((r) => r.learner.id);
  assert.ok(noneIds.includes(ctx.users.learnerA3.id), 'a cancelled assignment is not applicable');
  assert.ok(noneIds.includes(ctx.users.clientAdminA.id));
  assert.ok(!noneIds.includes(ctx.users.learnerA1.id));

  const all = await getData('clientAdminA', `${base}&pageSize=100`);
  const first = all[0];
  assert.equal(first.learner.id, ctx.users.learnerA2.id, 'outstanding and overdue learners are listed first');
  assert.equal(first.complianceStatus, 'outstanding');
  assert.equal(first.mandatory.overdue, 1);
  assert.equal(first.mandatory.compliancePercentage, 0);
  assert.equal(first.nextDueDate, IN(-2));
  assert.ok(first.learner.email, 'the manager view includes the work email');

  const record = await getData('clientAdminA', `/client/training/compliance/learners/${ctx.users.learnerA2.id}`);
  assert.ok(record.assignments.some((x) => x.id === A.comp.learnerA2));
  assert.ok(record.assignments.every((x) => x.learner.id === ctx.users.learnerA2.id));
  assert.ok(Array.isArray(record.certificates));
  assert.equal(record.asOf, TODAY());
  assert.equal((await ctx.as('clientAdminB').get(`/client/training/compliance/learners/${ctx.users.learnerA2.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').get(`/client/training/compliance/learners/${ctx.users.admin.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/training-compliance/learners?organisationId=${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await ctx.as('admin').get(`/admin/training-compliance/learners/${ctx.users.learnerA2.id}`)).status, 200);

  const courses = await getData('admin', `/admin/training-compliance/courses?organisationId=${ctx.orgs.A.id}&pageSize=100`);
  const comp = courses.find((r) => r.course.id === C.comp.id);
  assert.equal(comp.applicable, 3);
  assert.equal(comp.completed, 1);
  assert.equal(comp.overdue, 1);
  assert.equal(comp.inProgress, 1);
  assert.equal(comp.compliancePercentage, 33.33);
});

// ---- Certificate expiry -------------------------------------------------------------------------------

test('certificate expiry: valid, expiring soon, expired and non-expiring certificates with renewal details', async () => {
  await takeAssessment('learnerA2', Q.noExpiry, { pass: true });
  const list = async (query) => {
    const res = await ctx.as('clientAdminA').get(`/client/training/compliance/certificate-expiry?${query}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const lifelong = (await list(`userId=${ctx.users.learnerA2.id}&courseId=${C.noExpiry.id}`)).data;
  assert.equal(lifelong.length, 1);
  assert.equal(lifelong[0].expiryStatus, 'valid');
  assert.equal(lifelong[0].expiresOn, null);
  assert.equal(lifelong[0].validityMonths, null);
  assert.equal(lifelong[0].renewalDueOn, null);
  assert.equal(lifelong[0].daysUntilExpiry, null);
  assert.equal(lifelong[0].renewalRequirement, 'none_non_expiring');
  assert.equal((await ctx.db.findOne('ct_certificates', { id: lifelong[0].id })).expiry_date, null, 'no expiry date is invented');

  const session = (await list(`userId=${ctx.users.learnerA2.id}&courseId=${C.session.id}`)).data[0];
  assert.equal(session.renewalRequirement, 'attend_training_session');
  assert.equal(session.validityMonths, 24);

  const cert = await currentCert('learnerA4', C.elearn.id);
  const original = cert.expiry_date;
  try {
    const body = await list(`userId=${ctx.users.learnerA4.id}&courseId=${C.elearn.id}`);
    const valid = body.data[0];
    assert.equal(valid.expiryStatus, 'valid');
    assert.equal(valid.validityMonths, 12);
    assert.equal(valid.issueDate, TODAY());
    assert.equal(valid.renewalOpensOn, lifecycle.addDaysUtc(original, -body.meta.expiringSoonDays));

    await ctx.db.update('ct_certificates', { id: cert.id }, { expiry_date: IN(10) }, null);
    assert.ok((await list('expiryStatus=expiring_soon&pageSize=100')).data.some((c) => c.id === cert.id), 'expiring soon');
    await ctx.db.update('ct_certificates', { id: cert.id }, { expiry_date: IN(-1) }, null);
    const expired = (await list('expiryStatus=expired&pageSize=100')).data.find((c) => c.id === cert.id);
    assert.ok(expired, 'expired');
    assert.equal(expired.daysUntilExpiry, -1);
    assert.equal(expired.lifecycleStatus, 'expired');
  } finally {
    await ctx.db.update('ct_certificates', { id: cert.id }, { expiry_date: original }, null);
  }

  assert.equal((await ctx.as('learnerA1').get('/client/training/compliance/certificate-expiry')).status, 403);
  const orgB = await ctx.as('clientAdminB').get('/client/training/compliance/certificate-expiry?pageSize=100');
  assert.equal(orgB.status, 200);
  assert.ok(orgB.body.data.every((c) => c.organisationId === ctx.orgs.B.id));
  const renewed = await getData('admin', `/admin/training-compliance/certificate-expiry?organisationId=${ctx.orgs.A.id}&expiryStatus=renewed`);
  assert.ok(renewed.length >= 1);
});

// ---- Reminders ----------------------------------------------------------------------------------------

test('reminders: due-soon and due-day reminders fire once; completed assignments are never reminded', async () => {
  process.env.NOTIFICATION_EMAIL_TYPES = '';
  A.r1 = (await assignOne('admin', { courseId: C.rem.id, userIds: [ctx.users.learnerA1.id], dueDate: IN(7) })).id;
  A.r2 = (await assignOne('clientAdminA', {
    courseId: C.rem.id, userIds: [ctx.users.learnerA2.id], dueDate: IN(7), assignmentType: 'optional',
  })).id;
  A.r3 = (await assignOne('trainingCoordA', { courseId: C.rem.id, userIds: [ctx.users.learnerA4.id], dueDate: IN(7) })).id;
  await lessonProgress('learnerA4', C.rem.id, L.rem);
  assert.equal((await detail(A.r3)).status, 'completed');

  const first = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  assert.ok(first.created >= 2, JSON.stringify(first));
  for (const [id, key] of [[A.r1, 'learnerA1'], [A.r2, 'learnerA2']]) {
    const rows = await reminderRows(id);
    assert.equal(rows.length, 1, `one reminder for ${key}`);
    assert.equal(rows[0].recipient_user_id, ctx.users[key].id);
    assert.equal(rows[0].recipient_role, 'learner');
    assert.equal(rows[0].offset_days, 7);
    assert.equal(rows[0].notification_type, 'training.assignment_due_soon');
    assert.equal(rows[0].status, 'sent');
    assert.equal(Boolean(rows[0].in_app_created), true);
    assert.equal(rows[0].email_status, 'not_enabled', 'no email is claimed while email is switched off');
  }
  assert.equal((await reminderRows(A.r3)).length, 0, 'a completed assignment is not reminded');

  const notes = () => count(sql`SELECT COUNT(*) AS n FROM ct_notifications WHERE source_id IN
    (SELECT id FROM ct_training_assignment_reminders WHERE assignment_id IN (${A.r1}, ${A.r2}))`);
  const beforeCount = await notes();
  const again = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  assert.equal(again.created, 0, 'a repeated run creates nothing');
  assert.equal(await notes(), beforeCount, 'no duplicate in-app notifications');

  await setDue(A.r1, TODAY());
  await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  const dueDay = (await reminderRows(A.r1)).find((r) => r.offset_days === 0);
  assert.ok(dueDay, 'due-day reminder');
  assert.equal(dueDay.notification_type, 'training.assignment_due');
  assert.equal(dueDay.due_date, TODAY());
});

test('reminders: overdue mandatory training is escalated to managers and the assigner; optional is not', async () => {
  await setDue(A.r1, IN(-1));
  await setDue(A.r2, IN(-1));
  const run = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  assert.ok(run.escalations >= 4, JSON.stringify(run));
  const r1 = (await reminderRows(A.r1)).filter((r) => r.offset_days === -1);
  const learnerRow = r1.find((r) => r.recipient_role === 'learner');
  assert.equal(learnerRow.recipient_user_id, ctx.users.learnerA1.id);
  assert.equal(learnerRow.notification_type, 'training.assignment_overdue');
  const managers = r1.filter((r) => r.recipient_role === 'manager');
  assert.deepEqual(managers.map((r) => r.recipient_user_id).sort(),
    ['clientAdminA', 'directorA', 'trainingCoordA', 'admin'].map((k) => ctx.users[k].id).sort(),
    'client admins, directors, training coordinators and the assigner; never project-restricted managers');
  assert.ok(managers.every((r) => r.notification_type === 'training.assignment_overdue_escalation' && r.status === 'sent'));
  const r2 = (await reminderRows(A.r2)).filter((r) => r.offset_days === -1);
  assert.deepEqual(r2.map((r) => r.recipient_role), ['learner'], 'optional training is not escalated');
  const titles = await ctx.db.query(sql`SELECT DISTINCT title FROM ct_notifications
    WHERE type = 'training.assignment_overdue_escalation'`);
  assert.ok(titles.length >= 1);
  assert.ok(titles.every((t) => !t.title.includes('learnerA1') && !t.title.includes('Reminder Course')),
    'notification titles carry no learner or course details');
});

test('reminders: an explicit email opt-out is honoured; a failed email is retried without a second in-app reminder', async () => {
  process.env.NOTIFICATION_EMAIL_TYPES = '*';
  try {
    const pref = await ctx.as('learnerA2').patch('/me/preferences', { notificationEmail: { 'training.assignment_overdue': false } });
    assert.equal(pref.status, 200, JSON.stringify(pref.body));
    mail.clearOutbox();
    await setDue(A.r2, IN(-7));
    await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
    const opted = (await reminderRows(A.r2)).find((r) => r.offset_days === -7);
    assert.equal(opted.email_status, 'opted_out');
    assert.equal(opted.status, 'sent');
    assert.equal(Boolean(opted.in_app_created), true, 'the in-app reminder is always created');
    assert.ok(!mail.getOutbox().some((m) => m.to === ctx.users.learnerA2.email), 'no email to the opted-out learner');

    await setDue(A.r1, IN(-7));
    mail.__original = mail.__original || mail.sendNotificationEmail;
    mail.sendNotificationEmail = async () => {
      const e = new Error('smtp down');
      e.code = 'ECONNREFUSED';
      throw e;
    };
    try {
      const failedRun = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
      assert.ok(failedRun.emailFailed >= 1, JSON.stringify(failedRun));
    } finally {
      restoreMail();
    }
    let learnerRow = (await reminderRows(A.r1)).find((r) => r.offset_days === -7 && r.recipient_role === 'learner');
    assert.equal(learnerRow.status, 'failed');
    assert.equal(learnerRow.email_status, 'failed', 'delivery is never claimed when the transport failed');
    assert.equal(Boolean(learnerRow.in_app_created), true);
    assert.equal(learnerRow.attempts, 1);

    // Since D1-MP11 the email retry belongs to the tracked email-delivery ledger: a later reminder run only
    // re-reads the delivery (no duplicate email, no second in-app reminder) and the `email_delivery_retry`
    // worker re-sends it with backoff, then marks the reminder sent.
    mail.clearOutbox();
    const rerun = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
    assert.ok(rerun.retried >= 1, JSON.stringify(rerun));
    learnerRow = (await reminderRows(A.r1)).find((r) => r.offset_days === -7 && r.recipient_role === 'learner');
    assert.equal(learnerRow.status, 'failed', 'delivery is never claimed before the email is sent');
    assert.ok(!mail.getOutbox().some((m) => m.to === ctx.users.learnerA1.email), 'the reminder run sends no duplicate email');

    const worker = await emailDelivery.processDueEmailRetries({ now: new Date(Date.now() + 2 * 24 * 3600 * 1000) });
    assert.ok(worker.sent >= 1, JSON.stringify(worker));
    learnerRow = (await reminderRows(A.r1)).find((r) => r.offset_days === -7 && r.recipient_role === 'learner');
    assert.equal(learnerRow.status, 'sent');
    assert.equal(learnerRow.email_status, 'sent');
    assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_notifications WHERE source_id = ${learnerRow.id}`), 1,
      'the retry re-sends only the email');
    if (mail.activeTransportName() === 'console') {
      assert.equal(mail.getOutbox().filter((m) => m.to === ctx.users.learnerA1.email).length, 1,
        'the email was handed to the transport exactly once on retry');
    }
  } finally {
    process.env.NOTIFICATION_EMAIL_TYPES = '';
  }
});

test('reminders: parallel runs create each reminder once; a new due date starts a new cycle; closed work is skipped', async () => {
  await setDue(A.r2, IN(-14));
  const results = await Promise.all([1, 2, 3].map(() => reminders.runAssignmentReminders({ config: CFG, today: TODAY() })));
  assert.ok(results.reduce((n, r) => n + r.created, 0) >= 1);
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM (
    SELECT assignment_id, recipient_user_id, offset_days, due_date, COUNT(*) AS c FROM ct_training_assignment_reminders
    GROUP BY assignment_id, recipient_user_id, offset_days, due_date HAVING c > 1) d`), 0, 'no duplicate reminder rows');
  assert.equal((await reminderRows(A.r2)).filter((r) => r.offset_days === -14).length, 1);

  const res = await ctx.as('admin').patch(`/admin/training-assignments/${A.r1}`, { dueDate: IN(14) });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  const cycle = (await reminderRows(A.r1)).filter((r) => r.due_date === IN(14));
  assert.equal(cycle.length, 1, 'the new due date starts a new reminder cycle');
  assert.equal(cycle[0].offset_days, 14);
  assert.equal(cycle[0].notification_type, 'training.assignment_due_soon');

  // A pending row whose due date no longer matches is cancelled by the next run (its history is kept).
  const t = nowSql();
  const staleId = newId();
  await ctx.db.insert('ct_training_assignment_reminders', {
    id: staleId, organisation_id: ctx.orgs.A.id, assignment_id: A.r2, recipient_user_id: ctx.users.learnerA2.id,
    recipient_role: 'learner', offset_days: 3, due_date: IN(99), run_date: IN(96),
    notification_type: 'training.assignment_due_soon', status: 'failed', in_app_created: false, email_status: null,
    attempts: 1, last_error: 'TEST', locked_until: null, processed_at: null, created_at: t, updated_at: t,
  }, null);
  const r4 = await assignOne('admin', { courseId: C.rem.id, userIds: [ctx.users.learnerA3.id], dueDate: IN(1) });
  const cancel = await ctx.as('admin').post(`/admin/training-assignments/${r4.id}/cancel`, { reason: 'Assigned by mistake' });
  assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
  const sweep = await reminders.runAssignmentReminders({ config: CFG, today: TODAY() });
  assert.ok(sweep.staleCancelled >= 1, JSON.stringify(sweep));
  assert.equal((await ctx.db.findOne('ct_training_assignment_reminders', { id: staleId })).status, 'cancelled');
  assert.equal((await reminderRows(r4.id)).length, 0, 'a cancelled assignment is never reminded');
  assert.equal((await reminderRows(A.r3)).length, 0, 'a completed assignment is never reminded');
});

test('reminders: the reminder log is scoped, filterable and a manager-only view', async () => {
  const mgr = await ctx.as('clientAdminA').get(`/client/training/compliance/reminders?kind=assignment&assignmentId=${A.r1}&pageSize=100`);
  assert.equal(mgr.status, 200, JSON.stringify(mgr.body));
  assert.ok(mgr.body.data.length >= 6);
  assert.ok(mgr.body.data.every((r) => r.kind === 'assignment' && r.subjectId === A.r1 && r.organisationId === ctx.orgs.A.id));
  assert.ok(mgr.body.data.some((r) => r.notificationType === 'training.assignment_overdue_escalation' && r.recipient.role === 'manager'));
  const staff = await ctx.as('admin').get(`/admin/training-compliance/reminders?assignmentId=${A.r1}&pageSize=100`);
  assert.equal(staff.status, 200);
  assert.equal(staff.body.meta.total, mgr.body.meta.total);
  const cancelled = await getData('admin', '/admin/training-compliance/reminders?status=cancelled&pageSize=100');
  assert.ok(cancelled.length >= 1);
  assert.ok(cancelled.every((r) => r.status === 'cancelled'));
  const certs = await getData('admin', '/admin/training-compliance/reminders?kind=certificate');
  assert.ok(certs.every((r) => r.kind === 'certificate'));
  const orgB = await getData('clientAdminB', '/client/training/compliance/reminders?pageSize=100');
  assert.ok(orgB.every((r) => r.organisationId === ctx.orgs.B.id));
  assert.equal((await ctx.as('learnerA1').get('/client/training/compliance/reminders')).status, 403);
  const managerDetail = await getData('clientAdminA', `/client/training/assignments/${A.r1}`);
  assert.ok(managerDetail.reminders.length >= 6);
  const learnerDetail = await getData('learnerA1', `/client/training/my-assignments/${A.r1}`);
  assert.equal(learnerDetail.reminders, undefined);
});

// ---- Reconciliation -----------------------------------------------------------------------------------

test('reconciliation: evidence recorded without the hook is picked up by the scheduled pass, idempotently', async () => {
  const a = await assignOne('admin', { courseId: C.ops.id, userIds: [ctx.users.learnerA3.id] });
  const t = nowSql();
  await ctx.db.insert('ct_lesson_progress', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.learnerA3.id, course_id: C.ops.id, lesson_id: L.ops,
    status: 'completed', started_at: t, last_activity_at: t, first_completed_at: t, completed_at: t, created_at: t, updated_at: t,
  }, null);
  assert.equal((await ctx.db.findOne('ct_training_assignments', { id: a.id })).status, 'not_started');
  const first = await progress.reconcileOpenAssignments({ batchSize: 1000 });
  assert.ok(first.checked >= 1 && first.completed >= 1, JSON.stringify(first));
  const row = await ctx.db.findOne('ct_training_assignments', { id: a.id });
  assert.equal(row.status, 'completed');
  assert.equal(row.completion_source, 'elearning');
  const second = await progress.reconcileOpenAssignments({ batchSize: 1000 });
  assert.equal(second.errors, 0);
  assert.equal(await count(sql`SELECT COUNT(*) AS n FROM ct_training_assignment_events
    WHERE assignment_id = ${a.id} AND event_type = 'completed'`), 1);
});

// ---- Reports ------------------------------------------------------------------------------------------

test('reports: training-assignments and training-compliance in JSON, CSV, XLSX and PDF, scoped and permission-checked', async () => {
  const res = await ctx.as('admin').get(`/admin/reports/training-assignments?organisationId=${ctx.orgs.A.id}&courseId=${C.comp.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.data.every((r) => r.organisationId === ctx.orgs.A.id && r.courseId === C.comp.id));
  const s = res.body.summary;
  assert.equal(s.total, 5);
  assert.equal(s.completed, 2);
  assert.equal(s.cancelled, 1);
  assert.equal(s.overdue, 1);
  assert.equal(s.inProgress, 1);
  assert.equal(s.distinctLearners, 4);

  const overdue = await ctx.as('admin').get('/admin/reports/training-assignments?overdue=true');
  assert.equal(overdue.status, 200);
  assert.ok(overdue.body.data.length >= 1);
  assert.ok(overdue.body.data.every((r) => r.status === 'overdue'));
  assert.equal((await ctx.as('admin').get('/admin/reports/training-assignments?status=bogus')).status, 422);
  assert.equal((await ctx.as('admin').get('/admin/reports/training-compliance?overdue=true')).status, 422);

  const comp = await ctx.as('trainingCoordA').get(`/client/reports/training-compliance?courseId=${C.comp.id}`);
  assert.equal(comp.status, 200, JSON.stringify(comp.body));
  assert.equal(comp.body.summary.applicable, 3);
  assert.equal(comp.body.summary.compliancePercentage, 33.33);
  assert.equal(comp.body.summary.learnersFullyCompliant, 1);
  assert.equal(comp.body.summary.learnersOutstanding, 2);
  assert.ok(comp.body.data.every((r) => ['completed', 'expired', 'overdue', 'in_progress', 'not_started'].includes(r.complianceState)));

  const clientToken = await ctx.token('clientAdminA');
  const csv = await ctx.request().get('/api/consulting/client/reports/training-compliance?format=csv')
    .set('Authorization', `Bearer ${clientToken}`).buffer(true).parse(binaryParser);
  assert.equal(csv.status, 200);
  assert.match(csv.headers['content-type'], /^text\/csv/);
  assert.match(csv.body.toString('utf8'), /Compliance State/);
  const adminToken = await ctx.token('admin');
  const xlsx = await ctx.request().get('/api/consulting/admin/reports/training-assignments?format=xlsx')
    .set('Authorization', `Bearer ${adminToken}`).buffer(true).parse(binaryParser);
  assert.equal(xlsx.status, 200);
  assert.equal(xlsx.headers['content-type'], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const pdf = await ctx.request().get('/api/consulting/admin/reports/training-compliance?format=pdf')
    .set('Authorization', `Bearer ${adminToken}`).buffer(true).parse(binaryParser);
  assert.equal(pdf.status, 200);
  assert.match(pdf.headers['content-type'], /^application\/pdf/);

  for (const key of ['managerA', 'learnerA1']) {
    assert.equal((await ctx.as(key).get('/client/reports/training-assignments')).status, 403, key);
    assert.equal((await ctx.as(key).get('/client/reports/training-compliance')).status, 403, key);
  }
  const orgB = await ctx.as('clientAdminB').get('/client/reports/training-assignments?pageSize=100');
  assert.equal(orgB.status, 200);
  assert.ok(orgB.body.data.every((r) => r.organisationId === ctx.orgs.B.id));
});

// ---- Learner dashboard --------------------------------------------------------------------------------

test('learner dashboard: own counts, upcoming deadlines without overdue items, overdue list and certificates', async () => {
  const d = await getData('learnerA2', '/client/training/my-dashboard');
  assert.equal(d.asOf, TODAY());
  const mine = await getData('learnerA2', '/client/training/my-assignments?pageSize=100');
  const by = (status) => mine.filter((a) => a.status === status).length;
  assert.equal(d.assignments.overdue, by('overdue'));
  assert.equal(d.assignments.notStarted, by('not_started'));
  assert.equal(d.assignments.inProgress, by('in_progress'));
  assert.equal(d.assignments.completed, by('completed'));
  assert.equal(d.assignments.cancelled, by('cancelled'));
  assert.ok(d.assignments.overdue >= 2);
  assert.ok(d.upcomingDeadlines.every((a) => a.status !== 'overdue' && a.learner.id === ctx.users.learnerA2.id));
  assert.ok(d.overdueAssignments.some((a) => a.id === A.comp.learnerA2));
  assert.ok(d.overdueAssignments.every((a) => a.status === 'overdue' && a.learner.id === ctx.users.learnerA2.id));
  assert.equal(d.compliance.applicable, 3);
  assert.equal(d.compliance.completed, 1);
  assert.equal(d.compliance.overdue, 1);
  assert.equal(d.compliance.notStarted, 1);
  assert.equal(d.certificates.valid, 2);
  assert.ok(Array.isArray(d.renewalsDue));
  for (const key of ['managerA', 'clientAdminB']) {
    const other = await getData(key, '/client/training/my-dashboard');
    assert.ok(other.overdueAssignments.every((a) => a.learner.id === ctx.users[key].id), key);
  }
});

// ---- LMS deletion, certificate reminder preferences, security and audit --------------------------------

test('lms: a lesson with recorded learner progress cannot be deleted; unpublish it instead', async () => {
  const res = await ctx.as('admin').delete(`/admin/courses/${C.comp.id}/lessons/${L.comp}`);
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.match(res.body.error.message, /unpublish/i);
  assert.ok(await ctx.db.findOne('ct_course_lessons', { id: L.comp }), 'the lesson is kept');
});

test('certificate reminders (D1-MP6): an explicit email opt-out is honoured and recorded as opted_out', async () => {
  const cert = await currentCert('learnerA4', C.elearn.id);
  await ctx.db.update('ct_certificates', { id: cert.id }, { expiry_date: IN(5) }, null);
  const pref = await ctx.as('learnerA4').patch('/me/preferences', { notificationEmail: { 'training.certificate_expiring': false } });
  assert.equal(pref.status, 200, JSON.stringify(pref.body));
  process.env.NOTIFICATION_EMAIL_TYPES = '*';
  try {
    const res = await certReminders.runCertificateReminders({
      config: { enabled: true, offsets: [5], overdueFollowupDays: 0, expiringSoonDays: 30, batchSize: 500 },
      today: TODAY(),
    });
    assert.ok(res.emailOptedOut >= 1, JSON.stringify(res));
  } finally {
    process.env.NOTIFICATION_EMAIL_TYPES = '';
  }
  const row = await ctx.db.first(sql`SELECT status, email_status, in_app_created FROM ct_certificate_reminders
    WHERE certificate_id = ${cert.id} AND recipient_role = 'learner' AND offset_days = 5`);
  assert.equal(row.email_status, 'opted_out');
  assert.equal(row.status, 'sent');
  assert.equal(Boolean(row.in_app_created), true);
});

test('security: search input is parameterised, ids are validated and learners stay inside their own records', async () => {
  const injection = encodeURIComponent("%' OR 1=1 -- ");
  const res = await ctx.as('clientAdminA').get(`/client/training/assignments?search=${injection}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.length, 0);
  const wildcard = await ctx.as('clientAdminA').get(`/client/training/compliance/learners?search=${encodeURIComponent('_%!')}`);
  assert.equal(wildcard.status, 200);
  assert.equal(wildcard.body.data.length, 0, 'LIKE wildcards are escaped');
  assert.equal((await ctx.as('admin').get('/admin/training-assignments/not-a-uuid')).status, 422);
  assert.equal((await ctx.as('admin').get(`/admin/training-assignments/${newId()}`)).status, 404);
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${C.draft.id}/progress`)).status, 404);
  assert.equal((await ctx.as('learnerA1').post(`/client/training/courses/${C.comp.id}/lessons/${L.ops}/progress`, {
    status: 'completed',
  })).status, 404, 'a lesson of another course is refused');
  assert.equal((await ctx.as('learnerA1').post(`/client/training/courses/${C.comp.id}/lessons/${L.comp}/progress`, {
    status: 'done',
  })).status, 422);
  const extra = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-assignments`, {
    courseId: C.ops.id, userIds: [ctx.users.learnerA4.id], organisationId: ctx.orgs.B.id,
  });
  assert.equal(extra.status, 422, 'unknown body fields are rejected');
});

test('audit: assignment lifecycle, lesson progress and reminders are audited without free-text content', async () => {
  for (const action of [
    'training.assignment_created', 'training.assignment_updated', 'training.assignment_cancelled',
    'training.assignment_completed', 'training.lesson_started', 'training.lesson_completed',
    'training.assignment_reminder_sent', 'training.assignment_reminder_failed',
  ]) {
    assert.ok(await count(sql`SELECT COUNT(*) AS n FROM ct_audit_log WHERE action = ${action}`) >= 1, action);
  }
  const leaked = await count(sql`SELECT COUNT(*) AS n FROM ct_audit_log WHERE action LIKE 'training.%'
    AND (metadata LIKE '%Read the updated guidance%' OR metadata LIKE '%Complete before the audit%' OR metadata LIKE '%another team%')`);
  assert.equal(leaked, 0, 'instructions and cancellation reasons are not copied into the audit log');
});
