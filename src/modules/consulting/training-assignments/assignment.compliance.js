'use strict';

/**
 * D1-MP10 compliance engine and dashboards.
 *
 * Applicable mandatory assignments = for each active learner who is still a member of the assignment's
 * organisation, the LATEST non-cancelled mandatory assignment per course (older ones are history, so a
 * renewal never double counts). Cancelled assignments are never applicable.
 *
 * Each applicable assignment has exactly one compliance state:
 *   completed    completed and still valid
 *   expired      completed, but its validity ended and no valid certificate replaced it (renewal needed)
 *   overdue      open and past its due date
 *   in_progress  open, started, not overdue
 *   not_started  open, not started, not overdue
 *
 * compliancePercentage        = completed (including expired) / applicable x 100   (the MP10 formula)
 * currentCompliancePercentage = completed and still valid     / applicable x 100
 * Both are null when there are no applicable assignments (never a division by zero).
 * A learner is fully compliant when every applicable mandatory assignment is completed and still valid.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { orgScope, assertOrgInScope } = require('../../../core/middleware/authorize');
const { todaySql, toIso } = require('../../../core/utils');
const lifecycle = require('../certificates/certificate.lifecycle');
const assignments = require('./assignment.service');

const { sql, empty } = db;

const percentage = (part, whole) => (whole > 0 ? Math.round((part / whole) * 10000) / 100 : null);
const num = (v) => Number(v ?? 0);

function expiringSoonDays() {
  return lifecycle.readReminderConfig(process.env).expiringSoonDays;
}

/** Filters on the assignment alias `a` shared by every compliance query. */
function scopeFilter(scope, { organisationId = null, courseId = null, userId = null } = {}) {
  return db.and(
    orgScope(scope, 'a.organisation_id'),
    organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
    courseId ? sql`a.course_id = ${courseId}` : empty,
    userId ? sql`a.user_id = ${userId}` : empty,
  );
}

/**
 * Derived-table SQL: one row per applicable mandatory assignment with its compliance_state.
 * `includeOptional` (training matrix only) considers the latest assignment of either type.
 */
function applicableMandatorySql(scope, filters, today, { includeOptional = false } = {}) {
  const typeFilter = (alias) => (includeOptional ? sql`1 = 1` : sql`${db.id(`${alias}.assignment_type`)} = 'mandatory'`);
  return sql`
    SELECT a.id, a.assignment_type, a.organisation_id, a.user_id, a.course_id, a.status, a.due_date, a.completed_at,
           a.valid_until_date, a.assignment_date, a.assigned_at, a.progress_percent,
           cc.id AS cert_id, cc.expiry_date AS cert_expiry_date,
           CASE
             WHEN a.status = 'completed' THEN
               CASE WHEN a.valid_until_date IS NOT NULL AND a.valid_until_date < ${today}
                         AND NOT (cc.id IS NOT NULL AND (cc.expiry_date IS NULL OR cc.expiry_date >= ${today}))
                    THEN 'expired' ELSE 'completed' END
             WHEN a.due_date IS NOT NULL AND a.due_date < ${today} THEN 'overdue'
             WHEN a.status = 'in_progress' THEN 'in_progress'
             ELSE 'not_started'
           END AS compliance_state
    FROM ct_training_assignments a
    JOIN ct_users u ON u.id = a.user_id AND u.status = 'active'
    LEFT JOIN ct_certificates cc ON cc.id = (
      SELECT c2.id FROM ct_certificates c2
      WHERE c2.user_id = a.user_id AND c2.course_id = a.course_id AND c2.organisation_id = a.organisation_id
        AND c2.revoked_at IS NULL AND c2.superseded_by_certificate_id IS NULL
      ORDER BY c2.issued_at DESC, c2.id DESC LIMIT 1)
    WHERE ${typeFilter('a')} AND a.status <> 'cancelled'
      AND ${scopeFilter(scope, filters)}
      AND EXISTS (SELECT 1 FROM ct_memberships m WHERE m.user_id = a.user_id AND m.organisation_id = a.organisation_id)
      AND NOT EXISTS (
        SELECT 1 FROM ct_training_assignments a2
        WHERE a2.user_id = a.user_id AND a2.course_id = a.course_id AND a2.organisation_id = a.organisation_id
          AND ${typeFilter('a2')} AND a2.status <> 'cancelled'
          AND (a2.assigned_at > a.assigned_at OR (a2.assigned_at = a.assigned_at AND a2.id > a.id)))`;
}

