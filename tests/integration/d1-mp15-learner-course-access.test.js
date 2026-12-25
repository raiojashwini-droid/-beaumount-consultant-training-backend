'use strict';

// A learner can open only courses assigned to them or already completed; other client roles see all active courses.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mp15-'));
process.env.STORAGE_ROOT = storageDir;

const { newId, nowSql } = require('../../src/core/utils');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');

let ctx;
const open = {};
const other = {};

async function addLearner(key, orgId) {
  const t = nowSql();
  const row = {
    id: newId(), email: `${key.toLowerCase()}-mp15@test.example`, full_name: key,
    password_hash: ctx.users.clientAdminA.password_hash, user_type: 'client', staff_role: null,
    status: 'active', created_at: t, updated_at: t,
  };
  await ctx.db.insert('ct_users', row);
  await ctx.db.insert('ct_memberships', {
    id: newId(), organisation_id: orgId, user_id: row.id, role: 'client_learner', created_at: t, updated_at: t,
  });
  ctx.users[key] = row;
}

async function create(url, body) {
  const res = await ctx.as('admin').post(url, body);
  assert.equal(res.status, 201, `${url}: ${JSON.stringify(res.body)}`);
  return res.body.data;
}

async function buildCourse(target, title) {
  target.course = (await create('/admin/courses', { title, status: 'active' })).id;
  const mod = await create(`/admin/courses/${target.course}/modules`, { title: 'Unit', isPublished: true });
  target.lesson = (await create(`/admin/courses/${target.course}/modules/${mod.id}/lessons`, {
    title: 'Lesson', contentType: 'text', textContent: 'Read this', isPublished: true,
  })).id;
  const upload = await ctx.request()
    .post(`/api/consulting/admin/courses/${target.course}/lessons/${target.lesson}/materials/upload`)
    .set('Authorization', `Bearer ${await ctx.token('admin')}`)
    .field('organisationId', ctx.orgs.A.id).field('title', 'Handout').field('visibility', 'shared')
    .attach('file', fixtures.pdf(title), { filename: 'handout.pdf', contentType: 'application/pdf' });
  assert.equal(upload.status, 201, JSON.stringify(upload.body));
  target.material = upload.body.data.id;
  target.quiz = (await create(`/admin/courses/${target.course}/quizzes`, { title: 'Assessment', passingPercentage: 50 })).id;
  target.question = await create(`/admin/quizzes/${target.quiz}/questions`, {
    questionText: 'Pick', questionType: 'single_choice', marks: 1,
    options: [{ optionText: 'Right', isCorrect: true }, { optionText: 'Wrong', isCorrect: false }],
  });
  assert.equal((await ctx.as('admin').patch(`/admin/quizzes/${target.quiz}`, { status: 'active' })).status, 200);
  target.outcome = (await create(`/admin/courses/${target.course}/outcomes`, { title: 'Outcome' })).id;
}

async function assign(orgKey, courseId, userKey) {
  const data = await create(`/admin/organisations/${ctx.orgs[orgKey].id}/training-assignments`, {
    courseId, userIds: [ctx.users[userKey].id], assignmentType: 'mandatory',
  });
  return data.created[0].id;
}

/** Every learner-facing route into a course, with the status it gives this user. */
async function statuses(userKey, t) {
  const c = ctx.as(userKey);
  const base = `/client/training/courses/${t.course}`;
  const out = {
    detail: await c.get(base),
    lesson: await c.get(`${base}/lessons/${t.lesson}`),
    download: await c.get(`${base}/lessons/${t.lesson}/materials/${t.material}/download`),
    playback: await c.post(`${base}/lessons/${t.lesson}/materials/${t.material}/playback-token`),
    quizzes: await c.get(`${base}/quizzes`),
    quiz: await c.get(`/client/training/quizzes/${t.quiz}`),
    progress: await c.get(`${base}/progress`),
    outcomes: await c.get(`${base}/outcomes`),
    myOutcomes: await c.get(`/client/training/my-outcomes?courseId=${t.course}`),
    recordLesson: await c.post(`${base}/lessons/${t.lesson}/progress`, { status: 'in_progress' }),
    recordOutcome: await c.post(`${base}/outcomes/${t.outcome}/progress`, { status: 'in_progress' }),
    startQuiz: await c.post(`/client/training/quizzes/${t.quiz}/attempts`, {}),
  };
  return Object.fromEntries(Object.entries(out).map(([k, r]) => [k, r.status]));
}

