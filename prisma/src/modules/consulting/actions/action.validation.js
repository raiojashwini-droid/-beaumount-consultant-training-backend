'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, isoDate, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const documentIds = z.array(uuid).max(50);

const createAction = z
  .object({
    projectId: uuid.nullable().optional(),
    title: trimmed(200),
    description: optionalText(10000),
    responsibleUserId: uuid.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
    status: z.enum(C.ACTION_STATUSES).optional(),
    completionNotes: optionalText(5000),
    documentIds: documentIds.optional(),
  })
  .strict();

const updateAction = z
  .object({
    projectId: uuid.nullable().optional(),
    title: trimmed(200).optional(),
    description: optionalText(10000),
    responsibleUserId: uuid.nullable().optional(),
    dueDate: isoDate.nullable().optional(),
    status: z.enum(C.ACTION_STATUSES).optional(),
    completionNotes: optionalText(5000),
    documentIds: documentIds.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const clientUpdateAction = z
  .object({
    status: z.enum(C.CLIENT_ACTION_STATUSES).optional(),
    completionNotes: optionalText(5000),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listFilters = {
  ...pagination,
  projectId: uuid.optional(),
  status: z.enum(C.ACTION_STATUSES).optional(),
  overdue: z.enum(['true', 'false']).transform((s) => s === 'true').optional(),
  search: z.string().trim().max(100).optional(),
};

module.exports = {
  orgIdParam: idParam('orgId'),
  actionIdParam: idParam('actionId'),
  createAction,
  updateAction,
  clientUpdateAction,
  listAdmin: z.object({ ...listFilters, organisationId: uuid.optional() }).strict(),
  listClient: z.object(listFilters).strict(),
};
