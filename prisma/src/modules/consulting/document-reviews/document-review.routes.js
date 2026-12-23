'use strict';

/**
 * Document version review routes (Developer 1).
 *
 * Mounted in modules/consulting/index.js under /admin and /client (inherits authenticate,
 * requireUserType, and attachScope). Does not modify Developer 3's routers.
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./document-review.validation');
const service = require('./document-review.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/documents/:documentId/reviews',
  requirePermission('document.read'),
  validate({ params: v.documentIdParam, query: v.listQuery }),
  async (req, res) => {
    res.json({ data: await service.list(req.scope, req.valid.params.documentId, req.valid.query) });
  },
);

adminRouter.post(
  '/documents/:documentId/versions/:versionId/request-review',
  requirePermission('document.write'),
  validate({ params: v.documentVersionParams, body: v.requestReviewBody }),
  async (req, res) => {
    const { documentId, versionId } = req.valid.params;
    res.status(201).json({ data: await service.requestReview(req, documentId, versionId, req.valid.body) });
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/documents/:documentId/reviews',
  requirePermission('client.documents.read'),
  validate({ params: v.documentIdParam, query: v.listQuery }),
  async (req, res) => {
    res.json({ data: await service.list(req.scope, req.valid.params.documentId, req.valid.query) });
  },
);

clientRouter.post(
  '/documents/:documentId/versions/:versionId/reviews',
  requirePermission('client.documents.review'),
  validate({ params: v.documentVersionParams, body: v.submitReviewBody }),
  async (req, res) => {
    const { documentId, versionId } = req.valid.params;
    res.status(201).json({ data: await service.submitReview(req, documentId, versionId, req.valid.body) });
  },
);

module.exports = { adminRouter, clientRouter };
