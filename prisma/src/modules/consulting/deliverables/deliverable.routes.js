'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./deliverable.validation');
const service = require('./deliverable.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/deliverables', requirePermission('deliverable.read'), validate({ query: v.listAdmin }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

adminRouter.post(
  '/projects/:projectId/deliverables',
  requirePermission('deliverable.write'),
  validate({ params: v.projectIdParam, body: v.createDeliverable }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.valid.params.projectId, req.valid.body) });
  },
);

adminRouter.get(
  '/deliverables/:deliverableId',
  requirePermission('deliverable.read'),
  validate({ params: v.deliverableIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.deliverableId) });
  },
);

adminRouter.patch(
  '/deliverables/:deliverableId',
  requirePermission('deliverable.write'),
  validate({ params: v.deliverableIdParam, body: v.updateDeliverable }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.deliverableId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/deliverables', requirePermission('client.deliverables.read'), validate({ query: v.listClient }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

clientRouter.get(
  '/deliverables/:deliverableId',
  requirePermission('client.deliverables.read'),
  validate({ params: v.deliverableIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.deliverableId) });
  },
);

clientRouter.post(
  '/deliverables/:deliverableId/feedback',
  requirePermission('client.deliverables.feedback'),
  validate({ params: v.deliverableIdParam, body: v.feedback }),
  async (req, res) => {
    res.status(201).json({ data: await service.addFeedback(req, req.valid.params.deliverableId, req.valid.body) });
  },
);

module.exports = { adminRouter, clientRouter };
