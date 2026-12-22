'use strict';

const db = require('../../../database/db');
const storage = require('../../../config/storage');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const repo = require('./organisation.repository');
const staffService = require('../staff/staff.service');
const documentRepo = require('../documents/document.repository');
const documentService = require('../documents/document.service');

const LOGO_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp']);
const LOGO_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const DEFAULT_MAX_LOGO_BYTES = 2 * 1024 * 1024; // 2 MB

function getMaxLogoBytes() {
  const raw = Number(process.env.MAX_LOGO_BYTES);
  const cap = storage.getMaxUploadBytes();
  if (!Number.isFinite(raw) || raw <= 0) return Math.min(DEFAULT_MAX_LOGO_BYTES, cap);
  return Math.min(Math.floor(raw), cap);
}

const COLUMNS = [
  'id', 'name', 'registered_name', 'account_reference', 'address_line1', 'address_line2', 'town', 'postcode',
  'contact_name', 'contact_email', 'contact_phone', 'logo_document_id', 'contract_info', 'services_purchased',
  'start_date', 'end_date', 'assigned_consultant_id', 'status', 'created_at', 'updated_at',
];

// What a client user sees about their own organisation (no internal fields).
const CLIENT_COLUMNS = [
  'id', 'name', 'registered_name', 'account_reference', 'address_line1', 'address_line2', 'town', 'postcode',
  'contact_name', 'contact_email', 'contact_phone', 'logo_document_id', 'services_purchased', 'start_date', 'end_date', 'status',
];

const toApi = (row) => toDto(row, COLUMNS);

function toRow(body) {
  return compact({
    name: body.name,
    registered_name: body.registeredName,
    account_reference: body.accountReference,
    address_line1: body.addressLine1,
    address_line2: body.addressLine2,
    town: body.town,
    postcode: body.postcode,
    contact_name: body.contactName,
    contact_email: body.contactEmail,
    contact_phone: body.contactPhone,
    logo_document_id: body.logoDocumentId,
    contract_info: body.contractInfo,
    services_purchased: body.servicesPurchased,
    start_date: body.startDate,
    end_date: body.endDate,
    assigned_consultant_id: body.assignedConsultantId,
    status: body.status,
  });
}

async function assertValidLogoDocument(c, organisationId, documentId) {
  if (!documentId) return;
  const exists = await documentRepo.existsInOrg(c, organisationId, documentId);
  if (!exists) {
    throw AppError.validation([{ field: 'body.logoDocumentId', message: 'Logo document must be an active document belonging to this organisation' }]);
  }
  const doc = await db.first(db.sql`
    SELECT d.id, d.visibility, d.project_id, cv.extension, cv.mime_type
    FROM ct_documents d
    LEFT JOIN ct_document_versions cv ON cv.id = d.current_version_id
    WHERE d.id = ${documentId} AND d.organisation_id = ${organisationId} AND d.archived_at IS NULL
    LIMIT 1`, c);
  if (!doc || !doc.extension || !LOGO_EXTENSIONS.has(String(doc.extension).toLowerCase())) {
    throw AppError.validation([{ field: 'body.logoDocumentId', message: 'Logo document must be a PNG, JPG, JPEG, GIF, or WebP image' }]);
  }
  const normalizedMime = String(doc.mime_type || '').split(';')[0].trim().toLowerCase();
  if (!LOGO_MIME_TYPES.has(normalizedMime)) {
    throw AppError.validation([{ field: 'body.logoDocumentId', message: 'Logo document MIME type must be an allowed raster image' }]);
  }
  if (doc.visibility !== 'shared' || doc.project_id !== null) {
    throw AppError.validation([{ field: 'body.logoDocumentId', message: 'Logo document must be an org-wide shared document so client users can view it' }]);
  }
}

function validateLogoUpload(rawFile) {
  const maxLogoBytes = getMaxLogoBytes();
  if (!rawFile || !Buffer.isBuffer(rawFile.buffer)) {
    throw AppError.validation([{ field: 'file', message: 'A logo image file is required' }]);
  }
  if (rawFile.buffer.length > maxLogoBytes) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', `Logo exceeds the maximum allowed size of ${maxLogoBytes} bytes`);
  }
  const validated = storage.validateUpload(rawFile);
  if (!LOGO_EXTENSIONS.has(String(validated.extension || '').toLowerCase())) {
    throw AppError.validation([{ field: 'file', message: 'Logo must be a PNG, JPG, JPEG, GIF, or WebP image' }]);
  }
  const normalizedMime = String(validated.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!LOGO_MIME_TYPES.has(normalizedMime)) {
    throw AppError.validation([{ field: 'file', message: 'Logo must be a PNG, JPG, JPEG, GIF, or WebP image' }]);
  }
  return validated;
}

async function list(scope, query) {
  const { rows, meta } = await repo.list(scope, query);
  return { data: rows.map(toApi), meta };
}

async function get(scope, id) {
  const org = await repo.findInScope(scope, id);
  if (!org) throw AppError.notFound();
  return toApi(org);
}

async function getForClient(scope, id) {
  const org = await repo.findInScope(scope, id);
  if (!org) throw AppError.notFound();
  return toDto(org, CLIENT_COLUMNS);
}

