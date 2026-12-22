'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');
const notificationService = require('../notifications/notification.service');
const repo = require('./message.repository');

const THREAD_COLS = [
  'id', 'organisation_id', 'organisation_name', 'project_id', 'project_title',
  'document_id', 'document_title', 'subject', 'created_by', 'created_by_name',
  'created_at', 'updated_at', 'last_read_at', 'last_message_at',
];

const MESSAGE_COLS = [
  'id', 'thread_id', 'organisation_id', 'sender_id', 'sender_name', 'sender_type', 'body', 'created_at',
];

const isUniqueError = (err) => db.isDuplicateKeyError(err);

function threadToApi(row) {
  return {
    ...toDto(row, THREAD_COLS),
    messageCount: Number(row.message_count ?? 0),
    unreadCount: Number(row.unread_count ?? 0),
  };
}

function messageToApi(row) {
  return toDto(row, MESSAGE_COLS);
}

async function listThreads(scope, principal, query) {
  const { rows, meta } = await repo.listThreads(scope, principal.id, query);
  return { data: rows.map(threadToApi), meta };
}

async function getThread(scope, principal, threadId) {
  const row = await repo.findVisibleThread(scope, principal.id, threadId);
  if (!row) throw AppError.notFound();
  return threadToApi(row);
}

async function createThread(req, organisationId, body) {
  assertOrgInScope(req.scope, organisationId);

  const org = await db.findOne('ct_organisations', { id: organisationId }, null);
  if (!org) throw AppError.notFound();

  // client_manager may only create threads linked to one of their member projects.
  if (req.scope.restrictToProjectMembership && !body.projectId) {
    throw AppError.validation([{ field: 'body.projectId', message: 'A project is required for client managers' }]);
  }

  if (body.projectId) {
    const project = await projectRepo.findVisible(req.scope, body.projectId);
    if (!project || project.organisation_id !== organisationId) throw AppError.notFound();
  }

  let linkedDocVisibility = null;
  if (body.documentId) {
    const doc = await documentRepo.findVisible(req.scope, body.documentId);
    if (!doc || doc.organisation_id !== organisationId) throw AppError.notFound();
    linkedDocVisibility = doc.visibility;
  }

  const threadId = newId();
  const messageId = newId();
  const now = nowSql();
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.insertThread(trx, {
      id: threadId,
      organisation_id: organisationId,
      project_id: body.projectId ?? null,
      document_id: body.documentId ?? null,
      subject: body.subject,
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    });
    await repo.insertMessage(trx, {
      id: messageId,
      thread_id: threadId,
      organisation_id: organisationId,
      sender_id: req.principal.id,
      body: body.body,
      created_at: now,
    });
    await repo.upsertRead(trx, req.principal.id, threadId, now);
    await audit(req, {
      action: 'message.thread_created',
      organisationId,
      entityType: 'message_thread',
      entityId: threadId,
      metadata: {
        messageId,
        projectId: body.projectId ?? null,
        documentId: body.documentId ?? null,
        bodyLength: body.body.length,
      },
    }, trx);

    const recipients = linkedDocVisibility === 'internal'
      ? await notificationService.staffRecipientsForOrg(trx, organisationId)
      : req.principal.userType === 'staff'
        ? await notificationService.clientRecipientsForOrg(trx, organisationId, {
          projectId: body.projectId ?? null,
          allowManagerOrgWide: false,
        })
        : await notificationService.staffRecipientsForOrg(trx, organisationId);
    const res = await notificationService.notify(trx, {
      userIds: recipients,
      organisationId,
      type: 'message.new',
      sourceId: messageId,
      title: 'You have received a new message',
      linkPath: `/messages/${threadId}`,
      excludeUserId: req.principal.id,
    });
    pendingEmails = res.pendingEmails;
  });
  await notificationService.dispatchEmails(pendingEmails);

  const created = await repo.findVisibleThread(req.scope, req.principal.id, threadId);
  const firstMessage = await repo.findMessage(messageId, organisationId);
  return {
    ...threadToApi(created),
    messages: [messageToApi(firstMessage)],
  };
}

async function listMessages(scope, principal, threadId, query) {
  const thread = await repo.findVisibleThread(scope, principal.id, threadId);
  if (!thread) throw AppError.notFound();
  const { rows, meta } = await repo.listMessages(threadId, thread.organisation_id, query);
  return { data: rows.map(messageToApi), meta };
}

async function sendMessage(req, threadId, body) {
  const thread = await repo.findVisibleThread(req.scope, req.principal.id, threadId);
  if (!thread) throw AppError.notFound();

  const messageId = newId();
  const now = nowSql();
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    await repo.insertMessage(trx, {
      id: messageId,
      thread_id: threadId,
      organisation_id: thread.organisation_id,
      sender_id: req.principal.id,
      body: body.body,
      created_at: now,
    });
    await repo.updateThread(trx, threadId, { updated_at: now });
    await repo.upsertRead(trx, req.principal.id, threadId, now);
    await audit(req, {
      action: 'message.sent',
      organisationId: thread.organisation_id,
      entityType: 'message',
      entityId: messageId,
      metadata: { threadId, bodyLength: body.body.length },
    }, trx);

    let linkedDocVisibility = null;
    if (thread.document_id) {
      const doc = await db.findOne('ct_documents', { id: thread.document_id, organisation_id: thread.organisation_id }, trx);
      linkedDocVisibility = doc?.visibility || null;
    }
    const recipients = linkedDocVisibility === 'internal'
      ? await notificationService.staffRecipientsForOrg(trx, thread.organisation_id)
      : req.principal.userType === 'staff'
        ? await notificationService.clientRecipientsForOrg(trx, thread.organisation_id, {
          projectId: thread.project_id ?? null,
          allowManagerOrgWide: false,
        })
        : await notificationService.staffRecipientsForOrg(trx, thread.organisation_id);
    const res = await notificationService.notify(trx, {
      userIds: recipients,
      organisationId: thread.organisation_id,
      type: 'message.new',
      sourceId: messageId,
      title: 'You have received a new message',
      linkPath: `/messages/${threadId}`,
      excludeUserId: req.principal.id,
    });
    pendingEmails = res.pendingEmails;
  });
  await notificationService.dispatchEmails(pendingEmails);

  return messageToApi(await repo.findMessage(messageId, thread.organisation_id));
}

async function markRead(req, threadId) {
  const thread = await repo.findVisibleThread(req.scope, req.principal.id, threadId);
  if (!thread) throw AppError.notFound();

  const now = nowSql();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await db.transaction(async (trx) => {
        await repo.upsertRead(trx, req.principal.id, threadId, now);
      });
      break;
    } catch (err) {
      if (attempt === 0 && isUniqueError(err)) continue;
      throw err;
    }
  }

  return {
    threadId,
    ...toDto({ last_read_at: now }, ['last_read_at']),
  };
}

module.exports = {
  listThreads,
  getThread,
  createThread,
  listMessages,
  sendMessage,
  markRead,
};
