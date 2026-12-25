'use strict';

const { z, uuid } = require('../common.validation');

const OUTCOME_STATUSES = Object.freeze(['not_started', 'in_progress', 'achieved']);

const courseIdParam = z.object({ courseId: uuid }).strict();
const outcomeParams = z.object({ courseId: uuid, outcomeId: uuid }).strict();
const orgLearnerParams = z.object({ orgId: uuid, userId: uuid }).strict();
const orgLearnerOutcomeParams = z.object({ orgId: uuid, userId: uuid, outcomeId: uuid }).strict();
const clientLearnerParams = z.object({ userId: uuid }).strict();

const listCourseOutcomesQuery = z.object({
  moduleId: uuid.optional(),
  includeInactive: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
}).strict();

const createOutcomeBody = z.object({
  moduleId: uuid.nullable().optional(),
  code: z.string().trim().min(1).max(40).nullable().optional(),
  title: z.string().trim().min(1).max(255),
  description: z.string().trim().max(5000).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).default(0),
  isActive: z.boolean().default(true),
}).strict();

const updateOutcomeBody = z.object({
  moduleId: uuid.nullable().optional(),
  code: z.string().trim().min(1).max(40).nullable().optional(),
  title: z.string().trim().min(1).max(255).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10000).optional(),
  isActive: z.boolean().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'Provide at least one field to update' });

const learnerOutcomesQuery = z.object({
  courseId: uuid.optional(),
  assignmentId: uuid.optional(),
}).strict();

const recordProgressBody = z.object({
  status: z.enum(OUTCOME_STATUSES),
  assignmentId: uuid.nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
}).strict();

module.exports = {
  OUTCOME_STATUSES,
  courseIdParam,
  outcomeParams,
  orgLearnerParams,
  orgLearnerOutcomeParams,
  clientLearnerParams,
  listCourseOutcomesQuery,
  createOutcomeBody,
  updateOutcomeBody,
  learnerOutcomesQuery,
  recordProgressBody,
};
