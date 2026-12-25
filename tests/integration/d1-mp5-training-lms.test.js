'use strict';

// D1-MP5: Training LMS Backend — Courses, Categories, Modules, Lessons,
// Secure Lesson Materials, and Online Quiz Engine (grading, secrecy, concurrency, privacy, isolation).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { assignCourse } = require('../helpers/learnerAccess');
const { fixtures } = require('../helpers/documents.helper');
const { newId, nowSql } = require('../../src/core/utils');
const { resetUploadLimits } = require('../../src/modules/consulting/documents/uploadRateLimit');

let ctx;
let storageDir;
let prevStorageRoot;
let learnerA1;
let learnerA2;
let learnerB1;

let categoryId;
let prereqCourseId;
let courseId;
let draftCourseId;
let module1Id;
let module2Id;
let lesson1Id;
let draftLessonId;
let orgASharedMatId;
let orgAInternalMatId;
let quizId;
let qSingle;
let qMulti;
let qBool;
let shortQuizId;

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-lms-test-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;
  resetUploadLimits();

  ctx = await setup();
  const t = nowSql();

  async function addLearner(key, orgId, email) {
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
      id: newId(),
      organisation_id: orgId,
      user_id: row.id,
      role: 'client_learner',
      created_at: t,
      updated_at: t,
    });
    ctx.users[key] = row;
    return row;
  }

  learnerA1 = await addLearner('learnerA1', ctx.orgs.A.id, 'learner-a1@test.example');
  learnerA2 = await addLearner('learnerA2', ctx.orgs.A.id, 'learner-a2@test.example');
  learnerB1 = await addLearner('learnerB1', ctx.orgs.B.id, 'learner-b1@test.example');
});

after(async () => {
  resetUploadLimits();
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('LMS categories & courses: CRUD, duplicate code/slug 409, prerequisite cycle check, lifecycle & visibility', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/course-categories')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/training/categories')).status, 401);

  // Trainer and client cannot create categories or courses.
  assert.equal((await ctx.as('trainer').post('/admin/course-categories', { name: 'Nope' })).status, 403);
  assert.equal((await ctx.as('learnerA1').post('/admin/courses', { title: 'Nope' })).status, 403);

  const catRes = await ctx.as('admin').post('/admin/course-categories', {
    name: 'Mandatory Training',
    description: 'Core mandatory courses',
    sortOrder: 1,
  });
  assert.equal(catRes.status, 201);
  assert.equal(catRes.body.data.slug, 'mandatory-training');
  categoryId = catRes.body.data.id;

  // Duplicate slug -> 409.
  assert.equal((await ctx.as('admin').post('/admin/course-categories', {
    name: 'Mandatory Copy',
    slug: 'mandatory-training',
  })).status, 409);

  // Inactive category hidden from clients.
  await ctx.as('admin').post('/admin/course-categories', { name: 'Hidden Cat', isActive: false });
  const clientCats = await ctx.as('learnerA1').get('/client/training/categories');
  assert.equal(clientCats.status, 200);
  assert.deepEqual(clientCats.body.data.map((c) => c.id), [categoryId]);

  // Create prerequisite course (draft first).
  const preRes = await ctx.as('admin').post('/admin/courses', {
    code: 'IND-101',
    title: 'Care Induction',
    categoryId,
    courseType: 'mandatory',
    difficultyLevel: 'beginner',
    durationMinutes: 60,
    status: 'draft',
  });
  assert.equal(preRes.status, 201);
  assert.equal(preRes.body.data.status, 'draft');
  assert.equal(preRes.body.data.isMandatory, true);
  assert.equal(preRes.body.data.category, 'Mandatory Training');
  prereqCourseId = preRes.body.data.id;

  // Duplicate course code -> 409.
  assert.equal((await ctx.as('admin').post('/admin/courses', {
    code: 'IND-101',
    title: 'Duplicate Code Course',
  })).status, 409);

  // Draft course hidden from clients.
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${prereqCourseId}`)).status, 404);
  const clientListBefore = await ctx.as('learnerA1').get('/client/training/courses');
  assert.equal(clientListBefore.body.data.length, 0);

  // Publish prerequisite course.
  const pubPre = await ctx.as('admin').post(`/admin/courses/${prereqCourseId}/publish`);
  assert.equal(pubPre.status, 200);
  assert.equal(pubPre.body.data.status, 'active');
  assert.ok(pubPre.body.data.publishedAt);

  // Create main course referencing prerequisite.
  const cRes = await ctx.as('admin').post('/admin/courses', {
    code: 'SG-201',
    title: 'Safeguarding Level 2 LMS',
    description: 'Interactive safeguarding training',
    learningObjectives: 'Apply safeguarding duties',
    categoryId,
    courseType: 'compliance',
    isMandatory: true,
    difficultyLevel: 'intermediate',
    prerequisiteCourseId: prereqCourseId,
    durationMinutes: 90,
    status: 'draft',
  });
  assert.equal(cRes.status, 201);
  courseId = cRes.body.data.id;

  // Self-prerequisite -> 422; circular prerequisite -> 409.
  assert.equal((await ctx.as('admin').patch(`/admin/courses/${courseId}`, { prerequisiteCourseId: courseId })).status, 422);
  assert.equal((await ctx.as('admin').patch(`/admin/courses/${prereqCourseId}`, { prerequisiteCourseId: courseId })).status, 409);

  // Publish main course & create a separate draft course.
  await ctx.as('admin').post(`/admin/courses/${courseId}/publish`);
  draftCourseId = (await ctx.as('admin').post('/admin/courses', {
    code: 'DRF-001',
    title: 'Draft Only Course',
    status: 'draft',
  })).body.data.id;

  // Learners reach only assigned courses.
  for (const key of ['learnerA1', 'learnerA2', 'learnerB1']) await assignCourse(ctx, key, courseId);
  await assignCourse(ctx, 'learnerA1', draftCourseId);

  // Client filter works and excludes draft courses.
  const filtered = await ctx.as('learnerA1').get(`/client/training/courses?isMandatory=true&difficultyLevel=intermediate&categoryId=${categoryId}`);
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.body.data.map((c) => c.id), [courseId]);
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${draftCourseId}`)).status, 404);
});

