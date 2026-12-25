'use strict';

// D1-MP9: LMS structure, safe deletion, manual grading of short answers, and protected playback
// (short-lived tokens, byte ranges, live access re-checks). Builds on the D1-MP5 LMS engine.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const jwt = require('jsonwebtoken');
const { setup, closeDb } = require('../helpers/setup');
const { assignCourse } = require('../helpers/learnerAccess');
const { fixtures } = require('../helpers/documents.helper');
const { newId, nowSql } = require('../../src/core/utils');
const env = require('../../src/config/environment');
const { resetUploadLimits } = require('../../src/modules/consulting/documents/uploadRateLimit');

let ctx;
let storageDir;
let prevStorageRoot;

// Course used for the learner-facing parts (active, published module and lesson).
let liveCourseId;
let liveModuleId;
let liveLessonId;
let sharedMaterialId;
let sharedDocumentId;
let sharedPdf;
let internalMaterialId;

function binaryParser(res, cb) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

async function auditCount(action, entityId, like = null) {
  const rows = await ctx.db.query(ctx.db.sql`
    SELECT metadata FROM ct_audit_log WHERE action = ${action} AND entity_id = ${entityId}`);
  return like ? rows.filter((r) => String(r.metadata || '').includes(like)).length : rows.length;
}

async function uploadMaterial(courseId, lessonId, label, visibility) {
  const adminToken = await ctx.token('admin');
  const buffer = fixtures.pdf(label);
  const res = await ctx.request()
    .post(`/api/consulting/admin/courses/${courseId}/lessons/${lessonId}/materials/upload`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', buffer, { filename: `${label}.pdf`, contentType: 'application/pdf' })
    .field('organisationId', ctx.orgs.A.id)
    .field('title', label)
    .field('visibility', visibility);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return { material: res.body.data, buffer };
}

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mp9-test-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;
  resetUploadLimits();

  ctx = await setup();
  const t = nowSql();
  async function addLearner(key, orgId) {
    const row = {
      id: newId(),
      email: `${key.toLowerCase()}@test.example`,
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
  }
  await addLearner('learnerA1', ctx.orgs.A.id);
  await addLearner('learnerA2', ctx.orgs.A.id);
  await addLearner('learnerA3', ctx.orgs.A.id);
  await addLearner('learnerB1', ctx.orgs.B.id);

  // Live course: active, one published module and one published lesson with Org A materials.
  liveCourseId = (await ctx.as('admin').post('/admin/courses', {
    code: 'MP9-LIVE',
    title: 'Infection Control',
    courseType: 'mandatory',
    status: 'active',
  })).body.data.id;
  for (const key of ['learnerA1', 'learnerA2', 'learnerA3', 'learnerB1']) await assignCourse(ctx, key, liveCourseId);
  liveModuleId = (await ctx.as('admin').post(`/admin/courses/${liveCourseId}/modules`, {
    title: 'Module 1', isPublished: true,
  })).body.data.id;
  liveLessonId = (await ctx.as('admin').post(`/admin/courses/${liveCourseId}/modules/${liveModuleId}/lessons`, {
    title: 'Hand hygiene video', contentType: 'video', durationMinutes: 12, isPublished: true,
  })).body.data.id;

  const shared = await uploadMaterial(liveCourseId, liveLessonId, 'playback-org-a', 'shared');
  sharedMaterialId = shared.material.id;
  sharedDocumentId = shared.material.documentId;
  sharedPdf = shared.buffer;
  internalMaterialId = (await uploadMaterial(liveCourseId, liveLessonId, 'internal-org-a', 'internal')).material.id;
});

