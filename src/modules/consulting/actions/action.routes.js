'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./action.validation');
const service = require('./action.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/actions', requirePermission('action.read'), validate({ query: v.listAdmin }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

adminRouter.post(
  '/organisations/:orgId/actions',
  requirePermission('action.write'),
  validate({ params: v.orgIdParam, body: v.createAction }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get('/actions/:actionId', requirePermission('action.read'), validate({ params: v.actionIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.actionId) });
});

adminRouter.patch(
  '/actions/:actionId',
  requirePermission('action.write'),
  validate({ params: v.actionIdParam, body: v.updateAction }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.actionId, req.valid.body) });
  },
);

adminRouter.post(
  '/actions/:actionId/cancel',
  requirePermission('action.write'),
  validate({ params: v.actionIdParam }),
  async (req, res) => {
    res.json({ data: await service.cancel(req, req.valid.params.actionId) });
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/actions', requirePermission('client.actions.read'), validate({ query: v.listClient }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

clientRouter.get('/actions/:actionId', requirePermission('client.actions.read'), validate({ params: v.actionIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.actionId) });
});

clientRouter.patch(
  '/actions/:actionId',
  requirePermission('client.actions.update'),
  validate({ params: v.actionIdParam, body: v.clientUpdateAction }),
  async (req, res) => {
    res.json({ data: await service.clientUpdate(req, req.valid.params.actionId, req.valid.body) });
  },
);

module.exports = { adminRouter, clientRouter };
