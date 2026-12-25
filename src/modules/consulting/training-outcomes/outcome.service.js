'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { newId, nowSql, toIso } = require('../../../core/utils');
const { assertLearnerCourseAccess } = require('../training/training.access');

const { sql } = db;
const isTrue = (v) => v === true || v === 1 || v === '1';

function outcomeDto(row) {
  return {
    id: row.id,
    courseId: row.course_id,
    moduleId: row.module_id || null,
    moduleTitle: row.module_title || null,
    code: row.code || null,
    title: row.title,
    description: row.description || null,
    sortOrder: Number(row.sort_order ?? 0),
    isActive: isTrue(row.is_active),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function learnerOutcomeDto(row) {
  const status = row.progress_status || 'not_started';
  return {
    ...outcomeDto(row),
    progress: {
      status,
      assignmentId: row.assignment_id || null,
      notes: row.progress_notes || null,
      assessedBy: row.assessed_by || null,
      achievedAt: row.achieved_at ? toIso(row.achieved_at) : null,
      updatedAt: row.progress_updated_at ? toIso(row.progress_updated_at) : null,
    },
  };
}

function summarizeOutcomes(items) {
  const summary = { total: items.length, achieved: 0, inProgress: 0, notStarted: 0, incomplete: 0 };
  for (const item of items) {
    const s = item.progress?.status || 'not_started';
    if (s === 'achieved') summary.achieved += 1;
    else if (s === 'in_progress') summary.inProgress += 1;
    else summary.notStarted += 1;
  }
  summary.incomplete = summary.inProgress + summary.notStarted;
  return summary;
}

async function assertCourseExists(courseId, { activeOnly = false } = {}) {
  const course = await db.findOne('ct_courses', { id: courseId });
  if (!course || (activeOnly && course.status !== 'active')) throw AppError.notFound();
  return course;
}

async function assertModuleInCourse(courseId, moduleId) {
  if (!moduleId) return null;
  const mod = await db.findOne('ct_course_modules', { id: moduleId, course_id: courseId });
  if (!mod) throw AppError.notFound('Course module not found');
  return mod;
}

async function listCourseOutcomes(courseId, { moduleId, includeInactive = false } = {}, { activeCourseOnly = false, scope = null } = {}) {
  await assertCourseExists(courseId, { activeOnly: activeCourseOnly });
  if (scope) await assertLearnerCourseAccess(scope, courseId);
  const filter = db.and(
    sql`o.course_id = ${courseId}`,
    moduleId ? sql`o.module_id = ${moduleId}` : db.empty,
    includeInactive ? db.empty : sql`o.is_active = TRUE`,
  );
  const rows = await db.query(sql`
    SELECT o.*, m.title AS module_title
    FROM ct_learning_outcomes o
    LEFT JOIN ct_course_modules m ON m.id = o.module_id
    WHERE ${filter}
    ORDER BY o.sort_order ASC, o.created_at ASC, o.id ASC`);
  return rows.map(outcomeDto);
}

async function createOutcome(req, courseId, body) {
  await assertCourseExists(courseId);
  await assertModuleInCourse(courseId, body.moduleId);
  if (body.code) {
    const dup = await db.findOne('ct_learning_outcomes', { course_id: courseId, code: body.code });
    if (dup) throw AppError.conflict('Outcome code already exists for this course');
  }
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert('ct_learning_outcomes', {
      id,
      course_id: courseId,
      module_id: body.moduleId ?? null,
      code: body.code ?? null,
      title: body.title,
      description: body.description ?? null,
      sort_order: body.sortOrder ?? 0,
      is_active: body.isActive !== false,
      created_by: req.principal.id,
      updated_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.outcome_created',
      entityType: 'learning_outcome',
      entityId: id,
      metadata: { courseId, moduleId: body.moduleId ?? null },
    }, trx);
  });
  const created = await db.query(sql`
    SELECT o.*, m.title AS module_title
    FROM ct_learning_outcomes o
    LEFT JOIN ct_course_modules m ON m.id = o.module_id
    WHERE o.id = ${id}`);
  return outcomeDto(created[0]);
}

