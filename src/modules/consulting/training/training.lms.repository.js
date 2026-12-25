'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const { learnerCourseFilter } = require('./training.access');

const { sql, empty } = db;

const CATEGORIES = 'ct_course_categories';
const MODULES = 'ct_course_modules';
const LESSONS = 'ct_course_lessons';
const LESSON_MATERIALS = 'ct_lesson_materials';
const QUIZZES = 'ct_quizzes';
const QUESTIONS = 'ct_quiz_questions';
const OPTIONS = 'ct_quiz_question_options';
const ATTEMPTS = 'ct_quiz_attempts';
const ANSWERS = 'ct_quiz_answers';

// ---- Categories -------------------------------------------------------------------------------

function listCategories({ page, pageSize, activeOnly, search }) {
  const filter = db.and(
    activeOnly === true ? sql`is_active = TRUE` : empty,
    activeOnly === false ? sql`is_active = FALSE` : empty,
    search ? sql`LOWER(name) LIKE ${db.likeContains(search.toLowerCase())} ESCAPE '!'` : empty,
  );
  return db.paginate({ from: sql`ct_course_categories`, filter, orderBy: sql`sort_order ASC, name ASC` }, { page, pageSize });
}

function listActiveCategories(c) {
  return db.query(sql`SELECT * FROM ct_course_categories WHERE is_active = TRUE ORDER BY sort_order ASC, name ASC`, c);
}

// ---- Modules, Lessons & Materials -------------------------------------------------------------

function listModulesByCourse(courseId, { publishedOnly = false } = {}, c) {
  const filter = db.and(
    sql`course_id = ${courseId}`,
    publishedOnly ? sql`is_active = TRUE AND is_published = TRUE` : empty,
  );
  return db.query(sql`SELECT * FROM ct_course_modules WHERE ${filter} ORDER BY sort_order ASC, created_at ASC`, c);
}

function listLessonsByCourse(courseId, { publishedOnly = false } = {}, c) {
  const filter = db.and(
    sql`l.course_id = ${courseId}`,
    publishedOnly ? sql`l.is_active = TRUE AND l.is_published = TRUE AND m.is_active = TRUE AND m.is_published = TRUE` : empty,
  );
  return db.query(sql`
    SELECT l.*
    FROM ct_course_lessons l
    JOIN ct_course_modules m ON m.id = l.module_id
    WHERE ${filter}
    ORDER BY l.sort_order ASC, l.created_at ASC`, c);
}

function listMaterialsByCourse(scope, courseId, { activeOnly = false, isClient = false } = {}, c) {
  // Global non-document materials (organisation_id IS NULL) are visible to all authorized callers.
  // Document-linked materials carry the owning organisation_id and MUST stay strictly isolated.
  const visibilityPart = isClient
    ? sql`((lm.document_id IS NULL AND lm.organisation_id IS NULL)
           OR (lm.organisation_id = ${scope.organisationIds[0]}
               AND d.id IS NOT NULL AND d.archived_at IS NULL AND d.visibility = 'shared'))`
    : sql`((lm.document_id IS NULL AND lm.organisation_id IS NULL)
           OR (${orgScope(scope, 'lm.organisation_id')} AND (lm.document_id IS NULL OR (d.id IS NOT NULL AND d.archived_at IS NULL))))`;

  const filter = db.and(
    sql`lm.course_id = ${courseId}`,
    activeOnly ? sql`lm.is_active = TRUE` : empty,
    visibilityPart,
  );

  // Explicit allowlist: NEVER select storage_key or storage_driver.
  return db.query(sql`
    SELECT lm.id, lm.lesson_id, lm.course_id, lm.organisation_id, lm.document_id, lm.material_type,
           lm.title, lm.description, lm.external_url, lm.sort_order, lm.is_active, lm.created_by,
           lm.created_at, lm.updated_at,
           cv.original_filename, cv.extension, cv.mime_type, cv.size_bytes,
           d.current_version_id, d.current_version_number, d.visibility AS document_visibility
    FROM ct_lesson_materials lm
    LEFT JOIN ct_documents d ON d.id = lm.document_id
    LEFT JOIN ct_document_versions cv ON cv.id = d.current_version_id
    WHERE ${filter}
    ORDER BY lm.sort_order ASC, lm.created_at ASC`, c);
}

