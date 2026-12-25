'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const repo = require('./folder.repository');

const COLUMNS = [
  'id', 'organisation_id', 'parent_id', 'project_id', 'project_title',
  'name', 'description', 'created_by', 'created_by_name', 'created_at', 'updated_at',
];

const toApi = (row) => toDto(row, COLUMNS);

async function buildBreadcrumbs(folder, c) {
  const chain = [];
  let cursor = folder.parent_id;
  const seen = new Set([folder.id]);
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent = await db.first(
      db.sql`SELECT id, name, parent_id FROM ct_folders WHERE id = ${cursor} AND organisation_id = ${folder.organisation_id} AND archived_at IS NULL LIMIT 1`,
      c,
    );
    if (!parent) break;
    chain.push({ id: parent.id, name: parent.name });
    cursor = parent.parent_id;
  }
  return chain.reverse();
}

async function assertNoCycle(organisationId, folderId, newParentId, c) {
  let cursor = newParentId;
  const visited = new Set();
  while (cursor) {
    if (cursor === folderId) {
      throw AppError.conflict('Cannot move a folder into itself or one of its subfolders');
    }
    if (visited.has(cursor)) break;
    visited.add(cursor);
    const parent = await db.first(
      db.sql`SELECT parent_id FROM ct_folders WHERE id = ${cursor} AND organisation_id = ${organisationId} AND archived_at IS NULL LIMIT 1`,
      c,
    );
    cursor = parent?.parent_id ?? null;
  }
}

async function list(scope, organisationId, query) {
  assertOrgInScope(scope, organisationId);
  const { rows, meta } = await repo.list(scope, { ...query, organisationId });
  return { data: rows.map(toApi), meta };
}

async function getTree(scope, organisationId) {
  assertOrgInScope(scope, organisationId);
  const rows = await repo.listAllForOrg(scope, organisationId);
  const nodes = new Map();
  for (const r of rows) nodes.set(r.id, { ...toApi(r), children: [] });
  const roots = [];
  for (const node of nodes.values()) {
    if (node.parentId && nodes.has(node.parentId)) nodes.get(node.parentId).children.push(node);
    else roots.push(node);
  }
  return roots;
}

async function get(scope, id) {
  const row = await repo.findVisible(scope, id);
  if (!row) throw AppError.notFound();
  const isClient = Boolean(scope.clientUserId);
  const [breadcrumbs, subfolderCount, documentCount] = await Promise.all([
    buildBreadcrumbs(row),
    repo.countChildren(null, row.id, { scope }),
    repo.countDocuments(null, row.id, { sharedOnly: isClient, scope }),
  ]);
  return { ...toApi(row), breadcrumbs, subfolderCount, documentCount };
}

/** Lock the organisation row until the transaction ends (serialises folder name checks per organisation). */
async function lockOrganisation(trx, organisationId) {
  const org = await db.findOne('ct_organisations', { id: organisationId }, trx, { forUpdate: true });
  if (!org) throw AppError.notFound();
}

async function create(req, organisationId, body) {
  assertOrgInScope(req.scope, organisationId);

  const org = await db.findOne('ct_organisations', { id: organisationId });
  if (!org) throw AppError.notFound();

  let projectId = body.projectId ?? null;
  if (body.parentId) {
    const parent = await repo.findVisible(req.scope, body.parentId);
    if (!parent || parent.organisation_id !== organisationId) throw AppError.notFound();
    // Inherit parent folder's project scope when not explicitly supplied.
    if (!projectId && parent.project_id) projectId = parent.project_id;
    else if (projectId && parent.project_id && projectId !== parent.project_id) {
      throw AppError.validation([{ field: 'body.projectId', message: 'Subfolder project must match its parent folder' }]);
    }
  }

  if (projectId) {
    const project = await projectRepo.findVisible(req.scope, projectId);
    if (!project || project.organisation_id !== organisationId) throw AppError.notFound();
  }

  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    // Serialise folder writes per organisation (row lock on the organisation), so two concurrent requests
    // cannot both pass the sibling-name check below and create duplicates.
    await lockOrganisation(trx, organisationId);
    const dup = await repo.findSiblingByName(trx, organisationId, body.parentId ?? null, body.name);
    if (dup) throw AppError.conflict('A folder with this name already exists here');

    await repo.insert(trx, {
      id,
      organisation_id: organisationId,
      parent_id: body.parentId ?? null,
      project_id: projectId,
      name: body.name,
      description: body.description ?? null,
      created_by: req.principal.id,
      archived_at: null,
      created_at: now,
      updated_at: now,
    });
    await audit(req, {
      action: 'folder.created',
      organisationId,
      entityType: 'folder',
      entityId: id,
      metadata: { name: body.name, parentId: body.parentId ?? null, projectId },
    }, trx);
  });

  return get(req.scope, id);
}

