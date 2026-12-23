'use strict';

/**
 * In-app notifications service (Developer 1).
 *
 * Central entry point: notify(trx, { userIds, organisationId, type, sourceId, title, linkPath })
 * - Never includes confidential document content, filenames, org names or message bodies in
 *   titles or optional emails — only a generic title and an app link.
 * - Optional email delivery per notification type via NOTIFICATION_EMAIL_TYPES (comma-separated
 *   or "*"). When notify() runs inside a transaction, it returns `pendingEmails` so the
 *   caller calls dispatchEmails(pendingEmails) AFTER commit (no emails on rollback).
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const mail = require('../../../core/mail');
const { newId, nowSql, toDto } = require('../../../core/utils');
const C = require('../../../core/constants/consulting');
const repo = require('./notification.repository');

const { sql } = db;

const DTO_COLUMNS = ['id', 'organisation_id', 'type', 'source_id', 'title', 'link_path', 'read_at', 'created_at'];
const VALID_TYPES = new Set(C.NOTIFICATION_TYPES);

const toApi = (row) => toDto(row, DTO_COLUMNS);

function isEmailEnabledForType(type) {
  const raw = process.env.NOTIFICATION_EMAIL_TYPES || '';
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) return false;
  return list.includes('*') || list.includes(type);
}

/**
 * D1-MP10: users who explicitly turned email OFF for `type` in their own preferences
 * (PATCH /me/preferences stores only the keys a user changed). No stored choice means the
 * operator switch NOTIFICATION_EMAIL_TYPES decides, exactly as before. In-app notifications are
 * never affected: preferences cover email only.
 */
async function emailOptedOutUserIds(c, userIds, type) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return new Set();
  const rows = await db.findMany('ct_user_preferences', { user_id: ids }, c, { columns: ['user_id', 'notification_email_json'] });
  const out = new Set();
  for (const row of rows) {
    let parsed = null;
    try {
      parsed = JSON.parse(row.notification_email_json);
    } catch {
      parsed = null;
    }
    if (parsed && typeof parsed === 'object' && parsed[type] === false) out.add(row.user_id);
  }
  return out;
}

async function dispatchEmails(pendingEmails = []) {
  if (!pendingEmails.length) return;
  for (const item of pendingEmails) {
    try {
      await mail.sendNotificationEmail(item);
    } catch (err) {
      // Best-effort delivery: never leak email addresses or break committed writes.
      console.error('[notifications] email_send_failed', { code: err?.code || 'MAIL_ERROR' });
    }
  }
}

/**
 * Create in-app notifications for active recipient users.
 *
 * @param {object|null} trx  A transaction from db.transaction(), or null outside one.
 * @param {object} payload
 * @param {string[]} payload.userIds
 * @param {string} payload.organisationId
 * @param {string} payload.type
 * @param {string} payload.sourceId
 * @param {string} payload.title           Generic non-confidential title.
 * @param {string} payload.linkPath        Portal-relative route path, e.g. "/actions/<uuid>".
 * @param {string|null} [payload.dedupeDate]     Optional UTC "YYYY-MM-DD" for daily idempotent jobs.
 * @param {string|null} [payload.excludeUserId]  Actor to omit (so users aren't notified of their own action).
 * @param {boolean} [payload.deferEmail]         Force returning pendingEmails even outside a transaction.
 * @param {boolean} [payload.respectEmailPreferences] D1-MP10: skip the email (never the in-app row) for
 *        recipients who explicitly opted out of this type; they are returned in `emailOptedOutUserIds`.
 */
async function notify(trx, {
  userIds,
  organisationId,
  type,
  sourceId,
  title,
  linkPath,
  dedupeDate = null,
  excludeUserId = null,
  deferEmail = false,
  respectEmailPreferences = false,
}) {
  if (!VALID_TYPES.has(type)) {
    throw new Error(`Unknown notification type: ${type}`);
  }
  const uniqueIds = [...new Set((userIds || []).filter((id) => id && id !== excludeUserId))];
  if (!uniqueIds.length) return { created: 0, skippedDuplicates: 0, pendingEmails: [], emailOptedOutUserIds: [] };

  const activeUsers = await db.findMany('ct_users', { id: uniqueIds, status: 'active' }, trx, { columns: ['id', 'email'] });
  if (!activeUsers.length) return { created: 0, skippedDuplicates: 0, pendingEmails: [], emailOptedOutUserIds: [] };

  const existingIds = await repo.existingDedupeUserIds(trx, {
    organisationId,
    type,
    sourceId,
    dedupeDate,
    userIds: activeUsers.map((u) => u.id),
  });

  const toInsert = activeUsers.filter((u) => !existingIds.has(u.id));
  const skippedDuplicates = activeUsers.length - toInsert.length;
  if (!toInsert.length) return { created: 0, skippedDuplicates, pendingEmails: [], emailOptedOutUserIds: [] };

  const now = nowSql();
  const safeTitle = String(title).slice(0, 200);
  const safeLink = String(linkPath).startsWith('/') ? String(linkPath).slice(0, 500) : `/${String(linkPath).slice(0, 499)}`;
  const emailEnabled = isEmailEnabledForType(type);
  const pendingEmails = [];
  const optedOut = emailEnabled && respectEmailPreferences
    ? await emailOptedOutUserIds(trx, toInsert.map((u) => u.id), type)
    : new Set();

  for (const user of toInsert) {
    await repo.insertRow(trx, {
      id: newId(),
      user_id: user.id,
      organisation_id: organisationId,
      type,
      source_id: sourceId,
      title: safeTitle,
      link_path: safeLink,
      dedupe_date: dedupeDate,
      read_at: null,
      created_at: now,
    }, { ignoreConflicts: Boolean(dedupeDate) });

    if (emailEnabled && user.email && !optedOut.has(user.id)) {
      pendingEmails.push({ to: user.email, title: safeTitle, linkPath: safeLink });
    }
  }

  const emailOptedOut = [...optedOut];
  const isTrx = Boolean(trx);
  if (!isTrx && !deferEmail && pendingEmails.length) {
    await dispatchEmails(pendingEmails);
    return { created: toInsert.length, skippedDuplicates, pendingEmails: [], emailOptedOutUserIds: emailOptedOut };
  }

  return { created: toInsert.length, skippedDuplicates, pendingEmails, emailOptedOutUserIds: emailOptedOut };
}

