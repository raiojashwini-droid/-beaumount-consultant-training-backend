'use strict';

/**
 * D1-MP10 routes: training assignments, compliance dashboards, certificate expiry, reminder log,
 * learner dashboard and lesson progress. Reuses the existing permissions:
 *   staff   training.assign (create/update/cancel), training.compliance.read (read)
 *   client  client.training.assign, client.training.compliance.read (organisation-wide manager views;
 *           project-restricted client_manager users are refused, as for the D1-MP6 compliance views)
 *   learner client.training.self.read, client.training.self.complete (own records only)
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const AppError = require('../../../core/errors/AppError');
const service = require('./assignment.service');
const compliance = require('./assignment.compliance');
const matrix = require('./assignment.matrix');
const v = require('./assignment.validation');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.post(
  '/organisations/:orgId/training-assignments',
  requirePermission('training.assign'),
  validate({ params: v.orgIdParam, body: v.createAssignments }),
  async (req, res) => {
    res.status(201).json({ data: await service.createAssignments(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get(
  '/training-assignments',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminListAssignments }),
  async (req, res) => {
    res.json(await service.listAssignments(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-assignments/:assignmentId',
  requirePermission('training.compliance.read'),
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({ data: await service.getAssignmentDetail(req.scope, req.valid.params.assignmentId) });
  },
);

adminRouter.get(
  '/training-assignments/:assignmentId/history',
  requirePermission('training.compliance.read'),
  validate({ params: v.assignmentIdParam, query: v.historyQuery }),
  async (req, res) => {
    res.json(await service.getAssignmentHistory(req.scope, req.valid.params.assignmentId, req.valid.query));
  },
);

adminRouter.patch(
  '/training-assignments/:assignmentId',
  requirePermission('training.assign'),
  validate({ params: v.assignmentIdParam, body: v.updateAssignment }),
  async (req, res) => {
    res.json({ data: await service.updateAssignment(req, req.valid.params.assignmentId, req.valid.body) });
  },
);

adminRouter.post(
  '/training-assignments/:assignmentId/cancel',
  requirePermission('training.assign'),
  validate({ params: v.assignmentIdParam, body: v.cancelAssignment }),
  async (req, res) => {
    res.json({ data: await service.cancelAssignment(req, req.valid.params.assignmentId, req.valid.body.reason) });
  },
);

adminRouter.get(
  '/training-compliance/overview',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminOverview }),
  async (req, res) => {
    res.json({ data: await compliance.overview(req.scope, req.valid.query) });
  },
);

adminRouter.get(
  '/training-compliance/learners',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminLearners }),
  async (req, res) => {
    res.json(await compliance.listLearners(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-compliance/learners/:userId',
  requirePermission('training.compliance.read'),
  validate({ params: v.learnerParam }),
  async (req, res) => {
    res.json({ data: await compliance.learnerRecord(req.scope, req.valid.params.userId) });
  },
);

adminRouter.get(
  '/training-compliance/matrix',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminMatrix }),
  async (req, res) => matrix.sendMatrix(req, res, req.valid.query.organisationId, req.valid.query),
);

adminRouter.get(
  '/training-compliance/courses',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminCourses }),
  async (req, res) => {
    res.json(await compliance.listCourses(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-compliance/certificate-expiry',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminCertificateExpiry }),
  async (req, res) => {
    res.json(await compliance.listCertificateExpiry(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-compliance/reminders',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminReminders }),
  async (req, res) => {
    res.json(await compliance.listReminders(req.scope, req.valid.query));
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

/** Manager views are organisation-wide, so project-restricted users (client_manager) are refused. */
function denyProjectScoped(req, res, next) {
  if (req.scope?.restrictToProjectMembership) {
    return next(new AppError(403, 'FORBIDDEN', 'Training management views are not available for project-restricted users'));
  }
  return next();
}

clientRouter.post(
  '/training/assignments',
  requirePermission('client.training.assign'),
  denyProjectScoped,
  validate({ body: v.createAssignments }),
  async (req, res) => {
    res.status(201).json({ data: await service.createAssignments(req, req.principal.organisationId, req.valid.body) });
  },
);

clientRouter.get(
  '/training/assignments',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientListAssignments }),
  async (req, res) => {
    res.json(await service.listAssignments(req.scope, req.valid.query));
  },
);

