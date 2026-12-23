'use strict';

const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope, hasPermission } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const repo = require('./report.repository');
const formatter = require('./report.formatter');

const REPORT_DEFS = Object.freeze({
  'project-progress': {
    title: 'Client Project Progress',
    staffPermission: 'report.read',
    clientPermission: 'client.reports.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 26 },
      { key: 'projectTitle', label: 'Project', width: 28 },
      { key: 'consultantName', label: 'Consultant', width: 22 },
      { key: 'status', label: 'Status', width: 22 },
      { key: 'progressPercent', label: 'Progress %', width: 12 },
      { key: 'startDate', label: 'Start Date', width: 14 },
      { key: 'expectedCompletionDate', label: 'Expected Completion', width: 18 },
      { key: 'completedDate', label: 'Completed Date', width: 15 },
      { key: 'deliverablesTotal', label: 'Deliverables Total', width: 16 },
      { key: 'deliverablesCompleted', label: 'Deliverables Done', width: 16 },
      { key: 'deliverablesOverdue', label: 'Deliverables Overdue', width: 18 },
    ],
  },
  'consultancy-completion': {
    title: 'Consultancy Completion',
    staffPermission: 'report.read',
    clientPermission: 'client.reports.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 26 },
      { key: 'accountReference', label: 'Account Ref', width: 16 },
      { key: 'organisationStatus', label: 'Status', width: 16 },
      { key: 'startDate', label: 'Start Date', width: 14 },
      { key: 'endDate', label: 'End Date', width: 14 },
      { key: 'projectsTotal', label: 'Projects Total', width: 14 },
      { key: 'projectsActive', label: 'Projects Active', width: 14 },
      { key: 'projectsCompleted', label: 'Projects Completed', width: 16 },
      { key: 'avgProgressPercent', label: 'Avg Progress %', width: 14 },
      { key: 'completionPercent', label: 'Completion %', width: 14 },
    ],
  },
  deliverables: {
    title: 'Deliverables',
    staffPermission: 'report.read',
    clientPermission: 'client.reports.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'projectTitle', label: 'Project', width: 26 },
      { key: 'deliverableTitle', label: 'Deliverable', width: 28 },
      { key: 'consultantName', label: 'Consultant', width: 20 },
      { key: 'status', label: 'Status', width: 22 },
      { key: 'dueDate', label: 'Due Date', width: 14 },
      { key: 'completedDate', label: 'Completed Date', width: 15 },
      { key: 'isOverdue', label: 'Overdue', width: 10 },
    ],
  },
  'outstanding-actions': {
    title: 'Outstanding Actions',
    staffPermission: 'report.read',
    clientPermission: 'client.reports.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'projectTitle', label: 'Project', width: 24 },
      { key: 'actionTitle', label: 'Action', width: 30 },
      { key: 'responsibleUserName', label: 'Responsible User', width: 22 },
      { key: 'status', label: 'Status', width: 14 },
      { key: 'dueDate', label: 'Due Date', width: 14 },
      { key: 'isOverdue', label: 'Overdue', width: 10 },
    ],
  },
  'training-attendance': {
    title: 'Training Attendance',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'courseTitle', label: 'Course', width: 26 },
      { key: 'sessionStartsAt', label: 'Session Start (UTC)', width: 22 },
      { key: 'trainerName', label: 'Trainer', width: 20 },
      { key: 'attendeeName', label: 'Attendee', width: 22 },
      { key: 'attendeeEmail', label: 'Attendee Email', width: 26 },
      { key: 'bookingStatus', label: 'Booking Status', width: 14 },
      { key: 'attended', label: 'Attended', width: 12 },
      { key: 'recordedAt', label: 'Recorded At (UTC)', width: 22 },
    ],
  },
  'training-certificates': {
    title: 'Training Certificates',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'certificateNumber', label: 'Certificate No', width: 18 },
      { key: 'courseTitle', label: 'Course', width: 26 },
      { key: 'sessionStartsAt', label: 'Session Start (UTC)', width: 22 },
      { key: 'attendeeName', label: 'Attendee', width: 22 },
      { key: 'attendeeEmail', label: 'Attendee Email', width: 26 },
      { key: 'issuedAt', label: 'Issued At (UTC)', width: 22 },
    ],
  },
  'client-activity': {
    title: 'Client Activity (Audit Log)',
    staffPermission: 'report.activity.read',
    clientPermission: null, // staff only
    columns: [
      { key: 'createdAt', label: 'Timestamp (UTC)', width: 22 },
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'actorName', label: 'Actor', width: 20 },
      { key: 'actorEmail', label: 'Actor Email', width: 24 },
      { key: 'action', label: 'Action', width: 26 },
      { key: 'entityType', label: 'Entity Type', width: 18 },
      { key: 'entityId', label: 'Entity ID', width: 38 },
      { key: 'ipAddress', label: 'IP Address', width: 16 },
    ],
  },
});

async function runReport(req, res, type, query, { isClient }) {
  const def = REPORT_DEFS[type];
  if (!def) throw AppError.notFound();

  if (isClient) {
    if (!def.clientPermission) {
      throw AppError.forbidden('This report is available to Beaumont staff only');
    }
    if (!hasPermission(req.principal, def.clientPermission)) {
      throw AppError.forbidden();
    }
  } else if (!hasPermission(req.principal, def.staffPermission)) {
    throw AppError.forbidden();
  }

  const organisationId = isClient ? req.principal.organisationId : (query.organisationId || null);
  if (!isClient && organisationId) {
    assertOrgInScope(req.scope, organisationId);
  }

  const filters = {
    organisationId,
    from: query.from || null,
    to: query.to || null,
  };
  const spec = repo.buildReportQuery(type, req.scope, req.principal, filters);
  const generatedAt = new Date().toISOString();
  const reportMeta = {
    type,
    title: def.title,
    generatedAt,
    filters: {
      organisationId: filters.organisationId,
      from: filters.from,
      to: filters.to,
    },
  };

  if (query.format === 'json') {
    const { rows, total } = await repo.fetchPaginated(spec, { page: query.page, pageSize: query.pageSize });
    await audit(req, {
      action: 'report.viewed',
      organisationId,
      entityType: 'report',
      metadata: { reportType: type, format: 'json', from: filters.from, to: filters.to, rowCount: rows.length },
    });
    return res.json({
      data: rows,
      meta: { page: query.page, pageSize: query.pageSize, total },
      report: reportMeta,
    });
  }

  const rows = await repo.fetchAllForExport(spec, repo.MAX_EXPORT_ROWS);
  await audit(req, {
    action: 'report.exported',
    organisationId,
    entityType: 'report',
    metadata: { reportType: type, format: query.format, from: filters.from, to: filters.to, rowCount: rows.length },
  });

  if (query.format === 'xlsx') {
    return formatter.streamXlsx(res, { type, title: def.title, columns: def.columns, rows, meta: reportMeta });
  }
  if (query.format === 'pdf') {
    return formatter.streamPdf(res, { type, title: def.title, columns: def.columns, rows, meta: reportMeta });
  }
  return formatter.streamCsv(res, { type, columns: def.columns, rows });
}

module.exports = {
  REPORT_DEFS,
  runReport,
};
