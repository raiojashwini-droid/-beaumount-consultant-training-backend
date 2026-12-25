'use strict';

/**
 * D1-MP14 training matrix: one organisation's learners (rows) x assigned courses (columns).
 *
 * Each cell is the learner's latest non-cancelled assignment for the course (mandatory or optional)
 * in the compliance engine's vocabulary: completed, expired, overdue, in_progress, not_started.
 * A course the learner was never assigned has no cell. Uses the same SQL as the compliance dashboards,
 * so the two can never disagree about a state.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { todaySql, toIso } = require('../../../core/utils');
const formatter = require('../reports/report.formatter');
const compliance = require('./assignment.compliance');

const { sql } = db;

const MAX_EXPORT_LEARNERS = 5000;
const MAX_PDF_COURSES = 10;
const REPORT_TYPE = 'training-matrix';
const REPORT_TITLE = 'Training matrix';
const STATE_LABELS = Object.freeze({
  completed: 'Completed',
  expired: 'Expired',
  overdue: 'Overdue',
  in_progress: 'In progress',
  not_started: 'Not started',
});

function applicableSql(scope, organisationId, query, today) {
  return compliance.applicableMandatorySql(
    scope,
    { organisationId, courseId: query.courseId || null },
    today,
    { includeOptional: true },
  );
}

function cellToApi(row) {
  return {
    courseId: row.course_id,
    assignmentId: row.id,
    assignmentType: row.assignment_type,
    state: row.compliance_state,
    progressPercent: row.status === 'completed' ? 100 : (row.progress_percent ?? null),
    dueDate: row.due_date || null,
    completedAt: toIso(row.completed_at),
    validUntil: row.valid_until_date || null,
  };
}

async function loadMatrix(scope, organisationId, query, { page, pageSize }) {
  assertOrgInScope(scope, organisationId);
  const today = todaySql();
  const [courses, { rows: members, meta }] = await Promise.all([
    db.query(sql`SELECT co.id, co.title FROM ct_courses co
      WHERE co.id IN (SELECT x.course_id FROM (${applicableSql(scope, organisationId, query, today)}) x)
      ORDER BY co.title ASC, co.id ASC`),
    db.paginate({
      select: sql`u.id, u.full_name, u.email, m.role`,
      from: sql`ct_memberships m JOIN ct_users u ON u.id = m.user_id`,
      filter: compliance.memberFilter(scope, { organisationId, search: query.search }),
      orderBy: sql`u.full_name ASC, u.id ASC`,
    }, { page, pageSize }),
  ]);
  const cells = members.length ? await db.query(sql`
    SELECT x.* FROM (${applicableSql(scope, organisationId, query, today)}) x
    WHERE x.user_id IN (${db.join(members.map((m) => m.id))})`) : [];
  const byLearner = new Map(members.map((m) => [m.id, []]));
  for (const cell of cells) byLearner.get(cell.user_id).push(cellToApi(cell));
  return {
    courses,
    rows: members.map((m) => ({
      learner: { id: m.id, fullName: m.full_name, email: m.email, role: m.role },
      cells: byLearner.get(m.id),
    })),
    meta: { ...meta, asOf: today },
  };
}

function cellText(cell) {
  if (!cell) return 'Not assigned';
  const text = STATE_LABELS[cell.state] || cell.state;
  if (cell.state === 'completed' && cell.completedAt) return `${text} ${cell.completedAt.slice(0, 10)}`;
  if (cell.state === 'expired' && cell.validUntil) return `${text} ${cell.validUntil}`;
  if (cell.dueDate) return `${text} (due ${cell.dueDate})`;
  return text;
}

async function sendMatrix(req, res, organisationId, query) {
  if (query.format === 'json') {
    const { courses, rows, meta } = await loadMatrix(req.scope, organisationId, query, query);
    res.json({ data: { courses, rows }, meta });
    return;
  }

  const { courses, rows, meta } = await loadMatrix(req.scope, organisationId, query, {
    page: 1, pageSize: MAX_EXPORT_LEARNERS,
  });
  if (query.format === 'pdf' && courses.length > MAX_PDF_COURSES) {
    throw AppError.validation([{
      field: 'query.format',
      message: `A PDF fits up to ${MAX_PDF_COURSES} courses. Filter by course, or export CSV or XLSX`,
    }]);
  }
  const columns = [
    { key: 'learner', label: 'Learner', width: 28 },
    { key: 'email', label: 'Email', width: 32 },
    ...courses.map((c) => ({ key: c.id, label: formatter.sanitizeSpreadsheetValue(c.title), width: 26 })),
  ];
  const exportRows = rows.map((r) => {
    const byCourse = new Map(r.cells.map((c) => [c.courseId, c]));
    const out = { learner: r.learner.fullName, email: r.learner.email };
    for (const c of courses) out[c.id] = cellText(byCourse.get(c.id));
    return out;
  });
  const exportMeta = { truncated: meta.total > rows.length, limit: MAX_EXPORT_LEARNERS };
  await audit(req, {
    action: 'report.exported',
    organisationId,
    entityType: 'report',
    metadata: { reportType: REPORT_TYPE, format: query.format, rowCount: rows.length, truncated: exportMeta.truncated },
  });
  const payload = {
    type: REPORT_TYPE,
    title: REPORT_TITLE,
    columns,
    rows: exportRows,
    meta: { generatedAt: new Date().toISOString(), filters: {} },
    exportMeta,
  };
  if (query.format === 'xlsx') await formatter.streamXlsx(res, payload);
  else if (query.format === 'pdf') await formatter.streamPdf(res, payload);
  else await formatter.streamCsv(res, payload);
}

module.exports = { sendMatrix, MAX_PDF_COURSES };
