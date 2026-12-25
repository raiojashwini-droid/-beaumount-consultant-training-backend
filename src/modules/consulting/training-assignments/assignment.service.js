'use strict';

/**
 * D1-MP10 training assignments: create (individual, bulk, all eligible members), list, detail, update,
 * cancel and history, plus the learner's own lesson progress.
 *
 * Tenant isolation: every query is limited by the caller's scope (orgScope). Staff see their assigned
 * organisations (admins all); client managers see their own organisation; learners only their own rows.
 * An assignment outside the caller's scope is reported as 404 so its existence is never confirmed.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { orgScope, assertOrgInScope, CLIENT_PERMISSIONS } = require('../../../core/middleware/authorize');
const { newId, nowSql, todaySql, toIso } = require('../../../core/utils');
const notificationService = require('../notifications/notification.service');
const emailDelivery = require('../notifications/email-delivery.service');
const lifecycle = require('../certificates/certificate.lifecycle');
const progress = require('./assignment.progress');
const { assertLearnerCourseAccess } = require('../training/training.access');

const { sql, empty } = db;

const NOTIFY = Object.freeze({
  created: 'training.assignment_created',
  updated: 'training.assignment_updated',
  cancelled: 'training.assignment_cancelled',
});
const TITLES = Object.freeze({
  [NOTIFY.created]: 'You have been assigned a training course',
  [NOTIFY.updated]: 'The deadline of one of your training assignments has changed',
  [NOTIFY.cancelled]: 'One of your training assignments has been cancelled',
});
const TRAINING_LINK = '/training';
const MAX_BULK_LEARNERS = 1000;
const SYNC_EMAIL_LIMIT = 50;
const PRIORITY_RANK = sql`FIELD(a.priority, 'urgent', 'high', 'normal', 'low')`;

// ---- Shared SQL ---------------------------------------------------------------------------------

/** The learner's current certificate for the assignment's course (alias `a`). */
const CURRENT_CERT_FILTER = (alias) => sql`${db.id(`${alias}.user_id`)} = a.user_id AND ${db.id(`${alias}.course_id`)} = a.course_id
  AND ${db.id(`${alias}.organisation_id`)} = a.organisation_id AND ${db.id(`${alias}.revoked_at`)} IS NULL
  AND ${db.id(`${alias}.superseded_by_certificate_id`)} IS NULL`;

const ASSIGNMENT_SELECT = sql`a.id, a.organisation_id, o.name AS organisation_name, a.course_id, co.title AS course_title,
  co.course_type, co.is_mandatory AS course_is_mandatory, co.certificate_validity_months, co.status AS course_status,
  a.user_id, u.full_name AS learner_name, u.email AS learner_email, u.status AS learner_status,
  a.assigned_by, ab.full_name AS assigned_by_name, a.assignment_type, a.priority, a.instructions,
  a.assigned_at, a.assignment_date, a.due_date, a.status, a.progress_percent, a.progress_checked_at,
  a.started_at, a.completed_at, a.completion_source, a.completion_certificate_id, a.valid_until_date,
  a.cancelled_at, a.cancelled_by, cb.full_name AS cancelled_by_name, a.cancel_reason, a.created_at, a.updated_at,
  (SELECT c2.id FROM ct_certificates c2 WHERE ${CURRENT_CERT_FILTER('c2')}
     ORDER BY c2.issued_at DESC, c2.id DESC LIMIT 1) AS current_cert_id,
  (SELECT c3.expiry_date FROM ct_certificates c3 WHERE ${CURRENT_CERT_FILTER('c3')}
     ORDER BY c3.issued_at DESC, c3.id DESC LIMIT 1) AS current_cert_expiry_date`;

const ASSIGNMENT_FROM = sql`ct_training_assignments a
  JOIN ct_organisations o ON o.id = a.organisation_id
  JOIN ct_courses co ON co.id = a.course_id
  JOIN ct_users u ON u.id = a.user_id
  LEFT JOIN ct_users ab ON ab.id = a.assigned_by
  LEFT JOIN ct_users cb ON cb.id = a.cancelled_by`;

/** "overdue" is derived: an open assignment whose due date is before today (UTC). */
const EFFECTIVE_STATUS = (today) => sql`CASE WHEN a.status IN ('completed', 'cancelled') THEN a.status
  WHEN a.due_date IS NOT NULL AND a.due_date < ${today} THEN 'overdue' ELSE a.status END`;

function effectiveStatus(row, today) {
  if (row.status === 'completed' || row.status === 'cancelled') return row.status;
  if (row.due_date && row.due_date < today) return 'overdue';
  return row.status;
}

