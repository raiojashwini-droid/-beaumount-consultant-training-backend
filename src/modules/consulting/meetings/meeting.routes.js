'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./meeting.validation');
const service = require('./meeting.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/meetings', requirePermission('meeting.read'), validate({ query: v.listAdmin }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

adminRouter.post(
  '/organisations/:orgId/meetings',
  requirePermission('meeting.write'),
  validate({ params: v.orgIdParam, body: v.createMeeting }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get('/meetings/:meetingId', requirePermission('meeting.read'), validate({ params: v.meetingIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.meetingId) });
});

adminRouter.patch(
  '/meetings/:meetingId',
  requirePermission('meeting.write'),
  validate({ params: v.meetingIdParam, body: v.updateMeeting }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.meetingId, req.valid.body) });
  },
);

adminRouter.post(
  '/meetings/:meetingId/cancel',
  requirePermission('meeting.write'),
  validate({ params: v.meetingIdParam }),
  async (req, res) => {
    res.json({ data: await service.cancel(req, req.valid.params.meetingId) });
  },
);

adminRouter.post(
  '/meetings/:meetingId/actions',
  requirePermission('meeting.write', 'action.write'),
  validate({ params: v.meetingIdParam, body: v.createMeetingAction }),
  async (req, res) => {
    res.status(201).json({ data: await service.createAction(req, req.valid.params.meetingId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client (read-only) ------------------------------------
const clientRouter = express.Router();

clientRouter.get('/meetings', requirePermission('client.meetings.read'), validate({ query: v.listClient }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

clientRouter.get('/meetings/:meetingId', requirePermission('client.meetings.read'), validate({ params: v.meetingIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.meetingId) });
});

module.exports = { adminRouter, clientRouter };