/**
 * MP10 certificate vocabulary (derived, never stored):
 *   revoked          revoked by staff
 *   renewed          replaced by a newer certificate for the same course (superseded)
 *   renewal_pending  expiring soon or expired AND the learner has an open assignment for the course
 *   expired          past its expiry date
 *   expiring_soon    expires within the expiring-soon window (CERTIFICATE_EXPIRING_SOON_DAYS)
 *   valid            otherwise, including certificates that never expire
 */
const EXPIRY_STATUS = (today, soonEnd) => sql`CASE
    WHEN c.revoked_at IS NOT NULL THEN 'revoked'
    WHEN c.superseded_by_certificate_id IS NOT NULL THEN 'renewed'
    WHEN c.expiry_date IS NOT NULL AND c.expiry_date <= ${soonEnd} AND EXISTS (
      SELECT 1 FROM ct_training_assignments ra
      WHERE ra.user_id = c.user_id AND ra.course_id = c.course_id AND ra.organisation_id = c.organisation_id
        AND ra.status IN ('not_started', 'in_progress')) THEN 'renewal_pending'
    WHEN c.expiry_date IS NULL THEN 'valid'
    WHEN c.expiry_date < ${today} THEN 'expired'
    WHEN c.expiry_date <= ${soonEnd} THEN 'expiring_soon'
    ELSE 'valid' END`;

/** Current certificates of active learners in scope, counted by MP10 expiry status. */
async function certificateCounts(scope, { organisationId = null, courseId = null, userId = null }, today, soonEnd) {
  const filter = db.and(
    orgScope(scope, 'c.organisation_id'),
    sql`c.user_id IS NOT NULL AND c.course_id IS NOT NULL`,
    sql`c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL`,
    organisationId ? sql`c.organisation_id = ${organisationId}` : empty,
    courseId ? sql`c.course_id = ${courseId}` : empty,
    userId ? sql`c.user_id = ${userId}` : empty,
  );
  const rows = await db.query(sql`SELECT expiry_status, COUNT(*) AS n FROM (
      SELECT ${EXPIRY_STATUS(today, soonEnd)} AS expiry_status
      FROM ct_certificates c JOIN ct_users u ON u.id = c.user_id AND u.status = 'active'
      WHERE ${filter}) x GROUP BY expiry_status`);
  const by = Object.fromEntries(rows.map((r) => [r.expiry_status, num(r.n)]));
  return {
    valid: by.valid || 0,
    expiringSoon: by.expiring_soon || 0,
    expired: by.expired || 0,
    renewalPending: by.renewal_pending || 0,
  };
}

function totalsFromAggregate(agg) {
  const applicable = num(agg?.applicable);
  const completedValid = num(agg?.completed_valid);
  const lapsed = num(agg?.lapsed);
  const completed = completedValid + lapsed;
  return {
    applicable,
    completed,
    completedValid,
    expired: lapsed,
    pending: num(agg?.in_progress) + num(agg?.not_started),
    inProgress: num(agg?.in_progress),
    notStarted: num(agg?.not_started),
    overdue: num(agg?.overdue),
    compliancePercentage: percentage(completed, applicable),
    currentCompliancePercentage: percentage(completedValid, applicable),
  };
}

