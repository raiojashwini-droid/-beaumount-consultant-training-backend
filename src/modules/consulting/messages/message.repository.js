'use strict';

const db = require('../../../database/db');
const { orgScope } = require('../../../core/middleware/authorize');
const projectRepo = require('../projects/project.repository');

const { sql, empty } = db;
const THREADS = 'ct_message_threads';
const MESSAGES = 'ct_messages';
const READS = 'ct_message_reads';

/**
 * WHERE fragment for threads visible to the caller (alias `t` by default):
 *  - organisation scope enforced on every query (consultants: assigned orgs only; clients: own org)
 *  - client_manager: restricted strictly to threads linked to projects they are a member of
 *  - clients: never see threads linked to internal or archived documents
 */
function visibleThreadFilter(scope, alias = 't') {
  const col = (name) => db.id(`${alias}.${name}`);
  return db.and(
    orgScope(scope, `${alias}.organisation_id`),
    scope.restrictToProjectMembership
      ? sql`${col('project_id')} IN (${projectRepo.visibleProjectIds(scope)})`
      : empty,
    scope.clientUserId
      ? sql`(${col('document_id')} IS NULL OR EXISTS (
          SELECT 1 FROM ct_documents sd
          WHERE sd.id = ${col('document_id')} AND sd.organisation_id = ${col('organisation_id')}
            AND sd.visibility = 'shared' AND sd.archived_at IS NULL))`
      : empty,
  );
}

function threadFrom(principalId) {
  return sql`ct_message_threads t
    JOIN ct_organisations o ON o.id = t.organisation_id
    LEFT JOIN ct_projects p ON p.id = t.project_id
    LEFT JOIN ct_documents d ON d.id = t.document_id
    LEFT JOIN ct_users cu ON cu.id = t.created_by
    LEFT JOIN ct_message_reads mr ON mr.thread_id = t.id AND mr.user_id = ${principalId}`;
}

function threadSelect(principalId) {
  return sql`
    t.id, t.organisation_id, o.name AS organisation_name, t.project_id, p.title AS project_title,
    t.document_id, d.title AS document_title, t.subject, t.created_by, cu.full_name AS created_by_name,
    t.created_at, t.updated_at, mr.last_read_at,
    (SELECT COUNT(*) FROM ct_messages mc WHERE mc.thread_id = t.id) AS message_count,
    (SELECT MAX(ml.created_at) FROM ct_messages ml WHERE ml.thread_id = t.id) AS last_message_at,
    (SELECT COUNT(*) FROM ct_messages mu WHERE mu.thread_id = t.id AND mu.sender_id <> ${principalId}
       AND (mr.last_read_at IS NULL OR mu.created_at > mr.last_read_at)) AS unread_count`;
}

async function listThreads(scope, principalId, { organisationId, projectId, documentId, page, pageSize }) {
  const filter = db.and(
    visibleThreadFilter(scope),
    organisationId ? sql`t.organisation_id = ${organisationId}` : empty,
    projectId ? sql`t.project_id = ${projectId}` : empty,
    documentId ? sql`t.document_id = ${documentId}` : empty,
  );
  return db.paginate({
    select: threadSelect(principalId),
    from: threadFrom(principalId),
    filter,
    orderBy: sql`t.updated_at DESC, t.id DESC`,
  }, { page, pageSize });
}

function findVisibleThread(scope, principalId, threadId, c) {
  return db.first(sql`SELECT ${threadSelect(principalId)} FROM ${threadFrom(principalId)}
    WHERE ${visibleThreadFilter(scope)} AND t.id = ${threadId} LIMIT 1`, c);
}

const MESSAGE_SELECT = sql`m.id, m.thread_id, m.organisation_id, m.sender_id, u.full_name AS sender_name,
  u.user_type AS sender_type, m.body, m.created_at`;
const MESSAGE_FROM = sql`ct_messages m JOIN ct_users u ON u.id = m.sender_id`;

function listMessages(threadId, organisationId, { page, pageSize }, c) {
  return db.paginate({
    select: MESSAGE_SELECT,
    from: MESSAGE_FROM,
    filter: sql`m.thread_id = ${threadId} AND m.organisation_id = ${organisationId}`,
    orderBy: sql`m.created_at ASC, m.id ASC`,
  }, { page, pageSize }, c);
}

function findMessage(messageId, organisationId, c) {
  return db.first(sql`SELECT ${MESSAGE_SELECT} FROM ${MESSAGE_FROM}
    WHERE m.id = ${messageId} AND m.organisation_id = ${organisationId} LIMIT 1`, c);
}

const insertThread = (trx, row) => db.insert(THREADS, row, trx);
const updateThread = (trx, id, patch) => db.update(THREADS, { id }, patch, trx);
const insertMessage = (trx, row) => db.insert(MESSAGES, row, trx);

async function upsertRead(trx, userId, threadId, lastReadAt) {
  const existing = await db.findOne(READS, { user_id: userId, thread_id: threadId }, trx);
  if (existing) {
    await db.update(READS, { user_id: userId, thread_id: threadId }, { last_read_at: lastReadAt }, trx);
  } else {
    await db.insert(READS, { user_id: userId, thread_id: threadId, last_read_at: lastReadAt }, trx);
  }
}

module.exports = {
  THREADS,
  MESSAGES,
  READS,
  visibleThreadFilter,
  listThreads,
  findVisibleThread,
  listMessages,
  findMessage,
  insertThread,
  updateThread,
  insertMessage,
  upsertRead,
};
