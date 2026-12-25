'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');

const { sql, empty } = db;

/**
 * Which courses a learner may open. A client_learner (scope.restrictToSelfTraining) is limited to
 * courses they were assigned (open or completed, not cancelled) or hold a certificate for (not revoked),
 * always within their own organisation. Every other caller is unrestricted here: their access
 * is already decided by permission and organisation scope.
 *
 * `courseRef` is a SQL fragment: a column such as sql`co.id`, or a bound value.
 */
function learnerCourseFilter(scope, courseRef) {
  if (!scope.restrictToSelfTraining) return empty;
  const organisationId = scope.organisationIds[0];
  return sql`(EXISTS (
      SELECT 1 FROM ct_training_assignments lta
      WHERE lta.user_id = ${scope.clientUserId} AND lta.organisation_id = ${organisationId}
        AND lta.course_id = ${courseRef} AND lta.status <> 'cancelled'
    ) OR EXISTS (
      SELECT 1 FROM ct_certificates lcert
      WHERE lcert.user_id = ${scope.clientUserId} AND lcert.organisation_id = ${organisationId}
        AND lcert.course_id = ${courseRef} AND lcert.revoked_at IS NULL
    ))`;
}

/** Throws 404 (not 403), so a learner cannot tell an unassigned course from a missing one. */
async function assertLearnerCourseAccess(scope, courseId, c) {
  if (!scope.restrictToSelfTraining) return;
  const row = await db.first(sql`SELECT 1 AS ok FROM ct_courses co
    WHERE co.id = ${courseId} AND ${learnerCourseFilter(scope, sql`co.id`)} LIMIT 1`, c);
  if (!row) throw AppError.notFound();
}

module.exports = { learnerCourseFilter, assertLearnerCourseAccess };
