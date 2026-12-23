'use strict';

const express = require('express');
const C = require('../../../core/constants/consulting');
const { z, uuid, email, trimmed, optionalText, idParam } = require('../common.validation');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission, assertOrgInScope } = require('../../../core/middleware/authorize');
const service = require('./staff.service');
const organisationService = require('../organisations/organisation.service');

const createStaff = z
  .object({
    email,
    fullName: trimmed(150),
    jobTitle: optionalText(150),
    phone: optionalText(50),
    staffRole: z.enum(C.STAFF_ROLES),
  })
  .strict();

const updateStaff = z
  .object({
    fullName: trimmed(150).optional(),
    jobTitle: optionalText(150),
    phone: optionalText(50),
    staffRole: z.enum(C.STAFF_ROLES).optional(),
    status: z.enum(['active', 'deactivated']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const orgParam = idParam('orgId');
const orgUserParams = z.object({ orgId: uuid, userId: uuid }).strict();

// Mounted at /api/consulting/admin/staff
const staffRouter = express.Router();

staffRouter.get('/', requirePermission('staff.read'), async (req, res) => {
  res.json({ data: await service.listStaff() });
});

staffRouter.post('/', requirePermission('staff.manage'), validate({ body: createStaff }), async (req, res) => {
  res.status(201).json({ data: await service.createStaff(req, req.valid.body) });
});

staffRouter.patch(
  '/:userId',
  requirePermission('staff.manage'),
  validate({ params: idParam('userId'), body: updateStaff }),
  async (req, res) => {
    res.json({ data: await service.updateStaff(req, req.valid.params.userId, req.valid.body) });
  },
);

// Mounted at /api/consulting/admin/organisations/:orgId/staff-assignments
const assignmentRouter = express.Router({ mergeParams: true });

assignmentRouter.get('/', requirePermission('org.read'), validate({ params: orgParam }), async (req, res) => {
  assertOrgInScope(req.scope, req.valid.params.orgId);
  res.json({ data: await service.listAssignments(req.valid.params.orgId) });
});

assignmentRouter.post(
  '/',
  requirePermission('org.staff.assign'),
  validate({ params: orgParam, body: z.object({ userId: uuid }).strict() }),
  async (req, res) => {
    assertOrgInScope(req.scope, req.valid.params.orgId);
    await organisationService.get(req.scope, req.valid.params.orgId); // 404 if missing
    res.status(201).json({ data: await service.addAssignment(req, req.valid.params.orgId, req.valid.body.userId) });
  },
);

assignmentRouter.delete('/:userId', requirePermission('org.staff.assign'), validate({ params: orgUserParams }), async (req, res) => {
  assertOrgInScope(req.scope, req.valid.params.orgId);
  await service.removeAssignment(req, req.valid.params.orgId, req.valid.params.userId);
  res.status(204).end();
});

module.exports = { staffRouter, assignmentRouter };
