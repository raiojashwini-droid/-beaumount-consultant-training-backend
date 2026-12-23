'use strict';

/**
 * Dashboard figures and per-organisation workspace summaries.
 * Every count is real and computed strictly inside the caller's scope (consultants see only
 * assigned organisations; trainers see only their own training sessions; clients see only their
 * own organisation, and client_manager only their member projects).
 *
 * Sections are also gated by permission: a section whose read permission the caller's role lacks
 * (e.g. projects for a trainer) is returned as null and its queries are never run.
 *
 * All core & extension modules are implemented, so `pendingModules` has been removed.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { orgScope, assertOrgInScope, hasPermission } = require('../../../core/middleware/authorize');
const { todaySql, nowSql, toDto } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const deliverableService = require('../deliverables/deliverable.service');
const documentRepo = require('../documents/document.repository');
const actionRepo = require('../actions/action.repository');
const meetingRepo = require('../meetings/meeting.repository');
const trainingRepo = require('../training/training.repository');

const { sql, join } = db;

const CLOSED_PROJECT = ['completed'];
const DONE_DELIVERABLE = ['approved', 'completed'];
const NEARING_COMPLETION_DAYS = 14;
const UPCOMING_DAYS = 30;
const RECENT_ACTIVITY_LIMIT = 20;

/** Staff section -> permission(s) needed to see it (any one is enough). */
const STAFF_SECTION_PERMISSIONS = {
  clients: ['org.read'],
  projects: ['project.read'],
  deliverables: ['deliverable.read'],
  documents: ['document.read'],
  actions: ['action.read'],
  meetings: ['meeting.read'],
  training: ['training.session.read'],
};

/** Client section -> permission needed to see it. */
const CLIENT_SECTION_PERMISSIONS = {
  projects: ['client.projects.read'],
  deliverables: ['client.deliverables.read'],
  documents: ['client.documents.read'],
  actions: ['client.actions.read'],
  meetings: ['client.meetings.read'],
  training: ['client.training.read'],
};

/** Returns allowed(section) for this principal, reading the live role map. */
function sectionAccess(principal, map) {
  return (section) => map[section].some((perm) => hasPermission(principal, perm));
}

/** Runs fn() only when allowed; otherwise resolves to null without touching the database. */
function gated(allowed, fn) {
  return allowed ? fn() : Promise.resolve(null);
}

/** COUNT(*) FROM `from` WHERE all `parts`. */
async function countWhere(from, ...parts) {
  const row = await db.first(sql`SELECT COUNT(*) AS n FROM ${from} WHERE ${db.and(...parts)}`);
  return Number(row?.n ?? 0);
}

/** Count helpers bound to one scope: each table carries its own visibility fragment. */
function scopedCounters(scope) {
  return {
    projects: (...parts) => countWhere(sql`ct_projects p`, projectRepo.visibleProjectFilter(scope), ...parts),
    deliverables: (...parts) => countWhere(sql`ct_deliverables d`, deliverableService.visibleDeliverableFilter(scope), ...parts),
    openActions: (...parts) => countWhere(
      sql`ct_actions a`,
      actionRepo.visibleActionFilter(scope),
      sql`a.status IN (${join(actionRepo.OPEN_STATUSES)})`,
      ...parts,
    ),
    upcomingMeetings: (now) => countWhere(
      sql`ct_meetings m`,
      meetingRepo.visibleMeetingFilter(scope),
      sql`m.status = 'scheduled' AND m.starts_at >= ${now}`,
    ),
  };
}

async function trainingCounts(scope, principal) {
  const bookingIds = sql`SELECT b.id FROM ct_training_bookings b WHERE ${trainingRepo.visibleBookingFilter(scope, principal)}`;
  const [bookings, attended, certificatesIssued] = await Promise.all([
    countWhere(sql`ct_training_bookings b`, trainingRepo.visibleBookingFilter(scope, principal), sql`b.status = 'booked'`),
    countWhere(sql`ct_attendance att`, sql`att.booking_id IN (${bookingIds})`, sql`att.attended = TRUE`),
    countWhere(sql`ct_certificates ce`, sql`ce.booking_id IN (${bookingIds})`),
  ]);
  return { bookings, attended, certificatesIssued };
}

