'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');

const { sql, empty } = db;
const REQUESTS = 'ct_support_requests';
const REPLIES = 'ct_support_replies';

/** WHERE fragment for support requests visible to the caller (alias `sr` by default). */
function visibleRequestFilter(scope, alias = 'sr') {
  return orgScope(scope, `${alias}.organisation_id`);
}

const REQUEST_FROM = sql`ct_support_requests sr
  JOIN ct_organisations o ON o.id = sr.organisation_id
  JOIN ct_users cu ON cu.id = sr.created_by
  LEFT JOIN ct_users au ON au.id = sr.assigned_to`;
const REQUEST_SELECT = sql`sr.*, o.name AS organisation_name, cu.full_name AS created_by_name, au.full_name AS assigned_to_name`;

function list(scope, { organisationId, status, category, assignedTo, page, pageSize }) {
  const filter = db.and(
    visibleRequestFilter(scope),
    organisationId ? sql`sr.organisation_id = ${organisationId}` : empty,
    status ? sql`sr.status = ${status}` : empty,
    category ? sql`sr.category = ${category}` : empty,
    assignedTo ? sql`sr.assigned_to = ${assignedTo}` : empty,
  );
  return db.paginate({ select: REQUEST_SELECT, from: REQUEST_FROM, filter, orderBy: sql`sr.updated_at DESC, sr.id DESC` }, { page, pageSize });
}

function findVisible(scope, id, c) {
  return db.first(sql`SELECT ${REQUEST_SELECT} FROM ${REQUEST_FROM} WHERE ${visibleRequestFilter(scope)} AND sr.id = ${id} LIMIT 1`, c);
}

const REPLY_SELECT = sql`
  SELECT r.id, r.request_id, r.organisation_id, r.author_id, u.full_name AS author_name, u.user_type AS author_type, r.body, r.created_at
  FROM ct_support_replies r
  JOIN ct_users u ON u.id = r.author_id`;

function listReplies(requestId, organisationId, c) {
  return db.query(sql`${REPLY_SELECT}
    WHERE r.request_id = ${requestId} AND r.organisation_id = ${organisationId}
    ORDER BY r.created_at ASC, r.id ASC`, c);
}

function findReply(replyId, organisationId, c) {
  return db.first(sql`${REPLY_SELECT} WHERE r.id = ${replyId} AND r.organisation_id = ${organisationId} LIMIT 1`, c);
}

const insertRequest = (trx, row) => db.insert(REQUESTS, row, trx);
const updateRequest = (trx, id, patch) => db.update(REQUESTS, { id }, patch, trx);
const insertReply = (trx, row) => db.insert(REPLIES, row, trx);

module.exports = {
  REQUESTS,
  REPLIES,
  visibleRequestFilter,
  list,
  findVisible,
  listReplies,
  findReply,
  insertRequest,
  updateRequest,
  insertReply,
};
