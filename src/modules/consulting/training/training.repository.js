'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const documentRepo = require('../documents/document.repository');
const { learnerCourseFilter } = require('./training.access');

const { sql, empty } = db;
const COURSES = 'ct_courses';
const SESSIONS = 'ct_training_sessions';
const MATERIALS = 'ct_session_materials';
const BOOKINGS = 'ct_training_bookings';
const ATTENDANCE = 'ct_attendance';
const CERTIFICATES = 'ct_certificates';

const isTrainer = (principal) => principal?.userType === 'staff' && principal.staffRole === 'trainer';

/**
 * WHERE fragment for sessions visible to the caller (alias `s` by default):
 *  - organisation scope enforced on every query
 *  - trainers see ONLY sessions assigned to them (trainer_id = principal.id)
 *  - client_learner sees ONLY sessions where they have a booking (user_id = scope.clientUserId)
 */
function visibleSessionFilter(scope, principal, alias = 's') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    isTrainer(principal) ? sql`${db.id(`${alias}.trainer_id`)} = ${principal.id}` : empty,
    scope.restrictToSelfTraining
      ? sql`EXISTS (SELECT 1 FROM ct_training_bookings lb WHERE lb.session_id = ${db.id(`${alias}.id`)} AND lb.organisation_id = ${db.id(`${alias}.organisation_id`)} AND lb.user_id = ${scope.clientUserId})`
      : empty,
  );
}

/** WHERE fragment for bookings visible to the caller (alias `b` by default): only bookings on visible sessions, and own bookings only for client_learner. */
function visibleBookingFilter(scope, principal, alias = 'b') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    sql`${db.id(`${alias}.session_id`)} IN (SELECT vs.id FROM ct_training_sessions vs WHERE ${visibleSessionFilter(scope, principal, 'vs')})`,
    scope.restrictToSelfTraining ? sql`${db.id(`${alias}.user_id`)} = ${scope.clientUserId}` : empty,
  );
}

const COURSE_FROM = sql`ct_courses co
  LEFT JOIN ct_course_categories cc ON cc.id = co.category_id`;
const COURSE_SELECT = sql`co.*, cc.name AS category_name`;

async function listCourses({ page, pageSize, status, category, categoryId, courseType, isMandatory, difficultyLevel, search }, { activeOnly = false, scope = null } = {}) {
  let statusPart = empty;
  if (activeOnly) statusPart = sql`co.status = 'active'`;
  else if (status) statusPart = sql`co.status = ${status}`;
  let searchPart = empty;
  if (search) {
    const pattern = db.likeContains(search.toLowerCase());
    searchPart = sql`(LOWER(co.title) LIKE ${pattern} ESCAPE '!' OR LOWER(COALESCE(co.code, '')) LIKE ${pattern} ESCAPE '!')`;
  }
  const filter = db.and(
    statusPart,
    category ? sql`co.category = ${category}` : empty,
    categoryId ? sql`co.category_id = ${categoryId}` : empty,
    courseType ? sql`co.course_type = ${courseType}` : empty,
    isMandatory === true ? sql`co.is_mandatory = TRUE` : empty,
    isMandatory === false ? sql`co.is_mandatory = FALSE` : empty,
    difficultyLevel ? sql`co.difficulty_level = ${difficultyLevel}` : empty,
    searchPart,
    scope ? learnerCourseFilter(scope, sql`co.id`) : empty,
  );
  return db.paginate({ select: COURSE_SELECT, from: COURSE_FROM, filter, orderBy: sql`co.title ASC` }, { page, pageSize });
}

function findCourseById(courseId, { activeOnly = false } = {}, c) {
  return db.first(sql`SELECT ${COURSE_SELECT} FROM ${COURSE_FROM}
    WHERE co.id = ${courseId}${activeOnly ? sql` AND co.status = 'active'` : empty}
    LIMIT 1`, c);
}

const SESSION_FROM = sql`ct_training_sessions s
  JOIN ct_organisations o ON o.id = s.organisation_id
  JOIN ct_courses co ON co.id = s.course_id
  LEFT JOIN ct_users tr ON tr.id = s.trainer_id`;
const SESSION_SELECT = sql`s.*, o.name AS organisation_name, co.title AS course_title, co.category AS course_category,
  co.duration_minutes, tr.full_name AS trainer_name`;

async function listSessions(scope, principal, { page, pageSize, organisationId, courseId, status }) {
  const filter = db.and(
    visibleSessionFilter(scope, principal),
    organisationId ? sql`s.organisation_id = ${organisationId}` : empty,
    courseId ? sql`s.course_id = ${courseId}` : empty,
    status ? sql`s.status = ${status}` : empty,
  );
  return db.paginate({ select: SESSION_SELECT, from: SESSION_FROM, filter, orderBy: sql`s.starts_at ASC` }, { page, pageSize });
}

function findVisibleSession(scope, principal, sessionId, c) {
  return db.first(sql`SELECT ${SESSION_SELECT} FROM ${SESSION_FROM}
    WHERE ${visibleSessionFilter(scope, principal)} AND s.id = ${sessionId} LIMIT 1`, c);
}

function listMaterials(scope, sessionId, c) {
  return db.query(sql`
    SELECT d.id, d.title, d.visibility, d.current_version_id, d.current_version_number
    FROM ct_documents d
    JOIN ct_session_materials sm ON sm.document_id = d.id
    WHERE ${documentRepo.visibleDocumentFilter(scope, 'd')} AND sm.session_id = ${sessionId}
    ORDER BY d.title ASC`, c);
}

function listBookingsForSession(sessionId, c, { onlyUserId = null } = {}) {
  return db.query(sql`
    SELECT b.id, b.organisation_id, b.session_id, b.user_id, u.full_name AS user_full_name, u.email AS user_email,
           b.attendee_name, b.attendee_email, b.status, b.created_at, b.updated_at,
           a.attended, a.recorded_by, a.recorded_at,
           c.id AS certificate_id, c.certificate_number, c.issued_at AS certificate_issued_at,
           c.document_id AS certificate_document_id
    FROM ct_training_bookings b
    LEFT JOIN ct_users u ON u.id = b.user_id
    LEFT JOIN ct_attendance a ON a.booking_id = b.id
    LEFT JOIN ct_certificates c ON c.booking_id = b.id
    WHERE b.session_id = ${sessionId}${onlyUserId ? sql` AND b.user_id = ${onlyUserId}` : empty}
    ORDER BY b.created_at ASC`, c);
}

function findVisibleBooking(scope, principal, bookingId, c) {
  return db.first(sql`SELECT b.* FROM ct_training_bookings b
    WHERE ${visibleBookingFilter(scope, principal)} AND b.id = ${bookingId} LIMIT 1`, c);
}

module.exports = {
  COURSES,
  SESSIONS,
  MATERIALS,
  BOOKINGS,
  ATTENDANCE,
  CERTIFICATES,
  visibleSessionFilter,
  visibleBookingFilter,
  listCourses,
  findCourseById,
  listSessions,
  findVisibleSession,
  listMaterials,
  listBookingsForSession,
  findVisibleBooking,
};
