'use strict';

const { z, uuid, trimmed, pagination, idParam } = require('../common.validation');

const MAX_MESSAGE_BODY = 10000;

const orgIdParam = idParam('orgId');
const threadIdParam = idParam('threadId');

const messageBody = z.string().trim().min(1, 'Message body cannot be empty').max(MAX_MESSAGE_BODY);

const createThreadFields = {
  subject: trimmed(200),
  body: messageBody,
  projectId: uuid.nullable().optional(),
  documentId: uuid.nullable().optional(),
};

const createThreadAdmin = z.object(createThreadFields).strict();
// Client routes never accept organisationId (strict() rejects it with 422).
const createThreadClient = z.object(createThreadFields).strict();

const createMessage = z.object({ body: messageBody }).strict();

const listThreadsAdmin = z.object({
  ...pagination,
  organisationId: uuid.optional(),
  projectId: uuid.optional(),
  documentId: uuid.optional(),
}).strict();

const listThreadsClient = z.object({
  ...pagination,
  projectId: uuid.optional(),
  documentId: uuid.optional(),
}).strict();

const listMessages = z.object({ ...pagination }).strict();

module.exports = {
  MAX_MESSAGE_BODY,
  orgIdParam,
  threadIdParam,
  createThreadAdmin,
  createThreadClient,
  createMessage,
  listThreadsAdmin,
  listThreadsClient,
  listMessages,
};
