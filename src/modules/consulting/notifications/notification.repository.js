'use strict';

const db = require('../../../database/db');

const { sql, empty } = db;
const T = 'ct_notifications';

const COLUMNS = sql`id, user_id, organisation_id, type, source_id, title, link_path, read_at, created_at`;

/** Insert one notification. With `ignoreConflicts`, a row that hits the daily dedupe key is skipped. */
async function insertRow(c, row, { ignoreConflicts = false } = {}) {
  return db.insert(T, row, c, { ignoreDuplicates: ignoreConflicts });
}

async function existingDedupeUserIds(c, { organisationId, type, sourceId, dedupeDate, userIds }) {
  if (!dedupeDate || !userIds.length) return new Set();
  const rows = await db.findMany(T, {
    organisation_id: organisationId, type, source_id: sourceId, dedupe_date: dedupeDate, user_id: userIds,
  }, c, { columns: ['user_id'] });
  return new Set(rows.map((r) => r.user_id));
}

async function listForUser(userId, { unreadOnly, page, pageSize }) {
  const filter = db.and(sql`user_id = ${userId}`, unreadOnly === true ? sql`read_at IS NULL` : empty);
  return db.paginate({ select: COLUMNS, from: sql`ct_notifications`, filter, orderBy: sql`created_at DESC, id DESC` }, { page, pageSize });
}

async function unreadCount(userId) {
  return db.count(T, { user_id: userId, read_at: null });
}

function findForUser(userId, id, c) {
  return db.first(sql`SELECT ${COLUMNS} FROM ct_notifications WHERE id = ${id} AND user_id = ${userId} LIMIT 1`, c);
}

function markOneRead(userId, id, readAt, c) {
  return db.update(T, { id, user_id: userId, read_at: null }, { read_at: readAt }, c);
}

function markAllRead(userId, readAt, c) {
  return db.update(T, { user_id: userId, read_at: null }, { read_at: readAt }, c);
}

module.exports = {
  T,
  insertRow,
  existingDedupeUserIds,
  listForUser,
  unreadCount,
  findForUser,
  markOneRead,
  markAllRead,
};
