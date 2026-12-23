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
  'organisation-compliance': {
    title: 'Organisation Compliance Summary',
    staffPermission: 'report.read',
    clientPermission: 'client.reports.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'accountReference', label: 'Account Ref', width: 15 },
      { key: 'organisationStatus', label: 'Status', width: 14 },
      { key: 'projectsTotal', label: 'Projects Total', width: 13 },
      { key: 'projectsActive', label: 'Projects Active', width: 13 },
      { key: 'projectsOnHold', label: 'Projects On Hold', width: 14 },
      { key: 'projectsAwaitingClient', label: 'Awaiting Client', width: 14 },
      { key: 'projectsAwaitingReview', label: 'Awaiting Review', width: 14 },
      { key: 'projectsCompleted', label: 'Projects Done', width: 13 },
      { key: 'deliverablesTotal', label: 'Deliv. Total', width: 12 },
      { key: 'deliverablesOverdue', label: 'Deliv. Overdue', width: 13 },
      { key: 'deliverablesPendingApproval', label: 'Deliv. Pending', width: 13 },
      { key: 'deliverablesCompleted', label: 'Deliv. Done', width: 12 },
      { key: 'actionsTotal', label: 'Actions Total', width: 12 },
      { key: 'actionsOutstanding', label: 'Actions Open', width: 12 },
      { key: 'actionsOverdue', label: 'Actions Overdue', width: 14 },
      { key: 'actionsCompleted', label: 'Actions Done', width: 12 },
      { key: 'trainingBookingsTotal', label: 'Bookings', width: 10 },
      { key: 'quizAttemptsTotal', label: 'Quiz Attempts', width: 13 },
      { key: 'quizAttemptsPassed', label: 'Quiz Passed', width: 12 },
      { key: 'certificatesActive', label: 'Certs Active', width: 12 },
      { key: 'certificatesExpiringSoon', label: 'Certs Expiring', width: 13 },
      { key: 'certificatesExpired', label: 'Certs Expired', width: 12 },
      { key: 'certificatesRevoked', label: 'Certs Revoked', width: 12 },
      { key: 'certificatesSuperseded', label: 'Certs Superseded', width: 14 },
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
      { key: 'assigneeType', label: 'Assignee Type', width: 14 },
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
  'training-assessments': {
    title: 'Training LMS Assessments',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'courseTitle', label: 'Course', width: 24 },
      { key: 'courseType', label: 'Course Type', width: 18 },
      { key: 'isMandatory', label: 'Mandatory', width: 10 },
      { key: 'quizTitle', label: 'Quiz', width: 24 },
      { key: 'learnerName', label: 'Learner', width: 22 },
      { key: 'attemptNumber', label: 'Attempt #', width: 10 },
      { key: 'status', label: 'Status', width: 18 },
      { key: 'awardedMarks', label: 'Marks', width: 10 },
      { key: 'totalMarks', label: 'Out Of', width: 10 },
      { key: 'percentage', label: 'Score %', width: 10 },
      { key: 'passed', label: 'Passed', width: 10 },
      { key: 'startedAt', label: 'Started At (UTC)', width: 22 },
      { key: 'submittedAt', label: 'Submitted At (UTC)', width: 22 },
    ],
  },
  'certificate-compliance': {
    title: 'Certificate & Renewal Compliance',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 24 },
      { key: 'certificateNumber', label: 'Certificate No', width: 18 },
      { key: 'source', label: 'Source', width: 12 },
      { key: 'courseTitle', label: 'Course', width: 24 },
      { key: 'holderName', label: 'Holder', width: 22 },
      { key: 'status', label: 'Status', width: 15 },
      { key: 'isCurrent', label: 'Current', width: 10 },
      { key: 'issuedAt', label: 'Issued At (UTC)', width: 22 },
      { key: 'completedAt', label: 'Completed At (UTC)', width: 22 },
      { key: 'expiresOn', label: 'Expires On', width: 13 },
      { key: 'daysUntilExpiry', label: 'Days Until Expiry', width: 15 },
      { key: 'revokedAt', label: 'Revoked At (UTC)', width: 22 },
      { key: 'supersededAt', label: 'Superseded At (UTC)', width: 22 },
    ],
  },
  // D1-MP10: every assignment in scope with its effective status (overdue derived from the due date).
  'training-assignments': {
    title: 'Training Assignments',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 22 },
      { key: 'learnerName', label: 'Learner', width: 22 },
      { key: 'learnerEmail', label: 'Learner Email', width: 26 },
      { key: 'courseTitle', label: 'Course', width: 26 },
      { key: 'assignmentType', label: 'Type', width: 12 },
      { key: 'priority', label: 'Priority', width: 10 },
      { key: 'assignmentDate', label: 'Assigned On', width: 13 },
      { key: 'dueDate', label: 'Due Date', width: 13 },
      { key: 'status', label: 'Status', width: 13 },
      { key: 'progressPercent', label: 'Progress %', width: 11 },
      { key: 'completedAt', label: 'Completed At (UTC)', width: 22 },
      { key: 'completionSource', label: 'Completed Via', width: 18 },
      { key: 'assignedByName', label: 'Assigned By', width: 20 },
      { key: 'cancelledAt', label: 'Cancelled At (UTC)', width: 22 },
    ],
  },
  // D1-MP10: applicable mandatory assignments (latest per learner and course) with their compliance state.
  'training-compliance': {
    title: 'Mandatory Training Compliance',
    staffPermission: 'report.training.read',
    clientPermission: 'client.reports.training.read',
    columns: [
      { key: 'organisationName', label: 'Organisation', width: 22 },
      { key: 'learnerName', label: 'Learner', width: 22 },
      { key: 'learnerEmail', label: 'Learner Email', width: 26 },
      { key: 'courseTitle', label: 'Course', width: 26 },
      { key: 'assignmentDate', label: 'Assigned On', width: 13 },
      { key: 'dueDate', label: 'Due Date', width: 13 },
      { key: 'complianceState', label: 'Compliance State', width: 16 },
      { key: 'completedAt', label: 'Completed At (UTC)', width: 22 },
      { key: 'validUntil', label: 'Valid Until', width: 13 },
      { key: 'certificateExpiresOn', label: 'Certificate Expires', width: 17 },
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

function validateReportSpecificFilters(type, query) {
  if (query.status !== undefined) {
    const allowed = repo.STATUS_ALLOWLIST[type];
    if (!allowed) {
      throw new AppError(422, 'VALIDATION_ERROR', `status filter is not supported for report '${type}'`);
    }
    if (!allowed.includes(query.status)) {
      throw new AppError(422, 'VALIDATION_ERROR', `Invalid status '${query.status}' for report '${type}'`);
    }
  }
  if (query.source !== undefined && type !== 'certificate-compliance') {
    throw new AppError(422, 'VALIDATION_ERROR', `source filter is only supported for 'certificate-compliance'`);
  }
  if (query.overdue !== undefined && !['deliverables', 'outstanding-actions', 'training-assignments'].includes(type)) {
    throw new AppError(422, 'VALIDATION_ERROR', `overdue filter is only supported for 'deliverables', 'outstanding-actions' and 'training-assignments'`);
  }
  if (query.assigneeType !== undefined && type !== 'outstanding-actions') {
    throw new AppError(422, 'VALIDATION_ERROR', `assigneeType filter is only supported for 'outstanding-actions'`);
  }
  if (query.expiringWithinDays !== undefined && type !== 'certificate-compliance') {
    throw new AppError(422, 'VALIDATION_ERROR', `expiringWithinDays filter is only supported for 'certificate-compliance'`);
  }
  if (query.passed !== undefined && type !== 'training-assessments') {
    throw new AppError(422, 'VALIDATION_ERROR', `passed filter is only supported for 'training-assessments'`);
  }
  if (query.projectId !== undefined && !['project-progress', 'deliverables', 'outstanding-actions'].includes(type)) {
    throw new AppError(422, 'VALIDATION_ERROR', `projectId filter is not supported for report '${type}'`);
  }
  if (query.courseId !== undefined && !['training-attendance', 'training-certificates', 'training-assessments', 'certificate-compliance', 'training-assignments', 'training-compliance'].includes(type)) {
    throw new AppError(422, 'VALIDATION_ERROR', `courseId filter is not supported for report '${type}'`);
  }
  if (query.userId !== undefined && !['project-progress', 'outstanding-actions', 'training-attendance', 'training-certificates', 'training-assessments', 'certificate-compliance', 'training-assignments', 'training-compliance'].includes(type)) {
    throw new AppError(422, 'VALIDATION_ERROR', `userId filter is not supported for report '${type}'`);
  }
}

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

  validateReportSpecificFilters(type, query);

  const organisationId = isClient ? req.principal.organisationId : (query.organisationId || null);
  if (!isClient && organisationId) {
    assertOrgInScope(req.scope, organisationId);
  }

  const includeTraining = hasPermission(
    req.principal,
    isClient ? 'client.reports.training.read' : 'report.training.read',
  );

  const filters = {
    organisationId,
    from: query.from || null,
    to: query.to || null,
    projectId: query.projectId || null,
    courseId: query.courseId || null,
    userId: query.userId || null,
    status: query.status || null,
    source: query.source || null,
    overdue: query.overdue,
    assigneeType: query.assigneeType || null,
    expiringWithinDays: query.expiringWithinDays,
    passed: query.passed,
    includeTraining,
  };
  const spec = repo.buildReportQuery(type, req.scope, req.principal, filters);
  const generatedAt = new Date().toISOString();
  const appliedFilters = {
    organisationId: filters.organisationId,
    from: filters.from,
    to: filters.to,
  };
  for (const key of ['projectId', 'courseId', 'userId', 'status', 'source', 'overdue', 'assigneeType', 'expiringWithinDays', 'passed']) {
    if (filters[key] !== null && filters[key] !== undefined) appliedFilters[key] = filters[key];
  }
  const reportMeta = {
    type,
    title: def.title,
    generatedAt,
    filters: appliedFilters,
  };

  if (query.format === 'json') {
    const [{ rows, total }, summary] = await Promise.all([
      repo.fetchPaginated(spec, { page: query.page, pageSize: query.pageSize }),
      spec.summarize(),
    ]);
    await audit(req, {
      action: 'report.viewed',
      organisationId,
      entityType: 'report',
      metadata: { reportType: type, format: 'json', from: filters.from, to: filters.to, rowCount: rows.length },
    });
    return res.json({
      data: rows,
      meta: { page: query.page, pageSize: query.pageSize, total },
      summary,
      report: reportMeta,
    });
  }

  const { rows, truncated, limit } = await repo.fetchAllForExport(spec, repo.MAX_EXPORT_ROWS);
  const exportMeta = { truncated, limit };
  await audit(req, {
    action: 'report.exported',
    organisationId,
    entityType: 'report',
    metadata: { reportType: type, format: query.format, from: filters.from, to: filters.to, rowCount: rows.length, truncated },
  });

  if (query.format === 'xlsx') {
    return formatter.streamXlsx(res, { type, title: def.title, columns: def.columns, rows, meta: reportMeta, exportMeta });
  }
  if (query.format === 'pdf') {
    return formatter.streamPdf(res, { type, title: def.title, columns: def.columns, rows, meta: reportMeta, exportMeta });
  }
  return formatter.streamCsv(res, { type, columns: def.columns, rows, exportMeta });
}

module.exports = {
  REPORT_DEFS,
  runReport,
};
