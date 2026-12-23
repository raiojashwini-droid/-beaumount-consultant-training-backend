'use strict';

/**
 * Tenant-scoped report queries (MySQL ONLY_FULL_GROUP_BY + UTC compatible).
 *
 * Every query applies organisation scope (and project membership for client_manager,
 * and trainer_id for trainers on training reports).
 */

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const { todaySql, toIso } = require('../../../core/utils');
const { sql, empty, join } = db;
const projectRepo = require('../projects/project.repository');
const actionRepo = require('../actions/action.repository');
const trainingRepo = require('../training/training.repository');
const lifecycle = require('../certificates/certificate.lifecycle');
const { STATUS_CASE } = require('../certificates/certificate.service');
const { EFFECTIVE_STATUS } = require('../training-assignments/assignment.service');
const compliance = require('../training-assignments/assignment.compliance');

const DONE_DELIVERABLE = ['approved', 'completed'];
const PENDING_DELIVERABLE = ['submitted_for_review', 'awaiting_client_feedback'];
const OPEN_ACTION = ['open', 'in_progress'];
const MAX_EXPORT_ROWS = 10000;
const NEARING_COMPLETION_DAYS = 14;

const isTrainer = (principal) => principal?.userType === 'staff' && principal.staffRole === 'trainer';

const STATUS_ALLOWLIST = Object.freeze({
  'project-progress': [
    'not_started', 'onboarding', 'in_progress', 'awaiting_client_information',
    'awaiting_beaumont_review', 'awaiting_client_approval', 'completed', 'on_hold',
  ],
  'consultancy-completion': ['onboarding', 'active', 'on_hold', 'completed', 'archived'],
  'organisation-compliance': ['onboarding', 'active', 'on_hold', 'completed', 'archived'],
  deliverables: [
    'not_started', 'in_progress', 'draft', 'submitted_for_review',
    'awaiting_client_feedback', 'amendments_required', 'approved', 'completed',
  ],
  'outstanding-actions': ['open', 'in_progress'],
  'training-attendance': ['booked', 'cancelled'],
  'training-assessments': ['in_progress', 'submitted', 'pending_manual_review', 'expired'],
  'certificate-compliance': ['active', 'expiring_soon', 'expired', 'revoked', 'superseded'],
  'training-assignments': ['not_started', 'in_progress', 'overdue', 'completed', 'cancelled'],
  'training-compliance': ['completed', 'expired', 'overdue', 'in_progress', 'not_started'],
});

const startUtc = (d) => `${d} 00:00:00.000`;
const endUtc = (d) => `${d} 23:59:59.999`;

/** Optional `column >= from` / `column <= to` filters on a DATE column. */
function range(column, from, to) {
  return db.and(
    from ? sql`${db.id(column)} >= ${from}` : empty,
    to ? sql`${db.id(column)} <= ${to}` : empty,
  );
}

/** The same on a DATETIME column: whole UTC days from the start of `from` to the end of `to`. */
function rangeUtc(column, from, to) {
  return range(column, from && startUtc(from), to && endUtc(to));
}

function daysBetweenSql(fromSql, toSql) {
  const a = Date.parse(`${fromSql}T00:00:00.000Z`);
  const b = Date.parse(`${toSql}T00:00:00.000Z`);
  return Math.round((b - a) / 86400000);
}

/**
 * Returns { statement, orderBy, mapRow }: `statement` is the complete SELECT (without ORDER BY/LIMIT),
 * so it can be counted as a derived table, summarised consistently, and paged or exported with the same ordering.
 */