async function updateOutcome(req, courseId, outcomeId, body) {
  const existing = await db.findOne('ct_learning_outcomes', { id: outcomeId, course_id: courseId });
  if (!existing) throw AppError.notFound();
  if (body.moduleId !== undefined) await assertModuleInCourse(courseId, body.moduleId);
  if (body.code && body.code !== existing.code) {
    const dup = await db.findOne('ct_learning_outcomes', { course_id: courseId, code: body.code });
    if (dup && dup.id !== outcomeId) throw AppError.conflict('Outcome code already exists for this course');
  }
  const now = nowSql();
  const patch = {
    updated_by: req.principal.id,
    updated_at: now,
    ...(body.moduleId !== undefined ? { module_id: body.moduleId } : {}),
    ...(body.code !== undefined ? { code: body.code } : {}),
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.description !== undefined ? { description: body.description } : {}),
    ...(body.sortOrder !== undefined ? { sort_order: body.sortOrder } : {}),
    ...(body.isActive !== undefined ? { is_active: body.isActive } : {}),
  };
  await db.transaction(async (trx) => {
    await db.update('ct_learning_outcomes', { id: outcomeId }, patch, trx);
    await audit(req, {
      action: 'training.outcome_updated',
      entityType: 'learning_outcome',
      entityId: outcomeId,
      metadata: { courseId },
    }, trx);
  });
  const rows = await db.query(sql`
    SELECT o.*, m.title AS module_title
    FROM ct_learning_outcomes o
    LEFT JOIN ct_course_modules m ON m.id = o.module_id
    WHERE o.id = ${outcomeId}`);
  return outcomeDto(rows[0]);
}

async function deleteOutcome(req, courseId, outcomeId) {
  const existing = await db.findOne('ct_learning_outcomes', { id: outcomeId, course_id: courseId });
  if (!existing) throw AppError.notFound();
  const progressCount = await db.count('ct_learner_outcome_progress', { outcome_id: outcomeId });
  if (progressCount > 0) {
    throw AppError.conflict('Cannot delete a learning outcome that has learner progress; deactivate it instead');
  }
  await db.transaction(async (trx) => {
    await db.remove('ct_learning_outcomes', { id: outcomeId }, trx);
    await audit(req, {
      action: 'training.outcome_deleted',
      entityType: 'learning_outcome',
      entityId: outcomeId,
      metadata: { courseId },
    }, trx);
  });
  return { id: outcomeId, deleted: true };
}

async function assertLearnerInOrg(organisationId, userId) {
  const membership = await db.findOne('ct_memberships', { organisation_id: organisationId, user_id: userId });
  if (!membership) throw AppError.notFound('Learner not found in this organisation');
  return membership;
}

async function getLearnerOutcomes(organisationId, userId, { courseId, assignmentId } = {}, { scope = null } = {}) {
  await assertLearnerInOrg(organisationId, userId);

  let targetCourseId = courseId || null;
  if (assignmentId) {
    const assignment = await db.findOne('ct_training_assignments', {
      id: assignmentId,
      organisation_id: organisationId,
      user_id: userId,
    });
    if (!assignment) throw AppError.notFound('Training assignment not found');
    if (targetCourseId && targetCourseId !== assignment.course_id) {
      throw AppError.validation([{ field: 'courseId', message: 'courseId does not match assignmentId' }]);
    }
    targetCourseId = assignment.course_id;
  }

  let rows;
  if (targetCourseId) {
    await assertCourseExists(targetCourseId, { activeOnly: true });
    if (scope) await assertLearnerCourseAccess(scope, targetCourseId);
    rows = await db.query(sql`
      SELECT o.*, m.title AS module_title,
             p.status AS progress_status, p.assignment_id, p.notes AS progress_notes,
             p.assessed_by, p.achieved_at, p.updated_at AS progress_updated_at
      FROM ct_learning_outcomes o
      LEFT JOIN ct_course_modules m ON m.id = o.module_id
      LEFT JOIN ct_learner_outcome_progress p
        ON p.outcome_id = o.id AND p.organisation_id = ${organisationId} AND p.user_id = ${userId}
      WHERE o.course_id = ${targetCourseId} AND o.is_active = TRUE
      ORDER BY o.sort_order ASC, o.created_at ASC, o.id ASC`);
  } else {
    rows = await db.query(sql`
      SELECT o.*, m.title AS module_title,
             p.status AS progress_status, p.assignment_id, p.notes AS progress_notes,
             p.assessed_by, p.achieved_at, p.updated_at AS progress_updated_at
      FROM ct_learning_outcomes o
      JOIN ct_courses c ON c.id = o.course_id AND c.status = 'active'
      LEFT JOIN ct_course_modules m ON m.id = o.module_id
      LEFT JOIN ct_learner_outcome_progress p
        ON p.outcome_id = o.id AND p.organisation_id = ${organisationId} AND p.user_id = ${userId}
      WHERE o.is_active = TRUE
        AND (
          EXISTS (
            SELECT 1 FROM ct_training_assignments a
            WHERE a.organisation_id = ${organisationId} AND a.user_id = ${userId}
              AND a.course_id = o.course_id AND a.status <> 'cancelled'
          )
          OR p.id IS NOT NULL
        )
      ORDER BY o.course_id ASC, o.sort_order ASC, o.created_at ASC`);
  }

  const items = rows.map(learnerOutcomeDto);
  return { items, summary: summarizeOutcomes(items) };
}