function documentsAwaitingReviewCount(scope) {
  return countWhere(
    sql`ct_documents d`,
    documentRepo.visibleDocumentFilter(scope),
    sql`d.visibility = 'shared'`,
    sql`d.current_version_id IS NOT NULL`,
    sql`EXISTS (SELECT 1 FROM ct_document_reviews rr
                WHERE rr.document_version_id = d.current_version_id AND rr.action = 'review_requested')`,
    sql`NOT EXISTS (SELECT 1 FROM ct_document_reviews ra
                    WHERE ra.document_version_id = d.current_version_id AND ra.action = 'approved')`,
  );
}

async function recentActivityRows(scope, limit = RECENT_ACTIVITY_LIMIT) {
  // Safe allow-list only: never expose metadata, email, password, or token columns.
  const rows = await db.query(sql`
    SELECT a.action, a.entity_type, a.entity_id, a.organisation_id, o.name AS organisation_name,
           u.full_name AS actor_name, a.created_at
    FROM ct_audit_log a
    LEFT JOIN ct_users u ON u.id = a.actor_user_id
    LEFT JOIN ct_organisations o ON o.id = a.organisation_id
    WHERE ${orgScope(scope, 'a.organisation_id')}
      AND a.organisation_id IS NOT NULL
      AND a.action NOT IN ('auth.login_failed', 'auth.login_blocked')
    ORDER BY a.created_at DESC, a.id DESC
    LIMIT ${Number(limit)}`);
  return rows.map((r) => toDto(r, ['action', 'entity_type', 'entity_id', 'organisation_id', 'organisation_name', 'actor_name', 'created_at']));
}

async function adminDashboard(scope, principal) {
  const today = todaySql();
  const nearEnd = todaySql(NEARING_COMPLETION_DAYS);
  const now = nowSql();
  const count = scopedCounters(scope);
  const notClosed = sql`p.status NOT IN (${join(CLOSED_PROJECT)})`;
  const can = sectionAccess(principal, STAFF_SECTION_PERMISSIONS);

  const [
    orgCounts,
    activeProjects,
    nearingCompletion,
    overdue,
    awaitingClient,
    amendmentsRequired,
    documentsAwaitingReview,
    actionsOutstanding,
    actionsOverdue,
    upcomingMeetings,
    training,
    recentActivity,
  ] = await Promise.all([
    gated(can('clients'), () => db.query(sql`SELECT status, COUNT(*) AS n FROM ct_organisations WHERE ${orgScope(scope, 'id')} GROUP BY status`)),
    gated(can('projects'), () => count.projects(sql`p.status NOT IN (${join([...CLOSED_PROJECT, 'on_hold'])})`)),
    gated(can('projects'), () => count.projects(notClosed, sql`p.expected_completion_date BETWEEN ${today} AND ${nearEnd}`)),
    gated(can('deliverables'), () => count.deliverables(sql`d.due_date < ${today}`, sql`d.status NOT IN (${join(DONE_DELIVERABLE)})`)),
    gated(can('deliverables'), () => count.deliverables(sql`d.status IN ('submitted_for_review', 'awaiting_client_feedback')`)),
    gated(can('deliverables'), () => count.deliverables(sql`d.status = 'amendments_required'`)),
    gated(can('documents'), () => documentsAwaitingReviewCount(scope)),
    gated(can('actions'), () => count.openActions()),
    gated(can('actions'), () => count.openActions(sql`a.due_date < ${today}`)),
    gated(can('meetings'), () => count.upcomingMeetings(now)),
    gated(can('training'), () => trainingCounts(scope, principal)),
    recentActivityRows(scope, RECENT_ACTIVITY_LIMIT),
  ]);

  const byStatus = Object.fromEntries((orgCounts || []).map((r) => [r.status, Number(r.n)]));

  return {
    clients: can('clients')
      ? {
          total: Object.values(byStatus).reduce((a, b) => a + b, 0),
          active: byStatus.active || 0,
          onboarding: byStatus.onboarding || 0,
          onHold: byStatus.on_hold || 0,
          completed: byStatus.completed || 0,
          archived: byStatus.archived || 0,
        }
      : null,
    projects: can('projects')
      ? { active: activeProjects, nearingCompletion, nearingCompletionDays: NEARING_COMPLETION_DAYS }
      : null,
    deliverables: can('deliverables')
      ? { overdue, awaitingClientFeedback: awaitingClient, amendmentsRequired }
      : null,
    documents: can('documents') ? { awaitingReview: documentsAwaitingReview } : null,
    actions: can('actions') ? { outstanding: actionsOutstanding, overdue: actionsOverdue } : null,
    meetings: can('meetings') ? { upcoming: upcomingMeetings } : null,
    training,
    recentActivity,
  };
}

