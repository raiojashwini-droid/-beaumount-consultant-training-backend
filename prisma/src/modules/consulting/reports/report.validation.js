'use strict';

const { z, uuid, isoDate, pagination } = require('../common.validation');

const REPORT_TYPES = Object.freeze([
  'project-progress',
  'consultancy-completion',
  'deliverables',
  'outstanding-actions',
  'training-attendance',
  'training-certificates',
  'client-activity',
]);

const REPORT_FORMATS = Object.freeze(['json', 'xlsx', 'pdf', 'csv']);

const reportTypeParam = z.object({
  type: z.enum(REPORT_TYPES),
}).strict();

const adminReportQuery = z.object({
  format: z.enum(REPORT_FORMATS).default('json'),
  organisationId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...pagination,
}).strict().refine((q) => !q.from || !q.to || q.from <= q.to, {
  message: 'from date must be on or before to date',
  path: ['to'],
});

// Client routes never accept organisationId (strict() rejects it with 422).
const clientReportQuery = z.object({
  format: z.enum(REPORT_FORMATS).default('json'),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...pagination,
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
