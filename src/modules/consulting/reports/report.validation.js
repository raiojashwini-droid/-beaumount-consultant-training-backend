'use strict';

const { z, uuid, isoDate, pagination } = require('../common.validation');

const REPORT_TYPES = Object.freeze([
  'project-progress',
  'consultancy-completion',
  'organisation-compliance',
  'deliverables',
  'outstanding-actions',
  'training-attendance',
  'training-certificates',
  'training-assessments',
  'certificate-compliance',
  'client-activity',
  // D1-MP10
  'training-assignments',
  'training-compliance',
]);

const REPORT_FORMATS = Object.freeze(['json', 'xlsx', 'pdf', 'csv']);

const booleanQueryParam = z.enum(['true', 'false']).transform((v) => v === 'true');

const sharedReportFilters = {
  from: isoDate.optional(),
  to: isoDate.optional(),
  projectId: uuid.optional(),
  courseId: uuid.optional(),
  userId: uuid.optional(),
  status: z.string().trim().min(1).max(60).regex(/^[a-z_]+$/).optional(),
  source: z.enum(['session', 'elearning']).optional(),
  overdue: booleanQueryParam.optional(),
  assigneeType: z.enum(['staff', 'client']).optional(),
  expiringWithinDays: z.coerce.number().int().min(0).max(365).optional(),
  passed: booleanQueryParam.optional(),
  ...pagination,
};

const reportTypeParam = z.object({
  type: z.enum(REPORT_TYPES),
}).strict();

const adminReportQuery = z.object({
  format: z.enum(REPORT_FORMATS).default('json'),
  organisationId: uuid.optional(),
  ...sharedReportFilters,
}).strict().refine((q) => !q.from || !q.to || q.from <= q.to, {
  message: 'from date must be on or before to date',
  path: ['to'],
});

// Client routes never accept organisationId (strict() rejects it with 422).
const clientReportQuery = z.object({
  format: z.enum(REPORT_FORMATS).default('json'),
  ...sharedReportFilters,
}).strict().refine((q) => !q.from || !q.to || q.from <= q.to, {
  message: 'from date must be on or before to date',
  path: ['to'],
});

module.exports = {
  REPORT_TYPES,
  REPORT_FORMATS,
  reportTypeParam,
  adminReportQuery,
  clientReportQuery,
};
