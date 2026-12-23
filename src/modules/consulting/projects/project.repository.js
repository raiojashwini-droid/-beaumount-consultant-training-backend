'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');

const { sql, empty } = db;

/**
 * WHERE fragment for projects visible to the caller (alias `p` by default): organisation scope, plus
 * project membership for client managers. Every project read in the module goes through here.
 */
function visibleProjectFilter(scope, alias = 'p') {
  const orgPart = orgScope(scope, `${alias}.organisation_id`);
  if (!scope.restrictToProjectMembership) return orgPart;
  return sql`${orgPart} AND EXISTS (
    SELECT 1 FROM ct_project_members pm
    WHERE pm.project_id = ${db.id(`${alias}.id`)} AND pm.user_id = ${scope.clientUserId})`;
}

/** Subquery of visible project ids, for `column IN (${visibleProjectIds(scope)})`. */
function visibleProjectIds(scope) {
  return sql`SELECT p.id FROM ct_projects p WHERE ${visibleProjectFilter(scope, 'p')}`;
}

const PROJECT_FROM = sql`ct_projects p
  JOIN ct_organisations o ON o.id = p.organisation_id
  LEFT JOIN ct_users c ON c.id = p.consultant_id`;
const PROJECT_SELECT = sql`p.*, o.name AS organisation_name, c.full_name AS consultant_name`;

async function list(scope, { page, pageSize, organisationId, status, search }) {
  let searchPart = empty;
  if (search) {
    const pattern = db.likeContains(search.toLowerCase());
    searchPart = sql`(LOWER(p.title) LIKE ${pattern} ESCAPE '!' OR LOWER(COALESCE(p.description, '')) LIKE ${pattern} ESCAPE '!')`;
  }
  const filter = db.and(
    visibleProjectFilter(scope),
    organisationId ? sql`p.organisation_id = ${organisationId}` : empty,
    status ? sql`p.status = ${status}` : empty,
    searchPart,
  );
  return db.paginate({ select: PROJECT_SELECT, from: PROJECT_FROM, filter, orderBy: sql`p.updated_at DESC` }, { page, pageSize });
}

function findVisible(scope, id, c) {
  return db.first(sql`SELECT ${PROJECT_SELECT} FROM ${PROJECT_FROM} WHERE ${visibleProjectFilter(scope)} AND p.id = ${id} LIMIT 1`, c);
}

const insert = (trx, row) => db.insert('ct_projects', row, trx);
const update = (trx, id, patch) => db.update('ct_projects', { id }, patch, trx);

function milestones(projectId, c) {
  return db.findMany('ct_milestones', { project_id: projectId }, c, { orderBy: sql`sort_order ASC, due_date ASC` });
}

function members(projectId, c) {
  return db.query(sql`
    SELECT u.id, u.full_name, u.email
    FROM ct_project_members pm
    JOIN ct_users u ON u.id = pm.user_id
    WHERE pm.project_id = ${projectId}`, c);
}

async function deliverableCounts(projectId, c) {
  const rows = await db.query(sql`SELECT status, COUNT(*) AS n FROM ct_deliverables WHERE project_id = ${projectId} GROUP BY status`, c);
  return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
}

module.exports = { visibleProjectFilter, visibleProjectIds, list, findVisible, insert, update, milestones, members, deliverableCounts };