after(async () => {
  resetUploadLimits();
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('structure: quiz lesson type, material type rules, and lessons move only inside their own course', async () => {
  const courseId = (await ctx.as('admin').post('/admin/courses', { code: 'MP9-S1', title: 'Structure A' })).body.data.id;
  const otherCourseId = (await ctx.as('admin').post('/admin/courses', { code: 'MP9-S2', title: 'Structure B' })).body.data.id;
  const m1 = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, { title: 'M1' })).body.data.id;
  const m2 = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, { title: 'M2' })).body.data.id;
  const otherModule = (await ctx.as('admin').post(`/admin/courses/${otherCourseId}/modules`, { title: 'X1' })).body.data.id;

  // "quiz" is a valid lesson type.
  const quizLesson = await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${m1}/lessons`, {
    title: 'Knowledge check', contentType: 'quiz',
  });
  assert.equal(quizLesson.status, 201);
  assert.equal(quizLesson.body.data.contentType, 'quiz');

  // ...but not a material type.
  const lesson = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${m1}/lessons`, {
    title: 'Reading', contentType: 'text', textContent: 'Read this.',
  })).body.data.id;
  assert.equal((await ctx.as('admin').post(`/admin/courses/${courseId}/lessons/${lesson}/materials`, {
    materialType: 'quiz', title: 'Nope', externalUrl: 'https://example.com/a',
  })).status, 422);

  // A material cannot be both a private document and a public URL.
  assert.equal((await ctx.as('admin').post(`/admin/courses/${courseId}/lessons/${lesson}/materials`, {
    materialType: 'pdf', title: 'Both', documentId: sharedDocumentId, externalUrl: 'https://example.com/b',
  })).status, 422);

  // A document-backed material cannot be given a public URL later either.
  assert.equal((await ctx.as('admin').patch(
    `/admin/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}`,
    { externalUrl: 'https://example.com/leak' },
  )).status, 422);

  // Moving a lesson to another course's module is refused; moving inside the course works.
  assert.equal((await ctx.as('admin').patch(`/admin/courses/${courseId}/lessons/${lesson}`, { moduleId: otherModule })).status, 404);
  const moved = await ctx.as('admin').patch(`/admin/courses/${courseId}/lessons/${lesson}`, { moduleId: m2 });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.data.moduleId, m2);
  const tree = (await ctx.as('admin').get(`/admin/courses/${courseId}/modules`)).body.data;
  assert.deepEqual(tree.find((m) => m.id === m2).lessons.map((l) => l.id), [lesson]);
  assert.equal(tree.find((m) => m.id === m1).lessons.some((l) => l.id === lesson), false);
});

test('safe deletion: modules, lessons and materials are deleted only when nothing depends on them', async () => {
  const courseId = (await ctx.as('admin').post('/admin/courses', { code: 'MP9-D1', title: 'Deletion' })).body.data.id;
  const mod = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules`, { title: 'Doomed' })).body.data.id;
  const lesson = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${mod}/lessons`, {
    title: 'Doomed lesson', contentType: 'text', textContent: 'x',
  })).body.data.id;
  const quizLesson = (await ctx.as('admin').post(`/admin/courses/${courseId}/modules/${mod}/lessons`, {
    title: 'Quiz lesson', contentType: 'quiz',
  })).body.data.id;
  const { material } = await uploadMaterial(courseId, lesson, 'doomed-material', 'shared');
  const quizId = (await ctx.as('admin').post(`/admin/courses/${courseId}/quizzes`, {
    title: 'Lesson quiz', lessonId: quizLesson,
  })).body.data.id;

  // Only course managers may delete.
  for (const who of ['trainer', 'consultantA', 'learnerA1']) {
    assert.equal((await ctx.as(who).delete(`/admin/courses/${courseId}/modules/${mod}`)).status, 403, who);
  }

  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/modules/${mod}`)).status, 409);
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${lesson}`)).status, 409);
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${quizLesson}`)).status, 409);

  // Removing a material removes the link only; the document itself is kept.
  const removed = await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${lesson}/materials/${material.id}`);
  assert.equal(removed.status, 200);
  assert.deepEqual(removed.body.data, { id: material.id, deleted: true });
  assert.ok(await ctx.db.findOne('ct_documents', { id: material.documentId }), 'document must be kept');
  assert.equal(await ctx.db.count('ct_lesson_materials', { id: material.id }), 0);

  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${lesson}`)).status, 200);
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}`)).status, 200);
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${quizLesson}`)).status, 200);
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/modules/${mod}`)).status, 200);

  // Gone means gone; a second delete is a plain 404.
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/modules/${mod}`)).status, 404);
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/lessons/${lesson}`)).status, 404);

  // A module id from another course is not found through this course.
  assert.equal((await ctx.as('admin').delete(`/admin/courses/${courseId}/modules/${liveModuleId}`)).status, 404);

  for (const [action, id] of [
    ['training.module_deleted', mod],
    ['training.lesson_deleted', lesson],
    ['training.lesson_material_removed', material.id],
    ['training.quiz_deleted', quizId],
  ]) {
    assert.equal(await auditCount(action, id), 1, action);
  }
});