async function upsertOutcomeProgress(req, { organisationId, userId, courseId, outcomeId, body, assessedBy = null }) {
  await assertLearnerInOrg(organisationId, userId);
  await assertCourseExists(courseId, { activeOnly: true });
  await assertLearnerCourseAccess(req.scope, courseId);

  const outcome = await db.findOne('ct_learning_outcomes', { id: outcomeId, course_id: courseId, is_active: true });
  if (!outcome) throw AppError.notFound('Learning outcome not found');

  let resolvedAssignmentId = body.assignmentId ?? null;
  if (resolvedAssignmentId) {
    const assignment = await db.findOne('ct_training_assignments', {
      id: resolvedAssignmentId,
      organisation_id: organisationId,
      user_id: userId,
      course_id: courseId,
    });
    if (!assignment) throw AppError.notFound('Training assignment not found for this learner and course');
    if (assignment.status === 'cancelled') {
      throw AppError.conflict('Cannot link outcome progress to a cancelled training assignment');
    }
  }

  const now = nowSql();
  const achievedAt = body.status === 'achieved' ? now : null;

  await db.transaction(async (trx) => {
    const existing = await db.findOne('ct_learner_outcome_progress', {
      organisation_id: organisationId,
      user_id: userId,
      outcome_id: outcomeId,
    }, trx, { forUpdate: true });

    if (existing) {
      await db.update('ct_learner_outcome_progress', { id: existing.id }, {
        status: body.status,
        assignment_id: body.assignmentId !== undefined ? resolvedAssignmentId : existing.assignment_id,
        notes: body.notes !== undefined ? body.notes : existing.notes,
        assessed_by: assessedBy ?? existing.assessed_by,
        achieved_at: body.status === 'achieved' ? (existing.achieved_at || achievedAt) : null,
        updated_at: now,
      }, trx);
    } else {
      await db.insert('ct_learner_outcome_progress', {
        id: newId(),
        organisation_id: organisationId,
        user_id: userId,
        course_id: courseId,
        outcome_id: outcomeId,
        assignment_id: resolvedAssignmentId,
        status: body.status,
        notes: body.notes ?? null,
        assessed_by: assessedBy,
        achieved_at: achievedAt,
        created_at: now,
        updated_at: now,
      }, trx);
    }

    await audit(req, {
      action: 'training.outcome_progress_updated',
      organisationId,
      entityType: 'learning_outcome',
      entityId: outcomeId,
      metadata: { userId, courseId, status: body.status },
    }, trx);
  });

  const rows = await db.query(sql`
    SELECT o.*, m.title AS module_title,
           p.status AS progress_status, p.assignment_id, p.notes AS progress_notes,
           p.assessed_by, p.achieved_at, p.updated_at AS progress_updated_at
    FROM ct_learning_outcomes o
    LEFT JOIN ct_course_modules m ON m.id = o.module_id
    LEFT JOIN ct_learner_outcome_progress p
      ON p.outcome_id = o.id AND p.organisation_id = ${organisationId} AND p.user_id = ${userId}
    WHERE o.id = ${outcomeId}`);
  return learnerOutcomeDto(rows[0]);
}

async function getAdminLearnerOutcomes(scope, orgId, userId, query) {
  assertOrgInScope(scope, orgId);
  return getLearnerOutcomes(orgId, userId, query);
}

async function setAdminLearnerOutcomeProgress(req, orgId, userId, outcomeId, body) {
  assertOrgInScope(req.scope, orgId);
  const outcome = await db.findOne('ct_learning_outcomes', { id: outcomeId });
  if (!outcome) throw AppError.notFound('Learning outcome not found');
  return upsertOutcomeProgress(req, {
    organisationId: orgId,
    userId,
    courseId: outcome.course_id,
    outcomeId,
    body,
    assessedBy: req.principal.id,
  });
}

module.exports = {
  listCourseOutcomes,
  createOutcome,
  updateOutcome,
  deleteOutcome,
  getLearnerOutcomes,
  upsertOutcomeProgress,
  getAdminLearnerOutcomes,
  setAdminLearnerOutcomeProgress,
};
