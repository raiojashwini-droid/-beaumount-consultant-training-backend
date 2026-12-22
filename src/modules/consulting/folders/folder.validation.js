'use strict';

const { z, uuid, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const folderName = trimmed(150).refine(
  (v) => !/[\\/\0]/.test(v) && v !== '.' && v !== '..',
  'Folder name cannot contain slashes or null characters',
);

const orgIdParam = idParam('orgId');
const folderIdParam = idParam('folderId');

const listFields = {
  ...pagination,
  parentId: z.union([z.literal('root'), uuid]).optional(),
  projectId: uuid.optional(),
  search: z.string().trim().max(100).optional(),
};

const listAdminFolders = z.object({ ...listFields }).strict();
const listClientFolders = z.object({ ...listFields }).strict();

const createFolder = z.object({
  name: folderName,
  description: optionalText(500),
  parentId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
}).strict();

const updateFolder = z.object({
  name: folderName.optional(),
  description: optionalText(500),
  parentId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
}).strict().refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

module.exports = {
  orgIdParam,
  folderIdParam,
  listAdminFolders,
  listClientFolders,
  createFolder,
  updateFolder,
};