function buildReportQuery(type, scope, principal, filters = {}) {
  const {
    organisationId = null,
    from = null,
    to = null,
    projectId = null,
    courseId = null,
    userId = null,
    status = null,
    source = null,
    overdue = undefined,
    assigneeType = null,
    expiringWithinDays = undefined,
    passed = undefined,
    includeTraining = false,
  } = filters;
  const today = todaySql();
  const nearEnd = todaySql(NEARING_COMPLETION_DAYS);
  const expiringSoonDays = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  const soonEnd = todaySql(expiringSoonDays);

  if (type === 'project-progress') {
    const filter = db.and(
      projectRepo.visibleProjectFilter(scope),
      organisationId ? sql`p.organisation_id = ${organisationId}` : empty,
      projectId ? sql`p.id = ${projectId}` : empty,
      status ? sql`p.status = ${status}` : empty,
      userId ? sql`p.consultant_id = ${userId}` : empty,
      rangeUtc('p.created_at', from, to),
    );
    const statement = sql`
      SELECT p.id, p.organisation_id, o.name AS organisation_name, p.title AS project_title,
             c.full_name AS consultant_name, p.status, p.progress_percent, p.start_date,
             p.expected_completion_date, p.completed_date,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE d.project_id = p.id) AS deliverables_total,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE d.project_id = p.id AND d.status IN ('approved', 'completed')) AS deliverables_completed,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE d.project_id = p.id AND d.due_date < ${today}
                AND d.status NOT IN ('approved', 'completed')) AS deliverables_overdue
      FROM ct_projects p
      JOIN ct_organisations o ON o.id = p.organisation_id
      LEFT JOIN ct_users c ON c.id = p.consultant_id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`organisation_name ASC, project_title ASC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        projectTitle: r.project_title,
        consultantName: r.consultant_name || '',
        status: r.status,
        progressPercent: Number(r.progress_percent ?? 0),
        startDate: r.start_date || '',
        expectedCompletionDate: r.expected_completion_date || '',
        completedDate: r.completed_date || '',
        deliverablesTotal: Number(r.deliverables_total ?? 0),
        deliverablesCompleted: Number(r.deliverables_completed ?? 0),
        deliverablesOverdue: Number(r.deliverables_overdue ?? 0),
      }),
      summarize: async () => {
        const [agg, statusRows, delTotals] = await Promise.all([
          db.first(sql`SELECT COUNT(*) AS total,
              COALESCE(AVG(p.progress_percent), 0) AS avg_progress,
              SUM(CASE WHEN p.status NOT IN ('completed') AND p.expected_completion_date BETWEEN ${today} AND ${nearEnd} THEN 1 ELSE 0 END) AS nearing_completion,
              SUM(CASE WHEN p.status NOT IN ('completed', 'on_hold') THEN 1 ELSE 0 END) AS active
            FROM ct_projects p WHERE ${filter}`),
          db.query(sql`SELECT p.status, COUNT(*) AS n FROM ct_projects p WHERE ${filter} GROUP BY p.status`),
          db.first(sql`SELECT
              COALESCE(SUM(report_sum.deliverables_total), 0) AS deliverables_total,
              COALESCE(SUM(report_sum.deliverables_completed), 0) AS deliverables_completed,
              COALESCE(SUM(report_sum.deliverables_overdue), 0) AS deliverables_overdue
            FROM (${statement}) report_sum`),
        ]);
        return {
          total: Number(agg?.total ?? 0),
          active: Number(agg?.active ?? 0),
          nearingCompletion: Number(agg?.nearing_completion ?? 0),
          nearingCompletionDays: NEARING_COMPLETION_DAYS,
          avgProgressPercent: Math.round(Number(agg?.avg_progress ?? 0)),
          deliverablesTotal: Number(delTotals?.deliverables_total ?? 0),
          deliverablesCompleted: Number(delTotals?.deliverables_completed ?? 0),
          deliverablesOverdue: Number(delTotals?.deliverables_overdue ?? 0),
          byStatus: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
        };
      },
    };
  }

  if (type === 'consultancy-completion') {
    const memberJoin = scope.restrictToProjectMembership
      ? sql` AND p.id IN (SELECT project_id FROM ct_project_members WHERE user_id = ${scope.clientUserId})`
      : empty;
    const filter = db.and(
      orgScope(scope, 'o.id'),
      organisationId ? sql`o.id = ${organisationId}` : empty,
      status ? sql`o.status = ${status}` : empty,
      rangeUtc('o.created_at', from, to),
    );
    const statement = sql`
      SELECT o.id AS organisation_id, o.name AS organisation_name, o.account_reference,
             o.status AS organisation_status, o.start_date, o.end_date,
             COUNT(p.id) AS projects_total,
             SUM(CASE WHEN p.status = 'completed' THEN 1 ELSE 0 END) AS projects_completed,
             SUM(CASE WHEN p.status IN ('in_progress', 'onboarding', 'awaiting_client_information', 'awaiting_beaumont_review', 'awaiting_client_approval') THEN 1 ELSE 0 END) AS projects_active,
             COALESCE(AVG(p.progress_percent), 0) AS avg_progress_percent
      FROM ct_organisations o
      LEFT JOIN ct_projects p ON p.organisation_id = o.id${memberJoin}
      WHERE ${filter}
      GROUP BY o.id, o.name, o.account_reference, o.status, o.start_date, o.end_date`;
    return {
      // Explicit GROUP BY includes every non-aggregated selected column for ONLY_FULL_GROUP_BY.
      statement,
      orderBy: sql`organisation_name ASC, organisation_id ASC`,
      mapRow: (r) => {
        const total = Number(r.projects_total ?? 0);
        const completed = Number(r.projects_completed ?? 0);
        return {
          organisationId: r.organisation_id,
          organisationName: r.organisation_name,
          accountReference: r.account_reference,
          organisationStatus: r.organisation_status,
          startDate: r.start_date || '',
          endDate: r.end_date || '',
          projectsTotal: total,
          projectsActive: Number(r.projects_active ?? 0),
          projectsCompleted: completed,
          avgProgressPercent: Math.round(Number(r.avg_progress_percent ?? 0)),
          completionPercent: total ? Math.round((completed / total) * 100) : 0,
        };
      },
      summarize: async () => {
        const agg = await db.first(sql`SELECT
            COUNT(*) AS organisations_total,
            COALESCE(SUM(projects_total), 0) AS projects_total,
            COALESCE(SUM(projects_active), 0) AS projects_active,
            COALESCE(SUM(projects_completed), 0) AS projects_completed
          FROM (${statement}) report_sum`);
        return {
          organisationsTotal: Number(agg?.organisations_total ?? 0),
          projectsTotal: Number(agg?.projects_total ?? 0),
          projectsActive: Number(agg?.projects_active ?? 0),
          projectsCompleted: Number(agg?.projects_completed ?? 0),
        };
      },
    };
  }

  if (type === 'organisation-compliance') {
    const filter = db.and(
      orgScope(scope, 'o.id'),
      organisationId ? sql`o.id = ${organisationId}` : empty,
      status ? sql`o.status = ${status}` : empty,
      rangeUtc('o.created_at', from, to),
    );
    const allowTraining = Boolean(includeTraining) && !scope.restrictToProjectMembership;
    const statusCase = STATUS_CASE(today, soonEnd);
    const projVis = projectRepo.visibleProjectFilter(scope, 'p');
    const delVis = sql`d.project_id IN (${projectRepo.visibleProjectIds(scope)})`;
    const actVis = actionRepo.visibleActionFilter(scope, 'a');
    const bookVis = trainingRepo.visibleBookingFilter(scope, principal, 'b');

    const statement = sql`
      SELECT o.id AS organisation_id, o.name AS organisation_name, o.account_reference,
             o.status AS organisation_status, o.start_date, o.end_date,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id) AS projects_total,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id AND p.status NOT IN ('completed', 'on_hold')) AS projects_active,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id AND p.status = 'on_hold') AS projects_on_hold,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id AND p.status IN ('awaiting_client_information', 'awaiting_client_approval')) AS projects_awaiting_client,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id AND p.status = 'awaiting_beaumont_review') AS projects_awaiting_review,
             (SELECT COUNT(*) FROM ct_projects p WHERE ${projVis} AND p.organisation_id = o.id AND p.status = 'completed') AS projects_completed,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE ${delVis} AND d.organisation_id = o.id) AS deliverables_total,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE ${delVis} AND d.organisation_id = o.id AND d.due_date < ${today} AND d.status NOT IN ('approved', 'completed')) AS deliverables_overdue,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE ${delVis} AND d.organisation_id = o.id AND d.status IN (${join(PENDING_DELIVERABLE)})) AS deliverables_pending_approval,
             (SELECT COUNT(*) FROM ct_deliverables d WHERE ${delVis} AND d.organisation_id = o.id AND d.status IN ('approved', 'completed')) AS deliverables_completed,
             (SELECT COUNT(*) FROM ct_actions a WHERE ${actVis} AND a.organisation_id = o.id) AS actions_total,
             (SELECT COUNT(*) FROM ct_actions a WHERE ${actVis} AND a.organisation_id = o.id AND a.status IN (${join(OPEN_ACTION)})) AS actions_outstanding,
             (SELECT COUNT(*) FROM ct_actions a WHERE ${actVis} AND a.organisation_id = o.id AND a.status IN (${join(OPEN_ACTION)}) AND a.due_date < ${today}) AS actions_overdue,
             (SELECT COUNT(*) FROM ct_actions a WHERE ${actVis} AND a.organisation_id = o.id AND a.status = 'completed') AS actions_completed,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_training_bookings b WHERE ${bookVis} AND b.organisation_id = o.id AND b.status = 'booked')` : sql`NULL`} AS training_bookings_total,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_quiz_attempts qa WHERE qa.organisation_id = o.id)` : sql`NULL`} AS quiz_attempts_total,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_quiz_attempts qa WHERE qa.organisation_id = o.id AND qa.passed = TRUE)` : sql`NULL`} AS quiz_attempts_passed,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_certificates c WHERE c.organisation_id = o.id AND ${statusCase} = 'active')` : sql`NULL`} AS certificates_active,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_certificates c WHERE c.organisation_id = o.id AND ${statusCase} = 'expiring_soon')` : sql`NULL`} AS certificates_expiring_soon,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_certificates c WHERE c.organisation_id = o.id AND ${statusCase} = 'expired')` : sql`NULL`} AS certificates_expired,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_certificates c WHERE c.organisation_id = o.id AND ${statusCase} = 'revoked')` : sql`NULL`} AS certificates_revoked,
             ${allowTraining ? sql`(SELECT COUNT(*) FROM ct_certificates c WHERE c.organisation_id = o.id AND ${statusCase} = 'superseded')` : sql`NULL`} AS certificates_superseded
      FROM ct_organisations o
      WHERE ${filter}`;
    const optNum = (v) => (v === null || v === undefined ? null : Number(v));
    return {
      statement,
      orderBy: sql`organisation_name ASC, organisation_id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        accountReference: r.account_reference,
        organisationStatus: r.organisation_status,
        startDate: r.start_date || '',
        endDate: r.end_date || '',
        projectsTotal: Number(r.projects_total ?? 0),
        projectsActive: Number(r.projects_active ?? 0),
        projectsOnHold: Number(r.projects_on_hold ?? 0),
        projectsAwaitingClient: Number(r.projects_awaiting_client ?? 0),
        projectsAwaitingReview: Number(r.projects_awaiting_review ?? 0),
        projectsCompleted: Number(r.projects_completed ?? 0),
        deliverablesTotal: Number(r.deliverables_total ?? 0),
        deliverablesOverdue: Number(r.deliverables_overdue ?? 0),
        deliverablesPendingApproval: Number(r.deliverables_pending_approval ?? 0),
        deliverablesCompleted: Number(r.deliverables_completed ?? 0),
        actionsTotal: Number(r.actions_total ?? 0),
        actionsOutstanding: Number(r.actions_outstanding ?? 0),
        actionsOverdue: Number(r.actions_overdue ?? 0),
        actionsCompleted: Number(r.actions_completed ?? 0),
        trainingBookingsTotal: optNum(r.training_bookings_total),
        quizAttemptsTotal: optNum(r.quiz_attempts_total),
        quizAttemptsPassed: optNum(r.quiz_attempts_passed),
        certificatesActive: optNum(r.certificates_active),
        certificatesExpiringSoon: optNum(r.certificates_expiring_soon),
        certificatesExpired: optNum(r.certificates_expired),
        certificatesRevoked: optNum(r.certificates_revoked),
        certificatesSuperseded: optNum(r.certificates_superseded),
      }),
      summarize: async () => {
        const [agg, statusRows] = await Promise.all([
          db.first(sql`SELECT
              COUNT(*) AS organisations_total,
              COALESCE(SUM(projects_total), 0) AS projects_total,
              COALESCE(SUM(projects_active), 0) AS projects_active,
              COALESCE(SUM(deliverables_overdue), 0) AS deliverables_overdue,
              COALESCE(SUM(actions_outstanding), 0) AS actions_outstanding,
              COALESCE(SUM(actions_overdue), 0) AS actions_overdue,
              ${allowTraining ? sql`COALESCE(SUM(training_bookings_total), 0)` : sql`NULL`} AS training_bookings_total,
              ${allowTraining ? sql`COALESCE(SUM(quiz_attempts_total), 0)` : sql`NULL`} AS quiz_attempts_total,
              ${allowTraining ? sql`COALESCE(SUM(quiz_attempts_passed), 0)` : sql`NULL`} AS quiz_attempts_passed,
              ${allowTraining ? sql`COALESCE(SUM(certificates_active), 0)` : sql`NULL`} AS certificates_active,
              ${allowTraining ? sql`COALESCE(SUM(certificates_expiring_soon), 0)` : sql`NULL`} AS certificates_expiring_soon,
              ${allowTraining ? sql`COALESCE(SUM(certificates_expired), 0)` : sql`NULL`} AS certificates_expired,
              ${allowTraining ? sql`COALESCE(SUM(certificates_revoked), 0)` : sql`NULL`} AS certificates_revoked,
              ${allowTraining ? sql`COALESCE(SUM(certificates_superseded), 0)` : sql`NULL`} AS certificates_superseded
            FROM (${statement}) report_sum`),
          db.query(sql`SELECT o.status, COUNT(*) AS n FROM ct_organisations o WHERE ${filter} GROUP BY o.status`),
        ]);
        return {
          organisationsTotal: Number(agg?.organisations_total ?? 0),
          byStatus: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
          projectsTotal: Number(agg?.projects_total ?? 0),
          projectsActive: Number(agg?.projects_active ?? 0),
          deliverablesOverdue: Number(agg?.deliverables_overdue ?? 0),
          actionsOutstanding: Number(agg?.actions_outstanding ?? 0),
          actionsOverdue: Number(agg?.actions_overdue ?? 0),
          trainingIncluded: allowTraining,
          trainingBookingsTotal: optNum(agg?.training_bookings_total),
          quizAttemptsTotal: optNum(agg?.quiz_attempts_total),
          quizAttemptsPassed: optNum(agg?.quiz_attempts_passed),
          certificatesActive: optNum(agg?.certificates_active),
          certificatesExpiringSoon: optNum(agg?.certificates_expiring_soon),
          certificatesExpired: optNum(agg?.certificates_expired),
          certificatesRevoked: optNum(agg?.certificates_revoked),
          certificatesSuperseded: optNum(agg?.certificates_superseded),
          expiringSoonDays,
        };
      },
    };
  }

  if (type === 'deliverables') {
    let overduePart = empty;
    if (overdue === true) {
      overduePart = sql`d.due_date < ${today} AND d.status NOT IN ('approved', 'completed')`;
    } else if (overdue === false) {
      overduePart = sql`(d.due_date IS NULL OR d.due_date >= ${today} OR d.status IN ('approved', 'completed'))`;
    }
    const filter = db.and(
      sql`d.project_id IN (${projectRepo.visibleProjectIds(scope)})`,
      organisationId ? sql`d.organisation_id = ${organisationId}` : empty,
      projectId ? sql`d.project_id = ${projectId}` : empty,
      status ? sql`d.status = ${status}` : empty,
      overduePart,
      range('d.due_date', from, to),
    );
    const statement = sql`
      SELECT d.id, d.organisation_id, o.name AS organisation_name, dp.title AS project_title,
             d.title AS deliverable_title, c.full_name AS consultant_name, d.status, d.due_date, d.completed_date
      FROM ct_deliverables d
      JOIN ct_organisations o ON o.id = d.organisation_id
      JOIN ct_projects dp ON dp.id = d.project_id
      LEFT JOIN ct_users c ON c.id = d.consultant_id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`due_date ASC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        projectTitle: r.project_title,
        deliverableTitle: r.deliverable_title,
        consultantName: r.consultant_name || '',
        status: r.status,
        dueDate: r.due_date || '',
        completedDate: r.completed_date || '',
        isOverdue: Boolean(r.due_date && r.due_date < today && !DONE_DELIVERABLE.includes(r.status)),
      }),
      summarize: async () => {
        const [agg, statusRows] = await Promise.all([
          db.first(sql`SELECT COUNT(*) AS total,
              SUM(CASE WHEN d.due_date < ${today} AND d.status NOT IN ('approved', 'completed') THEN 1 ELSE 0 END) AS overdue,
              SUM(CASE WHEN d.status IN (${join(PENDING_DELIVERABLE)}) THEN 1 ELSE 0 END) AS pending_approval
            FROM ct_deliverables d WHERE ${filter}`),
          db.query(sql`SELECT d.status, COUNT(*) AS n FROM ct_deliverables d WHERE ${filter} GROUP BY d.status`),
        ]);
        return {
          total: Number(agg?.total ?? 0),
          overdue: Number(agg?.overdue ?? 0),
          pendingApproval: Number(agg?.pending_approval ?? 0),
          byStatus: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
        };
      },
    };
  }

  if (type === 'outstanding-actions') {
    let overduePart = empty;
    if (overdue === true) overduePart = sql`a.due_date < ${today}`;
    else if (overdue === false) overduePart = sql`(a.due_date IS NULL OR a.due_date >= ${today})`;
    const filter = db.and(
      actionRepo.visibleActionFilter(scope),
      status ? sql`a.status = ${status}` : sql`a.status IN (${join(OPEN_ACTION)})`,
      organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
      projectId ? sql`a.project_id = ${projectId}` : empty,
      userId ? sql`a.responsible_user_id = ${userId}` : empty,
      assigneeType ? sql`ru.user_type = ${assigneeType}` : empty,
      overduePart,
      range('a.due_date', from, to),
    );
    const statement = sql`
      SELECT a.id, a.organisation_id, o.name AS organisation_name, ap.title AS project_title,
             a.title AS action_title, ru.full_name AS responsible_user_name,
             ru.user_type AS responsible_user_type, a.status, a.due_date
      FROM ct_actions a
      JOIN ct_organisations o ON o.id = a.organisation_id
      LEFT JOIN ct_projects ap ON ap.id = a.project_id
      LEFT JOIN ct_users ru ON ru.id = a.responsible_user_id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`due_date ASC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        projectTitle: r.project_title || '',
        actionTitle: r.action_title,
        responsibleUserName: r.responsible_user_name || '',
        assigneeType: r.responsible_user_type || '',
        status: r.status,
        dueDate: r.due_date || '',
        isOverdue: Boolean(r.due_date && r.due_date < today),
      }),
      summarize: async () => {
        const [agg, statusRows] = await Promise.all([
          db.first(sql`SELECT COUNT(*) AS total,
              SUM(CASE WHEN due_date < ${today} THEN 1 ELSE 0 END) AS overdue,
              SUM(CASE WHEN responsible_user_type = 'staff' THEN 1 ELSE 0 END) AS assigned_staff,
              SUM(CASE WHEN responsible_user_type = 'client' THEN 1 ELSE 0 END) AS assigned_client,
              SUM(CASE WHEN responsible_user_type IS NULL THEN 1 ELSE 0 END) AS unassigned
            FROM (${statement}) report_sum`),
          db.query(sql`SELECT status, COUNT(*) AS n FROM (${statement}) report_sum GROUP BY status`),
        ]);
        return {
          total: Number(agg?.total ?? 0),
          overdue: Number(agg?.overdue ?? 0),
          assignedToStaff: Number(agg?.assigned_staff ?? 0),
          assignedToClient: Number(agg?.assigned_client ?? 0),
          unassigned: Number(agg?.unassigned ?? 0),
          byStatus: Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)])),
        };
      },
    };
  }

  if (type === 'training-attendance') {
    const filter = db.and(
      trainingRepo.visibleBookingFilter(scope, principal, 'b'),
      organisationId ? sql`b.organisation_id = ${organisationId}` : empty,
      courseId ? sql`s.course_id = ${courseId}` : empty,
      userId ? sql`b.user_id = ${userId}` : empty,
      status ? sql`b.status = ${status}` : empty,
      rangeUtc('s.starts_at', from, to),
    );
    const statement = sql`
      SELECT b.id, b.organisation_id, o.name AS organisation_name, co.title AS course_title, s.starts_at,
             tr.full_name AS trainer_name, u.full_name AS user_full_name, u.email AS user_email,
             b.attendee_name, b.attendee_email, b.status AS booking_status, att.attended, att.recorded_at
      FROM ct_training_bookings b
      JOIN ct_organisations o ON o.id = b.organisation_id
      JOIN ct_training_sessions s ON s.id = b.session_id
      JOIN ct_courses co ON co.id = s.course_id
      LEFT JOIN ct_users u ON u.id = b.user_id
      LEFT JOIN ct_users tr ON tr.id = s.trainer_id
      LEFT JOIN ct_attendance att ON att.booking_id = b.id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`starts_at DESC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        courseTitle: r.course_title,
        sessionStartsAt: toIso(r.starts_at) || '',
        trainerName: r.trainer_name || '',
        attendeeName: r.user_full_name || r.attendee_name || '',
        attendeeEmail: r.user_email || r.attendee_email || '',
        bookingStatus: r.booking_status,
        attended: r.attended === null || r.attended === undefined ? 'Pending' : (r.attended ? 'Yes' : 'No'),
        recordedAt: toIso(r.recorded_at) || '',
      }),
      summarize: async () => {
        const agg = await db.first(sql`SELECT COUNT(*) AS total,
            SUM(CASE WHEN booking_status = 'booked' THEN 1 ELSE 0 END) AS booked,
            SUM(CASE WHEN booking_status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
            SUM(CASE WHEN attended = TRUE THEN 1 ELSE 0 END) AS attended_yes,
            SUM(CASE WHEN attended = FALSE THEN 1 ELSE 0 END) AS attended_no,
            SUM(CASE WHEN attended IS NULL THEN 1 ELSE 0 END) AS attended_pending
          FROM (${statement}) report_sum`);
        return {
          total: Number(agg?.total ?? 0),
          booked: Number(agg?.booked ?? 0),
          cancelled: Number(agg?.cancelled ?? 0),
          attended: Number(agg?.attended_yes ?? 0),
          absent: Number(agg?.attended_no ?? 0),
          pending: Number(agg?.attended_pending ?? 0),
        };
      },
    };
  }

  if (type === 'training-certificates') {
    // Intentionally preserves legacy booking/session-based semantics (e-learning certificates are
    // reported separately via certificate-compliance with explicit source tagging).
    const allowedBookingIds = sql`SELECT vb.id FROM ct_training_bookings vb WHERE ${trainingRepo.visibleBookingFilter(scope, principal, 'vb')}`;
    const filter = db.and(
      sql`c.booking_id IN (${allowedBookingIds})`,
      organisationId ? sql`c.organisation_id = ${organisationId}` : empty,
      courseId ? sql`s.course_id = ${courseId}` : empty,
      userId ? sql`b.user_id = ${userId}` : empty,
      rangeUtc('c.issued_at', from, to),
    );
    const statement = sql`
      SELECT c.id, c.organisation_id, o.name AS organisation_name, c.certificate_number, co.title AS course_title,
             s.starts_at, c.issued_at, u.full_name AS user_full_name, u.email AS user_email,
             b.attendee_name, b.attendee_email
      FROM ct_certificates c
      JOIN ct_training_bookings b ON b.id = c.booking_id
      JOIN ct_training_sessions s ON s.id = b.session_id
      JOIN ct_courses co ON co.id = s.course_id
      JOIN ct_organisations o ON o.id = c.organisation_id
      LEFT JOIN ct_users u ON u.id = b.user_id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`issued_at DESC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        certificateNumber: r.certificate_number,
        courseTitle: r.course_title,
        sessionStartsAt: toIso(r.starts_at) || '',
        attendeeName: r.user_full_name || r.attendee_name || '',
        attendeeEmail: r.user_email || r.attendee_email || '',
        issuedAt: toIso(r.issued_at) || '',
      }),
      summarize: async () => {
        const agg = await db.first(sql`SELECT COUNT(*) AS total FROM (${statement}) report_sum`);
        return { total: Number(agg?.total ?? 0), scope: 'session_only' };
      },
    };
  }

  if (type === 'training-assessments') {
    let passedPart = empty;
    if (passed === true) passedPart = sql`qa.passed = TRUE`;
    else if (passed === false) passedPart = sql`qa.passed = FALSE`;
    const filter = db.and(
      orgScope(scope, 'qa.organisation_id'),
      organisationId ? sql`qa.organisation_id = ${organisationId}` : empty,
      courseId ? sql`qa.course_id = ${courseId}` : empty,
      userId ? sql`qa.user_id = ${userId}` : empty,
      status ? sql`qa.status = ${status}` : empty,
      passedPart,
      from ? sql`COALESCE(qa.submitted_at, qa.started_at) >= ${startUtc(from)}` : empty,
      to ? sql`COALESCE(qa.submitted_at, qa.started_at) <= ${endUtc(to)}` : empty,
    );
    const statement = sql`
      SELECT qa.id, qa.organisation_id, o.name AS organisation_name,
             qa.course_id, co.title AS course_title, co.course_type, co.is_mandatory,
             qa.quiz_id, q.title AS quiz_title,
             qa.user_id AS learner_id, u.full_name AS learner_name,
             qa.attempt_number, qa.status, qa.awarded_marks, qa.total_marks,
             qa.percentage, qa.passed, qa.started_at, qa.submitted_at
      FROM ct_quiz_attempts qa
      JOIN ct_organisations o ON o.id = qa.organisation_id
      JOIN ct_courses co ON co.id = qa.course_id
      JOIN ct_quizzes q ON q.id = qa.quiz_id
      JOIN ct_users u ON u.id = qa.user_id
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`started_at DESC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        courseId: r.course_id,
        courseTitle: r.course_title,
        courseType: r.course_type,
        isMandatory: Boolean(r.is_mandatory),
        quizId: r.quiz_id,
        quizTitle: r.quiz_title,
        learnerId: r.learner_id,
        learnerName: r.learner_name || '',
        attemptNumber: Number(r.attempt_number ?? 1),
        status: r.status,
        awardedMarks: r.awarded_marks === null || r.awarded_marks === undefined ? null : Number(r.awarded_marks),
        totalMarks: Number(r.total_marks ?? 0),
        percentage: r.percentage === null || r.percentage === undefined ? null : Number(r.percentage),
        passed: r.passed === null || r.passed === undefined ? 'Pending' : (r.passed ? 'Yes' : 'No'),
        startedAt: toIso(r.started_at) || '',
        submittedAt: toIso(r.submitted_at) || '',
      }),
      summarize: async () => {
        const agg = await db.first(sql`SELECT COUNT(*) AS total,
            COUNT(DISTINCT learner_id) AS distinct_learners,
            SUM(CASE WHEN passed = TRUE THEN 1 ELSE 0 END) AS passed_count,
            SUM(CASE WHEN passed = FALSE THEN 1 ELSE 0 END) AS failed_count,
            SUM(CASE WHEN passed IS NULL THEN 1 ELSE 0 END) AS pending_count,
            AVG(percentage) AS avg_percentage
          FROM (${statement}) report_sum`);
        return {
          total: Number(agg?.total ?? 0),
          distinctLearners: Number(agg?.distinct_learners ?? 0),
          passed: Number(agg?.passed_count ?? 0),
          failed: Number(agg?.failed_count ?? 0),
          pending: Number(agg?.pending_count ?? 0),
          avgPercentage: agg?.avg_percentage === null || agg?.avg_percentage === undefined
            ? null
            : Math.round(Number(agg.avg_percentage) * 100) / 100,
        };
      },
    };
  }

  if (type === 'certificate-compliance') {
    const statusCase = STATUS_CASE(today, soonEnd);
    const expiringEnd = expiringWithinDays !== undefined ? todaySql(expiringWithinDays) : null;
    const filter = db.and(
      orgScope(scope, 'c.organisation_id'),
      isTrainer(principal) ? sql`(c.source = 'elearning' OR s.trainer_id = ${principal.id})` : empty,
      organisationId ? sql`c.organisation_id = ${organisationId}` : empty,
      courseId ? sql`COALESCE(c.course_id, s.course_id) = ${courseId}` : empty,
      userId ? sql`COALESCE(c.user_id, b.user_id) = ${userId}` : empty,
      source ? sql`c.source = ${source}` : empty,
      status ? sql`${statusCase} = ${status}` : empty,
      expiringEnd !== null
        ? sql`c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL AND c.expiry_date BETWEEN ${today} AND ${expiringEnd}`
        : empty,
      rangeUtc('c.issued_at', from, to),
    );
    const statement = sql`
      SELECT c.id, c.organisation_id, o.name AS organisation_name, c.certificate_number,
             c.source, COALESCE(c.course_id, s.course_id) AS course_id, co.title AS course_title,
             COALESCE(u.full_name, b.attendee_name) AS holder_name,
             ${statusCase} AS status,
             CASE WHEN c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL THEN 1 ELSE 0 END AS is_current,
             c.issued_at, c.completed_at, c.expiry_date, c.revoked_at, c.superseded_at
      FROM ct_certificates c
      JOIN ct_organisations o ON o.id = c.organisation_id
      LEFT JOIN ct_training_bookings b ON b.id = c.booking_id
      LEFT JOIN ct_training_sessions s ON s.id = b.session_id
      LEFT JOIN ct_courses co ON co.id = COALESCE(c.course_id, s.course_id)
      LEFT JOIN ct_users u ON u.id = COALESCE(c.user_id, b.user_id)
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`issued_at DESC, id ASC`,
      mapRow: (r) => {
        const expiresOn = r.expiry_date ? lifecycle.toDateOnly(r.expiry_date) : '';
        return {
          organisationId: r.organisation_id,
          organisationName: r.organisation_name,
          certificateNumber: r.certificate_number,
          source: r.source || 'session',
          courseId: r.course_id || '',
          courseTitle: r.course_title || '',
          holderName: r.holder_name || '',
          status: r.status,
          isCurrent: Boolean(r.is_current),
          issuedAt: toIso(r.issued_at) || '',
          completedAt: toIso(r.completed_at) || '',
          expiresOn,
          daysUntilExpiry: expiresOn ? daysBetweenSql(today, expiresOn) : null,
          revokedAt: toIso(r.revoked_at) || '',
          supersededAt: toIso(r.superseded_at) || '',
        };
      },
      summarize: async () => {
        const agg = await db.first(sql`SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count,
            SUM(CASE WHEN status = 'expiring_soon' THEN 1 ELSE 0 END) AS expiring_soon_count,
            SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS expired_count,
            SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) AS revoked_count,
            SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded_count,
            SUM(CASE WHEN source = 'session' THEN 1 ELSE 0 END) AS session_count,
            SUM(CASE WHEN source = 'elearning' THEN 1 ELSE 0 END) AS elearning_count
          FROM (${statement}) report_sum`);
        const expiringSoon = Number(agg?.expiring_soon_count ?? 0);
        const expired = Number(agg?.expired_count ?? 0);
        return {
          total: Number(agg?.total ?? 0),
          active: Number(agg?.active_count ?? 0),
          expiringSoon,
          expired,
          revoked: Number(agg?.revoked_count ?? 0),
          superseded: Number(agg?.superseded_count ?? 0),
          outstandingRenewals: expiringSoon + expired,
          expiringSoonDays,
          bySource: {
            session: Number(agg?.session_count ?? 0),
            elearning: Number(agg?.elearning_count ?? 0),
          },
        };
      },
    };
  }

  if (type === 'training-assignments') {
    const effective = EFFECTIVE_STATUS(today);
    let overduePart = empty;
    if (overdue === true) overduePart = sql`${effective} = 'overdue'`;
    else if (overdue === false) overduePart = sql`${effective} <> 'overdue'`;
    const filter = db.and(
      orgScope(scope, 'a.organisation_id'),
      organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
      courseId ? sql`a.course_id = ${courseId}` : empty,
      userId ? sql`a.user_id = ${userId}` : empty,
      status ? sql`${effective} = ${status}` : empty,
      overduePart,
      range('a.assignment_date', from, to),
    );
    const statement = sql`
      SELECT a.id, a.organisation_id, o.name AS organisation_name, a.user_id, u.full_name AS learner_name,
             u.email AS learner_email, a.course_id, co.title AS course_title, a.assignment_type, a.priority,
             a.assignment_date, a.due_date, ${effective} AS status,
             CASE WHEN a.status = 'completed' THEN 100 ELSE a.progress_percent END AS progress_percent,
             a.completed_at, a.completion_source, ab.full_name AS assigned_by_name, a.cancelled_at, a.assigned_at
      FROM ct_training_assignments a
      JOIN ct_organisations o ON o.id = a.organisation_id
      JOIN ct_courses co ON co.id = a.course_id
      JOIN ct_users u ON u.id = a.user_id
      LEFT JOIN ct_users ab ON ab.id = a.assigned_by
      WHERE ${filter}`;
    return {
      statement,
      orderBy: sql`due_date IS NULL, due_date ASC, assigned_at DESC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        learnerId: r.user_id,
        learnerName: r.learner_name || '',
        learnerEmail: r.learner_email || '',
        courseId: r.course_id,
        courseTitle: r.course_title || '',
        assignmentType: r.assignment_type,
        priority: r.priority,
        assignmentDate: r.assignment_date || '',
        dueDate: r.due_date || '',
        status: r.status,
        progressPercent: r.progress_percent === null || r.progress_percent === undefined ? null : Number(r.progress_percent),
        completedAt: toIso(r.completed_at) || '',
        completionSource: r.completion_source || '',
        assignedByName: r.assigned_by_name || '',
        cancelledAt: toIso(r.cancelled_at) || '',
      }),
      summarize: async () => {
        const agg = await db.first(sql`SELECT COUNT(*) AS total,
            SUM(CASE WHEN status = 'not_started' THEN 1 ELSE 0 END) AS not_started,
            SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
            SUM(CASE WHEN status = 'overdue' THEN 1 ELSE 0 END) AS overdue,
            SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
            SUM(CASE WHEN assignment_type = 'mandatory' THEN 1 ELSE 0 END) AS mandatory,
            SUM(CASE WHEN assignment_type = 'optional' THEN 1 ELSE 0 END) AS optional_count,
            COUNT(DISTINCT user_id) AS learners
          FROM (${statement}) report_sum`);
        const n = (v) => Number(v ?? 0);
        return {
          total: n(agg?.total),
          notStarted: n(agg?.not_started),
          inProgress: n(agg?.in_progress),
          overdue: n(agg?.overdue),
          completed: n(agg?.completed),
          cancelled: n(agg?.cancelled),
          mandatory: n(agg?.mandatory),
          optional: n(agg?.optional_count),
          distinctLearners: n(agg?.learners),
          asOf: today,
        };
      },
    };
  }

  if (type === 'training-compliance') {
    const applicable = compliance.applicableMandatorySql(scope, { organisationId, courseId, userId }, today);
    const statement = sql`
      SELECT x.id, x.organisation_id, o.name AS organisation_name, x.user_id, u.full_name AS learner_name,
             u.email AS learner_email, x.course_id, co.title AS course_title, x.assignment_date, x.due_date,
             x.compliance_state, x.completed_at, x.valid_until_date, x.cert_expiry_date, x.assigned_at
      FROM (${applicable}) x
      JOIN ct_organisations o ON o.id = x.organisation_id
      JOIN ct_courses co ON co.id = x.course_id
      JOIN ct_users u ON u.id = x.user_id
      WHERE ${db.and(
        status ? sql`x.compliance_state = ${status}` : empty,
        range('x.assignment_date', from, to),
      )}`;
    return {
      statement,
      orderBy: sql`FIELD(compliance_state, 'overdue', 'expired', 'not_started', 'in_progress', 'completed'), due_date IS NULL, due_date ASC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        learnerId: r.user_id,
        learnerName: r.learner_name || '',
        learnerEmail: r.learner_email || '',
        courseId: r.course_id,
        courseTitle: r.course_title || '',
        assignmentDate: r.assignment_date || '',
        dueDate: r.due_date || '',
        complianceState: r.compliance_state,
        completedAt: toIso(r.completed_at) || '',
        validUntil: r.valid_until_date || '',
        certificateExpiresOn: r.cert_expiry_date || '',
      }),
      summarize: async () => {
        const agg = await db.first(sql`SELECT ${compliance.AGGREGATE_COLUMNS} FROM (${statement}) report_sum`);
        const learners = await db.first(sql`SELECT COUNT(*) AS learners,
            SUM(CASE WHEN outstanding = 0 THEN 1 ELSE 0 END) AS compliant
          FROM (SELECT user_id, SUM(CASE WHEN compliance_state = 'completed' THEN 0 ELSE 1 END) AS outstanding
                FROM (${statement}) report_learners GROUP BY user_id) report_sum`);
        return {
          ...compliance.totalsFromAggregate(agg),
          learners: Number(learners?.learners ?? 0),
          learnersFullyCompliant: Number(learners?.compliant ?? 0),
          learnersOutstanding: Number(learners?.learners ?? 0) - Number(learners?.compliant ?? 0),
          asOf: today,
        };
      },
    };
  }

  // client-activity (staff only — enforced in service/routes)
  const filter = db.and(
    orgScope(scope, 'a.organisation_id'),
    sql`a.organisation_id IS NOT NULL`,
    organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
    rangeUtc('a.created_at', from, to),
  );
  const statement = sql`
    SELECT a.id, a.organisation_id, o.name AS organisation_name, u.full_name AS actor_name, u.email AS actor_email,
           a.action, a.entity_type, a.entity_id, a.ip_address, a.created_at
    FROM ct_audit_log a
    JOIN ct_organisations o ON o.id = a.organisation_id
    LEFT JOIN ct_users u ON u.id = a.actor_user_id
    WHERE ${filter}`;
  return {
    statement,
    orderBy: sql`created_at DESC, id DESC`,
    mapRow: (r) => ({
      organisationId: r.organisation_id,
      organisationName: r.organisation_name,
      createdAt: toIso(r.created_at) || '',
      actorName: r.actor_name || '',
      actorEmail: r.actor_email || '',
      action: r.action,
      entityType: r.entity_type || '',
      entityId: r.entity_id || '',
      ipAddress: r.ip_address || '',
    }),
    summarize: async () => {
      const agg = await db.first(sql`SELECT COUNT(*) AS total FROM (${statement}) report_sum`);
      return { total: Number(agg?.total ?? 0) };
    },
  };
}

async function fetchPaginated({ statement, orderBy, mapRow }, { page, pageSize }) {
  // Wrap in a derived table so COUNT(*) works for both flat and GROUP BY queries under ONLY_FULL_GROUP_BY.
  const countRow = await db.first(sql`SELECT COUNT(*) AS total FROM (${statement}) report_sub`);
  const total = Number(countRow?.total ?? 0);
  const rows = await db.query(sql`SELECT * FROM (${statement}) report_rows ORDER BY ${orderBy}
    LIMIT ${Number(pageSize)} OFFSET ${(Number(page) - 1) * Number(pageSize)}`);
  return { rows: rows.map(mapRow), total };
}

async function fetchAllForExport({ statement, orderBy, mapRow }, limit = MAX_EXPORT_ROWS) {
  const safeLimit = Number(limit);
  const rows = await db.query(sql`SELECT * FROM (${statement}) report_rows ORDER BY ${orderBy} LIMIT ${safeLimit + 1}`);
  const truncated = rows.length > safeLimit;
  const sliced = truncated ? rows.slice(0, safeLimit) : rows;
  return { rows: sliced.map(mapRow), truncated, limit: safeLimit };
}

module.exports = {
  MAX_EXPORT_ROWS,
  STATUS_ALLOWLIST,
  buildReportQuery,
  fetchPaginated,
  fetchAllForExport,
};
