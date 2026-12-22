'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./message.validation');
const service = require('./message.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/messages/threads',
  requirePermission('message.read'),
  validate({ query: v.listThreadsAdmin }),
  async (req, res) => {
    res.json(await service.listThreads(req.scope, req.principal, req.valid.query));
  },
);

adminRouter.post(
  '/organisations/:orgId/messages/threads',
  requirePermission('message.write'),
  validate({ params: v.orgIdParam, body: v.createThreadAdmin }),
  async (req, res) => {
    res.status(201).json({ data: await service.createThread(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get(
  '/messages/threads/:threadId',
  requirePermission('message.read'),
  validate({ params: v.threadIdParam }),
  async (req, res) => {
    res.json({ data: await service.getThread(req.scope, req.principal, req.valid.params.threadId) });
  },
);

adminRouter.get(
  '/messages/threads/:threadId/messages',
  requirePermission('message.read'),
  validate({ params: v.threadIdParam, query: v.listMessages }),
  async (req, res) => {
    res.json(await service.listMessages(req.scope, req.principal, req.valid.params.threadId, req.valid.query));
  },
);

adminRouter.post(
  '/messages/threads/:threadId/messages',
  requirePermission('message.write'),
  validate({ params: v.threadIdParam, body: v.createMessage }),
  async (req, res) => {
    res.status(201).json({ data: await service.sendMessage(req, req.valid.params.threadId, req.valid.body) });
  },
);

adminRouter.post(
  '/messages/threads/:threadId/read',
  requirePermission('message.read'),
  validate({ params: v.threadIdParam }),
  async (req, res) => {
    res.json({ data: await service.markRead(req, req.valid.params.threadId) });
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/messages/threads',
  requirePermission('client.messages.read'),
  validate({ query: v.listThreadsClient }),
  async (req, res) => {
    res.json(await service.listThreads(req.scope, req.principal, req.valid.query));
  },
);

clientRouter.post(
  '/messages/threads',
  requirePermission('client.messages.write'),
  validate({ body: v.createThreadClient }),
  async (req, res) => {
    res.status(201).json({ data: await service.createThread(req, req.principal.organisationId, req.valid.body) });
  },
);

clientRouter.get(
  '/messages/threads/:threadId',
  requirePermission('client.messages.read'),
  validate({ params: v.threadIdParam }),
  async (req, res) => {
    res.json({ data: await service.getThread(req.scope, req.principal, req.valid.params.threadId) });
  },
);

clientRouter.get(
  '/messages/threads/:threadId/messages',
  requirePermission('client.messages.read'),
  validate({ params: v.threadIdParam, query: v.listMessages }),
  async (req, res) => {
    res.json(await service.listMessages(req.scope, req.principal, req.valid.params.threadId, req.valid.query));
  },
);

clientRouter.post(
  '/messages/threads/:threadId/messages',
  requirePermission('client.messages.write'),
  validate({ params: v.threadIdParam, body: v.createMessage }),
  async (req, res) => {
    res.status(201).json({ data: await service.sendMessage(req, req.valid.params.threadId, req.valid.body) });
  },
);

clientRouter.post(
  '/messages/threads/:threadId/read',
  requirePermission('client.messages.read'),
  validate({ params: v.threadIdParam }),
  async (req, res) => {
    res.json({ data: await service.markRead(req, req.valid.params.threadId) });
  },
);

module.exports = { adminRouter, clientRouter };