async function workspaceSummary(scope, principal, organisationId) {
  assertOrgInScope(scope, organisationId);
  const org = await db.findOne('ct_organisations', { id: organisationId });
  if (!org) throw AppError.notFound();

  const wsScope = { all: false, organisationIds: [organisationId] };
  const today = todaySql();
  const nearEnd = todaySql(NEARING_COMPLETION_DAYS);
  const now = nowSql();
  const count = scopedCounters(wsScope);
  const can = sectionAccess(principal, STAFF_SECTION_PERMISSIONS);

  const [
    projTotal,
    projActive,
    projCompleted,
    projNearing,
    delTotal,
    delOverdue,
    delAwaiting,
    delAmendments,
    docsTotal,
    docsAwaitingReview,
    actionsOutstanding,
    actionsOverdue,
    upcomingMeetings,
    training,
    recentActivity,
  ] = await Promise.all([
    gated(can('projects'), () => count.projects()),
    gated(can('projects'), () => count.projects(sql`p.status NOT IN (${join([...CLOSED_PROJECT, 'on_hold'])})`)),
    gated(can('projects'), () => count.projects(sql`p.status = 'completed'`)),
    gated(can('projects'), () => count.projects(sql`p.status NOT IN (${join(CLOSED_PROJECT)})`, sql`p.expected_completion_date BETWEEN ${today} AND ${nearEnd}`)),
    gated(can('deliverables'), () => count.deliverables()),
    gated(can('deliverables'), () => count.deliverables(sql`d.due_date < ${today}`, sql`d.status NOT IN (${join(DONE_DELIVERABLE)})`)),
    gated(can('deliverables'), () => count.deliverables(sql`d.status IN ('submitted_for_review', 'awaiting_client_feedback')`)),
    gated(can('deliverables'), () => count.deliverables(sql`d.status = 'amendments_required'`)),
    gated(can('documents'), () => countWhere(sql`ct_documents d`, documentRepo.visibleDocumentFilter(wsScope))),
    gated(can('documents'), () => documentsAwaitingReviewCount(wsScope)),
    gated(can('actions'), () => count.openActions()),
    gated(can('actions'), () => count.openActions(sql`a.due_date < ${today}`)),
    gated(can('meetings'), () => count.upcomingMeetings(now)),
    gated(can('training'), () => trainingCounts(wsScope, principal)),
    recentActivityRows(wsScope, 10),
  ]);

  return {
    organisation: toDto(org, ['id', 'name', 'account_reference', 'status', 'start_date', 'end_date', 'assigned_consultant_id']),
    projects: can('projects')
      ? { total: projTotal, active: projActive, completed: projCompleted, nearingCompletion: projNearing }
      : null,
    deliverables: can('deliverables')
      ? { total: delTotal, overdue: delOverdue, awaitingClientFeedback: delAwaiting, amendmentsRequired: delAmendments }
      : null,
    documents: can('documents') ? { total: docsTotal, awaitingReview: docsAwaitingReview } : null,
    actions: can('actions') ? { outstanding: actionsOutstanding, overdue: actionsOverdue } : null,
    meetings: can('meetings') ? { upcoming: upcomingMeetings } : null,
    training,
    recentActivity,
  };
}

async function searchClients(scope, principal, { q, status, page, pageSize }) {
  let searchPart = db.empty;
  if (q) {
    const pattern = db.likeContains(q.toLowerCase());
    searchPart = sql`(LOWER(name) LIKE ${pattern} ESCAPE '!' OR LOWER(account_reference) LIKE ${pattern} ESCAPE '!')`;
  }
  const filter = db.and(orgScope(scope, 'id'), status ? sql`status = ${status}` : db.empty, searchPart);
  const { rows, meta } = await db.paginate(
    { select: sql`id`, from: sql`ct_organisations`, filter, orderBy: sql`name ASC, id ASC` },
    { page, pageSize },
  );
  const summaries = await Promise.all(rows.map((r) => workspaceSummary(scope, principal, r.id)));
  return { data: summaries, meta };
}