async function create(req, body) {
  if (await repo.accountReferenceTaken(body.accountReference)) {
    throw AppError.conflict('Account reference is already in use');
  }
  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    if (body.assignedConsultantId) await staffService.assertAssignableStaff(trx, body.assignedConsultantId);
    await repo.insert(trx, {
      ...toRow(body),
      id,
      status: body.status || 'onboarding',
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    });
    // The assigned consultant automatically gets access to this organisation.
    if (body.assignedConsultantId) await staffService.ensureAssignment(trx, id, body.assignedConsultantId, req.principal.id);
    await audit(req, { action: 'organisation.created', organisationId: id, entityType: 'organisation', entityId: id }, trx);
  });
  return get({ all: true }, id);
}

async function update(req, id, body) {
  const existing = await repo.findInScope(req.scope, id);
  if (!existing) throw AppError.notFound();
  if (body.accountReference && (await repo.accountReferenceTaken(body.accountReference, id))) {
    throw AppError.conflict('Account reference is already in use');
  }
  const merged = {
    start: 'startDate' in body ? body.startDate : existing.start_date,
    end: 'endDate' in body ? body.endDate : existing.end_date,
  };
  if (merged.start && merged.end && merged.start > merged.end) {
    throw AppError.validation([{ field: 'body.endDate', message: 'endDate must be on or after startDate' }]);
  }

  const patch = toRow(body);
  await db.transaction(async (trx) => {
    if (body.assignedConsultantId) {
      await staffService.assertAssignableStaff(trx, body.assignedConsultantId);
      await staffService.ensureAssignment(trx, id, body.assignedConsultantId, req.principal.id);
    }
    if ('logoDocumentId' in body && body.logoDocumentId !== null) {
      await assertValidLogoDocument(trx, id, body.logoDocumentId);
    }
    await repo.update(trx, id, { ...patch, updated_at: nowSql() });
    await audit(req, {
      action: patch.status && patch.status !== existing.status ? 'organisation.status_changed' : 'organisation.updated',
      organisationId: id,
      entityType: 'organisation',
      entityId: id,
      metadata: { fields: Object.keys(patch), from: existing.status, to: patch.status },
    }, trx);
  });
  return get(req.scope, id);
}

async function setLogo(req, id, logoDocumentId) {
  const existing = await repo.findInScope(req.scope, id);
  if (!existing) throw AppError.notFound();

  await db.transaction(async (trx) => {
    if (logoDocumentId !== null) {
      await assertValidLogoDocument(trx, id, logoDocumentId);
    }
    await repo.update(trx, id, { logo_document_id: logoDocumentId, updated_at: nowSql() });
    await audit(req, {
      action: logoDocumentId ? 'organisation.logo_updated' : 'organisation.logo_removed',
      organisationId: id,
      entityType: 'organisation',
      entityId: id,
      metadata: { fromLogoDocumentId: existing.logo_document_id || null, toLogoDocumentId: logoDocumentId },
    }, trx);
  });
  return get(req.scope, id);
}

async function uploadLogo(req, id, rawFile) {
  const existing = await repo.findInScope(req.scope, id);
  if (!existing) throw AppError.notFound();

  validateLogoUpload(rawFile);
  const doc = await documentService.upload(req, id, rawFile, {
    title: `${existing.name} Logo`.slice(0, 200),
    description: 'Organisation logo',
    category: 'general',
    visibility: 'shared',
    folderId: null,
    projectId: null,
    deliverableId: null,
    changeNote: 'Organisation logo upload',
  });

  await db.transaction(async (trx) => {
    await repo.update(trx, id, { logo_document_id: doc.id, updated_at: nowSql() });
    await audit(req, {
      action: 'organisation.logo_updated',
      organisationId: id,
      entityType: 'organisation',
      entityId: id,
      metadata: { fromLogoDocumentId: existing.logo_document_id || null, toLogoDocumentId: doc.id },
    }, trx);
  });
  return get(req.scope, id);
}

async function removeLogo(req, id) {
  return setLogo(req, id, null);
}

async function prepareLogoDownload(req, id) {
  const org = await repo.findInScope(req.scope, id);
  if (!org || !org.logo_document_id) throw AppError.notFound();
  const file = await documentService.prepareDownload(req, org.logo_document_id, null);
  const normalizedMime = String(file.mimeType || '').split(';')[0].trim().toLowerCase();
  if (!LOGO_MIME_TYPES.has(normalizedMime)) {
    if (file.stream && !file.stream.destroyed) file.stream.destroy();
    throw AppError.notFound();
  }
  return file;
}

/** Soft delete. Archived organisations' users can no longer sign in. Nothing is removed. */
async function archive(req, id) {
  return update(req, id, { status: 'archived' });
}

module.exports = {
  list,
  get,
  getForClient,
  create,
  update,
  setLogo,
  uploadLogo,
  removeLogo,
  prepareLogoDownload,
  archive,
  COLUMNS,
  LOGO_EXTENSIONS,
  LOGO_MIME_TYPES,
  getMaxLogoBytes,
};