async function update(req, id, body) {
  const existing = await repo.findVisible(req.scope, id);
  if (!existing) throw AppError.notFound();

  const nextParentId = body.parentId !== undefined ? body.parentId : existing.parent_id;
  let nextProjectId = body.projectId !== undefined ? body.projectId : existing.project_id;
  const nextName = body.name !== undefined ? body.name : existing.name;

  // Prevent client_manager from detaching a member-project folder into org-wide scope.
  if (req.scope.restrictToProjectMembership && existing.project_id && body.projectId === null) {
    throw AppError.forbidden('Your role cannot detach a folder from its project');
  }

  const effectiveParentId = body.parentId !== undefined ? body.parentId : existing.parent_id;
  if (effectiveParentId) {
    const targetParent = await repo.findVisible(req.scope, effectiveParentId);
    if (!targetParent || targetParent.organisation_id !== existing.organisation_id) throw AppError.notFound();
    if (body.parentId !== undefined) await assertNoCycle(existing.organisation_id, id, body.parentId);
    if (targetParent.project_id) {
      if ((body.projectId !== undefined && body.projectId !== targetParent.project_id)
        || (existing.project_id && existing.project_id !== targetParent.project_id && body.projectId !== targetParent.project_id)) {
        throw AppError.validation([{ field: 'body.projectId', message: 'Subfolder project must match its parent folder' }]);
      }
      nextProjectId = targetParent.project_id;
    }
  }

  if (nextProjectId) {
    const project = await projectRepo.findVisible(req.scope, nextProjectId);
    if (!project || project.organisation_id !== existing.organisation_id) throw AppError.notFound();
  }

  const moved = body.parentId !== undefined && body.parentId !== existing.parent_id;
  const renamed = body.name !== undefined && body.name !== existing.name;
  const patch = compact({
    name: body.name,
    description: body.description,
    parent_id: body.parentId,
    project_id: nextProjectId !== existing.project_id ? nextProjectId : undefined,
    updated_at: nowSql(),
  });

  await db.transaction(async (trx) => {
    if (nextProjectId !== existing.project_id) {
      const [childCount, docCount] = await Promise.all([
        repo.countChildren(trx, id),
        repo.countDocuments(trx, id),
      ]);
      if (childCount > 0 || docCount > 0) {
        throw AppError.conflict('Cannot change the project of a folder that still contains active subfolders or documents');
      }
    }
    if (nextName.toLowerCase() !== existing.name.toLowerCase() || nextParentId !== existing.parent_id) {
      // Same per-organisation lock as create(): the name check and the write happen together.
      await lockOrganisation(trx, existing.organisation_id);
      const dup = await repo.findSiblingByName(trx, existing.organisation_id, nextParentId, nextName, id);
      if (dup) throw AppError.conflict('A folder with this name already exists in the destination');
    }
    await repo.update(trx, id, patch);
    const action = moved ? 'folder.moved' : renamed ? 'folder.renamed' : 'folder.updated';
    await audit(req, {
      action,
      organisationId: existing.organisation_id,
      entityType: 'folder',
      entityId: id,
      metadata: {
        fromParentId: existing.parent_id,
        toParentId: nextParentId,
        fromName: existing.name,
        toName: nextName,
      },
    }, trx);
  });

  return get(req.scope, id);
}

async function archive(req, id) {
  const existing = await repo.findVisible(req.scope, id);
  if (!existing) throw AppError.notFound();

  const [childCount, docCount] = await Promise.all([
    repo.countChildren(null, id),
    repo.countDocuments(null, id),
  ]);
  if (childCount > 0 || docCount > 0) {
    throw AppError.conflict('Cannot delete a folder that still contains active subfolders or documents');
  }

  const now = nowSql();
  await db.transaction(async (trx) => {
    await repo.update(trx, id, { archived_at: now, updated_at: now });
    await audit(req, {
      action: 'folder.archived',
      organisationId: existing.organisation_id,
      entityType: 'folder',
      entityId: id,
      metadata: { name: existing.name },
    }, trx);
  });
}

module.exports = { list, getTree, get, create, update, archive };
