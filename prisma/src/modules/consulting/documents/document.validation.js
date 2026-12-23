'use strict';

const { z, uuid, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const DOCUMENT_VISIBILITIES = ['internal', 'shared'];
const DOCUMENT_CATEGORIES = ['policy', 'report', 'contract', 'evidence', 'training', 'deliverable', 'general'];

const orgIdParam = idParam('orgId');
const documentIdParam = idParam('documentId');
const documentVersionParams = z.object({ documentId: uuid, versionId: uuid }).strict();

// Multipart text fields arrive as strings; empty strings normalize to null for optional UUIDs/text.
const multipartUuid = z.preprocess(
  (v) => (v === '' || v === 'null' ? null : v),
  uuid.nullable().optional(),
);
const multipartText = (max) => z.preprocess(
  (v) => (v === '' ? null : v),
  z.string().trim().max(max).nullable().optional(),
);
const multipartCategory = z.preprocess(
  (v) => (v === '' ? null : v),
  z.enum(DOCUMENT_CATEGORIES).nullable().optional(),
);

const listCommon = {
  ...pagination,
  folderId: z.union([z.literal('root'), uuid]).optional(),
  projectId: uuid.optional(),
  deliverableId: uuid.optional(),
  category: z.enum(DOCUMENT_CATEGORIES).optional(),
  search: z.string().trim().max(100).optional(),
};

const listAdminDocuments = z.object({
  ...listCommon,
  organisationId: uuid.optional(),
  visibility: z.enum(DOCUMENT_VISIBILITIES).optional(),
}).strict();

const listClientDocuments = z.object({
  ...listCommon,
}).strict();

const uploadBaseFields = {
  title: z.preprocess((v) => (v === '' ? undefined : v), trimmed(200).optional()),
  description: multipartText(2000),
  category: multipartCategory,
  folderId: multipartUuid,
  projectId: multipartUuid,
  deliverableId: multipartUuid,
  changeNote: multipartText(500),
};

const adminUploadFields = z.object({
  ...uploadBaseFields,
  visibility: z.enum(DOCUMENT_VISIBILITIES).optional(),
}).strict();

// Clients cannot specify visibility (always shared) or organisationId (always from session).
const clientUploadFields = z.object({
  ...uploadBaseFields,
}).strict();

const uploadVersionFields = z.object({
  changeNote: multipartText(500),
}).strict();

const updateBaseFields = {
  title: trimmed(200).optional(),
  description: optionalText(2000),
  category: z.enum(DOCUMENT_CATEGORIES).nullable().optional(),
  folderId: uuid.nullable().optional(),
  projectId: uuid.nullable().optional(),
  deliverableId: uuid.nullable().optional(),
};

const adminUpdateDocument = z.object({
  ...updateBaseFields,
  visibility: z.enum(DOCUMENT_VISIBILITIES).optional(),
}).strict().refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

const clientUpdateDocument = z.object({
  ...updateBaseFields,
}).strict().refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

module.exports = {
  DOCUMENT_VISIBILITIES,
  DOCUMENT_CATEGORIES,
  orgIdParam,
  documentIdParam,
  documentVersionParams,
  listAdminDocuments,
  listClientDocuments,
  adminUploadFields,
  clientUploadFields,
  uploadVersionFields,
  adminUpdateDocument,
  clientUpdateDocument,
};
