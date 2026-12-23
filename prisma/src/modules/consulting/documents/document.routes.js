'use strict';

/**
 * Document routes (Developer 3).
 *
 * Mount contract for Developer 1 in modules/consulting/index.js:
 *   admin.use(documents.adminRouter);
 *   client.use(documents.clientRouter);
 *
 * Required permissions in core/middleware/authorize.js:
 *   Staff:  document.read (super_admin, admin, consultant, trainer), document.write (super_admin, admin, consultant)
 *   Client: client.documents.read (all client roles), client.documents.upload (client_admin, client_director, client_manager)
 *
 * Security:
 *  - Every download is streamed behind authentication, role permission, tenant scope, and
 *    visibility checks. No public URLs or static paths exist.
 *  - Download responses force attachment disposition, nosniff, private/no-store caching,
 *    and a sandbox CSP header.
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const storage = require('../../../config/storage');
const { parseSingleFileUpload } = require('./upload.middleware');
const { uploadRateLimit } = require('./uploadRateLimit');
const v = require('./document.validation');
const service = require('./document.service');

async function sendDownload(req, res, next, documentId, versionId = null) {
  let file;
  try {
    file = await service.prepareDownload(req, documentId, versionId);
    const cleanupStream = () => {
      if (file?.stream && !file.stream.destroyed) file.stream.destroy();
    };

    res.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.sizeBytes),
      'Content-Disposition': storage.buildContentDisposition(file.filename),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
      'X-Document-Version': String(file.versionNumber),
      ETag: `"${file.sha256Checksum}"`,
    });

    // Release file descriptor promptly if the client disconnects or aborts mid-download.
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
  } catch (err) {
    if (file?.stream && !file.stream.destroyed) file.stream.destroy();
    return next(err);
  }
}

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/documents',
  requirePermission('document.read'),
  validate({ query: v.listAdminDocuments }),
  async (req, res) => {
    res.json(await service.list(req.scope, req.valid.query));
  },
);

adminRouter.post(
  '/organisations/:orgId/documents',
  requirePermission('document.write'),
  validate({ params: v.orgIdParam }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.adminUploadFields }),
  async (req, res) => {
    const doc = await service.upload(req, req.valid.params.orgId, req.uploadedFile, req.valid.body);
    res.status(201).json({ data: doc });
  },
);

adminRouter.get(
  '/documents/:documentId',
  requirePermission('document.read'),
  validate({ params: v.documentIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.documentId) });
  },
);

adminRouter.patch(
  '/documents/:documentId',
  requirePermission('document.write'),
  validate({ params: v.documentIdParam, body: v.adminUpdateDocument }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.documentId, req.valid.body) });
  },
);

adminRouter.delete(
  '/documents/:documentId',
  requirePermission('document.write'),
  validate({ params: v.documentIdParam }),
  async (req, res) => {
    await service.archive(req, req.valid.params.documentId);
    res.status(204).end();
  },
);

adminRouter.get(
  '/documents/:documentId/download',
  requirePermission('document.read'),
  validate({ params: v.documentIdParam }),
  async (req, res, next) => sendDownload(req, res, next, req.valid.params.documentId),
);

adminRouter.get(
  '/documents/:documentId/versions',
  requirePermission('document.read'),
  validate({ params: v.documentIdParam }),
  async (req, res) => {
    res.json({ data: await service.listVersions(req.scope, req.valid.params.documentId) });
  },
);

adminRouter.post(
  '/documents/:documentId/versions',
  requirePermission('document.write'),
  validate({ params: v.documentIdParam }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.uploadVersionFields }),
  async (req, res) => {
    const doc = await service.uploadVersion(req, req.valid.params.documentId, req.uploadedFile, req.valid.body);
    res.status(201).json({ data: doc });
  },
);

adminRouter.get(
  '/documents/:documentId/versions/:versionId/download',
  requirePermission('document.read'),
  validate({ params: v.documentVersionParams }),
  async (req, res, next) => sendDownload(req, res, next, req.valid.params.documentId, req.valid.params.versionId),
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/documents',
  requirePermission('client.documents.read'),
  validate({ query: v.listClientDocuments }),
  async (req, res) => {
    res.json(await service.list(req.scope, req.valid.query));
  },
);

clientRouter.post(
  '/documents',
  requirePermission('client.documents.upload'),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.clientUploadFields }),
  async (req, res) => {
    const doc = await service.upload(req, req.principal.organisationId, req.uploadedFile, req.valid.body);
    res.status(201).json({ data: doc });
  },
);

clientRouter.get(
  '/documents/:documentId',
  requirePermission('client.documents.read'),
  validate({ params: v.documentIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.documentId) });
  },
);

clientRouter.patch(
  '/documents/:documentId',
  requirePermission('client.documents.upload'),
  validate({ params: v.documentIdParam, body: v.clientUpdateDocument }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.documentId, req.valid.body) });
  },
);

clientRouter.get(
  '/documents/:documentId/download',
  requirePermission('client.documents.read'),
  validate({ params: v.documentIdParam }),
  async (req, res, next) => sendDownload(req, res, next, req.valid.params.documentId),
);

clientRouter.get(
  '/documents/:documentId/versions',
  requirePermission('client.documents.read'),
  validate({ params: v.documentIdParam }),
  async (req, res) => {
    res.json({ data: await service.listVersions(req.scope, req.valid.params.documentId) });
  },
);

clientRouter.post(
  '/documents/:documentId/versions',
  requirePermission('client.documents.upload'),
  validate({ params: v.documentIdParam }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  validate({ body: v.uploadVersionFields }),
  async (req, res) => {
    const doc = await service.uploadVersion(req, req.valid.params.documentId, req.uploadedFile, req.valid.body);
    res.status(201).json({ data: doc });
  },
);

clientRouter.get(
  '/documents/:documentId/versions/:versionId/download',
  requirePermission('client.documents.read'),
  validate({ params: v.documentVersionParams }),
  async (req, res, next) => sendDownload(req, res, next, req.valid.params.documentId, req.valid.params.versionId),
);

module.exports = { adminRouter, clientRouter };