function daysBetween(fromSql, toSql) {
  return Math.round((Date.parse(`${toSql}T00:00:00.000Z`) - Date.parse(`${fromSql}T00:00:00.000Z`)) / 86400000);
}

/**
 * A completed assignment "lapses" when its validity has ended and the learner holds no valid current
 * certificate for the course (a later renewal keeps it satisfied). Non-expiring completions never lapse.
 */
function isLapsed(row, today) {
  if (row.status !== 'completed' || !row.valid_until_date || row.valid_until_date >= today) return false;
  const certValid = row.current_cert_id && (!row.current_cert_expiry_date || row.current_cert_expiry_date >= today);
  return !certValid;
}

function assignmentToApi(row, today, { view = 'manager' } = {}) {
  const status = effectiveStatus(row, today);
  const dto = {
    id: row.id,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    course: {
      id: row.course_id,
      title: row.course_title,
      courseType: row.course_type,
      isMandatoryCourse: Boolean(row.course_is_mandatory),
      certificateValidityMonths: row.certificate_validity_months ?? null,
      status: row.course_status,
    },
    learner: view === 'manager'
      ? { id: row.user_id, fullName: row.learner_name, email: row.learner_email, status: row.learner_status }
      : { id: row.user_id, fullName: row.learner_name },
    assignedBy: row.assigned_by ? { id: row.assigned_by, fullName: row.assigned_by_name || null } : null,
    assignmentType: row.assignment_type,
    priority: row.priority,
    instructions: row.instructions ?? null,
    assignedAt: toIso(row.assigned_at),
    assignmentDate: row.assignment_date,
    dueDate: row.due_date || null,
    status,
    progressStatus: row.status,
    isOverdue: status === 'overdue',
    daysUntilDue: row.due_date ? daysBetween(today, row.due_date) : null,
    progressPercent: row.status === 'completed' ? 100 : (row.progress_percent ?? null),
    progressCheckedAt: toIso(row.progress_checked_at),
    startedAt: toIso(row.started_at),
    completedAt: toIso(row.completed_at),
    completionSource: row.completion_source ?? null,
    completionCertificateId: row.completion_certificate_id ?? null,
    validUntil: row.valid_until_date || null,
    completionLapsed: isLapsed(row, today),
    cancelledAt: toIso(row.cancelled_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
  if (view === 'manager') {
    dto.cancelledBy = row.cancelled_by ? { id: row.cancelled_by, fullName: row.cancelled_by_name || null } : null;
    dto.cancelReason = row.cancel_reason ?? null;
  }
  return dto;
}

function eventToApi(row) {
  let details = null;
  if (row.details_json) {
    try {
      details = JSON.parse(row.details_json);
    } catch {
      details = null;
    }
  }
  return {
    id: row.id,
    eventType: row.event_type,
    fromStatus: row.from_status ?? null,
    toStatus: row.to_status ?? null,
    actor: row.actor_user_id ? { id: row.actor_user_id, fullName: row.actor_name || null } : null,
    details,
    createdAt: toIso(row.created_at),
  };
}

function reminderToApi(row) {
  return {
    id: row.id,
    recipient: { id: row.recipient_user_id, fullName: row.recipient_name || null, role: row.recipient_role },
    offsetDays: Number(row.offset_days),
    dueDate: row.due_date,
    runDate: row.run_date,
    notificationType: row.notification_type,
    status: row.status,
    inAppCreated: Boolean(row.in_app_created),
    emailStatus: row.email_status ?? null,
    attempts: Number(row.attempts || 0),
    processedAt: toIso(row.processed_at),
    createdAt: toIso(row.created_at),
  };
}

async function fetchAssignmentRow(assignmentId, c) {
  return db.first(sql`SELECT ${ASSIGNMENT_SELECT} FROM ${ASSIGNMENT_FROM} WHERE a.id = ${assignmentId} LIMIT 1`, c);
}

async function findAssignmentInScope(scope, assignmentId, c, { forUpdate = false } = {}) {
  return db.first(sql`SELECT a.* FROM ct_training_assignments a
    WHERE a.id = ${assignmentId} AND ${orgScope(scope, 'a.organisation_id')}
    LIMIT 1${forUpdate ? sql` FOR UPDATE` : empty}`, c);
}

// ---- Eligibility --------------------------------------------------------------------------------

/** Client roles that may complete training (follows any role-permission override). */
function learnerCapableRoles() {
  return Object.entries(CLIENT_PERMISSIONS)
    .filter(([, list]) => Array.isArray(list) && list.includes('client.training.self.complete'))
    .map(([role]) => role);
}

/** Active client users who are members of the organisation in a learner-capable role. */
async function eligibleLearners(c, organisationId, { userIds = null, roles = null } = {}) {
  let allowedRoles = learnerCapableRoles();
  if (roles) allowedRoles = allowedRoles.filter((r) => roles.includes(r));
  if (!allowedRoles.length) return [];
  if (userIds && !userIds.length) return [];
  return db.query(sql`
    SELECT u.id, u.full_name, u.email, m.role
    FROM ct_memberships m
    JOIN ct_users u ON u.id = m.user_id
    WHERE m.organisation_id = ${organisationId} AND u.user_type = 'client' AND u.status = 'active'
      AND m.role IN (${db.join(allowedRoles)})
      ${userIds ? sql`AND u.id IN (${db.join(userIds)})` : empty}
    ORDER BY u.full_name ASC, u.id ASC`, c);
}

// ---- Create -------------------------------------------------------------------------------------

function assertDueDate(dueDate, assignmentDate, today, field = 'body.dueDate') {
  if (dueDate === null || dueDate === undefined) return;
  if (dueDate < today) throw AppError.validation([{ field, message: 'dueDate cannot be in the past' }]);
  if (assignmentDate && dueDate < assignmentDate) {
    throw AppError.validation([{ field, message: 'dueDate must be on or after the assignment date' }]);
  }
}

function assertAssignmentDate(assignmentDate, today, field = 'body.assignmentDate') {
  if (!assignmentDate) return;
  const min = lifecycle.addDaysUtc(today, -365);
  const max = lifecycle.addDaysUtc(today, 365);
  if (assignmentDate < min || assignmentDate > max) {
    throw AppError.validation([{ field, message: 'assignmentDate must be within one year of today' }]);
  }
}

/** Learners who already have evidence for the course (others start at 0% without a full evaluation). */
async function learnersWithEvidence(c, courseId, userIds) {
  if (!userIds.length) return new Set();
  const list = db.join(userIds);
  const rows = await db.query(sql`
    SELECT user_id FROM ct_certificates WHERE course_id = ${courseId} AND user_id IN (${list})
    UNION SELECT user_id FROM ct_lesson_progress WHERE course_id = ${courseId} AND user_id IN (${list})
    UNION SELECT user_id FROM ct_quiz_attempts WHERE course_id = ${courseId} AND user_id IN (${list})
    UNION SELECT b.user_id FROM ct_training_bookings b JOIN ct_training_sessions s ON s.id = b.session_id
      WHERE s.course_id = ${courseId} AND b.user_id IN (${list})`, c);
  return new Set(rows.map((r) => r.user_id));
}

function dispatchAfterCommit(emailEvents, req = null) {
  if (!emailEvents.length) return Promise.resolve();
  const run = async () => {
    for (const ev of emailEvents) {
      try {
        await emailDelivery.enqueueAndAttemptDelivery({ ...ev, req });
      } catch (err) {
        console.error('[training-assignments] email_delivery_failed', { code: err?.code || 'EMAIL_ERROR' });
      }
    }
  };
  if (emailEvents.length <= SYNC_EMAIL_LIMIT) return run();
  // Large bulk assignments: do not hold the request open while every email is sent.
  setImmediate(() => {
    run().catch(() => {});
  });
  return Promise.resolve();
}

/**
 * Create assignments for one course in one organisation.
 * body: { courseId, userIds? | allEligibleMembers?, memberRoles?, assignmentType, priority,
 *         assignmentDate?, dueDate?, instructions? }
 * Returns { created, skipped, summary }. A learner who already has an open assignment for the course is
 * skipped (never duplicated); an id that is not an eligible member of the organisation is skipped as
 * not_eligible (the same reason whether the user does not exist or belongs elsewhere).
 */
async function createAssignments(req, organisationId, body) {
  assertOrgInScope(req.scope, organisationId);
  const org = await db.findOne('ct_organisations', { id: organisationId });
  if (!org) throw AppError.notFound();
  if (org.status === 'archived') throw AppError.conflict('Training cannot be assigned in an archived organisation');

  const course = await db.findOne('ct_courses', { id: body.courseId });
  if (!course) throw AppError.validation([{ field: 'body.courseId', message: 'Course not found' }]);
  if (course.status !== 'active') throw AppError.conflict('Only active (published) courses can be assigned');

  const today = todaySql();
  const assignmentDate = body.assignmentDate || today;
  assertAssignmentDate(body.assignmentDate, today);
  assertDueDate(body.dueDate, assignmentDate, today);

  const requestedIds = body.userIds ? [...new Set(body.userIds)] : null;
  const eligible = await eligibleLearners(null, organisationId, { userIds: requestedIds, roles: body.memberRoles || null });
  if (!requestedIds && eligible.length > MAX_BULK_LEARNERS) {
    throw AppError.validation([{
      field: 'body.allEligibleMembers',
      message: `This organisation has more than ${MAX_BULK_LEARNERS} eligible members; narrow memberRoles or assign in batches with userIds`,
    }]);
  }
  const eligibleIds = new Set(eligible.map((u) => u.id));
  const skipped = requestedIds
    ? requestedIds.filter((id) => !eligibleIds.has(id)).map((userId) => ({ userId, reason: 'not_eligible' }))
    : [];
  const bulk = !requestedIds || requestedIds.length > 1;

  const createdIds = [];
  const emailEvents = [];
  const now = nowSql();
  await db.transaction(async (trx) => {
    // One lock per course serialises concurrent requests, so two managers can never both create an
    // open assignment for the same learner and course (the UNIQUE active key is the final guard).
    await db.findOne('ct_courses', { id: course.id }, trx, { forUpdate: true });
    const ids = [...eligibleIds];
    const open = ids.length ? await db.query(sql`SELECT user_id FROM ct_training_assignments
      WHERE course_id = ${course.id} AND active_key = TRUE AND user_id IN (${db.join(ids)})`, trx) : [];
    const openSet = new Set(open.map((r) => r.user_id));
    const withEvidence = await learnersWithEvidence(trx, course.id, ids.filter((id) => !openSet.has(id)));

    for (const learner of eligible) {
      if (openSet.has(learner.id)) {
        skipped.push({ userId: learner.id, reason: 'already_assigned' });
        continue;
      }
      const id = newId();
      const hasEvidence = withEvidence.has(learner.id);
      const row = {
        id,
        organisation_id: organisationId,
        course_id: course.id,
        user_id: learner.id,
        assigned_by: req.principal.id,
        assignment_type: body.assignmentType,
        priority: body.priority,
        instructions: body.instructions ?? null,
        assigned_at: now,
        assignment_date: assignmentDate,
        due_date: body.dueDate ?? null,
        status: 'not_started',
        active_key: true,
        progress_percent: hasEvidence ? null : 0,
        progress_checked_at: hasEvidence ? null : now,
        created_at: now,
        updated_at: now,
      };
      await db.insert('ct_training_assignments', row, trx);
      await progress.recordEvent(trx, {
        assignment: row,
        eventType: 'created',
        actorUserId: req.principal.id,
        toStatus: 'not_started',
        at: now,
        details: {
          assignmentType: row.assignment_type,
          priority: row.priority,
          assignmentDate: row.assignment_date,
          dueDate: row.due_date,
          bulk,
        },
      });
      await audit(req, {
        action: 'training.assignment_created',
        organisationId,
        entityType: 'training_assignment',
        entityId: id,
        metadata: { courseId: course.id, assignmentType: row.assignment_type, dueDate: row.due_date, bulk },
      }, trx);
      await notificationService.notify(trx, {
        userIds: [learner.id],
        organisationId,
        type: NOTIFY.created,
        sourceId: id,
        title: TITLES[NOTIFY.created],
        linkPath: TRAINING_LINK,
        excludeUserId: req.principal.id,
        deferEmail: true,
        respectEmailPreferences: true,
      });
      if (learner.id !== req.principal.id) {
        emailEvents.push({
          organisationId,
          notificationType: NOTIFY.created,
          recipientUserId: learner.id,
          recipientEmail: learner.email,
          recipientRole: 'learner',
          entityType: 'training_assignment',
          entityId: id,
          assignmentId: id,
          courseId: course.id,
          idempotencyKey: `assignment:${id}:${NOTIFY.created}:${learner.id}`,
          templateKind: 'mandatory_training',
          linkPath: TRAINING_LINK,
          title: TITLES[NOTIFY.created],
          respectEmailPreferences: true,
          templateData: {
            eventKind: 'assigned',
            recipientName: learner.full_name,
            courseTitle: course.title,
            assignmentType: row.assignment_type,
            priority: row.priority,
            dueDate: row.due_date,
          },
        });
      }
      createdIds.push({ id, needsEvaluation: hasEvidence });
    }
  });

  await dispatchAfterCommit(emailEvents, req);
  // Credit existing evidence (for example a valid certificate) straight away; best effort, the
  // reconciliation job repeats it if this fails.
  for (const item of createdIds) {
    if (!item.needsEvaluation) continue;
    try {
      await progress.refreshAssignment(item.id);
    } catch (err) {
      console.error('[training-assignments] initial_evaluation_failed', { code: err?.code || 'PROGRESS_ERROR' });
    }
  }

  const created = [];
  for (const item of createdIds) {
    created.push(assignmentToApi(await fetchAssignmentRow(item.id), today));
  }
  return {
    created,
    skipped,
    summary: {
      requested: requestedIds ? requestedIds.length : eligible.length,
      created: created.length,
      skipped: skipped.length,
      alreadyCompleted: created.filter((a) => a.status === 'completed').length,
    },
  };
}

// ---- List / detail ------------------------------------------------------------------------------

function listFilter(scope, query, today, { selfUserId = null } = {}) {
  const like = query.search ? db.likeContains(query.search.toLowerCase()) : null;
  let statusPart = empty;
  if (query.status === 'open') statusPart = sql`a.status IN ('not_started', 'in_progress')`;
  // Internal only (not accepted from query strings): open and not overdue, used by the learner dashboard.
  else if (query.status === 'upcoming') statusPart = sql`a.status IN ('not_started', 'in_progress') AND (a.due_date IS NULL OR a.due_date >= ${today})`;
  else if (query.status) statusPart = sql`${EFFECTIVE_STATUS(today)} = ${query.status}`;
  return db.and(
    orgScope(scope, 'a.organisation_id'),
    selfUserId ? sql`a.user_id = ${selfUserId}` : empty,
    query.organisationId ? sql`a.organisation_id = ${query.organisationId}` : empty,
    query.courseId ? sql`a.course_id = ${query.courseId}` : empty,
    query.userId ? sql`a.user_id = ${query.userId}` : empty,
    statusPart,
    query.assignmentType ? sql`a.assignment_type = ${query.assignmentType}` : empty,
    query.priority ? sql`a.priority = ${query.priority}` : empty,
    query.dueFrom ? sql`a.due_date >= ${query.dueFrom}` : empty,
    query.dueTo ? sql`a.due_date <= ${query.dueTo}` : empty,
    query.assignedFrom ? sql`a.assignment_date >= ${query.assignedFrom}` : empty,
    query.assignedTo ? sql`a.assignment_date <= ${query.assignedTo}` : empty,
    like
      ? sql`(LOWER(u.full_name) LIKE ${like} ESCAPE '!' OR LOWER(u.email) LIKE ${like} ESCAPE '!' OR LOWER(co.title) LIKE ${like} ESCAPE '!')`
      : empty,
  );
}

function listOrder(query) {
  const dir = query.order === 'desc' ? sql`DESC` : sql`ASC`;
  switch (query.sort) {
    case 'assigned_at': return sql`a.assigned_at ${dir}, a.id ASC`;
    case 'learner': return sql`u.full_name ${dir}, a.due_date IS NULL, a.due_date ASC, a.id ASC`;
    case 'course': return sql`co.title ${dir}, a.due_date IS NULL, a.due_date ASC, a.id ASC`;
    case 'priority': return sql`${PRIORITY_RANK} ${dir}, a.due_date IS NULL, a.due_date ASC, a.id ASC`;
    default: return sql`a.due_date IS NULL, a.due_date ${dir}, a.assigned_at DESC, a.id ASC`;
  }
}

async function listAssignments(scope, query, { selfUserId = null, view = 'manager' } = {}) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const today = todaySql();
  const { rows, meta } = await db.paginate({
    select: ASSIGNMENT_SELECT,
    from: ASSIGNMENT_FROM,
    filter: listFilter(scope, query, today, { selfUserId }),
    orderBy: listOrder(query),
  }, { page: query.page, pageSize: query.pageSize });
  return { data: rows.map((r) => assignmentToApi(r, today, { view })), meta: { ...meta, asOf: today } };
}

function listEvents(assignmentId, { page = 1, pageSize = 100 } = {}) {
  return db.paginate({
    select: sql`e.*, u.full_name AS actor_name`,
    from: sql`ct_training_assignment_events e LEFT JOIN ct_users u ON u.id = e.actor_user_id`,
    filter: sql`e.assignment_id = ${assignmentId}`,
    orderBy: sql`e.created_at ASC, e.id ASC`,
  }, { page, pageSize });
}

async function listAssignmentReminders(assignmentId) {
  const rows = await db.query(sql`SELECT r.*, u.full_name AS recipient_name
    FROM ct_training_assignment_reminders r LEFT JOIN ct_users u ON u.id = r.recipient_user_id
    WHERE r.assignment_id = ${assignmentId}
    ORDER BY r.created_at DESC, r.id DESC LIMIT 200`);
  return rows.map(reminderToApi);
}

/**
 * Assignment detail with live progress for open assignments (re-evaluated and persisted, so the list
 * and the detail never disagree), the history timeline and, for managers, the reminder log.
 */
async function getAssignmentDetail(scope, assignmentId, { selfUserId = null, view = 'manager' } = {}) {
  const base = await findAssignmentInScope(scope, assignmentId);
  if (!base || (selfUserId && base.user_id !== selfUserId)) throw AppError.notFound();
  let evaluation = null;
  if (progress.OPEN_STATUSES.includes(base.status)) {
    ({ evaluation } = await progress.refreshAssignment(assignmentId));
  }
  const today = todaySql();
  const row = await fetchAssignmentRow(assignmentId);
  const history = await listEvents(assignmentId);
  const dto = assignmentToApi(row, today, { view });
  dto.progress = progress.publicEvaluation(evaluation);
  dto.history = history.rows.map(eventToApi);
  if (view === 'manager') dto.reminders = await listAssignmentReminders(assignmentId);
  return dto;
}

async function getAssignmentHistory(scope, assignmentId, query, { selfUserId = null } = {}) {
  const base = await findAssignmentInScope(scope, assignmentId);
  if (!base || (selfUserId && base.user_id !== selfUserId)) throw AppError.notFound();
  const { rows, meta } = await listEvents(assignmentId, query);
  return { data: rows.map(eventToApi), meta };
}

// ---- Update / cancel ----------------------------------------------------------------------------

function cancelPendingReminders(trx, assignmentId, { dueDate } = {}) {
  const conditions = { assignment_id: assignmentId, status: ['processing', 'failed'] };
  if (dueDate) conditions.due_date = dueDate;
  return db.update('ct_training_assignment_reminders', conditions, {
    status: 'cancelled',
    locked_until: null,
    updated_at: nowSql(),
  }, trx);
}

async function updateAssignment(req, assignmentId, body) {
  const today = todaySql();
  const emailEvents = [];
  await db.transaction(async (trx) => {
    const a = await findAssignmentInScope(req.scope, assignmentId, trx, { forUpdate: true });
    if (!a) throw AppError.notFound();
    if (!progress.OPEN_STATUSES.includes(a.status)) {
      throw AppError.conflict('Only open assignments (not started or in progress) can be updated');
    }
    const nextAssignmentDate = body.assignmentDate ?? a.assignment_date;
    if (body.assignmentDate !== undefined && body.assignmentDate !== a.assignment_date) {
      assertAssignmentDate(body.assignmentDate, today);
    }
    const nextDueDate = body.dueDate === undefined ? a.due_date : body.dueDate;
    if (body.dueDate !== undefined && body.dueDate !== null && body.dueDate !== a.due_date) {
      assertDueDate(body.dueDate, nextAssignmentDate, today);
    } else if (nextDueDate && nextAssignmentDate > nextDueDate) {
      throw AppError.validation([{ field: 'body.assignmentDate', message: 'assignmentDate must be on or before the due date' }]);
    }

    const fields = {
      assignmentType: ['assignment_type', body.assignmentType],
      priority: ['priority', body.priority],
      assignmentDate: ['assignment_date', body.assignmentDate],
      dueDate: ['due_date', body.dueDate],
      instructions: ['instructions', body.instructions],
    };
    const patch = {};
    const changes = {};
    for (const [key, [column, value]] of Object.entries(fields)) {
      if (value === undefined) continue;
      const current = a[column] ?? null;
      if ((value ?? null) === current) continue;
      patch[column] = value;
      // Free-text instructions are not copied into the history; only the fact that they changed.
      changes[key] = key === 'instructions' ? { changed: true } : { from: current, to: value ?? null };
    }
    if (!Object.keys(patch).length) return;
    const now = nowSql();
    patch.updated_at = now;
    await db.update('ct_training_assignments', { id: a.id }, patch, trx);
    if (changes.dueDate && a.due_date) await cancelPendingReminders(trx, a.id, { dueDate: a.due_date });
    await progress.recordEvent(trx, {
      assignment: a,
      eventType: 'updated',
      actorUserId: req.principal.id,
      fromStatus: a.status,
      toStatus: a.status,
      at: now,
      details: { changes },
    });
    await audit(req, {
      action: 'training.assignment_updated',
      organisationId: a.organisation_id,
      entityType: 'training_assignment',
      entityId: a.id,
      metadata: { fields: Object.keys(changes) },
    }, trx);
    if (changes.dueDate) {
      await notificationService.notify(trx, {
        userIds: [a.user_id],
        organisationId: a.organisation_id,
        type: NOTIFY.updated,
        sourceId: a.id,
        title: TITLES[NOTIFY.updated],
        linkPath: TRAINING_LINK,
        excludeUserId: req.principal.id,
        deferEmail: true,
        respectEmailPreferences: true,
      });
      if (a.user_id !== req.principal.id) {
        const [learner, course] = await Promise.all([
          db.findOne('ct_users', { id: a.user_id }, trx, { columns: ['full_name', 'email'] }),
          db.findOne('ct_courses', { id: a.course_id }, trx, { columns: ['title'] }),
        ]);
        emailEvents.push({
          organisationId: a.organisation_id,
          notificationType: NOTIFY.updated,
          recipientUserId: a.user_id,
          recipientEmail: learner?.email || null,
          recipientRole: 'learner',
          entityType: 'training_assignment',
          entityId: a.id,
          assignmentId: a.id,
          courseId: a.course_id,
          idempotencyKey: `assignment:${a.id}:${NOTIFY.updated}:${a.user_id}:${nextDueDate || 'none'}`,
          templateKind: 'mandatory_training',
          linkPath: TRAINING_LINK,
          title: TITLES[NOTIFY.updated],
          respectEmailPreferences: true,
          templateData: {
            eventKind: 'updated',
            recipientName: learner?.full_name || null,
            courseTitle: course?.title || 'Training Course',
            assignmentType: patch.assignment_type || a.assignment_type,
            priority: patch.priority || a.priority,
            dueDate: nextDueDate,
          },
        });
      }
    }
  });
  await dispatchAfterCommit(emailEvents, req);
  return getAssignmentDetail(req.scope, assignmentId);
}

async function cancelAssignment(req, assignmentId, reason) {
  const emailEvents = [];
  await db.transaction(async (trx) => {
    const a = await findAssignmentInScope(req.scope, assignmentId, trx, { forUpdate: true });
    if (!a) throw AppError.notFound();
    if (a.status === 'cancelled') throw AppError.conflict('This assignment has already been cancelled');
    if (a.status === 'completed') throw AppError.conflict('A completed assignment cannot be cancelled');
    const now = nowSql();
    await db.update('ct_training_assignments', { id: a.id, status: a.status }, {
      status: 'cancelled',
      active_key: null,
      cancelled_at: now,
      cancelled_by: req.principal.id,
      cancel_reason: reason,
      updated_at: now,
    }, trx);
    await cancelPendingReminders(trx, a.id);
    await db.update('ct_email_deliveries', {
      assignment_id: a.id,
      status: ['pending', 'retry_scheduled'],
    }, {
      status: 'cancelled',
      skip_reason: 'cancelled',
      next_retry_at: null,
      locked_until: null,
      updated_at: now,
    }, trx);
    await progress.recordEvent(trx, {
      assignment: a,
      eventType: 'cancelled',
      actorUserId: req.principal.id,
      fromStatus: a.status,
      toStatus: 'cancelled',
      at: now,
      details: { reasonProvided: true },
    });
    await audit(req, {
      action: 'training.assignment_cancelled',
      organisationId: a.organisation_id,
      entityType: 'training_assignment',
      entityId: a.id,
      metadata: { courseId: a.course_id, fromStatus: a.status },
    }, trx);
    await notificationService.notify(trx, {
      userIds: [a.user_id],
      organisationId: a.organisation_id,
      type: NOTIFY.cancelled,
      sourceId: a.id,
      title: TITLES[NOTIFY.cancelled],
      linkPath: TRAINING_LINK,
      excludeUserId: req.principal.id,
      deferEmail: true,
      respectEmailPreferences: true,
    });
    if (a.user_id !== req.principal.id) {
      const [learner, course] = await Promise.all([
        db.findOne('ct_users', { id: a.user_id }, trx, { columns: ['full_name', 'email'] }),
        db.findOne('ct_courses', { id: a.course_id }, trx, { columns: ['title'] }),
      ]);
      emailEvents.push({
        organisationId: a.organisation_id,
        notificationType: NOTIFY.cancelled,
        recipientUserId: a.user_id,
        recipientEmail: learner?.email || null,
        recipientRole: 'learner',
        entityType: 'training_assignment',
        entityId: a.id,
        assignmentId: a.id,
        courseId: a.course_id,
        idempotencyKey: `assignment:${a.id}:${NOTIFY.cancelled}:${a.user_id}`,
        templateKind: 'mandatory_training',
        linkPath: TRAINING_LINK,
        title: TITLES[NOTIFY.cancelled],
        respectEmailPreferences: true,
        templateData: {
          eventKind: 'cancelled',
          recipientName: learner?.full_name || null,
          courseTitle: course?.title || 'Training Course',
          assignmentType: a.assignment_type,
          priority: a.priority,
          dueDate: a.due_date,
        },
      });
    }
  });
  await dispatchAfterCommit(emailEvents, req);
  return getAssignmentDetail(req.scope, assignmentId);
}

// ---- Learner: lesson progress -------------------------------------------------------------------

function findAccessibleLesson(courseId, lessonId) {
  return db.first(sql`SELECT l.id, l.course_id
    FROM ct_course_lessons l
    JOIN ct_course_modules m ON m.id = l.module_id
    JOIN ct_courses co ON co.id = l.course_id
    WHERE l.id = ${lessonId} AND l.course_id = ${courseId} AND co.status = 'active'
      AND l.is_active = TRUE AND l.is_published = TRUE AND m.is_active = TRUE AND m.is_published = TRUE
    LIMIT 1`);
}

/**
 * Record the learner's own explicit progress on one lesson ("in_progress" when they start it,
 * "completed" when they finish it). Completing again refreshes completed_at (renewal evidence);
 * a completed lesson is never downgraded by a later "in_progress".
 */
async function recordLessonProgress(req, courseId, lessonId, status) {
  const principal = req.principal;
  if (!(await findAccessibleLesson(courseId, lessonId))) throw AppError.notFound();
  await assertLearnerCourseAccess(req.scope, courseId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await db.transaction(async (trx) => {
        const now = nowSql();
        const existing = await db.findOne('ct_lesson_progress', { user_id: principal.id, lesson_id: lessonId }, trx, { forUpdate: true });
        if (!existing) {
          await db.insert('ct_lesson_progress', {
            id: newId(),
            organisation_id: principal.organisationId,
            user_id: principal.id,
            course_id: courseId,
            lesson_id: lessonId,
            status,
            started_at: now,
            last_activity_at: now,
            first_completed_at: status === 'completed' ? now : null,
            completed_at: status === 'completed' ? now : null,
            created_at: now,
            updated_at: now,
          }, trx);
        } else {
          const patch = { organisation_id: principal.organisationId, last_activity_at: now, updated_at: now };
          if (status === 'completed') {
            patch.status = 'completed';
            patch.completed_at = now;
            if (!existing.first_completed_at) patch.first_completed_at = now;
          }
          await db.update('ct_lesson_progress', { id: existing.id }, patch, trx);
        }
        if (status === 'completed' || !existing) {
          await audit(req, {
            action: status === 'completed' ? 'training.lesson_completed' : 'training.lesson_started',
            organisationId: principal.organisationId,
            entityType: 'course_lesson',
            entityId: lessonId,
            metadata: { courseId },
          }, trx);
        }
      });
      break;
    } catch (err) {
      // Two first-time requests at once: the loser retries as an update of the winner's row.
      if (attempt === 0 && db.isDuplicateKeyError(err)) continue;
      throw err;
    }
  }
  await progress.afterLearnerActivity({ userId: principal.id, courseId, req });
  return getLearnerCourseProgress(req.scope, principal, courseId);
}

