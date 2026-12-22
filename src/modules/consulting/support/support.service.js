'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const notificationService = require('../notifications/notification.service');
const helpArticles = require('./help-articles.json');
const repo = require('./support.repository');

const REQUEST_COLS = [
  'id', 'organisation_id', 'organisation_name', 'created_by', 'created_by_name',
  'subject', 'body', 'category', 'status', 'assigned_to', 'assigned_to_name',
  'created_at', 'updated_at',
];

const REPLY_COLS = [
  'id', 'request_id', 'organisation_id', 'author_id', 'author_name', 'author_type', 'body', 'created_at',
];

const requestToApi = (row) => toDto(row, REQUEST_COLS);
const replyToApi = (row) => toDto(row, REPLY_COLS);

async function assertAssigneeValid(c, organisationId, staffUserId) {
  if (!staffUserId) return;
  const user = await db.findOne('ct_users', { id: staffUserId, user_type: 'staff', status: 'active' }, c);
  const ok = user && (['super_admin', 'admin'].includes(user.staff_role)
    || Boolean(await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: staffUserId }, c)));
  if (!ok) {
    throw AppError.validation([{ field: 'body.assignedTo', message: 'Must be an active staff member assigned to this organisation (or admin)' }]);
  }
}

function getHelpArticles() {
  return helpArticles;
}

async function list(scope, query) {
  const { rows, meta } = await repo.list(scope, query);
  return { data: rows.map(requestToApi), meta };
}

async function get(scope, requestId) {
  const row = await repo.findVisible(scope, requestId);
  if (!row) throw AppError.notFound();
  const replies = await repo.listReplies(requestId, row.organisation_id);
  return { ...requestToApi(row), replies: replies.map(replyToApi) };
}

async function createForClient(req, body) {
  const organisationId = req.principal.organisationId;
  const id = newId();
  const now = nowSql();
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.insertRequest(trx, {
      id,
      organisation_id: organisationId,
      created_by: req.principal.id,
      subject: body.subject,
      body: body.body,
      category: body.category || 'general',
      status: 'open',
      assigned_to: null,
      created_at: now,
      updated_at: now,
    });
    await audit(req, {
      action: 'support.request_created',
      organisationId,
      entityType: 'support_request',
      entityId: id,
      metadata: { category: body.category || 'general' },
    }, trx);
    const staffIds = await notificationService.staffRecipientsForOrg(trx, organisationId);
    const res = await notificationService.notify(trx, {
      userIds: staffIds,
      organisationId,
      type: 'support.request_created',
      sourceId: id,
      title: 'A new support request has been submitted',
      linkPath: `/support/${id}`,
      excludeUserId: req.principal.id,
    });
    pendingEmails = res.pendingEmails;
  });
  await notificationService.dispatchEmails(pendingEmails);

  return get(req.scope, id);
}

async function updateAdmin(req, requestId, body) {
  const existing = await repo.findVisible(req.scope, requestId);
  if (!existing) throw AppError.notFound();

  if (body.assignedTo !== undefined) {
    await assertAssigneeValid(null, existing.organisation_id, body.assignedTo);
  }

  const patch = compact({
    status: body.status,
    assigned_to: body.assignedTo,
    updated_at: nowSql(),
  });
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.updateRequest(trx, requestId, patch);
    await audit(req, {
      action: 'support.request_updated',
      organisationId: existing.organisation_id,
      entityType: 'support_request',
      entityId: requestId,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at'), fromStatus: existing.status, toStatus: body.status },
    }, trx);

    const recipients = [];
    if (body.status && body.status !== existing.status) recipients.push(existing.created_by);
    if (body.assignedTo && body.assignedTo !== existing.assigned_to) recipients.push(body.assignedTo);
    if (recipients.length) {
      const res = await notificationService.notify(trx, {
        userIds: recipients,
        organisationId: existing.organisation_id,
        type: 'support.status_changed',
        sourceId: requestId,
        title: 'A support request status has been updated',
        linkPath: `/support/${requestId}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);

  return get(req.scope, requestId);
}

async function addReply(req, requestId, body) {
  const existing = await repo.findVisible(req.scope, requestId);
  if (!existing) throw AppError.notFound();

  const replyId = newId();
  const now = nowSql();
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.insertReply(trx, {
      id: replyId,
      request_id: requestId,
      organisation_id: existing.organisation_id,
      author_id: req.principal.id,
      body: body.body,
      created_at: now,
    });
    await repo.updateRequest(trx, requestId, { updated_at: now });
    await audit(req, {
      action: 'support.reply_added',
      organisationId: existing.organisation_id,
      entityType: 'support_reply',
      entityId: replyId,
      metadata: { requestId },
    }, trx);

    const recipientIds = req.principal.userType === 'staff'
      ? [existing.created_by]
      : (existing.assigned_to ? [existing.assigned_to] : await notificationService.staffRecipientsForOrg(trx, existing.organisation_id));
    const res = await notificationService.notify(trx, {
      userIds: recipientIds,
      organisationId: existing.organisation_id,
      type: 'support.reply_added',
      sourceId: replyId,
      title: 'A new reply was added to a support request',
      linkPath: `/support/${requestId}`,
      excludeUserId: req.principal.id,
    });
    pendingEmails = res.pendingEmails;
  });
  await notificationService.dispatchEmails(pendingEmails);

  return replyToApi(await repo.findReply(replyId, existing.organisation_id));
}

module.exports = {
  getHelpArticles,
  list,
  get,
  createForClient,
  updateAdmin,
  addReply,
};
