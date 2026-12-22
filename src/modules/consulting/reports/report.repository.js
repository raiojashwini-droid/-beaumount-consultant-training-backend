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
const projectRepo = require('../projects/project.repository');
const actionRepo = require('../actions/action.repository');
const trainingRepo = require('../training/training.repository');

const { sql, empty, join } = db;

const DONE_DELIVERABLE = ['approved', 'completed'];
const OPEN_ACTION = ['open', 'in_progress'];
const MAX_EXPORT_ROWS = 10000;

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

/**
 * Returns { statement, orderBy, mapRow }: `statement` is the complete SELECT (without ORDER BY/LIMIT),
 * so it can be counted as a derived table and paged or exported with the same ordering.
 */
function buildReportQuery(type, scope, principal, { organisationId, from, to }) {
  const today = todaySql();

  if (type === 'project-progress') {
    const filter = db.and(
      projectRepo.visibleProjectFilter(scope),
      organisationId ? sql`p.organisation_id = ${organisationId}` : empty,
      rangeUtc('p.created_at', from, to),
    );
    return {
      statement: sql`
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
        WHERE ${filter}`,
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
    };
  }

  if (type === 'consultancy-completion') {
    const memberJoin = scope.restrictToProjectMembership
      ? sql` AND p.id IN (SELECT project_id FROM ct_project_members WHERE user_id = ${scope.clientUserId})`
      : empty;
    const filter = db.and(
      orgScope(scope, 'o.id'),
      organisationId ? sql`o.id = ${organisationId}` : empty,
      rangeUtc('o.created_at', from, to),
    );
    return {
      // Explicit GROUP BY includes every non-aggregated selected column for ONLY_FULL_GROUP_BY.
      statement: sql`
        SELECT o.id AS organisation_id, o.name AS organisation_name, o.account_reference,
               o.status AS organisation_status, o.start_date, o.end_date,
               COUNT(p.id) AS projects_total,
               SUM(CASE WHEN p.status = 'completed' THEN 1 ELSE 0 END) AS projects_completed,
               SUM(CASE WHEN p.status IN ('in_progress', 'onboarding', 'awaiting_client_information', 'awaiting_beaumont_review', 'awaiting_client_approval') THEN 1 ELSE 0 END) AS projects_active,
               COALESCE(AVG(p.progress_percent), 0) AS avg_progress_percent
        FROM ct_organisations o
        LEFT JOIN ct_projects p ON p.organisation_id = o.id${memberJoin}
        WHERE ${filter}
        GROUP BY o.id, o.name, o.account_reference, o.status, o.start_date, o.end_date`,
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
    };
  }

  if (type === 'deliverables') {
    const filter = db.and(
      sql`d.project_id IN (${projectRepo.visibleProjectIds(scope)})`,
      organisationId ? sql`d.organisation_id = ${organisationId}` : empty,
      range('d.due_date', from, to),
    );
    return {
      statement: sql`
        SELECT d.id, d.organisation_id, o.name AS organisation_name, dp.title AS project_title,
               d.title AS deliverable_title, c.full_name AS consultant_name, d.status, d.due_date, d.completed_date
        FROM ct_deliverables d
        JOIN ct_organisations o ON o.id = d.organisation_id
        JOIN ct_projects dp ON dp.id = d.project_id
        LEFT JOIN ct_users c ON c.id = d.consultant_id
        WHERE ${filter}`,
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
    };
  }

  if (type === 'outstanding-actions') {
    const filter = db.and(
      actionRepo.visibleActionFilter(scope),
      sql`a.status IN (${join(OPEN_ACTION)})`,
      organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
      range('a.due_date', from, to),
    );
    return {
      statement: sql`
        SELECT a.id, a.organisation_id, o.name AS organisation_name, ap.title AS project_title,
               a.title AS action_title, ru.full_name AS responsible_user_name, a.status, a.due_date
        FROM ct_actions a
        JOIN ct_organisations o ON o.id = a.organisation_id
        LEFT JOIN ct_projects ap ON ap.id = a.project_id
        LEFT JOIN ct_users ru ON ru.id = a.responsible_user_id
        WHERE ${filter}`,
      orderBy: sql`due_date ASC, id ASC`,
      mapRow: (r) => ({
        organisationId: r.organisation_id,
        organisationName: r.organisation_name,
        projectTitle: r.project_title || '',
        actionTitle: r.action_title,
        responsibleUserName: r.responsible_user_name || '',
        status: r.status,
        dueDate: r.due_date || '',
        isOverdue: Boolean(r.due_date && r.due_date < today),
      }),
    };
  }

  if (type === 'training-attendance') {
    const filter = db.and(
      trainingRepo.visibleBookingFilter(scope, principal, 'b'),
      organisationId ? sql`b.organisation_id = ${organisationId}` : empty,
      rangeUtc('s.starts_at', from, to),
    );
    return {
      statement: sql`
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
        WHERE ${filter}`,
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
    };
  }

  if (type === 'training-certificates') {
    const allowedBookingIds = sql`SELECT vb.id FROM ct_training_bookings vb WHERE ${trainingRepo.visibleBookingFilter(scope, principal, 'vb')}`;
    const filter = db.and(
      sql`c.booking_id IN (${allowedBookingIds})`,
      organisationId ? sql`c.organisation_id = ${organisationId}` : empty,
      rangeUtc('c.issued_at', from, to),
    );
    return {
      statement: sql`
        SELECT c.id, c.organisation_id, o.name AS organisation_name, c.certificate_number, co.title AS course_title,
               s.starts_at, c.issued_at, u.full_name AS user_full_name, u.email AS user_email,
               b.attendee_name, b.attendee_email
        FROM ct_certificates c
        JOIN ct_training_bookings b ON b.id = c.booking_id
        JOIN ct_training_sessions s ON s.id = b.session_id
        JOIN ct_courses co ON co.id = s.course_id
        JOIN ct_organisations o ON o.id = c.organisation_id
        LEFT JOIN ct_users u ON u.id = b.user_id
        WHERE ${filter}`,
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
    };
  }

  // client-activity (staff only — enforced in service/routes)
  const filter = db.and(
    orgScope(scope, 'a.organisation_id'),
    sql`a.organisation_id IS NOT NULL`,
    organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
    rangeUtc('a.created_at', from, to),
  );
  return {
    statement: sql`
      SELECT a.id, a.organisation_id, o.name AS organisation_name, u.full_name AS actor_name, u.email AS actor_email,
             a.action, a.entity_type, a.entity_id, a.ip_address, a.created_at
      FROM ct_audit_log a
      JOIN ct_organisations o ON o.id = a.organisation_id
      LEFT JOIN ct_users u ON u.id = a.actor_user_id
      WHERE ${filter}`,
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
  const rows = await db.query(sql`SELECT * FROM (${statement}) report_rows ORDER BY ${orderBy} LIMIT ${Number(limit)}`);
  return rows.map(mapRow);
}

module.exports = {
  MAX_EXPORT_ROWS,
  buildReportQuery,
  fetchPaginated,
  fetchAllForExport,
};