const AGGREGATE_COLUMNS = sql`COUNT(*) AS applicable,
  SUM(CASE WHEN compliance_state = 'completed' THEN 1 ELSE 0 END) AS completed_valid,
  SUM(CASE WHEN compliance_state = 'expired' THEN 1 ELSE 0 END) AS lapsed,
  SUM(CASE WHEN compliance_state = 'overdue' THEN 1 ELSE 0 END) AS overdue,
  SUM(CASE WHEN compliance_state = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
  SUM(CASE WHEN compliance_state = 'not_started' THEN 1 ELSE 0 END) AS not_started`;

async function overview(scope, query) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const today = todaySql();
  const window = expiringSoonDays();
  const soonEnd = todaySql(window);
  const filters = { organisationId: query.organisationId || null, courseId: query.courseId || null };
  const applicable = applicableMandatorySql(scope, filters, today);
  const [agg, learners, optional, certificates] = await Promise.all([
    db.first(sql`SELECT ${AGGREGATE_COLUMNS} FROM (${applicable}) x`),
    db.first(sql`SELECT COUNT(*) AS learners,
        SUM(CASE WHEN outstanding = 0 THEN 1 ELSE 0 END) AS compliant,
        SUM(CASE WHEN outstanding > 0 THEN 1 ELSE 0 END) AS outstanding
      FROM (SELECT user_id, SUM(CASE WHEN compliance_state = 'completed' THEN 0 ELSE 1 END) AS outstanding
            FROM (${applicable}) x GROUP BY user_id) y`),
    db.first(sql`SELECT
        SUM(CASE WHEN a.status IN ('not_started', 'in_progress') THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END) AS completed_count
      FROM ct_training_assignments a JOIN ct_users u ON u.id = a.user_id AND u.status = 'active'
      WHERE a.assignment_type = 'optional' AND ${scopeFilter(scope, filters)}`),
    certificateCounts(scope, filters, today, soonEnd),
  ]);
  return {
    asOf: today,
    expiringSoonDays: window,
    filters: { organisationId: filters.organisationId, courseId: filters.courseId },
    mandatory: totalsFromAggregate(agg),
    learners: {
      withMandatoryTraining: num(learners?.learners),
      fullyCompliant: num(learners?.compliant),
      outstanding: num(learners?.outstanding),
    },
    optional: { open: num(optional?.open_count), completed: num(optional?.completed_count) },
    certificates,
  };
}

// ---- Learners -----------------------------------------------------------------------------------

function memberFilter(scope, query) {
  const roles = assignments.learnerCapableRoles();
  const like = query.search ? db.likeContains(query.search.toLowerCase()) : null;
  return db.and(
    orgScope(scope, 'm.organisation_id'),
    query.organisationId ? sql`m.organisation_id = ${query.organisationId}` : empty,
    sql`u.user_type = 'client' AND u.status = 'active'`,
    roles.length ? sql`m.role IN (${db.join(roles)})` : sql`1 = 0`,
    like ? sql`(LOWER(u.full_name) LIKE ${like} ESCAPE '!' OR LOWER(u.email) LIKE ${like} ESCAPE '!')` : empty,
  );
}

