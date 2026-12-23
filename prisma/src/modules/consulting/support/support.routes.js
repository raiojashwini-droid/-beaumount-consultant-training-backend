'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./support.validation');
const service = require('./support.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/support/requests', requirePermission('support.read'), validate({ query: v.listAdminRequests }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

adminRouter.get('/support/requests/:requestId', requirePermission('support.read'), validate({ params: v.requestIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.requestId) });
});

adminRouter.patch('/support/requests/:requestId', requirePermission('support.write'), validate({ params: v.requestIdParam, body: v.updateSupportRequestAdmin }), async (req, res) => {
  res.json({ data: await service.updateAdmin(req, req.valid.params.requestId, req.valid.body) });
});

adminRouter.post('/support/requests/:requestId/replies', requirePermission('support.write'), validate({ params: v.requestIdParam, body: v.createReply }), async (req, res) => {
  res.status(201).json({ data: await service.addReply(req, req.valid.params.requestId, req.valid.body) });
});

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/help/articles', requirePermission('client.support.read'), (req, res) => {
  res.json({ data: service.getHelpArticles() });
});

clientRouter.get('/support/requests', requirePermission('client.support.read'), validate({ query: v.listClientRequests }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

clientRouter.post('/support/requests', requirePermission('client.support.write'), validate({ body: v.createSupportRequest }), async (req, res) => {
  res.status(201).json({ data: await service.createForClient(req, req.valid.body) });
});

clientRouter.get('/support/requests/:requestId', requirePermission('client.support.read'), validate({ params: v.requestIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.requestId) });
});

clientRouter.post('/support/requests/:requestId/replies', requirePermission('client.support.write'), validate({ params: v.requestIdParam, body: v.createReply }), async (req, res) => {
  res.status(201).json({ data: await service.addReply(req, req.valid.params.requestId, req.valid.body) });
});

module.exports = { adminRouter, clientRouter };
