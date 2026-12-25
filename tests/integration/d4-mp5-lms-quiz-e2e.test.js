'use strict';

/**
 * Developer 4 — D4-MP5: LMS Quiz Creation, Attempt, Submission & Grading E2E Test Suite.
 *
 * Strictly additive test file. Respects FILE_OWNERSHIP.md and never touches beaumont_dev.
 */

process.env.NODE_ENV = 'test';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../../src/app');
const { connectionUrl, getPrisma, closeDb } = require('../../src/config/database');
const db = require('../../src/database/db');
const { signAccessToken } = require('../../src/core/middleware/authenticate');
const { setupDocuments } = require('../helpers/documents.helper');

const IDS = {
  orgA: '11111111-1111-4111-8111-111111111111',
  course1: 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1',
  quiz1: 'ffffffff-ffff-4fff-8fff-fffffffffff1',
  attempt1: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee1',
  superAdmin: '92000000-0000-4000-8000-000000000001',
  consultant: '92000000-0000-4000-8000-000000000003',
  trainer: '92000000-0000-4000-8000-000000000004',
  clientLearner: '92000000-0000-4000-8000-000000000015',
};

const USERS = new Map([
  [IDS.superAdmin, { id: IDS.superAdmin, email: 'sa-q@mp5.test', full_name: 'SA', user_type: 'staff', staff_role: 'super_admin', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.consultant, { id: IDS.consultant, email: 'co-q@mp5.test', full_name: 'Cons', user_type: 'staff', staff_role: 'consultant', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.trainer, { id: IDS.trainer, email: 'tr-q@mp5.test', full_name: 'Trainer', user_type: 'staff', staff_role: 'trainer', status: 'active', token_version: 1, mfa_enabled_at: null }],
  [IDS.clientLearner, { id: IDS.clientLearner, email: 'cl-q@mp5.test', full_name: 'Learner', user_type: 'client', staff_role: null, status: 'active', token_version: 1, mfa_enabled_at: null }],
]);

const MEMBERSHIPS = new Map([
  [IDS.clientLearner, { organisation_id: IDS.orgA, role: 'client_learner', org_status: 'active' }],
]);

const tok = (id) => signAccessToken({ id, token_version: 1 });

async function probeIsolatedTestDb() {
  const dbName = new URL(connectionUrl()).pathname.slice(1);
  if (!/_test$/i.test(dbName)) return { ready: false, reason: `Unsafe DB name "${dbName}"` };
  const p = getPrisma();
  try {
    const rows = await p.$queryRawUnsafe("SELECT COUNT(*) AS cnt FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_quizzes'");
    if (Number(rows?.[0]?.cnt ?? 0) === 0) return { ready: false, reason: `Test DB "${dbName}" has no ct_quizzes table` };
    return { ready: true, dbName };
  } catch (err) {
    return { ready: false, reason: String(err?.message || '').replace(/\s+/g, ' ').trim() };
  } finally {
    await closeDb();
  }
}

describe('D4-MP5 Quiz Lifecycle Part A: Real createApp() HTTP RBAC & Payload Validation', () => {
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

  test('Quiz authoring and manual grading enforce exact staff permissions (consultant denied 403; learners denied 403)', async () => {
    const req = request(app);

    // Consultant lacks training.course.manage and training.certificate.issue
    assert.equal((await req.post(`/api/consulting/admin/courses/${IDS.course1}/quizzes`).set('Authorization', `Bearer ${tok(IDS.consultant)}`).send({ title: 'Q1' })).status, 403);
    assert.equal((await req.post(`/api/consulting/admin/quiz-attempts/${IDS.attempt1}/grade`).set('Authorization', `Bearer ${tok(IDS.consultant)}`).send({ grades: [] })).status, 403);

    // Learner cannot call admin quiz management or grading endpoints
    assert.equal((await req.post(`/api/consulting/admin/courses/${IDS.course1}/quizzes`).set('Authorization', `Bearer ${tok(IDS.clientLearner)}`).send({ title: 'Q1' })).status, 403);
    assert.equal((await req.post(`/api/consulting/admin/quiz-attempts/${IDS.attempt1}/grade`).set('Authorization', `Bearer ${tok(IDS.clientLearner)}`).send({ grades: [] })).status, 403);
  });

  test('Quiz creation, submission & grading schemas strictly reject invalid percentages, spoofed userId/score, and empty payloads (422)', async () => {
    const req = request(app);
    const sa = tok(IDS.superAdmin);
    const learner = tok(IDS.clientLearner);

    // Invalid passingPercentage > 100
    assert.equal(
      (await req.post(`/api/consulting/admin/courses/${IDS.course1}/quizzes`).set('Authorization', `Bearer ${sa}`).send({ title: 'Bad Pass', passingPercentage: 150 })).status,
      422,
    );

    // Learner attempting to spoof score/passed/userId in startAttempt or submitAttempt
    assert.equal(
      (await req.post(`/api/consulting/client/training/quizzes/${IDS.quiz1}/attempts`).set('Authorization', `Bearer ${learner}`).send({ userId: IDS.superAdmin })).status,
      422,
    );
    assert.equal(
      (await req.post(`/api/consulting/client/training/quiz-attempts/${IDS.attempt1}/submit`).set('Authorization', `Bearer ${learner}`).send({ answers: [], passed: true, percentage: 100 })).status,
      422,
    );

    // Manual grading requires non-empty grades array
    assert.equal(
      (await req.post(`/api/consulting/admin/quiz-attempts/${IDS.attempt1}/grade`).set('Authorization', `Bearer ${tok(IDS.trainer)}`).send({ grades: [] })).status,
      422,
    );
  });
});

describe('D4-MP5 Quiz Lifecycle Part B: Full MySQL (beaumont_test) E2E Quiz & Grading Verification', () => {
  let probe = { ready: false, reason: 'not probed' };
  let ctx = null;

  before(async () => {
    probe = await probeIsolatedTestDb();
    if (probe.ready) ctx = await setupDocuments();
  });

  after(async () => {
    if (ctx) await ctx.teardown();
  });

  test('B1: quiz creation, answer-key concealment, start/submit/grade, double-submit 409, attempt limit 409 & DB persistence', async (t) => {
    if (!probe.ready) return t.skip(`BLOCKED: ${probe.reason}`);
    const admin = ctx.as('admin');
    const learner = ctx.as('clientAdminA');

    const course = await admin.post('/admin/courses', { title: 'Quiz E2E Course', status: 'active' });
    assert.equal(course.status, 201);
    const courseId = course.body.data.id;

    const quiz = await admin.post(`/admin/courses/${courseId}/quizzes`, {
      title: 'Final Assessment',
      passingPercentage: 100,
      maxAttempts: 1,
      status: 'active',
      showResultsImmediately: true,
      showCorrectAnswersAfterSubmit: false,
    });
    assert.equal(quiz.status, 201);
    const quizId = quiz.body.data.id;

    const q1 = await admin.post(`/admin/quizzes/${quizId}/questions`, {
      questionType: 'single_choice',
      questionText: '2 + 2 = ?',
      marks: 1,
      options: [
        { optionText: '3', isCorrect: false },
        { optionText: '4', isCorrect: true },
      ],
    });
    assert.equal(q1.status, 201);
    const rightOptId = q1.body.data.options.find((o) => o.isCorrect).id;

    // Start attempt -> must NOT leak isCorrect in options
    const started = await learner.post(`/client/training/quizzes/${quizId}/attempts`, { idempotencyKey: 'mp5-q1' });
    assert.equal(started.status, 201);
    assert.equal(started.body.data.questions[0].options.some((o) => 'isCorrect' in o), false);

    // Submit correct answer -> 100% pass persisted
    const attemptId = started.body.data.id;
    const sub = await learner.post(`/client/training/quiz-attempts/${attemptId}/submit`, {
      answers: [{ questionId: q1.body.data.id, selectedOptionIds: [rightOptId] }],
    });
    assert.equal(sub.status, 200);
    assert.equal(sub.body.data.passed, true);
    assert.equal(sub.body.data.percentage, 100);

    // Double submit -> 409
    assert.equal((await learner.post(`/client/training/quiz-attempts/${attemptId}/submit`, { answers: [] })).status, 409);

    // Exceed maxAttempts -> 409
    assert.equal((await learner.post(`/client/training/quizzes/${quizId}/attempts`, {})).status, 409);

    const row = await ctx.db.findOne('ct_quiz_attempts', { id: attemptId });
    assert.equal(row.status, 'submitted');
    assert.equal(Boolean(row.passed), true);
  });
});