function learnerRowsSql(scope, query, today, { userId = null } = {}) {
  const applicable = applicableMandatorySql(scope, {
    organisationId: query.organisationId || null, courseId: query.courseId || null, userId,
  }, today);
  return sql`
    SELECT m.user_id, u.full_name, u.email, m.role, m.organisation_id, o.name AS organisation_name,
      COUNT(x.id) AS applicable,
      SUM(CASE WHEN x.compliance_state = 'completed' THEN 1 ELSE 0 END) AS completed_valid,
      SUM(CASE WHEN x.compliance_state = 'expired' THEN 1 ELSE 0 END) AS lapsed,
      SUM(CASE WHEN x.compliance_state = 'overdue' THEN 1 ELSE 0 END) AS overdue,
      SUM(CASE WHEN x.compliance_state = 'in_progress' THEN 1 ELSE 0 END) AS in_progress,
      SUM(CASE WHEN x.compliance_state = 'not_started' THEN 1 ELSE 0 END) AS not_started,
      MIN(CASE WHEN x.compliance_state IN ('overdue', 'in_progress', 'not_started') THEN x.due_date END) AS next_due_date,
      (SELECT COUNT(*) FROM ct_certificates c WHERE c.user_id = m.user_id AND c.organisation_id = m.organisation_id
         AND c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL
         AND c.expiry_date IS NOT NULL AND c.expiry_date < ${today}) AS expired_certificates,
      (SELECT COUNT(*) FROM ct_certificates c WHERE c.user_id = m.user_id AND c.organisation_id = m.organisation_id
         AND c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL
         AND c.expiry_date IS NOT NULL AND c.expiry_date >= ${today} AND c.expiry_date <= ${todaySql(expiringSoonDays())}) AS expiring_certificates
    FROM ct_memberships m
    JOIN ct_users u ON u.id = m.user_id
    JOIN ct_organisations o ON o.id = m.organisation_id
    LEFT JOIN (${applicable}) x ON x.user_id = m.user_id AND x.organisation_id = m.organisation_id
    WHERE ${memberFilter(scope, query)}${userId ? sql` AND m.user_id = ${userId}` : empty}
    GROUP BY m.user_id, u.full_name, u.email, m.role, m.organisation_id, o.name`;
}

function learnerStatus(row) {
  const applicable = num(row.applicable);
  if (!applicable) return 'no_mandatory_training';
  return num(row.completed_valid) === applicable ? 'compliant' : 'outstanding';
}

function learnerRowToApi(row) {
  const applicable = num(row.applicable);
  const completedValid = num(row.completed_valid);
  const lapsed = num(row.lapsed);
  return {
    learner: { id: row.user_id, fullName: row.full_name, email: row.email, role: row.role },
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    complianceStatus: learnerStatus(row),
    mandatory: {
      applicable,
      completed: completedValid + lapsed,
      completedValid,
      expired: lapsed,
      overdue: num(row.overdue),
      inProgress: num(row.in_progress),
      notStarted: num(row.not_started),
      compliancePercentage: percentage(completedValid + lapsed, applicable),
      currentCompliancePercentage: percentage(completedValid, applicable),
    },
    nextDueDate: row.next_due_date || null,
    certificates: { expired: num(row.expired_certificates), expiringSoon: num(row.expiring_certificates) },
  };
}

async function listLearners(scope, query) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const today = todaySql();
  let statusPart = empty;
  if (query.status === 'compliant') statusPart = sql`t.applicable > 0 AND t.completed_valid = t.applicable`;
  else if (query.status === 'outstanding') statusPart = sql`t.applicable > 0 AND t.completed_valid < t.applicable`;
  else if (query.status === 'no_mandatory_training') statusPart = sql`t.applicable = 0`;
  const { rows, meta } = await db.paginate({
    select: sql`t.*`,
    from: sql`(${learnerRowsSql(scope, query, today)}) t`,
    filter: db.and(statusPart),
    orderBy: sql`(t.applicable - t.completed_valid) DESC, t.overdue DESC, t.full_name ASC, t.user_id ASC`,
  }, { page: query.page, pageSize: query.pageSize });
  return { data: rows.map(learnerRowToApi), meta: { ...meta, asOf: today } };
}

// ---- Certificate expiry (MP10 vocabulary) -------------------------------------------------------

function derivedValidityMonths(issuedOn, expiresOn) {
  if (!issuedOn || !expiresOn) return null;
  for (let months = 1; months <= 240; months += 1) {
    if (lifecycle.addMonthsUtc(issuedOn, months) === expiresOn) return months;
  }
  return null;
}