function findLessonMaterialForAccess(scope, { courseId, lessonId, materialId, isClient = false }, c) {
  const visibilityPart = isClient
    ? sql`lm.organisation_id = ${scope.organisationIds[0]} AND d.archived_at IS NULL AND d.visibility = 'shared'
          AND co.status = 'active' AND m.is_active = TRUE AND m.is_published = TRUE
          AND l.is_active = TRUE AND l.is_published = TRUE AND lm.is_active = TRUE`
    : sql`${orgScope(scope, 'lm.organisation_id')} AND d.archived_at IS NULL`;

  const accessFilter = db.and(
    sql`lm.id = ${materialId} AND lm.lesson_id = ${lessonId} AND lm.course_id = ${courseId}`,
    visibilityPart,
    learnerCourseFilter(scope, sql`co.id`),
  );

  return db.first(sql`
    SELECT lm.id, lm.lesson_id, lm.course_id, lm.organisation_id, lm.document_id, lm.material_type, lm.title,
           d.current_version_id, d.visibility AS document_visibility
    FROM ct_lesson_materials lm
    JOIN ct_course_lessons l ON l.id = lm.lesson_id
    JOIN ct_course_modules m ON m.id = l.module_id
    JOIN ct_courses co ON co.id = lm.course_id
    JOIN ct_documents d ON d.id = lm.document_id
    WHERE ${accessFilter}
    LIMIT 1`, c);
}

// ---- Quizzes, Questions & Options -------------------------------------------------------------

function listQuizzesByCourse(courseId, { activeOnly = false } = {}, c) {
  const filter = db.and(
    sql`q.course_id = ${courseId}`,
    activeOnly ? sql`q.status = 'active'` : empty,
  );
  return db.query(sql`
    SELECT q.*,
           (SELECT COUNT(*) FROM ct_quiz_questions qq WHERE qq.quiz_id = q.id AND qq.is_active = TRUE) AS question_count,
           (SELECT COALESCE(SUM(qq.marks), 0) FROM ct_quiz_questions qq WHERE qq.quiz_id = q.id AND qq.is_active = TRUE) AS total_marks
    FROM ct_quizzes q
    WHERE ${filter}
    ORDER BY q.created_at ASC`, c);
}

function findQuizWithMeta(quizId, { activeOnly = false } = {}, c) {
  const statusPart = activeOnly ? sql`AND q.status = 'active' AND co.status = 'active'` : empty;
  return db.first(sql`
    SELECT q.*, co.title AS course_title, co.status AS course_status,
           (SELECT COUNT(*) FROM ct_quiz_questions qq WHERE qq.quiz_id = q.id AND qq.is_active = TRUE) AS question_count,
           (SELECT COALESCE(SUM(qq.marks), 0) FROM ct_quiz_questions qq WHERE qq.quiz_id = q.id AND qq.is_active = TRUE) AS total_marks
    FROM ct_quizzes q
    JOIN ct_courses co ON co.id = q.course_id
    WHERE q.id = ${quizId} ${statusPart}
    LIMIT 1`, c);
}

function listQuestionsByQuiz(quizId, { activeOnly = false } = {}, c) {
  const filter = db.and(
    sql`quiz_id = ${quizId}`,
    activeOnly ? sql`is_active = TRUE` : empty,
  );
  return db.query(sql`SELECT * FROM ct_quiz_questions WHERE ${filter} ORDER BY sort_order ASC, created_at ASC`, c);
}

function listOptionsByQuestionIds(questionIds, c) {
  if (!questionIds.length) return Promise.resolve([]);
  return db.query(sql`
    SELECT * FROM ct_quiz_question_options
    WHERE ${db.inList('question_id', questionIds)}
    ORDER BY sort_order ASC, created_at ASC`, c);
}