/** The learner's own progress on one course, evaluated in the window of their open assignment (if any). */
async function getLearnerCourseProgress(scope, principal, courseId) {
  const course = await db.findOne('ct_courses', { id: courseId });
  if (!course || course.status !== 'active') throw AppError.notFound();
  await assertLearnerCourseAccess(scope, courseId);
  const open = await db.findOne('ct_training_assignments', {
    user_id: principal.id, course_id: courseId, organisation_id: principal.organisationId, active_key: true,
  });
  const evaluation = await progress.evaluateCourseProgress(null, {
    organisationId: principal.organisationId,
    userId: principal.id,
    courseId,
    assignedAt: open ? open.assigned_at : null,
  });
  return {
    ...progress.publicEvaluation(evaluation),
    assignmentId: open ? open.id : null,
  };
}

module.exports = {
  NOTIFY,
  ASSIGNMENT_SELECT,
  ASSIGNMENT_FROM,
  EFFECTIVE_STATUS,
  effectiveStatus,
  isLapsed,
  assignmentToApi,
  reminderToApi,
  learnerCapableRoles,
  eligibleLearners,
  createAssignments,
  listAssignments,
  getAssignmentDetail,
  getAssignmentHistory,
  updateAssignment,
  cancelAssignment,
  recordLessonProgress,
  getLearnerCourseProgress,
  fetchAssignmentRow,
};
