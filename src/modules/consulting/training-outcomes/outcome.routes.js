'use strict';

/**
 * D1-MP13: Learning Outcomes routes.
 * Reuses existing consulting permissions without altering ROLE_PERMISSIONS.md defaults.
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const AppError = require('../../../core/errors/AppError');
const service = require('./outcome.service');
const v = require('./outcome.validation');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/courses/:courseId/outcomes',
  requirePermission('training.course.read'),
  validate({ params: v.courseIdParam, query: v.listCourseOutcomesQuery }),
  async (req, res) => {
    res.json({ data: await service.listCourseOutcomes(req.valid.params.courseId, req.valid.query) });
  },
);

adminRouter.post(
  '/courses/:courseId/outcomes',
  requirePermission('training.course.manage'),
  validate({ params: v.courseIdParam, body: v.createOutcomeBody }),
  async (req, res) => {
    res.status(201).json({ data: await service.createOutcome(req, req.valid.params.courseId, req.valid.body) });
  },
);

adminRouter.patch(
  '/courses/:courseId/outcomes/:outcomeId',
  requirePermission('training.course.manage'),
  validate({ params: v.outcomeParams, body: v.updateOutcomeBody }),
  async (req, res) => {
    res.json({
      data: await service.updateOutcome(req, req.valid.params.courseId, req.valid.params.outcomeId, req.valid.body),
    });
  },
);

adminRouter.delete(
  '/courses/:courseId/outcomes/:outcomeId',
  requirePermission('training.course.manage'),
  validate({ params: v.outcomeParams }),
  async (req, res) => {
    res.json({ data: await service.deleteOutcome(req, req.valid.params.courseId, req.valid.params.outcomeId) });
  },
);

adminRouter.get(
  '/organisations/:orgId/learners/:userId/outcomes',
  requirePermission('training.compliance.read'),
  validate({ params: v.orgLearnerParams, query: v.learnerOutcomesQuery }),
  async (req, res) => {
    res.json({
      data: await service.getAdminLearnerOutcomes(req.scope, req.valid.params.orgId, req.valid.params.userId, req.valid.query),
    });
  },
);

adminRouter.put(
  '/organisations/:orgId/learners/:userId/outcomes/:outcomeId',
  requirePermission('training.assign'),
  validate({ params: v.orgLearnerOutcomeParams, body: v.recordProgressBody }),
  async (req, res) => {
    res.json({
      data: await service.setAdminLearnerOutcomeProgress(
        req,
        req.valid.params.orgId,
        req.valid.params.userId,
        req.valid.params.outcomeId,
        req.valid.body,
      ),
    });
  },
);

// ---- Client / Learner: mounted at /api/consulting/client ----------------------------------------
const clientRouter = express.Router();

function denyProjectScoped(req, res, next) {
  if (req.scope?.restrictToProjectMembership) {
    return next(new AppError(403, 'FORBIDDEN', 'Training compliance views are not available for project-restricted users'));
  }
  return next();
}

clientRouter.get(
  '/training/courses/:courseId/outcomes',
  requirePermission('client.training.read'),
  validate({ params: v.courseIdParam, query: v.listCourseOutcomesQuery }),
  async (req, res) => {
    const items = await service.listCourseOutcomes(
      req.valid.params.courseId,
      { moduleId: req.valid.query.moduleId, includeInactive: false },
      { activeCourseOnly: true, scope: req.scope },
    );
    res.json({ data: items });
  },
);

clientRouter.get(
  '/training/my-outcomes',
  requirePermission('client.training.self.read'),
  validate({ query: v.learnerOutcomesQuery }),
  async (req, res) => {
    res.json({
      data: await service.getLearnerOutcomes(req.principal.organisationId, req.principal.id, req.valid.query, { scope: req.scope }),
    });
  },
);

clientRouter.post(
  '/training/courses/:courseId/outcomes/:outcomeId/progress',
  requirePermission('client.training.self.complete'),
  validate({ params: v.outcomeParams, body: v.recordProgressBody }),
  async (req, res) => {
    res.json({
      data: await service.upsertOutcomeProgress(req, {
        organisationId: req.principal.organisationId,
        userId: req.principal.id,
        courseId: req.valid.params.courseId,
        outcomeId: req.valid.params.outcomeId,
        body: req.valid.body,
      }),
    });
  },
);

clientRouter.get(
  '/training/compliance/learners/:userId/outcomes',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ params: v.clientLearnerParams, query: v.learnerOutcomesQuery }),
  async (req, res) => {
    res.json({
      data: await service.getLearnerOutcomes(req.principal.organisationId, req.valid.params.userId, req.valid.query),
    });
  },
);

module.exports = { adminRouter, clientRouter };