test('quiz deletion: refused once learners have attempts or answers, allowed otherwise', async () => {
  // A quiz with questions but no attempts is deleted with its questions and options.
  const emptyQuiz = (await ctx.as('admin').post(`/admin/courses/${liveCourseId}/quizzes`, { title: 'Scratch quiz' })).body.data.id;
  const q1 = (await ctx.as('admin').post(`/admin/quizzes/${emptyQuiz}/questions`, {
    questionText: 'One?', questionType: 'true_false',
    options: [{ optionText: 'True', isCorrect: true }, { optionText: 'False', isCorrect: false }],
  })).body.data.id;
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${emptyQuiz}`)).status, 200);
  assert.equal(await ctx.db.count('ct_quizzes', { id: emptyQuiz }), 0);
  assert.equal(await ctx.db.count('ct_quiz_questions', { quiz_id: emptyQuiz }), 0);
  assert.equal(await ctx.db.count('ct_quiz_question_options', { question_id: q1 }), 0);

  // A live quiz that learners are taking.
  const quizId = (await ctx.as('admin').post(`/admin/courses/${liveCourseId}/quizzes`, {
    title: 'Lesson check', lessonId: liveLessonId, status: 'active',
  })).body.data.id;
  const qa = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Wash for how long?', questionType: 'single_choice',
    options: [{ optionText: '20 seconds', isCorrect: true }, { optionText: '2 seconds', isCorrect: false }],
  })).body.data;
  const attempt = (await ctx.as('learnerA2').post(`/client/training/quizzes/${quizId}/attempts`, {})).body.data;
  assert.equal(attempt.status, 'in_progress');

  // While an attempt is in progress, questions cannot be deleted.
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}/questions/${qa.id}`)).status, 409);

  const submitted = await ctx.as('learnerA2').post(`/client/training/quiz-attempts/${attempt.id}/submit`, {
    answers: [{ questionId: qa.id, selectedOptionIds: [qa.options[0].id] }],
  });
  assert.equal(submitted.status, 200);

  // Answered questions and quizzes with attempts are kept for the learner record.
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}/questions/${qa.id}`)).status, 409);
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}`)).status, 409);

  // A question nobody has answered can be deleted once no attempt is running.
  const unused = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Unused?', questionType: 'true_false',
    options: [{ optionText: 'True', isCorrect: true }, { optionText: 'False', isCorrect: false }],
  })).body.data.id;
  assert.equal((await ctx.as('trainer').delete(`/admin/quizzes/${quizId}/questions/${unused}`)).status, 403);
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}/questions/${unused}`)).status, 200);
  assert.equal((await ctx.as('admin').delete(`/admin/quizzes/${quizId}/questions/${unused}`)).status, 404);
  assert.equal(await auditCount('training.quiz_question_deleted', unused), 1);
});

test('manual grading: short answers are graded in scope, the score is final on the server, and a pass issues the certificate', async () => {
  const quizId = (await ctx.as('admin').post(`/admin/courses/${liveCourseId}/quizzes`, {
    title: 'Final assessment', status: 'active', passingPercentage: 75, showCorrectAnswersAfterSubmit: true,
  })).body.data.id;
  const single = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Best first step?', questionType: 'single_choice', marks: 2,
    options: [{ optionText: 'Wash hands', isCorrect: true }, { optionText: 'Skip', isCorrect: false }],
  })).body.data;
  const shortQ = (await ctx.as('admin').post(`/admin/quizzes/${quizId}/questions`, {
    questionText: 'Explain why gloves are not enough.', questionType: 'short_answer', marks: 2,
  })).body.data;

  async function sit(learner, correct) {
    const attempt = (await ctx.as(learner).post(`/client/training/quizzes/${quizId}/attempts`, {})).body.data;
    const res = await ctx.as(learner).post(`/client/training/quiz-attempts/${attempt.id}/submit`, {
      answers: [
        { questionId: single.id, selectedOptionIds: [single.options[correct ? 0 : 1].id] },
        { questionId: shortQ.id, textAnswer: 'Because hands get contaminated when gloves come off.' },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.status, 'pending_manual_review');
    assert.equal(res.body.data.passed, null);
    return attempt.id;
  }

  const passAttempt = await sit('learnerA1', true);

  // Permission and scope: consultants cannot grade; an unassigned trainer sees nothing; clients are refused.
  const grade = (marks) => ({ grades: [{ questionId: shortQ.id, awardedMarks: marks }] });
  assert.equal((await ctx.as('consultantA').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(2))).status, 403);
  assert.equal((await ctx.as('trainer').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(2))).status, 404);
  assert.equal((await ctx.as('learnerA1').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(2))).status, 403);

  // Validation: marks above the question maximum, unknown or auto-graded questions, duplicates, missing grades.
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(3))).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, {
    grades: [{ questionId: single.id, awardedMarks: 2 }],
  })).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, {
    grades: [{ questionId: shortQ.id, awardedMarks: 1 }, { questionId: shortQ.id, awardedMarks: 2 }],
  })).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, {
    grades: [{ questionId: newId(), awardedMarks: 1 }],
  })).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, {
    grades: [{ questionId: shortQ.id, awardedMarks: -1 }],
  })).status, 422);
  assert.equal((await ctx.db.findOne('ct_quiz_attempts', { id: passAttempt })).status, 'pending_manual_review');

  const graded = await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(2));
  assert.equal(graded.status, 200, JSON.stringify(graded.body));
  assert.equal(graded.body.data.status, 'submitted');
  assert.equal(graded.body.data.awardedMarks, 4);
  assert.equal(graded.body.data.totalMarks, 4);
  assert.equal(graded.body.data.percentage, 100);
  assert.equal(graded.body.data.passed, true);

  // Grading is final: a second grade is refused.
  assert.equal((await ctx.as('admin').post(`/admin/quiz-attempts/${passAttempt}/grade`, grade(0))).status, 409);

  // The learner now sees the final result.
  const learnerView = await ctx.as('learnerA1').get(`/client/training/quiz-attempts/${passAttempt}`);
  assert.equal(learnerView.status, 200);
  assert.equal(learnerView.body.data.status, 'submitted');
  assert.equal(learnerView.body.data.passed, true);
  assert.equal(learnerView.body.data.answers.find((a) => a.questionId === shortQ.id).awardedMarks, 2);

  // A passing course-level assessment issues the e-learning certificate, once.
  const cert = await ctx.db.findOne('ct_certificates', { source_attempt_id: passAttempt });
  assert.ok(cert, 'certificate issued after grading');
  assert.equal(cert.source, 'elearning');
  assert.equal(cert.user_id, ctx.users.learnerA1.id);

  // An assigned trainer grades inside their organisation; a failing grade issues nothing.
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });
  const failAttempt = await sit('learnerA3', false);
  const failed = await ctx.as('trainer').post(`/admin/quiz-attempts/${failAttempt}/grade`, grade(1));
  assert.equal(failed.status, 200);
  assert.equal(failed.body.data.awardedMarks, 1);
  assert.equal(failed.body.data.percentage, 25);
  assert.equal(failed.body.data.passed, false);
  assert.equal(await ctx.db.count('ct_certificates', { source_attempt_id: failAttempt }), 0);

  // The assigned trainer still cannot reach an attempt from another organisation.
  const quizB = await ctx.as('learnerB1').post(`/client/training/quizzes/${quizId}/attempts`, {});
  await ctx.as('learnerB1').post(`/client/training/quiz-attempts/${quizB.body.data.id}/submit`, {
    answers: [{ questionId: shortQ.id, textAnswer: 'B answer' }],
  });
  assert.equal((await ctx.as('trainer').post(`/admin/quiz-attempts/${quizB.body.data.id}/grade`, grade(2))).status, 404);

  assert.equal(await auditCount('training.quiz_attempt_graded', passAttempt), 1);
  assert.equal(await auditCount('training.quiz_attempt_graded', failAttempt), 1);
});

test('playback: short-lived learner token, byte ranges, no storage details, and live access re-checks', async () => {
  // Learner gets a token for a shared Org A material.
  const issued = await ctx.as('learnerA1').post(
    `/client/training/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}/playback-token`,
  );
  assert.equal(issued.status, 201);
  assert.match(issued.body.data.url, /^\/api\/consulting\/playback\/[A-Za-z0-9_\-.]+$/);
  assert.equal(issued.body.data.expiresInSeconds, 300);
  const { url } = issued.body.data;

  // Whole file, no session header needed; attachment, never cached, no referrer leak, no storage details.
  const full = await ctx.request().get(url).buffer(true).parse(binaryParser);
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, sharedPdf);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['cache-control'], 'private, no-store');
  assert.equal(full.headers['referrer-policy'], 'no-referrer');
  assert.equal(full.headers['x-content-type-options'], 'nosniff');
  assert.match(full.headers['content-disposition'], /^attachment;/);
  assert.equal(JSON.stringify(full.headers).includes(storageDir), false);
  assert.equal(JSON.stringify(full.headers).toLowerCase().includes('storage'), false);

  // Byte ranges for seeking.
  const head = await ctx.request().get(url).set('Range', 'bytes=0-9').buffer(true).parse(binaryParser);
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-range'], `bytes 0-9/${sharedPdf.length}`);
  assert.equal(head.headers['content-length'], '10');
  assert.deepEqual(head.body, sharedPdf.subarray(0, 10));

  const tail = await ctx.request().get(url).set('Range', 'bytes=-5').buffer(true).parse(binaryParser);
  assert.equal(tail.status, 206);
  assert.deepEqual(tail.body, sharedPdf.subarray(sharedPdf.length - 5));

  const beyond = await ctx.request().get(url).set('Range', `bytes=${sharedPdf.length}-`);
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers['content-range'], `bytes */${sharedPdf.length}`);

  // One audit entry per playback: the first range is logged, later ranges are not.
  const before = await auditCount('document.downloaded', sharedDocumentId, 'lesson_material_playback');
  await ctx.request().get(url).set('Range', 'bytes=10-19').buffer(true).parse(binaryParser);
  assert.equal(await auditCount('document.downloaded', sharedDocumentId, 'lesson_material_playback'), before);
  await ctx.request().get(url).set('Range', 'bytes=0-3').buffer(true).parse(binaryParser);
  assert.equal(await auditCount('document.downloaded', sharedDocumentId, 'lesson_material_playback'), before + 1);
  assert.equal(await auditCount('training.material_playback_issued', sharedMaterialId), 1);

  // Other organisations and internal documents are not reachable.
  assert.equal((await ctx.as('learnerB1').post(
    `/client/training/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}/playback-token`,
  )).status, 404);
  assert.equal((await ctx.as('learnerA1').post(
    `/client/training/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${internalMaterialId}/playback-token`,
  )).status, 404);
  assert.equal((await ctx.request().post(
    `/api/consulting/client/training/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}/playback-token`,
  )).status, 401);

  // Tokens are not interchangeable with sessions, and tampered, expired or malformed tokens fail.
  const playbackToken = url.split('/').pop();
  const sessionToken = await ctx.token('learnerA1');
  assert.equal((await ctx.request().get(`/api/consulting/playback/${sessionToken}`)).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/training/courses')
    .set('Authorization', `Bearer ${playbackToken}`)).status, 401);
  const tampered = `${playbackToken.slice(0, -2)}${playbackToken.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal((await ctx.request().get(`/api/consulting/playback/${tampered}`)).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/playback/short')).status, 422);
  const claims = jwt.decode(playbackToken);
  const expired = jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, env.jwt.secret, { algorithm: 'HS256' });
  assert.equal((await ctx.request().get(`/api/consulting/playback/${expired}`)).status, 401);

  // Access is re-checked on every use: an unpublished lesson stops playback at once.
  await ctx.as('admin').patch(`/admin/courses/${liveCourseId}/lessons/${liveLessonId}`, { isPublished: false });
  assert.equal((await ctx.request().get(url)).status, 404);
  await ctx.as('admin').patch(`/admin/courses/${liveCourseId}/lessons/${liveLessonId}`, { isPublished: true });
  assert.equal((await ctx.request().get(url)).status, 200);

  // Ending the learner's sessions (token version change) revokes outstanding playback links.
  const a2 = await ctx.as('learnerA2').post(
    `/client/training/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}/playback-token`,
  );
  assert.equal(a2.status, 201);
  assert.equal((await ctx.request().get(a2.body.data.url)).status, 200);
  await ctx.db.execute(ctx.db.sql`UPDATE ct_users SET token_version = token_version + 1 WHERE id = ${ctx.users.learnerA2.id}`);
  assert.equal((await ctx.request().get(a2.body.data.url)).status, 401);
});