// ---- Attempts & Answers -----------------------------------------------------------------------

function countAttemptsForUserQuiz(quizId, userId, organisationId, c) {
  return db.count(ATTEMPTS, { quiz_id: quizId, user_id: userId, organisation_id: organisationId }, c);
}

async function maxAttemptNumber(quizId, userId, c) {
  const row = await db.first(sql`
    SELECT COALESCE(MAX(attempt_number), 0) AS max_num
    FROM ct_quiz_attempts
    WHERE quiz_id = ${quizId} AND user_id = ${userId}`, c);
  return Number(row?.max_num ?? 0);
}

function listAnswersForAttempt(attemptId, organisationId, c) {
  return db.query(sql`
    SELECT * FROM ct_quiz_answers
    WHERE attempt_id = ${attemptId} AND organisation_id = ${organisationId}`, c);
}

// D1-MP9: one attempt inside the staff member's organisation scope (out-of-scope reads as not found).
function findAttemptForStaff(scope, attemptId, c, { forUpdate = false } = {}) {
  return db.first(sql`
    SELECT * FROM ct_quiz_attempts
    WHERE id = ${attemptId} AND ${orgScope(scope, 'organisation_id')}
    LIMIT 1${forUpdate ? sql` FOR UPDATE` : empty}`, c);
}

function listAdminAttempts(scope, { page, pageSize, quizId, organisationId, userId, status }) {
  const filter = db.and(
    orgScope(scope, 'a.organisation_id'),
    sql`a.quiz_id = ${quizId}`,
    organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
    userId ? sql`a.user_id = ${userId}` : empty,
    status ? sql`a.status = ${status}` : empty,
  );
  return db.paginate({
    select: sql`a.*, u.full_name AS user_name, u.email AS user_email, o.name AS organisation_name, q.title AS quiz_title`,
    from: sql`ct_quiz_attempts a
      JOIN ct_users u ON u.id = a.user_id
      JOIN ct_organisations o ON o.id = a.organisation_id
      JOIN ct_quizzes q ON q.id = a.quiz_id`,
    filter,
    orderBy: sql`a.started_at DESC, a.attempt_number DESC`,
  }, { page, pageSize });
}

function listClientAttempts(scope, userId, { page, pageSize, courseId, quizId, status }) {
  const filter = db.and(
    sql`a.organisation_id = ${scope.organisationIds[0]}`,
    sql`a.user_id = ${userId}`,
    courseId ? sql`a.course_id = ${courseId}` : empty,
    quizId ? sql`a.quiz_id = ${quizId}` : empty,
    status ? sql`a.status = ${status}` : empty,
  );
  return db.paginate({
    select: sql`a.*, q.title AS quiz_title, q.passing_percentage, q.show_results_immediately,
                q.show_correct_answers_after_submit, co.title AS course_title`,
    from: sql`ct_quiz_attempts a
      JOIN ct_quizzes q ON q.id = a.quiz_id
      JOIN ct_courses co ON co.id = a.course_id`,
    filter,
    orderBy: sql`a.started_at DESC, a.attempt_number DESC`,
  }, { page, pageSize });
}

module.exports = {
  CATEGORIES,
  MODULES,
  LESSONS,
  LESSON_MATERIALS,
  QUIZZES,
  QUESTIONS,
  OPTIONS,
  ATTEMPTS,
  ANSWERS,
  listCategories,
  listActiveCategories,
  listModulesByCourse,
  listLessonsByCourse,
  listMaterialsByCourse,
  findLessonMaterialForAccess,
  listQuizzesByCourse,
  findQuizWithMeta,
  listQuestionsByQuiz,
  listOptionsByQuestionIds,
  countAttemptsForUserQuiz,
  maxAttemptNumber,
  listAnswersForAttempt,
  findAttemptForStaff,
  listAdminAttempts,
  listClientAttempts,
};