// ---- Tenant-scoped recipient resolvers ----------------------------------------------------------

async function staffRecipientsForOrg(c, organisationId) {
  const admins = await db.findMany('ct_users', { user_type: 'staff', status: 'active', staff_role: ['super_admin', 'admin'] }, c, { columns: ['id'] });
  const assigned = await db.query(sql`
    SELECT u.id FROM ct_staff_assignments sa
    JOIN ct_users u ON u.id = sa.user_id
    WHERE sa.organisation_id = ${organisationId} AND u.user_type = 'staff' AND u.staff_role = 'consultant' AND u.status = 'active'`, c);
  return [...new Set([...admins, ...assigned].map((r) => r.id))];
}

/**
 * Eligible client users in `organisationId`:
 *  - client_admin and client_director: organisation-wide
 *  - client_manager: ONLY if `projectId` is null & allowManagerOrgWide is true, OR user is in ct_project_members
 *  - client_training_coordinator: ONLY when includeTrainingCoord is true
 */
async function clientRecipientsForOrg(c, organisationId, {
  projectId = null,
  allowManagerOrgWide = false,
  includeTrainingCoord = false,
} = {}) {
  const roles = ['client_admin', 'client_director', 'client_manager'];
  if (includeTrainingCoord) roles.push('client_training_coordinator');

  const members = await db.query(sql`
    SELECT u.id, m.role FROM ct_memberships m
    JOIN ct_users u ON u.id = m.user_id
    WHERE m.organisation_id = ${organisationId} AND u.user_type = 'client' AND u.status = 'active'
      AND m.role IN (${db.join(roles)})`, c);

  let projectMemberSet = null;
  if (projectId) {
    const pmRows = await db.findMany('ct_project_members', { organisation_id: organisationId, project_id: projectId }, c, { columns: ['user_id'] });
    projectMemberSet = new Set(pmRows.map((r) => r.user_id));
  }

  return members
    .filter((m) => {
      if (m.role !== 'client_manager') return true;
      if (projectId) return projectMemberSet.has(m.id);
      return allowManagerOrgWide;
    })
    .map((m) => m.id);
}

async function trainingSessionRecipients(c, session) {
  const booked = await db.query(sql`
    SELECT u.id FROM ct_training_bookings b
    JOIN ct_users u ON u.id = b.user_id
    WHERE b.session_id = ${session.id} AND b.organisation_id = ${session.organisation_id} AND b.status = 'booked'
      AND u.status = 'active'`, c);
  const coords = await db.query(sql`
    SELECT u.id FROM ct_memberships m
    JOIN ct_users u ON u.id = m.user_id
    WHERE m.organisation_id = ${session.organisation_id} AND m.role = 'client_training_coordinator' AND u.status = 'active'`, c);
  const ids = [...booked, ...coords].map((r) => r.id);
  if (session.trainer_id) ids.push(session.trainer_id);
  return [...new Set(ids)];
}

// ---- API handlers -------------------------------------------------------------------------------

async function listForUser(principal, query) {
  const { rows, meta } = await repo.listForUser(principal.id, query);
  return { data: rows.map(toApi), meta };
}

async function unreadCount(principal) {
  return { count: await repo.unreadCount(principal.id) };
}

async function markRead(principal, notificationId) {
  const existing = await repo.findForUser(principal.id, notificationId);
  if (!existing) throw AppError.notFound();
  if (!existing.read_at) {
    await repo.markOneRead(principal.id, notificationId, nowSql());
  }
  return toApi(await repo.findForUser(principal.id, notificationId));
}

async function markAllRead(principal) {
  const updated = await repo.markAllRead(principal.id, nowSql());
  return { markedRead: Number(updated || 0) };
}

module.exports = {
  notify,
  dispatchEmails,
  isEmailEnabledForType,
  emailOptedOutUserIds,
  staffRecipientsForOrg,
  clientRecipientsForOrg,
  trainingSessionRecipients,
  listForUser,
  unreadCount,
  markRead,
  markAllRead,
};
