'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission, assertOrgInScope } = require('../../../core/middleware/authorize');
const v = require('./membership.validation');
const service = require('./membership.service');

// Mounted at /api/consulting/admin/organisations/:orgId/users (Beaumont staff).
const adminRouter = express.Router({ mergeParams: true });

adminRouter.get('/', requirePermission('org.read'), validate({ params: v.adminOrgParam }), async (req, res) => {
  assertOrgInScope(req.scope, req.valid.params.orgId);
  res.json({ data: await service.list(req.valid.params.orgId) });
});

adminRouter.post(
  '/',
  requirePermission('org.users.manage'),
  validate({ params: v.adminOrgParam, body: v.inviteUser }),
  async (req, res) => {
    assertOrgInScope(req.scope, req.valid.params.orgId);
    res.status(201).json({ data: await service.invite(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.patch(
  '/:userId',
  requirePermission('org.users.manage'),
  validate({ params: v.adminOrgUserParams, body: v.updateUser }),
  async (req, res) => {
    const { orgId, userId } = req.valid.params;
    assertOrgInScope(req.scope, orgId);
    res.json({ data: await service.update(req, orgId, userId, req.valid.body, { side: 'admin' }) });
  },
);

adminRouter.post(
  '/:userId/resend-invite',
  requirePermission('org.users.manage'),
  validate({ params: v.adminOrgUserParams }),
  async (req, res) => {
    const { orgId, userId } = req.valid.params;
    assertOrgInScope(req.scope, orgId);
    res.json({ data: await service.resendInvite(req, orgId, userId) });
  },
);

// Mounted at /api/consulting/client/users. The organisation ALWAYS comes from the session, never the request.
const clientRouter = express.Router();

clientRouter.get('/', requirePermission('client.users.read'), async (req, res) => {
  res.json({ data: await service.list(req.principal.organisationId) });
});

clientRouter.post('/', requirePermission('client.users.manage'), validate({ body: v.inviteUser }), async (req, res) => {
  res.status(201).json({ data: await service.invite(req, req.principal.organisationId, req.valid.body) });
});

clientRouter.patch(
  '/:userId',
  requirePermission('client.users.manage'),
  validate({ params: v.clientUserParam, body: v.updateUser }),
  async (req, res) => {
    res.json({
      data: await service.update(req, req.principal.organisationId, req.valid.params.userId, req.valid.body, { side: 'client' }),
    });
  },
);

clientRouter.post(
  '/:userId/resend-invite',
  requirePermission('client.users.manage'),
  validate({ params: v.clientUserParam }),
  async (req, res) => {
    res.json({ data: await service.resendInvite(req, req.principal.organisationId, req.valid.params.userId) });
  },
);

module.exports = { adminRouter, clientRouter };