const catalogue = async (key) => (await ctx.as(key).get('/client/training/courses')).body;

before(async () => {
  ctx = await setup();
  for (const key of ['learnerA', 'learnerA2', 'learnerA3']) await addLearner(key, ctx.orgs.A.id);
  await addLearner('learnerB', ctx.orgs.B.id);
  await buildCourse(open, 'Assigned course');
  await buildCourse(other, 'Other course');
  await assign('A', open.course, 'learnerA');
});

after(async () => {
  await closeDb();
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('a learner lists and opens only the assigned course', async () => {
  const list = await catalogue('learnerA');
  assert.deepEqual(list.data.map((c) => c.id), [open.course]);
  assert.equal(list.meta.total, 1);

  const allowed = await statuses('learnerA', open);
  for (const [route, status] of Object.entries(allowed)) assert.ok([200, 201].includes(status), `${route}: ${status}`);
});

test('every route into an unassigned course gives 404 and records nothing', async () => {
  for (const [who, target] of [['learnerA', other], ['learnerA2', open], ['learnerB', open]]) {
    const denied = await statuses(who, target);
    for (const [route, status] of Object.entries(denied)) assert.equal(status, 404, `${who} ${route}`);
  }
  assert.equal((await catalogue('learnerA2')).data.length, 0);
  assert.equal(await ctx.db.count('ct_quiz_attempts', { course_id: other.course }), 0);
  assert.equal(await ctx.db.count('ct_lesson_progress', { course_id: other.course }), 0);
  assert.equal(await ctx.db.count('ct_learner_outcome_progress', { course_id: other.course }), 0);
});

test('client admins still see and open every active course', async () => {
  assert.equal((await catalogue('clientAdminA')).data.length, 2);
  assert.equal((await ctx.as('clientAdminA').get(`/client/training/courses/${other.course}`)).status, 200);
  assert.equal((await ctx.as('clientAdminA').get(`/client/training/courses/${other.course}/quizzes`)).status, 200);
});

test('cancelling an assignment closes the course and playback links, but a started attempt can be finished', async () => {
  const id = await assign('A', other.course, 'learnerA3');
  const base = `/client/training/courses/${other.course}`;
  const link = await ctx.as('learnerA3').post(`${base}/lessons/${other.lesson}/materials/${other.material}/playback-token`);
  assert.equal(link.status, 201);
  assert.equal((await ctx.request().get(link.body.data.url)).status, 200);
  const attempt = await ctx.as('learnerA3').post(`/client/training/quizzes/${other.quiz}/attempts`, {});
  assert.equal(attempt.status, 201);

  assert.equal((await ctx.as('admin').post(`/admin/training-assignments/${id}/cancel`, { reason: 'Assigned by mistake' })).status, 200);
  const denied = await statuses('learnerA3', other);
  for (const [route, status] of Object.entries(denied)) assert.equal(status, 404, route);
  assert.equal((await ctx.request().get(link.body.data.url)).status, 404);

  const wrong = other.question.options.find((o) => !o.isCorrect).id;
  const submit = await ctx.as('learnerA3').post(`/client/training/quiz-attempts/${attempt.body.data.id}/submit`, {
    answers: [{ questionId: other.question.id, selectedOptionIds: [wrong] }],
  });
  assert.equal(submit.status, 200, JSON.stringify(submit.body));
  assert.equal((await ctx.as('learnerA3').get(`/client/training/quiz-attempts/${attempt.body.data.id}`)).status, 200);
});

test('a course already completed stays open through its certificate, until that is revoked', async () => {
  const cert = newId();
  await ctx.db.insert('ct_certificates', {
    id: cert, organisation_id: ctx.orgs.A.id, certificate_number: 'MP15-1', issued_at: nowSql(),
    user_id: ctx.users.learnerA2.id, course_id: other.course, source: 'elearning', completed_at: nowSql(),
  });
  assert.deepEqual((await catalogue('learnerA2')).data.map((c) => c.id), [other.course]);
  assert.equal((await ctx.as('learnerA2').get(`/client/training/courses/${other.course}`)).status, 200);

  await ctx.db.update('ct_certificates', { id: cert }, { revoked_at: nowSql() });
  assert.equal((await catalogue('learnerA2')).data.length, 0);
  assert.equal((await ctx.as('learnerA2').get(`/client/training/courses/${other.course}`)).status, 404);
});