function certificateExpiryToApi(row, today, window) {
  const expiresOn = row.expiry_date || null;
  const issuedOn = row.issued_at ? String(row.issued_at).slice(0, 10) : null;
  return {
    id: row.id,
    certificateNumber: row.certificate_number,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    learner: row.user_id ? { id: row.user_id, fullName: row.user_full_name || null } : null,
    course: row.course_id ? { id: row.course_id, title: row.course_title || null } : null,
    source: row.source,
    expiryStatus: row.expiry_status,
    lifecycleStatus: lifecycle.deriveStatus(row, today, window),
    isCurrent: lifecycle.isCurrent(row),
    issuedAt: toIso(row.issued_at),
    issueDate: issuedOn,
    expiresOn,
    validityMonths: derivedValidityMonths(issuedOn, expiresOn),
    renewalOpensOn: expiresOn ? lifecycle.addDaysUtc(expiresOn, -window) : null,
    renewalDueOn: expiresOn,
    daysUntilExpiry: expiresOn
      ? Math.round((Date.parse(`${expiresOn}T00:00:00.000Z`) - Date.parse(`${today}T00:00:00.000Z`)) / 86400000)
      : null,
    renewalRequirement: expiresOn
      ? (row.source === 'elearning' ? 'pass_course_assessment' : 'attend_training_session')
      : 'none_non_expiring',
    renewalAssignmentId: row.renewal_assignment_id || null,
    renewedByCertificateId: row.superseded_by_certificate_id || null,
    revokedAt: toIso(row.revoked_at),
  };
}

async function listCertificateExpiry(scope, query, { selfUserId = null } = {}) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const today = todaySql();
  const window = expiringSoonDays();
  const soonEnd = todaySql(window);
  const statusExpr = EXPIRY_STATUS(today, soonEnd);
  const filter = db.and(
    orgScope(scope, 'c.organisation_id'),
    sql`c.user_id IS NOT NULL AND c.course_id IS NOT NULL`,
    selfUserId ? sql`c.user_id = ${selfUserId}` : empty,
    query.organisationId ? sql`c.organisation_id = ${query.organisationId}` : empty,
    query.courseId ? sql`c.course_id = ${query.courseId}` : empty,
    query.userId ? sql`c.user_id = ${query.userId}` : empty,
    query.currentOnly ? sql`c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL` : empty,
    query.expiresFrom ? sql`c.expiry_date >= ${query.expiresFrom}` : empty,
    query.expiresTo ? sql`c.expiry_date <= ${query.expiresTo}` : empty,
    query.expiryStatus ? sql`${statusExpr} = ${query.expiryStatus}` : empty,
  );
  const { rows, meta } = await db.paginate({
    select: sql`c.id, c.certificate_number, c.organisation_id, o.name AS organisation_name, c.user_id,
      u.full_name AS user_full_name, c.course_id, co.title AS course_title, c.source, c.issued_at, c.expiry_date,
      c.revoked_at, c.superseded_by_certificate_id, ${statusExpr} AS expiry_status,
      (SELECT ra.id FROM ct_training_assignments ra WHERE ra.user_id = c.user_id AND ra.course_id = c.course_id
         AND ra.organisation_id = c.organisation_id AND ra.status IN ('not_started', 'in_progress')
         ORDER BY ra.assigned_at DESC LIMIT 1) AS renewal_assignment_id`,
    from: sql`ct_certificates c
      JOIN ct_organisations o ON o.id = c.organisation_id
      LEFT JOIN ct_users u ON u.id = c.user_id
      LEFT JOIN ct_courses co ON co.id = c.course_id`,
    filter,
    orderBy: sql`c.expiry_date IS NULL, c.expiry_date ASC, c.issued_at DESC, c.id ASC`,
  }, { page: query.page, pageSize: query.pageSize });
  return { data: rows.map((r) => certificateExpiryToApi(r, today, window)), meta: { ...meta, asOf: today, expiringSoonDays: window } };
}

// ---- Courses ------------------------------------------------------------------------------------

