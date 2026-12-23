'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, isoDate, trimmed, optionalText, pagination, idParam } = require('../common.validation');

// Staff may not set 'approved': approval is recorded only by a client decision (POST .../feedback).
const STAFF_SETTABLE_STATUSES = C.DELIVERABLE_STATUSES.filter((s) => s !== 'approved');

const fields = {
  title: trimmed(200),
  description: optionalText(10000),
  consultantId: uuid.nullable().optional(),
  status: z.enum(STAFF_SETTABLE_STATUSES).optional(),
  dueDate: isoDate.nullable().optional(),
  completedDate: isoDate.nullable().optional(),
};

const createDeliverable = z.object(fields).strict();
const updateDeliverable = z
  .object({ ...fields, title: fields.title.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listFilters = {
  ...pagination,
  projectId: uuid.optional(),
  status: z.enum(C.DELIVERABLE_STATUSES).optional(),
  overdue: z.enum(['true', 'false']).transform((s) => s === 'true').optional(),
  awaitingReview: z.enum(['true', 'false']).transform((s) => s === 'true').optional(),
};

const feedback = z
  .object({
    decision: z.enum(C.FEEDBACK_DECISIONS),
    comment: z.string().trim().max(5000).optional(),
    documentVersionId: uuid.nullable().optional(),
  })
  .strict()
  .refine((v) => v.decision !== 'amendments_requested' || (v.comment && v.comment.length > 0), {
    message: 'A comment is required when requesting amendments',
    path: ['comment'],
  })
  .refine((v) => v.decision !== 'comment' || (v.comment && v.comment.length > 0), {
    message: 'Comment cannot be empty',
    path: ['comment'],
  });

module.exports = {
  projectIdParam: idParam('projectId'),
  deliverableIdParam: idParam('deliverableId'),
  createDeliverable,
  updateDeliverable,
  listAdmin: z.object({ ...listFilters, organisationId: uuid.optional() }).strict(),
  listClient: z.object(listFilters).strict(),
  feedback,
  STAFF_SETTABLE_STATUSES,
};