clientRouter.get(
  '/training/assignments/:assignmentId',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({ data: await service.getAssignmentDetail(req.scope, req.valid.params.assignmentId) });
  },
);

clientRouter.get(
  '/training/assignments/:assignmentId/history',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ params: v.assignmentIdParam, query: v.historyQuery }),
  async (req, res) => {
    res.json(await service.getAssignmentHistory(req.scope, req.valid.params.assignmentId, req.valid.query));
  },
);

clientRouter.patch(
  '/training/assignments/:assignmentId',
  requirePermission('client.training.assign'),
  denyProjectScoped,
  validate({ params: v.assignmentIdParam, body: v.updateAssignment }),
  async (req, res) => {
    res.json({ data: await service.updateAssignment(req, req.valid.params.assignmentId, req.valid.body) });
  },
);

clientRouter.post(
  '/training/assignments/:assignmentId/cancel',
  requirePermission('client.training.assign'),
  denyProjectScoped,
  validate({ params: v.assignmentIdParam, body: v.cancelAssignment }),
  async (req, res) => {
    res.json({ data: await service.cancelAssignment(req, req.valid.params.assignmentId, req.valid.body.reason) });
  },
);

clientRouter.get(
  '/training/compliance/overview',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientOverview }),
  async (req, res) => {
    res.json({ data: await compliance.overview(req.scope, req.valid.query) });
  },
);

clientRouter.get(
  '/training/compliance/learners',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientLearners }),
  async (req, res) => {
    res.json(await compliance.listLearners(req.scope, req.valid.query));
  },
);

clientRouter.get(
  '/training/compliance/learners/:userId',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ params: v.learnerParam }),
  async (req, res) => {
    res.json({ data: await compliance.learnerRecord(req.scope, req.valid.params.userId) });
  },
);

clientRouter.get(
  '/training/compliance/matrix',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientMatrix }),
  async (req, res) => matrix.sendMatrix(req, res, req.principal.organisationId, req.valid.query),
);

clientRouter.get(
  '/training/compliance/courses',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientCourses }),
  async (req, res) => {
    res.json(await compliance.listCourses(req.scope, req.valid.query));
  },
);

clientRouter.get(
  '/training/compliance/certificate-expiry',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientCertificateExpiry }),
  async (req, res) => {
    res.json(await compliance.listCertificateExpiry(req.scope, req.valid.query));
  },
);

clientRouter.get(
  '/training/compliance/reminders',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: v.clientReminders }),
  async (req, res) => {
    res.json(await compliance.listReminders(req.scope, req.valid.query));
  },
);

// ---- Learner (any client role): own records only ------------------------------------------------

clientRouter.get(
  '/training/my-dashboard',
  requirePermission('client.training.self.read'),
  async (req, res) => {
    res.json({ data: await compliance.learnerDashboard(req) });
  },
);

clientRouter.get(
  '/training/my-assignments',
  requirePermission('client.training.self.read'),
  validate({ query: v.myAssignments }),
  async (req, res) => {
    res.json(await service.listAssignments(req.scope, req.valid.query, { selfUserId: req.principal.id, view: 'learner' }));
  },
);

clientRouter.get(
  '/training/my-assignments/:assignmentId',
  requirePermission('client.training.self.read'),
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({
      data: await service.getAssignmentDetail(req.scope, req.valid.params.assignmentId, { selfUserId: req.principal.id, view: 'learner' }),
    });
  },
);

clientRouter.get(
  '/training/courses/:courseId/progress',
  requirePermission('client.training.self.read'),
  validate({ params: v.courseIdParam }),
  async (req, res) => {
    res.json({ data: await service.getLearnerCourseProgress(req.scope, req.principal, req.valid.params.courseId) });
  },
);

clientRouter.post(
  '/training/courses/:courseId/lessons/:lessonId/progress',
  requirePermission('client.training.self.complete'),
  validate({ params: v.lessonProgressParams, body: v.lessonProgressBody }),
  async (req, res) => {
    const { courseId, lessonId } = req.valid.params;
    res.json({ data: await service.recordLessonProgress(req, courseId, lessonId, req.valid.body.status) });
  },
);

module.exports = { adminRouter, clientRouter };
