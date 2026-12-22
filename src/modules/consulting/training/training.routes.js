'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const { parseSingleFileUpload } = require('../documents/upload.middleware');
const v = require('./training.validation');
const service = require('./training.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/courses', requirePermission('training.course.read'), validate({ query: v.listCourses }), async (req, res) => {
  res.json(await service.listCourses(req.valid.query));
});

adminRouter.post('/courses', requirePermission('training.course.manage'), validate({ body: v.createCourse }), async (req, res) => {
  res.status(201).json({ data: await service.createCourse(req, req.valid.body) });
});

adminRouter.patch('/courses/:courseId', requirePermission('training.course.manage'), validate({ params: v.courseIdParam, body: v.updateCourse }), async (req, res) => {
  res.json({ data: await service.updateCourse(req, req.valid.params.courseId, req.valid.body) });
});

adminRouter.get('/training-sessions', requirePermission('training.session.read'), validate({ query: v.listSessionsAdmin }), async (req, res) => {
  res.json(await service.listSessions(req.scope, req.principal, req.valid.query));
});

adminRouter.post(
  '/organisations/:orgId/training-sessions',
  requirePermission('training.session.create'),
  validate({ params: v.orgIdParam, body: v.createSession }),
  async (req, res) => {
    res.status(201).json({ data: await service.createSession(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get('/training-sessions/:sessionId', requirePermission('training.session.read'), validate({ params: v.sessionIdParam }), async (req, res) => {
  res.json({ data: await service.getSession(req.scope, req.principal, req.valid.params.sessionId) });
});

adminRouter.patch(
  '/training-sessions/:sessionId',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.updateSession }),
  async (req, res) => {
    res.json({ data: await service.updateSession(req, req.valid.params.sessionId, req.valid.body) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/materials',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.linkMaterial }),
  async (req, res) => {
    res.status(201).json({ data: await service.linkMaterial(req, req.valid.params.sessionId, req.valid.body.documentId) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/materials/upload',
  requirePermission('training.session.manage', 'document.write'),
  validate({ params: v.sessionIdParam }),
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.uploadMaterialFields }),
  async (req, res) => {
    res.status(201).json({ data: await service.uploadMaterial(req, req.valid.params.sessionId, req.uploadedFile, req.valid.body) });
  },
);

adminRouter.post(
  '/training-sessions/:sessionId/bookings',
  requirePermission('training.session.manage'),
  validate({ params: v.sessionIdParam, body: v.createBooking }),
  async (req, res) => {
    res.status(201).json({ data: await service.createBooking(req, req.valid.params.sessionId, req.valid.body) });
  },
);

adminRouter.put(
  '/training-bookings/:bookingId/attendance',
  requirePermission('training.attendance.manage'),
  validate({ params: v.bookingIdParam, body: v.recordAttendance }),
  async (req, res) => {
    res.json({ data: await service.recordAttendance(req, req.valid.params.bookingId, req.valid.body.attended) });
  },
);

adminRouter.post(
  '/training-bookings/:bookingId/certificate',
  requirePermission('training.certificate.issue'),
  validate({ params: v.bookingIdParam, body: v.issueCertificate }),
  async (req, res) => {
    res.status(201).json({ data: await service.issueCertificate(req, req.valid.params.bookingId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/training/courses', requirePermission('client.training.read'), validate({ query: v.listCourses }), async (req, res) => {
  res.json(await service.listCourses(req.valid.query, { activeOnly: true }));
});

clientRouter.get('/training/sessions', requirePermission('client.training.read'), validate({ query: v.listSessionsClient }), async (req, res) => {
  res.json(await service.listSessions(req.scope, req.principal, req.valid.query));
});

clientRouter.get('/training/sessions/:sessionId', requirePermission('client.training.read'), validate({ params: v.sessionIdParam }), async (req, res) => {
  res.json({ data: await service.getSession(req.scope, req.principal, req.valid.params.sessionId) });
});

clientRouter.post(
  '/training/sessions/:sessionId/bookings',
  requirePermission('client.training.book'),
  validate({ params: v.sessionIdParam, body: v.createBooking }),
  async (req, res) => {
    res.status(201).json({ data: await service.createBooking(req, req.valid.params.sessionId, req.valid.body) });
  },
);

clientRouter.get('/training/certificates', requirePermission('client.training.read'), async (req, res) => {
  res.json({ data: await service.listClientCertificates(req.scope) });
});

module.exports = { adminRouter, clientRouter };