test('LMS modules, lessons & secure materials: ordering, URL safety, private download headers & tenant isolation', async () => {
  // Modules CRUD + reorder.
  module1Id = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, {
    title: 'Module 1: Foundations',
    sortOrder: 0,
    isPublished: true,
  })).body.data.id;
  module2Id = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, {
    title: 'Module 2: Escalation',
    sortOrder: 1,
    isPublished: false,
  })).body.data.id;

  const reordered = await ctx.as('admin').put(`/admin/courses/${courseId}/modules/reorder`, {
    moduleIds: [module2Id, module1Id],
  });
  assert.equal(reordered.status, 200);
  assert.deepEqual(reordered.body.data.map((m) => m.id), [module2Id, module1Id]);
  // Reorder back to logical order.
  await ctx.as('admin').put(`/admin/courses/${courseId}/modules/reorder`, { moduleIds: [module1Id, module2Id] });

  // Trainer cannot mutate modules/lessons.
  assert.equal((await ctx.as('trainer').post(`/admin/courses/${courseId}/modules`, { title: 'Nope' })).status, 403);

  // Reject dangerous javascript: URL in external_link lesson.
  assert.equal((await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${module1Id}/lessons`, {
    title: 'Bad Link',
    contentType: 'external_link',
    externalUrl: 'javascript:alert(1)',
  })).status, 422);

  // Create published PDF lesson and unpublished draft lesson.
  lesson1Id = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${module1Id}/lessons`, {
    title: 'Core Safeguarding Handbook',
    contentType: 'pdf',
    textContent: 'Read the attached handbook before taking the quiz.',
    durationMinutes: 15,
    isPublished: true,
  })).body.data.id;

  draftLessonId = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${module1Id}/lessons`, {
    title: 'Draft Lesson',
    contentType: 'text',
    textContent: 'Secret draft notes',
    isPublished: false,
  })).body.data.id;

  // Upload shared private PDF material for Org A via D3 documents pipeline.
  const adminToken = await ctx.token('admin');
  const upShared = await ctx.request()
    .post(`/api/consulting/admin/courses/${courseId}/lessons/${lesson1Id}/materials/upload`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('safeguarding-org-a'), { filename: 'SafeguardingA.pdf', contentType: 'application/pdf' })
    .field('organisationId', ctx.orgs.A.id)
    .field('title', 'Org A Shared Handbook')
    .field('visibility', 'shared');
  assert.equal(upShared.status, 201);
  assert.equal(upShared.body.data.storageKey, undefined);
  assert.equal(upShared.body.data.organisationId, ctx.orgs.A.id);
  orgASharedMatId = upShared.body.data.id;

  // Upload internal material for Org A (must stay hidden from clients!).
  const upInternal = await ctx.request()
    .post(`/api/consulting/admin/courses/${courseId}/lessons/${lesson1Id}/materials/upload`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('internal-trainer-guide'), { filename: 'TrainerGuide.pdf', contentType: 'application/pdf' })
    .field('organisationId', ctx.orgs.A.id)
    .field('title', 'Trainer Only Guide')
    .field('visibility', 'internal');
  assert.equal(upInternal.status, 201);
  orgAInternalMatId = upInternal.body.data.id;

  // Add global external_link material (visible to all orgs).
  const extMat = await ctx.as('admin').post(`/admin/courses/${courseId}/lessons/${lesson1Id}/materials`, {
    materialType: 'external_link',
    title: 'CQC Guidance',
    externalUrl: 'https://www.cqc.org.uk/guidance-providers',
  });
  assert.equal(extMat.status, 201);

  // Client learner in Org A sees published module/lesson + shared Org A doc + global link ONLY.
  const detailA = await ctx.as('learnerA1').get(`/client/training/courses/${courseId}`);
  assert.equal(detailA.status, 200);
  assert.deepEqual(detailA.body.data.modules.map((m) => m.id), [module1Id]); // module2 unpublished -> hidden
  assert.deepEqual(detailA.body.data.modules[0].lessons.map((l) => l.id), [lesson1Id]); // draftLesson hidden
  const matIdsA = detailA.body.data.modules[0].lessons[0].materials.map((m) => m.id);
  assert.ok(matIdsA.includes(orgASharedMatId));
  assert.ok(matIdsA.includes(extMat.body.data.id));
  assert.ok(!matIdsA.includes(orgAInternalMatId), 'internal lesson material must be hidden from clients');

  // Client learner in Org B sees global link ONLY (never Org A's private document!).
  const lessonB = await ctx.as('learnerB1').get(`/client/training/courses/${courseId}/lessons/${lesson1Id}`);
  assert.equal(lessonB.status, 200);
  assert.deepEqual(lessonB.body.data.materials.map((m) => m.id), [extMat.body.data.id]);
  assert.equal((await ctx.as('learnerB1').get(`/client/training/courses/${courseId}/lessons/${draftLessonId}`)).status, 404);

  // Authorized learner A downloads Org A shared lesson material with strict headers.
  const dlTokenA = await ctx.token('learnerA1');
  const dlRes = await ctx.request()
    .get(`/api/consulting/client/training/courses/${courseId}/lessons/${lesson1Id}/materials/${orgASharedMatId}/download`)
    .set('Authorization', `Bearer ${dlTokenA}`)
    .buffer(true)
    .parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
  assert.equal(dlRes.status, 200);
  assert.deepEqual(dlRes.body, fixtures.pdf('safeguarding-org-a'));
  assert.match(dlRes.headers['content-disposition'], /^attachment;/);
  assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(dlRes.headers['cache-control'], 'private, no-store');
  assert.match(dlRes.headers['content-security-policy'], /sandbox/);

  // Learner A CANNOT download internal material or general /client/documents; Learner B CANNOT download Org A material.
  const dlTokenB = await ctx.token('learnerB1');
  assert.equal((await ctx.request()
    .get(`/api/consulting/client/training/courses/${courseId}/lessons/${lesson1Id}/materials/${orgAInternalMatId}/download`)
    .set('Authorization', `Bearer ${dlTokenA}`)).status, 404);
  assert.equal((await ctx.request()
    .get(`/api/consulting/client/training/courses/${courseId}/lessons/${lesson1Id}/materials/${orgASharedMatId}/download`)
    .set('Authorization', `Bearer ${dlTokenB}`)).status, 404);
  assert.equal((await ctx.as('learnerA1').get('/client/documents')).status, 403);
});

test('LMS quiz engine: validation, answer-key secrecy, server grading, concurrency, expiry, privacy & short answer', async () => {
  const qRes = await ctx.as('admin').post(`/admin/courses/${courseId}/quizzes`, {
    title: 'Safeguarding Assessment',
    lessonId: lesson1Id,
    passingPercentage: 70,
    maxAttempts: 2,
    timeLimitMinutes: 30,
    shuffleQuestions: true,
    showResultsImmediately: true,
    showCorrectAnswersAfterSubmit: true,
    status: 'draft',
  });
  assert.equal(qRes.status, 201);
  quizId = qRes.body.data.id;

  // Invalid question definitions rejected (422).
  assert.equal((await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Bad single choice',
    questionType: 'single_choice',
    options: [{ optionText: 'A', isCorrect: true }, { optionText: 'B', isCorrect: true }],
  })).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Bad true false',
    questionType: 'true_false',
    options: [{ optionText: 'Only one', isCorrect: true }],
  })).status, 422);

  // Add single_choice (2 marks), multiple_choice (4 marks), true_false (4 marks) => total 10 marks.
  qSingle = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Who is the designated lead?',
    questionType: 'single_choice',
    marks: 2,
    explanation: 'The DSL handles safeguarding referrals.',
    options: [
      { optionText: 'Designated Safeguarding Lead', isCorrect: true },
      { optionText: 'External Courier', isCorrect: false },
    ],
  })).body.data;

  qMulti = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Select ALL signs of neglect:',
    questionType: 'multiple_choice',
    marks: 4,
    options: [
      { optionText: 'Poor hygiene', isCorrect: true },
      { optionText: 'Malnutrition', isCorrect: true },
      { optionText: 'Routine check-ups', isCorrect: false },
    ],
  })).body.data;

  qBool = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Concerns should be documented promptly.',
    questionType: 'true_false',
    marks: 4,
    options: [
      { optionText: 'True', isCorrect: true },
      { optionText: 'False', isCorrect: false },
    ],
  })).body.data;

  // Draft quiz invisible to clients.
  assert.equal((await ctx.as('learnerA1').get(`/client/training/quizzes/${quizId}`)).status, 404);

  // Activate quiz.
  await ctx.as('admin').patch(`/admin/quizzes/${quizId}`, { status: 'active' });

  // Answer-key secrecy: learner AND trainer must NOT see isCorrect or explanation.
  const trainerQuiz = await ctx.as('trainer').get(`/admin/quizzes/${quizId}`);
  assert.equal(trainerQuiz.status, 200);
  assert.equal(JSON.stringify(trainerQuiz.body).includes('isCorrect'), false);
  assert.equal(JSON.stringify(trainerQuiz.body).includes('DSL handles safeguarding'), false);

  const clientQuiz = await ctx.as('learnerA1').get(`/client/training/quizzes/${quizId}`);
  assert.equal(clientQuiz.status, 200);
  assert.equal(clientQuiz.body.data.attemptsUsed, 0);
  assert.equal(clientQuiz.body.data.attemptsRemaining, 2);
  assert.equal(JSON.stringify(clientQuiz.body).includes('isCorrect'), false);
  assert.equal(JSON.stringify(clientQuiz.body).includes('DSL handles safeguarding'), false);

  // Idempotent startAttempt returns same attempt on repeat key.
  const start1 = await ctx.as('learnerA1').post(`/client/training/quizzes/${quizId}/attempts`, { idempotencyKey: 'idem-1' });
  assert.equal(start1.status, 201);
  const start1Repeat = await ctx.as('learnerA1').post(`/client/training/quizzes/${quizId}/attempts`, { idempotencyKey: 'idem-1' });
  assert.equal(start1Repeat.status, 200);
  assert.equal(start1Repeat.body.data.id, start1.body.data.id);
  assert.equal(JSON.stringify(start1.body).includes('isCorrect'), false);
  const attempt1Id = start1.body.data.id;

  // Mass-assignment rejected (422).
  assert.equal((await ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt1Id}/submit`, {
    answers: [],
    passed: true,
  })).status, 422);

  // Invalid option ID / duplicate question ID rejected (422).
  const singleCorrectOpt = qSingle.options.find((o) => o.isCorrect).id;
  const multiCorrectOpts = qMulti.options.filter((o) => o.isCorrect).map((o) => o.id);
  const boolCorrectOpt = qBool.options.find((o) => o.isCorrect).id;
  const boolWrongOpt = qBool.options.find((o) => !o.isCorrect).id;

  assert.equal((await ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt1Id}/submit`, {
    answers: [{ questionId: qSingle.id, selectedOptionIds: [boolCorrectOpt] }],
  })).status, 422);
  assert.equal((await ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt1Id}/submit`, {
    answers: [
      { questionId: qSingle.id, selectedOptionIds: [singleCorrectOpt] },
      { questionId: qSingle.id, selectedOptionIds: [singleCorrectOpt] },
    ],
  })).status, 422);

  // Submit attempt 1 with reversed multiple_choice order -> full 10/10 = 100%, passed!
  const sub1 = await ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt1Id}/submit`, {
    answers: [
      { questionId: qSingle.id, selectedOptionIds: [singleCorrectOpt] },
      { questionId: qMulti.id, selectedOptionIds: [...multiCorrectOpts].reverse() },
      { questionId: qBool.id, selectedOptionIds: [boolCorrectOpt] },
    ],
  });
  assert.equal(sub1.status, 200);
  assert.equal(sub1.body.data.status, 'submitted');
  assert.equal(sub1.body.data.awardedMarks, 10);
  assert.equal(sub1.body.data.totalMarks, 10);
  assert.equal(sub1.body.data.percentage, 100);
  assert.equal(sub1.body.data.passed, true);
  assert.ok(sub1.body.data.answers.some((a) => a.explanation === 'The DSL handles safeguarding referrals.'));

  // Duplicate submission -> 409.
  assert.equal((await ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt1Id}/submit`, { answers: [] })).status, 409);

  // Cannot mutate question options once answers exist (409).
  assert.equal((await ctx.as('admin').patch(`/admin/quizzes/${quizId}/questions/${qSingle.id}`, {
    options: [{ optionText: 'New', isCorrect: true }, { optionText: 'Other', isCorrect: false }],
  })).status, 409);

  // Learner A2 and Learner B1 CANNOT view or submit Learner A1's attempt (404).
  assert.equal((await ctx.as('learnerA2').get(`/client/training/quiz-attempts/${attempt1Id}`)).status, 404);
  assert.equal((await ctx.as('learnerB1').get(`/client/training/quiz-attempts/${attempt1Id}`)).status, 404);

  // Concurrent startAttempt protection: maxAttempts = 2, 1 already used -> 2 parallel starts yields EXACTLY 1 success + 1 conflict (409).
  const [c1, c2] = await Promise.all([
    ctx.as('learnerA1').post(`/client/training/quizzes/${quizId}/attempts`, {}),
    ctx.as('learnerA1').post(`/client/training/quizzes/${quizId}/attempts`, {}),
  ]);
  const startStatuses = [c1.status, c2.status].sort();
  assert.deepEqual(startStatuses, [201, 409]);
  const attempt2Id = (c1.status === 201 ? c1 : c2).body.data.id;

  // Concurrent submission on attempt 2 (failing score 2/10 = 20%): exactly 1 succeeds (200), 1 fails (409).
  const [s1, s2] = await Promise.all([
    ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt2Id}/submit`, {
      answers: [
        { questionId: qSingle.id, selectedOptionIds: [singleCorrectOpt] },
        { questionId: qBool.id, selectedOptionIds: [boolWrongOpt] },
      ],
    }),
    ctx.as('learnerA1').post(`/client/training/quiz-attempts/${attempt2Id}/submit`, { answers: [] }),
  ]);
  assert.deepEqual([s1.status, s2.status].sort(), [200, 409]);
  const winSub = s1.status === 200 ? s1 : s2;
  if (winSub === s1) {
    assert.equal(winSub.body.data.awardedMarks, 2);
    assert.equal(winSub.body.data.percentage, 20);
    assert.equal(winSub.body.data.passed, false);
  } else {
    assert.equal(winSub.body.data.awardedMarks, 0);
    assert.equal(winSub.body.data.passed, false);
  }

  // Server-side expiry test on learnerA2.
  const expStart = await ctx.as('learnerA2').post(`/client/training/quizzes/${quizId}/attempts`, {});
  assert.equal(expStart.status, 201);
  const expAttemptId = expStart.body.data.id;
  await ctx.db.update('ct_quiz_attempts', { id: expAttemptId }, { expires_at: '2020-01-01 00:00:00.000' });
  assert.equal((await ctx.as('learnerA2').post(`/client/training/quiz-attempts/${expAttemptId}/submit`, { answers: [] })).status, 409);
  const expGet = await ctx.as('learnerA2').get(`/client/training/quiz-attempts/${expAttemptId}`);
  assert.equal(expGet.body.data.status, 'expired');

  // Short-answer quiz -> pending_manual_review (never faked as auto-graded pass/fail!).
  shortQuizId = (await ctx.as('admin').post(`/admin/courses/${courseId}/quizzes`, {
    title: 'Reflection Quiz',
    passingPercentage: 80,
    showResultsImmediately: true,
    showCorrectAnswersAfterSubmit: false,
    status: 'active',
  })).body.data.id;
  const qShort = (await ctx.as('admin').post(`/admin/quizzes/${shortQuizId}/questions`, {
    questionText: 'Explain how you would escalate a concern.',
    questionType: 'short_answer',
    marks: 5,
  })).body.data;
  const saStart = await ctx.as('learnerB1').post(`/client/training/quizzes/${shortQuizId}/attempts`, {});
  const saSub = await ctx.as('learnerB1').post(`/client/training/quiz-attempts/${saStart.body.data.id}/submit`, {
    answers: [{ questionId: qShort.id, textAnswer: 'Inform the DSL immediately and document facts.' }],
  });
  assert.equal(saSub.status, 200);
  assert.equal(saSub.body.data.status, 'pending_manual_review');
  assert.equal(saSub.body.data.percentage, null);
  assert.equal(saSub.body.data.passed, null);
  assert.equal(saSub.body.data.answers[0].requiresManualReview, true);

  // Admin attempt listing scoped by org for consultant (assigned to Org A only).
  const consAttempts = await ctx.as('consultantA').get(`/admin/quizzes/${shortQuizId}/attempts`);
  assert.equal(consAttempts.status, 200);
  assert.equal(consAttempts.body.data.length, 0); // Org B learner hidden from consultant A
  const adminAttempts = await ctx.as('admin').get(`/admin/quizzes/${shortQuizId}/attempts`);
  assert.equal(adminAttempts.body.data.length, 1);

  // Result hiding check when showResultsImmediately=false.
  await ctx.as('admin').patch(`/admin/quizzes/${quizId}`, { showResultsImmediately: false });
  const hiddenView = await ctx.as('learnerA1').get(`/client/training/quiz-attempts/${attempt1Id}`);
  assert.equal(hiddenView.status, 200);
  assert.equal(hiddenView.body.data.resultsHidden, true);
  assert.equal(hiddenView.body.data.percentage, undefined);
  assert.equal(hiddenView.body.data.passed, undefined);

  // Archiving course hides it from active client list & blocks new attempts, while preserving historical attempts.
  const arch = await ctx.as('admin').post(`/admin/courses/${courseId}/archive`);
  assert.equal(arch.status, 200);
  assert.equal(arch.body.data.status, 'archived');
  assert.equal((await ctx.as('learnerA1').get(`/client/training/courses/${courseId}`)).status, 404);
  assert.equal((await ctx.as('learnerB1').post(`/client/training/quizzes/${quizId}/attempts`, {})).status, 404);
  const hist = await ctx.as('learnerA1').get(`/client/training/quizzes/${quizId}/attempts`);
  assert.equal(hist.status, 200);
  assert.equal(hist.body.data.length, 2);
});