async function listCourses(scope, query) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const today = todaySql();
  const applicable = applicableMandatorySql(scope, {
    organisationId: query.organisationId || null, courseId: query.courseId || null,
  }, today);
  const grouped = sql`SELECT x.course_id, co.title AS course_title, co.course_type, co.certificate_validity_months,
      ${AGGREGATE_COLUMNS}
    FROM (${applicable}) x JOIN ct_courses co ON co.id = x.course_id
    GROUP BY x.course_id, co.title, co.course_type, co.certificate_validity_months`;
  const { rows, meta } = await db.paginate({
    select: sql`t.*`,
    from: sql`(${grouped}) t`,
    orderBy: sql`t.course_title ASC, t.course_id ASC`,
  }, { page: query.page, pageSize: query.pageSize });
  return {
    data: rows.map((r) => ({
      course: {
        id: r.course_id,
        title: r.course_title,
        courseType: r.course_type,
        certificateValidityMonths: r.certificate_validity_months ?? null,
      },
      ...totalsFromAggregate(r),
    })),
    meta: { ...meta, asOf: today },
  };
}

// ---- Individual training record -----------------------------------------------------------------

async function learnerRecord(scope, userId, { organisationId = null } = {}) {
  const today = todaySql();
  const rows = await db.query(learnerRowsSql(scope, { organisationId }, today, { userId }));
  if (!rows.length) throw AppError.notFound();
  const summary = learnerRowToApi(rows[0]);
  const orgFilter = { organisationId: summary.organisationId };
  const [assignmentList, certificates] = await Promise.all([
    assignments.listAssignments(scope, {
      ...orgFilter, userId, sort: 'assigned_at', order: 'desc', page: 1, pageSize: 100,
    }),
    listCertificateExpiry(scope, { ...orgFilter, userId, page: 1, pageSize: 100 }),
  ]);
  return {
    ...summary,
    asOf: today,
    assignments: assignmentList.data,
    assignmentsTotal: assignmentList.meta.total,
    certificates: certificates.data,
    certificatesTotal: certificates.meta.total,
  };
}

// ---- Reminder log -------------------------------------------------------------------------------

async function listReminders(scope, query) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const common = (alias) => db.and(
    orgScope(scope, `${alias}.organisation_id`),
    query.organisationId ? sql`${db.id(`${alias}.organisation_id`)} = ${query.organisationId}` : empty,
    query.status ? sql`${db.id(`${alias}.status`)} = ${query.status}` : empty,
    query.from ? sql`${db.id(`${alias}.created_at`)} >= ${`${query.from} 00:00:00.000`}` : empty,
    query.to ? sql`${db.id(`${alias}.created_at`)} <= ${`${query.to} 23:59:59.999`}` : empty,
  );
  const parts = [];
  if (query.kind !== 'certificate' && !query.certificateId) {
    parts.push(sql`SELECT ar.id, 'assignment' AS kind, ar.organisation_id, ar.assignment_id AS subject_id,
        ar.recipient_user_id, ar.recipient_role, ar.offset_days, ar.due_date AS reference_date, ar.run_date,
        ar.notification_type, ar.status, ar.email_status, ar.in_app_created, ar.attempts, ar.processed_at, ar.created_at
      FROM ct_training_assignment_reminders ar
      WHERE ${common('ar')}${query.assignmentId ? sql` AND ar.assignment_id = ${query.assignmentId}` : empty}`);
  }
  if (query.kind !== 'assignment' && !query.assignmentId) {
    parts.push(sql`SELECT cr.id, 'certificate' AS kind, cr.organisation_id, cr.certificate_id AS subject_id,
        cr.recipient_user_id, cr.recipient_role, cr.offset_days, cr.expiry_date AS reference_date, cr.due_date AS run_date,
        cr.notification_type, cr.status, cr.email_status, cr.in_app_created, cr.attempts, cr.processed_at, cr.created_at
      FROM ct_certificate_reminders cr
      WHERE ${common('cr')}${query.certificateId ? sql` AND cr.certificate_id = ${query.certificateId}` : empty}`);
  }
  if (!parts.length) return { data: [], meta: { page: query.page, pageSize: query.pageSize, total: 0 } };
  const union = db.join(parts, ' UNION ALL ');
  const { rows, meta } = await db.paginate({
    select: sql`t.*, u.full_name AS recipient_name`,
    from: sql`(${union}) t LEFT JOIN ct_users u ON u.id = t.recipient_user_id`,
    orderBy: sql`t.created_at DESC, t.id DESC`,
  }, { page: query.page, pageSize: query.pageSize });
  return {
    data: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      organisationId: r.organisation_id,
      subjectId: r.subject_id,
      recipient: { id: r.recipient_user_id, fullName: r.recipient_name || null, role: r.recipient_role },
      offsetDays: num(r.offset_days),
      referenceDate: r.reference_date,
      runDate: r.run_date,
      notificationType: r.notification_type,
      status: r.status,
      emailStatus: r.email_status ?? null,
      inAppCreated: Boolean(r.in_app_created),
      attempts: num(r.attempts),
      processedAt: toIso(r.processed_at),
      createdAt: toIso(r.created_at),
    })),
    meta,
  };
}

