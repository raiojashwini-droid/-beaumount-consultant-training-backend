'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./notification.validation');
const service = require('./notification.service');

// Every query strictly filters by req.principal.id (users see and mark only their own notifications).

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/notifications', requirePermission('notification.read'), validate({ query: v.listNotifications }), async (req, res) => {
  res.json(await service.listForUser(req.principal, req.valid.query));
});

adminRouter.get('/notifications/unread-count', requirePermission('notification.read'), async (req, res) => {
  res.json({ data: await service.unreadCount(req.principal) });
});

adminRouter.post('/notifications/read-all', requirePermission('notification.read'), async (req, res) => {
  res.json({ data: await service.markAllRead(req.principal) });
});

adminRouter.post('/notifications/:notificationId/read', requirePermission('notification.read'), validate({ params: v.notificationIdParam }), async (req, res) => {
  res.json({ data: await service.markRead(req.principal, req.valid.params.notificationId) });
});

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/notifications', requirePermission('client.notifications.read'), validate({ query: v.listNotifications }), async (req, res) => {
  res.json(await service.listForUser(req.principal, req.valid.query));
});

clientRouter.get('/notifications/unread-count', requirePermission('client.notifications.read'), async (req, res) => {
  res.json({ data: await service.unreadCount(req.principal) });
});

clientRouter.post('/notifications/read-all', requirePermission('client.notifications.read'), async (req, res) => {
  res.json({ data: await service.markAllRead(req.principal) });
});

clientRouter.post('/notifications/:notificationId/read', requirePermission('client.notifications.read'), validate({ params: v.notificationIdParam }), async (req, res) => {
  res.json({ data: await service.markRead(req.principal, req.valid.params.notificationId) });
});

module.exports = { adminRouter, clientRouter };
