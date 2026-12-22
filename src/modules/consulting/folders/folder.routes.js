'use strict';

/**
 * Folder routes (Developer 3).
 *
 * Mount contract for Developer 1 in modules/consulting/index.js:
 *   admin.use(folders.adminRouter);
 *   client.use(folders.clientRouter);
 *
 * Required permissions in core/middleware/authorize.js:
 *   Staff:  document.read (super_admin, admin, consultant, trainer*), document.write (super_admin, admin, consultant)
 *   Client: client.documents.read (all client roles), client.documents.upload (client_admin, client_director, client_manager*)
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./folder.validation');
const service = require('./folder.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/organisations/:orgId/folders',
  requirePermission('document.read'),
  validate({ params: v.orgIdParam, query: v.listAdminFolders }),
  async (req, res) => {
    res.json(await service.list(req.scope, req.valid.params.orgId, req.valid.query));
  },
);

adminRouter.get(
  '/organisations/:orgId/folders/tree',
  requirePermission('document.read'),
  validate({ params: v.orgIdParam }),
  async (req, res) => {
    res.json({ data: await service.getTree(req.scope, req.valid.params.orgId) });
  },
);

adminRouter.post(
  '/organisations/:orgId/folders',
  requirePermission('document.write'),
  validate({ params: v.orgIdParam, body: v.createFolder }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get(
  '/folders/:folderId',
  requirePermission('document.read'),
  validate({ params: v.folderIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.folderId) });
  },
);

adminRouter.patch(
  '/folders/:folderId',
  requirePermission('document.write'),
  validate({ params: v.folderIdParam, body: v.updateFolder }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.folderId, req.valid.body) });
  },
);

adminRouter.delete(
  '/folders/:folderId',
  requirePermission('document.write'),
  validate({ params: v.folderIdParam }),
  async (req, res) => {
    await service.archive(req, req.valid.params.folderId);
    res.status(204).end();
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/folders',
  requirePermission('client.documents.read'),
  validate({ query: v.listClientFolders }),
  async (req, res) => {
    res.json(await service.list(req.scope, req.principal.organisationId, req.valid.query));
  },
);

clientRouter.get(
  '/folders/tree',
  requirePermission('client.documents.read'),
  async (req, res) => {
    res.json({ data: await service.getTree(req.scope, req.principal.organisationId) });
  },
);

clientRouter.post(
  '/folders',
  requirePermission('client.documents.upload'),
  validate({ body: v.createFolder }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.principal.organisationId, req.valid.body) });
  },
);

clientRouter.get(
  '/folders/:folderId',
  requirePermission('client.documents.read'),
  validate({ params: v.folderIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.folderId) });
  },
);

clientRouter.patch(
  '/folders/:folderId',
  requirePermission('client.documents.upload'),
  validate({ params: v.folderIdParam, body: v.updateFolder }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.folderId, req.valid.body) });
  },
);

module.exports = { adminRouter, clientRouter };
