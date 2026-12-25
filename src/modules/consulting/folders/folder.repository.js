'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const projectRepo = require('../projects/project.repository');

const { sql, empty } = db;
const T = 'ct_folders';

/**
 * WHERE fragment for folders visible to the caller (alias `f` by default):
 *  - strictly within req.scope organisation IDs
 *  - active (not archived)
 *  - for client_manager: folders without project_id OR linked to a member project
 */
function visibleFolderFilter(scope, alias = 'f') {
  const col = (name) => db.id(`${alias}.${name}`);
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    sql`${col('archived_at')} IS NULL`,
    scope.restrictToProjectMembership
      ? sql`(${col('project_id')} IS NULL OR ${col('project_id')} IN (${projectRepo.visibleProjectIds(scope)}))`
      : empty,
  );
}

const FOLDER_FROM = sql`ct_folders f
  LEFT JOIN ct_users u ON u.id = f.created_by
  LEFT JOIN ct_projects fp ON fp.id = f.project_id`;
const FOLDER_SELECT = sql`f.*, u.full_name AS created_by_name, fp.title AS project_title`;

async function list(scope, { organisationId, parentId, projectId, search, page, pageSize }) {
  const filter = db.and(
    visibleFolderFilter(scope),
    organisationId ? sql`f.organisation_id = ${organisationId}` : empty,
    parentId === 'root' ? sql`f.parent_id IS NULL` : (parentId ? sql`f.parent_id = ${parentId}` : empty),
    projectId ? sql`f.project_id = ${projectId}` : empty,
    search ? sql`LOWER(f.name) LIKE ${db.likeContains(search.toLowerCase())} ESCAPE '!'` : empty,
  );
  return db.paginate({ select: FOLDER_SELECT, from: FOLDER_FROM, filter, orderBy: sql`f.name ASC` }, { page, pageSize });
}

function listAllForOrg(scope, organisationId, c) {
  return db.query(sql`SELECT ${FOLDER_SELECT} FROM ${FOLDER_FROM}
    WHERE ${visibleFolderFilter(scope)} AND f.organisation_id = ${organisationId}
    ORDER BY f.name ASC`, c);
}

function findVisible(scope, id, c) {
  return db.first(sql`SELECT ${FOLDER_SELECT} FROM ${FOLDER_FROM}
    WHERE ${visibleFolderFilter(scope)} AND f.id = ${id} LIMIT 1`, c);
}

function findInOrgById(c, organisationId, id) {
  return db.findOne(T, { id, organisation_id: organisationId, archived_at: null }, c);
}

function findSiblingByName(c, organisationId, parentId, name, excludeId = null) {
  return db.first(sql`SELECT * FROM ct_folders
    WHERE organisation_id = ${organisationId} AND archived_at IS NULL
      AND LOWER(name) = ${name.toLowerCase()}
      AND ${parentId ? sql`parent_id = ${parentId}` : sql`parent_id IS NULL`}
      ${excludeId ? sql`AND id <> ${excludeId}` : empty}
    LIMIT 1`, c);
}

async function countChildren(c, folderId, { scope = null } = {}) {
  if (!scope) return db.count(T, { parent_id: folderId, archived_at: null }, c);
  const row = await db.first(sql`SELECT COUNT(*) AS n FROM ct_folders cf
    WHERE cf.parent_id = ${folderId} AND ${visibleFolderFilter(scope, 'cf')}`, c);
  return Number(row?.n ?? 0);
}

async function countDocuments(c, folderId, { sharedOnly = false, scope = null } = {}) {
  if (!scope) {
    return db.count('ct_documents', { folder_id: folderId, archived_at: null, visibility: sharedOnly ? 'shared' : undefined }, c);
  }
  const filter = db.and(
    orgScope(scope, 'd.organisation_id'),
    sql`d.folder_id = ${folderId}`,
    sql`d.archived_at IS NULL`,
    (sharedOnly || scope.clientUserId) ? sql`d.visibility = 'shared'` : empty,
    scope.restrictToProjectMembership
      ? sql`(d.project_id IS NULL OR d.project_id IN (${projectRepo.visibleProjectIds(scope)}))`
      : empty,
  );
  const row = await db.first(sql`SELECT COUNT(*) AS n FROM ct_documents d WHERE ${filter}`, c);
  return Number(row?.n ?? 0);
}

const insert = (trx, row) => db.insert(T, row, trx);
const update = (trx, id, patch) => db.update(T, { id }, patch, trx);

module.exports = {
  visibleFolderFilter,
  list,
  listAllForOrg,
  findVisible,
  findInOrgById,
  findSiblingByName,
  countChildren,
  countDocuments,
  insert,
  update,
};
