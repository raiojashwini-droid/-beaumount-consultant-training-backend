'use strict';

const { z, uuid, trimmed, pagination, idParam } = require('../common.validation');
const C = require('../../../core/constants/consulting');

const requestIdParam = idParam('requestId');

// Client routes never accept organisationId (strict() rejects it with 422).
const createSupportRequest = z.object({
  subject: trimmed(200),
  body: trimmed(5000),
  category: z.enum(C.SUPPORT_CATEGORIES).default('general'),
}).strict();

const createReply = z.object({
  body: trimmed(5000),
}).strict();

const updateSupportRequestAdmin = z.object({
  status: z.enum(C.SUPPORT_STATUSES).optional(),
  assignedTo: uuid.nullable().optional(),
}).strict();

const listAdminRequests = z.object({
  ...pagination,
  organisationId: uuid.optional(),
  status: z.enum(C.SUPPORT_STATUSES).optional(),
  category: z.enum(C.SUPPORT_CATEGORIES).optional(),
  assignedTo: uuid.optional(),
}).strict();

const listClientRequests = z.object({
  ...pagination,
  status: z.enum(C.SUPPORT_STATUSES).optional(),
  category: z.enum(C.SUPPORT_CATEGORIES).optional(),
}).strict();

module.exports = {
  requestIdParam,
  createSupportRequest,
  createReply,
  updateSupportRequestAdmin,
  listAdminRequests,
  listClientRequests,
};
