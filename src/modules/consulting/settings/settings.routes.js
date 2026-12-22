'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission, hasPermission } = require('../../../core/middleware/authorize');
const AppError = require('../../../core/errors/AppError');
const v = require('./settings.validation');
const service = require('./settings.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/settings', requirePermission('settings.read'), async (req, res) => {
  res.json({ data: await service.getSettings() });
});

adminRouter.patch('/settings', requirePermission('settings.write'), validate({ body: v.updateSettings }), async (req, res) => {
  res.json({ data: await service.updateSettings(req, req.valid.body) });
});

// ---- Every authenticated user: mounted at /api/consulting/me ------------------------------------
const meRouter = express.Router();

function requirePreferencesPermission(req, res, next) {
  if (!req.principal) return next(AppError.unauthenticated());
  const needed = req.principal.userType === 'staff' ? 'preferences.manage' : 'client.preferences.manage';
  if (!hasPermission(req.principal, needed)) return next(AppError.forbidden());
  return next();
}

meRouter.get('/preferences', requirePreferencesPermission, async (req, res) => {
  res.json({ data: await service.getUserPreferences(req.principal) });
});

meRouter.patch('/preferences', requirePreferencesPermission, validate({ body: v.updateUserPreferences }), async (req, res) => {
  res.json({ data: await service.updateUserPreferences(req, req.valid.body) });
});

module.exports = { adminRouter, meRouter };
