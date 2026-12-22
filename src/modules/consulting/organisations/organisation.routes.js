'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const storage = require('../../../config/storage');
const { parseSingleFileUpload } = require('../documents/upload.middleware');
const { uploadRateLimit } = require('../documents/uploadRateLimit');
const v = require('./organisation.validation');
const service = require('./organisation.service');

async function sendLogoDownload(req, res, next, organisationId) {
  let file;
  try {
    file = await service.prepareLogoDownload(req, organisationId);
    const cleanupStream = () => {
      if (file?.stream && !file.stream.destroyed) file.stream.destroy();
    };
    const inlineDisposition = storage.buildContentDisposition(file.filename).replace(/^attachment/i, 'inline');

    res.set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.sizeBytes),
      'Content-Disposition': inlineDisposition,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, no-store',
      'X-Document-Version': String(file.versionNumber),
      ETag: `"${file.sha256Checksum}"`,
    });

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

// Mounted at /api/consulting/admin/organisations (staff only; authenticate + scope applied by the parent router).
const router = express.Router();

router.get('/', requirePermission('org.read'), validate({ query: v.listOrganisations }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

router.post('/', requirePermission('org.create'), validate({ body: v.createOrganisation }), async (req, res) => {
  res.status(201).json({ data: await service.create(req, req.valid.body) });
});

router.get('/:orgId', requirePermission('org.read'), validate({ params: v.orgIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.orgId) });
});

router.patch(
  '/:orgId',
  requirePermission('org.update'),
  validate({ params: v.orgIdParam, body: v.updateOrganisation }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.orgId, req.valid.body) });
  },
);

router.get('/:orgId/logo', requirePermission('org.read'), validate({ params: v.orgIdParam }), async (req, res, next) => (
  sendLogoDownload(req, res, next, req.valid.params.orgId)
));

router.put(
  '/:orgId/logo',
  requirePermission('org.update'),
  validate({ params: v.orgIdParam, body: v.setLogo }),
  async (req, res) => {
    res.json({ data: await service.setLogo(req, req.valid.params.orgId, req.valid.body.logoDocumentId) });
  },
);

router.post(
  '/:orgId/logo',
  requirePermission('org.update'),
  validate({ params: v.orgIdParam }),
  uploadRateLimit,
  parseSingleFileUpload({ fieldName: 'file' }),
  async (req, res) => {
    res.json({ data: await service.uploadLogo(req, req.valid.params.orgId, req.uploadedFile) });
  },
);

router.delete('/:orgId/logo', requirePermission('org.update'), validate({ params: v.orgIdParam }), async (req, res) => {
  res.json({ data: await service.removeLogo(req, req.valid.params.orgId) });
});

router.post('/:orgId/archive', requirePermission('org.archive'), validate({ params: v.orgIdParam }), async (req, res) => {
  res.json({ data: await service.archive(req, req.valid.params.orgId) });
});

router.sendLogoDownload = sendLogoDownload;

module.exports = router;