test('downloads: the authenticated material download also serves byte ranges, unchanged without one', async () => {
  const base = `/courses/${liveCourseId}/lessons/${liveLessonId}/materials/${sharedMaterialId}/download`;
  const adminToken = await ctx.token('admin');
  const learnerToken = await ctx.token('learnerA1');

  const full = await ctx.request().get(`/api/consulting/admin${base}`)
    .set('Authorization', `Bearer ${adminToken}`).buffer(true).parse(binaryParser);
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, sharedPdf);
  assert.equal(full.headers['content-length'], String(sharedPdf.length));

  const ranged = await ctx.request().get(`/api/consulting/client/training${base}`)
    .set('Authorization', `Bearer ${learnerToken}`).set('Range', 'bytes=0-4').buffer(true).parse(binaryParser);
  assert.equal(ranged.status, 206);
  assert.equal(ranged.body.toString('utf8'), '%PDF-');

  // A multi-range request is answered with the whole file (ranges are optional for servers).
  const multi = await ctx.request().get(`/api/consulting/client/training${base}`)
    .set('Authorization', `Bearer ${learnerToken}`).set('Range', 'bytes=0-1,4-5').buffer(true).parse(binaryParser);
  assert.equal(multi.status, 200);
  assert.deepEqual(multi.body, sharedPdf);
});
