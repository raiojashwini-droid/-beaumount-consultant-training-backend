'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const documentRepo = require('../documents/document.repository');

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
 */
function visibleSessionFilter(scope, principal, alias = 's') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    isTrainer(principal) ? sql`${db.id(`${alias}.trainer_id`)} = ${principal.id}` : empty,
  );
}

/** WHERE fragment for bookings visible to the caller (alias `b` by default): only bookings on visible sessions. */
function visibleBookingFilter(scope, principal, alias = 'b') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    sql`${db.id(`${alias}.session_id`)} IN (SELECT vs.id FROM ct_training_sessions vs WHERE ${visibleSessionFilter(scope, principal, 'vs')})`,
  );
}

async function listCourses({ page, pageSize, status, category, search }, { activeOnly = false } = {}) {
  let statusPart = empty;
  if (activeOnly) statusPart = sql`status = 'active'`;
  else if (status) statusPart = sql`status = ${status}`;
  const filter = db.and(
    statusPart,
    category ? sql`category = ${category}` : empty,
    search ? sql`LOWER(title) LIKE ${db.likeContains(search.toLowerCase())} ESCAPE '!'` : empty,
  );
  return db.paginate({ from: sql`ct_courses`, filter, orderBy: sql`title ASC` }, { page, pageSize });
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

function listBookingsForSession(sessionId, c) {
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
    WHERE b.session_id = ${sessionId}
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
  listSessions,
  findVisibleSession,
  listMaterials,
  listBookingsForSession,
  findVisibleBooking,
};
