'use strict';

const { z, uuid, pagination, idParam } = require('../common.validation');

const SUBMISSION_STATUSES = Object.freeze(['submitted', 'approved', 'changes_requested']);

const assignmentIdParam = idParam('assignmentId');
const submissionIdParam = idParam('submissionId');

const createFields = z.object({
  note: z.string().trim().max(2000).optional(),
}).strict();

const reviewBody = z.object({
  decision: z.enum(['approved', 'changes_requested']),
  feedback: z.string().trim().max(5000).optional(),
}).strict().refine((b) => b.decision !== 'changes_requested' || Boolean(b.feedback), {
  message: 'Feedback is required when requesting changes',
  path: ['feedback'],
});

const adminList = z.object({
  organisationId: uuid.optional(),
  courseId: uuid.optional(),
  status: z.enum(SUBMISSION_STATUSES).optional(),
  ...pagination,
}).strict();

module.exports = { assignmentIdParam, submissionIdParam, createFields, reviewBody, adminList };