// ---- Learner dashboard --------------------------------------------------------------------------

async function learnerDashboard(req) {
  const principal = req.principal;
  const scope = req.scope;
  const today = todaySql();
  const window = expiringSoonDays();
  const soonEnd = todaySql(window);
  const self = { selfUserId: principal.id, view: 'learner' };
  const mine = sql`a.user_id = ${principal.id} AND a.organisation_id = ${principal.organisationId}`;
  const [counts, mandatoryAgg, upcoming, overdue, certificates, renewals] = await Promise.all([
    db.first(sql`SELECT
        SUM(CASE WHEN a.status = 'not_started' AND NOT (a.due_date IS NOT NULL AND a.due_date < ${today}) THEN 1 ELSE 0 END) AS not_started,
        SUM(CASE WHEN a.status = 'in_progress' AND NOT (a.due_date IS NOT NULL AND a.due_date < ${today}) THEN 1 ELSE 0 END) AS in_progress,
        SUM(CASE WHEN a.status IN ('not_started', 'in_progress') AND a.due_date IS NOT NULL AND a.due_date < ${today} THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN a.status = 'completed' THEN 1 ELSE 0 END) AS completed,
        SUM(CASE WHEN a.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
        SUM(CASE WHEN a.status IN ('not_started', 'in_progress') AND a.assignment_type = 'mandatory' THEN 1 ELSE 0 END) AS mandatory_open
      FROM ct_training_assignments a WHERE ${mine}`),
    db.first(sql`SELECT ${AGGREGATE_COLUMNS} FROM (${applicableMandatorySql(scope, {
      organisationId: principal.organisationId, userId: principal.id,
    }, today)}) x`),
    assignments.listAssignments(scope, { status: 'upcoming', sort: 'due_date', order: 'asc', page: 1, pageSize: 5 }, self),
    assignments.listAssignments(scope, { status: 'overdue', sort: 'due_date', order: 'asc', page: 1, pageSize: 20 }, self),
    certificateCounts(scope, { organisationId: principal.organisationId, userId: principal.id }, today, soonEnd),
    listCertificateExpiry(scope, { currentOnly: true, page: 1, pageSize: 20, expiresTo: soonEnd }, { selfUserId: principal.id }),
  ]);
  return {
    asOf: today,
    expiringSoonDays: window,
    assignments: {
      notStarted: num(counts?.not_started),
      inProgress: num(counts?.in_progress),
      overdue: num(counts?.overdue),
      completed: num(counts?.completed),
      cancelled: num(counts?.cancelled),
      mandatoryOutstanding: num(counts?.mandatory_open),
    },
    compliance: totalsFromAggregate(mandatoryAgg),
    upcomingDeadlines: upcoming.data,
    overdueAssignments: overdue.data,
    certificates,
    renewalsDue: renewals.data.filter((c) => ['expiring_soon', 'expired', 'renewal_pending'].includes(c.expiryStatus)),
  };
}

module.exports = {
  applicableMandatorySql,
  memberFilter,
  EXPIRY_STATUS,
  AGGREGATE_COLUMNS,
  totalsFromAggregate,
  overview,
  listLearners,
  learnerRecord,
  listCourses,
  listCertificateExpiry,
  listReminders,
  learnerDashboard,
};