async function clientDashboard(principal, scope) {
  const org = await db.findOne('ct_organisations', { id: principal.organisationId });
  const today = todaySql();
  const now = nowSql();
  const count = scopedCounters(scope);
  const can = sectionAccess(principal, CLIENT_SECTION_PERMISSIONS);

  const deliverableList = (...parts) => db.query(sql`
    SELECT d.id, d.title, d.project_id, dp.title AS project_title, d.status, d.due_date
    FROM ct_deliverables d
    JOIN ct_projects dp ON dp.id = d.project_id
    WHERE ${db.and(deliverableService.visibleDeliverableFilter(scope), ...parts)}
    ORDER BY d.due_date ASC
    LIMIT 10`);

  const [
    projects,
    activeProjectsCount,
    attentionProjectsCount,
    recentUpdates,
    awaitingYou,
    upcoming,
    documentsTotal,
    documentsAwaitingReview,
    actionsOutstanding,
    actionsOverdue,
    upcomingMeetings,
    training,
  ] = await Promise.all([
    gated(can('projects'), () => db.query(sql`
      SELECT p.id, p.title, p.status, p.progress_percent, p.expected_completion_date
      FROM ct_projects p
      WHERE ${projectRepo.visibleProjectFilter(scope)} AND p.status <> 'completed'
      ORDER BY p.expected_completion_date ASC
      LIMIT 10`)),
    gated(can('projects'), () => count.projects(sql`p.status NOT IN ('completed', 'on_hold')`)),
    gated(can('projects'), () => count.projects(sql`(p.status IN ('awaiting_client_information', 'awaiting_client_approval') OR (p.expected_completion_date < ${today} AND p.status NOT IN ('completed', 'on_hold')))`)),
    gated(can('projects'), () => db.query(sql`
      SELECT pu.id, pu.project_id, dp.title AS project_title, pu.author_id, u.full_name AS author_name,
             pu.body, pu.progress_percent, pu.created_at
      FROM ct_project_updates pu
      JOIN ct_projects dp ON dp.id = pu.project_id
      JOIN ct_users u ON u.id = pu.author_id
      WHERE ${projectRepo.visibleProjectFilter(scope, 'dp')} AND pu.visible_to_client = TRUE
      ORDER BY pu.created_at DESC, pu.id DESC
      LIMIT 10`)),
    gated(can('deliverables'), () => deliverableList(sql`d.status IN ('submitted_for_review', 'awaiting_client_feedback')`)),
    gated(can('deliverables'), () => deliverableList(
      sql`d.due_date BETWEEN ${today} AND ${todaySql(UPCOMING_DAYS)}`,
      sql`d.status NOT IN (${join(DONE_DELIVERABLE)})`,
    )),
    gated(can('documents'), () => countWhere(sql`ct_documents d`, documentRepo.visibleDocumentFilter(scope))),
    gated(can('documents'), () => documentsAwaitingReviewCount(scope)),
    gated(can('actions'), () => count.openActions()),
    gated(can('actions'), () => count.openActions(sql`a.due_date < ${today}`)),
    gated(can('meetings'), () => count.upcomingMeetings(now)),
    gated(can('training'), () => trainingCounts(scope, principal)),
  ]);

  const deliverableDto = (d) => toDto(d, ['id', 'title', 'project_id', 'project_title', 'status', 'due_date']);
  const updateDto = (u) => toDto(u, ['id', 'project_id', 'project_title', 'author_id', 'author_name', 'body', 'progress_percent', 'created_at']);
  return {
    welcomeName: principal.fullName,
    organisation: org ? { id: org.id, name: org.name, status: org.status, logoDocumentId: org.logo_document_id } : null,
    projectsSummary: can('projects') ? { active: activeProjectsCount, requiringAttention: attentionProjectsCount } : null,
    activeProjects: projects && projects.map((p) => toDto(p, ['id', 'title', 'status', 'progress_percent', 'expected_completion_date'])),
    recentUpdates: recentUpdates && recentUpdates.map(updateDto),
    deliverablesAwaitingYourReview: awaitingYou && awaitingYou.map(deliverableDto),
    upcomingDeadlines: upcoming && upcoming.map(deliverableDto),
    upcomingDeadlinesDays: UPCOMING_DAYS,
    documents: can('documents') ? { total: documentsTotal, awaitingReview: documentsAwaitingReview } : null,
    actions: can('actions') ? { outstanding: actionsOutstanding, overdue: actionsOverdue } : null,
    meetings: can('meetings') ? { upcoming: upcomingMeetings } : null,
    training,
    generatedAt: new Date().toISOString(),
  };
}

module.exports = {
  RECENT_ACTIVITY_LIMIT,
  adminDashboard,
  clientDashboard,
  workspaceSummary,
  searchClients,
};
