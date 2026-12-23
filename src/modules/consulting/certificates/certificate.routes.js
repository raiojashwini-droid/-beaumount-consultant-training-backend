'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const { verifyLimiter, certificateDownloadLimiter, manualRetryLimiter } = require('../../../core/middleware/rateLimiter');
const storage = require('../../../config/storage');
const AppError = require('../../../core/errors/AppError');
const service = require('./certificate.service');
const v = require('./certificate.validation');

function sendPdfDownload(res, next, file) {
  const safeFilename = String(file.filename || 'certificate.pdf').replace(/[^A-Za-z0-9._-]/g, '_');
  const headers = {
    'Content-Type': 'application/pdf',
    'Content-Disposition': storage.buildContentDisposition(safeFilename),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
  };
  if (file.sizeBytes != null) headers['Content-Length'] = String(file.sizeBytes);
  if (file.sha256Checksum) headers.ETag = `"${file.sha256Checksum}"`;
  res.set(headers);

  if (file.stream) {
    const cleanupStream = () => {
      if (file.stream && !file.stream.destroyed) file.stream.destroy();
    };
    res.once('close', () => {
      if (!res.writableEnded) cleanupStream();
    });
    res.once('error', cleanupStream);
    file.stream.once('error', (err) => {
      cleanupStream();
      if (!res.headersSent) return next(err);
      if (!res.destroyed) res.destroy();
      return undefined;
    });
    return file.stream.pipe(res);
  }
  return res.send(file.buffer);
}

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/training-compliance/certificates',
  requirePermission('training.compliance.read'),
  validate({ query: v.complianceQuery }),
  async (req, res) => {
    res.json(await service.listCompliance(req.scope, req.valid.query));
  },
);

adminRouter.get(
  '/training-compliance/summary',
  requirePermission('training.compliance.read'),
  validate({ query: v.complianceSummaryQuery }),
  async (req, res) => {
    res.json({ data: await service.complianceSummary(req.scope, req.valid.query) });
  },
);

adminRouter.get(
  '/certificates/:certificateId',
  requirePermission('training.compliance.read'),
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.getStaffCertificate(req.scope, req.valid.params.certificateId) });
  },
);

adminRouter.get(
  '/certificates/:certificateId/download',
  requirePermission('training.compliance.read'),
  certificateDownloadLimiter,
  validate({ params: v.certificateIdParam }),
  async (req, res, next) => {
    let file;
    try {
      file = await service.downloadStaffPdf(req, req.valid.params.certificateId);
      return sendPdfDownload(res, next, file);
    } catch (err) {
      if (file?.stream && !file.stream.destroyed) file.stream.destroy();
      return next(err);
    }
  },
);

adminRouter.get(
  '/certificates/:certificateId/pdf-status',
  requirePermission('training.compliance.read'),
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.getStaffPdfStatus(req.scope, req.valid.params.certificateId) });
  },
);

adminRouter.post(
  '/certificates/:certificateId/pdf/retry',
  requirePermission('training.certificate.issue'),
  manualRetryLimiter,
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.retryStaffCertificatePdf(req, req.valid.params.certificateId, { force: true }) });
  },
);

adminRouter.post(
  '/certificates/:certificateId/revoke',
  requirePermission('training.course.manage'),
  validate({ params: v.certificateIdParam, body: v.revokeBody }),
  async (req, res) => {
    res.json({ data: await service.revokeCertificate(req, req.valid.params.certificateId, req.valid.body.reason) });
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
// Learners see only their own certificates. Compliance views are organisation-wide for roles that
// hold client.training.compliance.read; client_learner does not hold it.
const clientRouter = express.Router();

function denyProjectScopedCompliance(req, res, next) {
  if (req.scope?.restrictToProjectMembership) {
    return next(new AppError(403, 'FORBIDDEN', 'Compliance views are not available for project-restricted users'));
  }
  return next();
}

clientRouter.get(
  '/training/renewals',
  requirePermission('client.training.certificates.self.read'),
  async (req, res) => {
    const { renewalsDue } = await service.listForLearner(req.principal);
    res.json({ data: renewalsDue });
  },
);

clientRouter.get(
  '/training/certificates/:certificateId',
  requirePermission('client.training.certificates.self.read'),
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.getLearnerCertificate(req.principal, req.valid.params.certificateId) });
  },
);

clientRouter.get(
  '/training/certificates/:certificateId/pdf-status',
  requirePermission('client.training.certificates.self.read'),
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.getLearnerPdfStatus(req.principal, req.valid.params.certificateId) });
  },
);

clientRouter.get(
  '/training/certificates/:certificateId/download',
  requirePermission('client.training.certificates.self.read'),
  certificateDownloadLimiter,
  validate({ params: v.certificateIdParam }),
  async (req, res, next) => {
    let file;
    try {
      file = await service.downloadLearnerPdf(req, req.valid.params.certificateId);
      return sendPdfDownload(res, next, file);
    } catch (err) {
      if (file?.stream && !file.stream.destroyed) file.stream.destroy();
      return next(err);
    }
  },
);

clientRouter.get(
  '/training/certificates/:certificateId/verification',
  requirePermission('client.training.certificates.self.read'),
  validate({ params: v.certificateIdParam }),
  async (req, res) => {
    res.json({ data: await service.getLearnerVerification(req.principal, req.valid.params.certificateId) });
  },
);

clientRouter.get(
  '/training/courses/:courseId/certificate-history',
  requirePermission('client.training.certificates.self.read'),
  validate({ params: v.courseIdParam }),
  async (req, res) => {
    res.json({ data: await service.learnerCourseHistory(req.principal, req.valid.params.courseId) });
  },
);

clientRouter.get(
  '/training/compliance/certificates',
  requirePermission('client.training.compliance.read'),
  denyProjectScopedCompliance,
  validate({ query: v.complianceQuery }),
  async (req, res) => {
    res.json(await service.listCompliance(req.scope, req.valid.query));
  },
);

clientRouter.get(
  '/training/compliance/summary',
  requirePermission('client.training.compliance.read'),
  denyProjectScopedCompliance,
  validate({ query: v.complianceSummaryQuery }),
  async (req, res) => {
    res.json({ data: await service.complianceSummary(req.scope, req.valid.query) });
  },
);

// ---- Public verification: mounted at /api/consulting/verify (rate-limited, no login) -----------
const publicRouter = express.Router();

publicRouter.get(
  '/certificates/:code',
  verifyLimiter,
  validate({ params: v.verificationCodeParam }),
  async (req, res) => {
    res.json({ data: await service.verifyByCode(req.valid.params.code) });
  },
);

module.exports = { adminRouter, clientRouter, publicRouter };
