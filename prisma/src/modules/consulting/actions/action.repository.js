'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const { todaySql } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');

const { sql, empty } = db;
const T = 'ct_actions';
const LINKS = 'ct_action_documents';
const OPEN_STATUSES = ['open', 'in_progress'];

/**
 * WHERE fragment for actions visible to the caller (alias `a` by default):
 *  - organisation scope enforced on every query
 *  - client_manager sees ONLY actions on their member projects (excludes org-wide actions where project_id IS NULL)
 */
function visibleActionFilter(scope, alias = 'a') {
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    scope.restrictToProjectMembership
      ? sql`${db.id(`${alias}.project_id`)} IN (${projectRepo.visibleProjectIds(scope)})`
      : empty,
  );
}

const ACTION_FROM = sql`ct_actions a
  JOIN ct_organisations o ON o.id = a.organisation_id
  LEFT JOIN ct_projects ap ON ap.id = a.project_id
  LEFT JOIN ct_users r ON r.id = a.responsible_user_id
  LEFT JOIN ct_users c ON c.id = a.created_by`;
const ACTION_SELECT = sql`
  a.id, a.organisation_id, o.name AS organisation_name, a.project_id, ap.title AS project_title, a.meeting_id,
  a.title, a.description, a.responsible_user_id, r.full_name AS responsible_user_name, a.due_date, a.status,
  a.completion_notes, a.created_by, c.full_name AS created_by_name, a.completed_at, a.created_at, a.updated_at`;

async function list(scope, { page, pageSize, organisationId, projectId, status, overdue, search }) {
  const today = todaySql();
  const filter = db.and(
    visibleActionFilter(scope),
    organisationId ? sql`a.organisation_id = ${organisationId}` : empty,
    projectId ? sql`a.project_id = ${projectId}` : empty,
    status ? sql`a.status = ${status}` : empty,
    overdue === true ? sql`a.due_date < ${today} AND a.status IN (${db.join(OPEN_STATUSES)})` : empty,
    overdue === false ? sql`(a.due_date IS NULL OR a.due_date >= ${today} OR a.status NOT IN (${db.join(OPEN_STATUSES)}))` : empty,
    search ? sql`LOWER(a.title) LIKE ${db.likeContains(search.toLowerCase())} ESCAPE '!'` : empty,
  );
  return db.paginate({ select: ACTION_SELECT, from: ACTION_FROM, filter, orderBy: sql`a.due_date ASC, a.created_at DESC` }, { page, pageSize });
}

function findVisible(scope, id, c) {
  return db.first(sql`SELECT ${ACTION_SELECT} FROM ${ACTION_FROM} WHERE ${visibleActionFilter(scope)} AND a.id = ${id} LIMIT 1`, c);
}

function linkedDocuments(scope, actionId, c) {
  return db.query(sql`
    SELECT d.id, d.title, d.visibility, d.current_version_id, d.current_version_number
    FROM ct_documents d
    JOIN ct_action_documents ad ON ad.document_id = d.id
    WHERE ${documentRepo.visibleDocumentFilter(scope, 'd')} AND ad.action_id = ${actionId}
    ORDER BY d.title ASC`, c);
}

const insert = (trx, row) => db.insert(T, row, trx);
const update = (trx, id, patch) => db.update(T, { id }, patch, trx);

async function replaceDocuments(trx, actionId, uniqueDocIds) {
  await db.execute(sql`DELETE FROM ct_action_documents WHERE action_id = ${actionId}`, trx);
  if (!uniqueDocIds.length) return;
  await db.insert(LINKS, uniqueDocIds.map((documentId) => ({ action_id: actionId, document_id: documentId })), trx);
}

module.exports = {
  OPEN_STATUSES,
  visibleActionFilter,
  list,
  findVisible,
  linkedDocuments,
  insert,
  update,
  replaceDocuments,
};
