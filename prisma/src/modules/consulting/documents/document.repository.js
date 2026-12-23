'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const projectRepo = require('../projects/project.repository');

const { sql, empty } = db;
const T = 'ct_documents';
const V = 'ct_document_versions';

/**
 * WHERE fragment for documents visible to the caller (alias `d` by default):
 *  - organisation scope enforced on every query
 *  - active (non-archived) only
 *  - clients never see visibility = 'internal'
 *  - client_manager sees org-wide shared docs (project_id IS NULL) OR docs linked to member projects
 */
function visibleDocumentFilter(scope, alias = 'd') {
  const col = (name) => db.id(`${alias}.${name}`);
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    sql`${col('archived_at')} IS NULL`,
    scope.clientUserId ? sql`${col('visibility')} = 'shared'` : empty,
    scope.restrictToProjectMembership
      ? sql`(${col('project_id')} IS NULL OR ${col('project_id')} IN (${projectRepo.visibleProjectIds(scope)}))`
      : empty,
  );
}

const DOCUMENT_FROM = sql`ct_documents d
  LEFT JOIN ct_document_versions cv ON cv.id = d.current_version_id
  LEFT JOIN ct_folders f ON f.id = d.folder_id
  LEFT JOIN ct_projects p ON p.id = d.project_id
  LEFT JOIN ct_deliverables dl ON dl.id = d.deliverable_id
  LEFT JOIN ct_organisations o ON o.id = d.organisation_id
  LEFT JOIN ct_users cu ON cu.id = d.created_by
  LEFT JOIN ct_users vu ON vu.id = cv.uploaded_by`;

// Explicit allowlist: NEVER select cv.storage_key or cv.storage_driver here.
const DOCUMENT_SELECT = sql`
  d.id, d.organisation_id, o.name AS organisation_name, d.folder_id, f.name AS folder_name,
  d.project_id, p.title AS project_title, d.deliverable_id, dl.title AS deliverable_title,
  d.title, d.description, d.category, d.visibility, d.current_version_id, d.current_version_number,
  d.created_by, cu.full_name AS created_by_name, d.updated_by, d.created_at, d.updated_at,
  cv.original_filename, cv.extension, cv.mime_type, cv.size_bytes, cv.sha256_checksum,
  cv.change_note AS current_change_note, cv.uploaded_by AS last_uploaded_by,
  vu.full_name AS last_uploaded_by_name, cv.created_at AS last_uploaded_at`;

async function list(scope, {
  organisationId, folderId, projectId, deliverableId, category, visibility, search, page, pageSize,
}) {
  let searchPart = empty;
  if (search) {
    const pattern = db.likeContains(search.toLowerCase());
    searchPart = sql`(LOWER(d.title) LIKE ${pattern} ESCAPE '!' OR LOWER(cv.original_filename) LIKE ${pattern} ESCAPE '!')`;
  }
  const filter = db.and(
    visibleDocumentFilter(scope),
    organisationId ? sql`d.organisation_id = ${organisationId}` : empty,
    folderId === 'root' ? sql`d.folder_id IS NULL` : (folderId ? sql`d.folder_id = ${folderId}` : empty),
    projectId ? sql`d.project_id = ${projectId}` : empty,
    deliverableId ? sql`d.deliverable_id = ${deliverableId}` : empty,
    category ? sql`d.category = ${category}` : empty,
    visibility && !scope.clientUserId ? sql`d.visibility = ${visibility}` : empty,
    searchPart,
  );
  return db.paginate({ select: DOCUMENT_SELECT, from: DOCUMENT_FROM, filter, orderBy: sql`d.updated_at DESC` }, { page, pageSize });
}

function findVisible(scope, documentId, c) {
  return db.first(sql`SELECT ${DOCUMENT_SELECT} FROM ${DOCUMENT_FROM}
    WHERE ${visibleDocumentFilter(scope)} AND d.id = ${documentId} LIMIT 1`, c);
}

function listVersions(documentId, organisationId, c) {
  // Explicit allowlist: NEVER expose storage_key or storage_driver.
  return db.query(sql`
    SELECT v.id, v.document_id, v.version_number, v.original_filename, v.extension, v.mime_type, v.size_bytes,
           v.sha256_checksum, v.change_note, v.uploaded_by, u.full_name AS uploaded_by_name, v.created_at
    FROM ct_document_versions v
    LEFT JOIN ct_users u ON u.id = v.uploaded_by
    WHERE v.document_id = ${documentId} AND v.organisation_id = ${organisationId}
    ORDER BY v.version_number DESC`, c);
}

/**
 * Internal helper used strictly for streaming downloads.
 * Always filters by both document_id AND organisation_id.
 */
function findVersionForDownload(c, documentId, organisationId, versionId) {
  return db.first(sql`
    SELECT id, organisation_id, document_id, version_number, original_filename,
           extension, mime_type, size_bytes, sha256_checksum, storage_driver, storage_key
    FROM ct_document_versions
    WHERE id = ${versionId} AND document_id = ${documentId} AND organisation_id = ${organisationId}
    LIMIT 1`, c);
}

const insertDocument = (trx, row) => db.insert(T, row, trx);
const updateDocument = (trx, id, patch) => db.update(T, { id }, patch, trx);
const insertVersion = (trx, row) => db.insert(V, row, trx);

/**
 * Cross-module helper for Developer 1 (e.g. validating ct_organisations.logo_document_id
 * or ct_deliverable_feedback.document_version_id belong to the expected organisation).
 */
async function existsInOrg(c, organisationId, documentId) {
  if (!organisationId || !documentId) return false;
  const row = await db.findOne(T, { id: documentId, organisation_id: organisationId, archived_at: null }, c);
  return Boolean(row);
}

async function versionExistsInOrg(c, organisationId, versionId) {
  if (!organisationId || !versionId) return false;
  const row = await db.findOne(V, { id: versionId, organisation_id: organisationId }, c);
  return Boolean(row);
}

module.exports = {
  visibleDocumentFilter,
  list,
  findVisible,
  listVersions,
  findVersionForDownload,
  insertDocument,
  updateDocument,
  insertVersion,
  existsInOrg,
  versionExistsInOrg,
};
