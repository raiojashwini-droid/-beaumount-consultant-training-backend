'use strict';

/**
 * D1-MP14 assignment submission routes. Existing permissions only:
 *   learner  client.training.self.read / client.training.self.complete (own assignments)
 *   staff    training.compliance.read (view, download), training.assign (review)
 *   client managers  client.training.compliance.read (status and feedback, no file download)
 */

const express = require('express');
const { pipeline } = require('node:stream');
const storage = require('../../../config/storage');
const AppError = require('../../../core/errors/AppError');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const { parseSingleFileUpload } = require('../documents/upload.middleware');
const { uploadRateLimit } = require('../documents/uploadRateLimit');
const service = require('./submission.service');
const v = require('./submission.validation');

function sendFile(res, file) {
  res.set({
    'Content-Type': file.mimeType,
    'Content-Length': String(file.sizeBytes),
    'Content-Disposition': storage.buildContentDisposition(file.filename),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  });
  // pipeline() closes the file if the client disconnects, and the response if reading fails.
  pipeline(file.stream, res, (err) => {
    if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error('[training-submissions] download_failed', { code: err.code || 'STREAM_ERROR' });
    }
  });
}

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/training-submissions',
  requirePermission('training.compliance.read'),
  validate({ query: v.adminList }),
  async (req, res) => {
    res.json(await service.listAll(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-assignments/:assignmentId/submissions',
  requirePermission('training.compliance.read'),
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({ data: await service.listForAssignment(req.scope, req.valid.params.assignmentId) });
  },
);

adminRouter.get(
  '/training-submissions/:submissionId/download',
  requirePermission('training.compliance.read'),
  validate({ params: v.submissionIdParam }),
  async (req, res) => sendFile(res, await service.prepareDownload(req, req.valid.params.submissionId)),
);

adminRouter.post(
  '/training-submissions/:submissionId/review',
  requirePermission('training.assign'),
  validate({ params: v.submissionIdParam, body: v.reviewBody }),
  async (req, res) => {
    res.json({ data: await service.review(req, req.valid.params.submissionId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/training/assignments/:assignmentId/submissions',
  requirePermission('client.training.compliance.read'),
  (req, res, next) => (req.scope?.restrictToProjectMembership
    ? next(new AppError(403, 'FORBIDDEN', 'Training management views are not available for project-restricted users'))
    : next()),
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({ data: await service.listForAssignment(req.scope, req.valid.params.assignmentId) });
  },
);

// ---- Learner (any client role): own assignments only --------------------------------------------

clientRouter.get(
  '/training/my-assignments/:assignmentId/submissions',
  requirePermission('client.training.self.read'),
  validate({ params: v.assignmentIdParam }),
  async (req, res) => {
    res.json({
      data: await service.listForAssignment(req.scope, req.valid.params.assignmentId, { selfUserId: req.principal.id }),
    });
  },
);

clientRouter.post(
  '/training/my-assignments/:assignmentId/submissions',
  requirePermission('client.training.self.complete'),
  validate({ params: v.assignmentIdParam }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.createFields }),
  async (req, res) => {
    const { assignmentId } = req.valid.params;
    res.status(201).json({ data: await service.submit(req, assignmentId, req.uploadedFile, req.valid.body) });
  },
);

clientRouter.get(
  '/training/my-submissions/:submissionId/download',
  requirePermission('client.training.self.read'),
  validate({ params: v.submissionIdParam }),
  async (req, res) => sendFile(
    res,
    await service.prepareDownload(req, req.valid.params.submissionId, { selfUserId: req.principal.id }),
  ),
);

module.exports = { adminRouter, clientRouter };
