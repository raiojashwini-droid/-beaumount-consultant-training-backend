'use strict';

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { assertOrgInScope } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto, compact } = require('../../../core/utils');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');
const notificationService = require('../notifications/notification.service');
const repo = require('./action.repository');

const COLUMNS = [
  'id',
  'organisation_id',
  'organisation_name',
  'project_id',
  'project_title',
  'meeting_id',
  'title',
  'description',
  'responsible_user_id',
  'responsible_user_name',
  'due_date',
  'status',
  'completion_notes',
  'created_by',
  'created_by_name',
  'completed_at',
  'created_at',
  'updated_at',
];

const DOC_COLUMNS = ['id', 'title', 'visibility', 'current_version_id', 'current_version_number'];

const toApi = (row) => toDto(row, COLUMNS);
const toDocApi = (row) => toDto(row, DOC_COLUMNS);

async function lockAction(trx, id, organisationId) {
  const row = await db.findOne('ct_actions', { id, organisation_id: organisationId }, trx, { forUpdate: true });
  if (!row) throw AppError.notFound();
  return row;
}

/**
 * Responsible user must be active and either:
 *  - Beaumont staff (admin/super_admin, or assigned to this organisation), OR
 *  - a client user belonging to this organisation.
 */
async function assertResponsibleUser(c, organisationId, userId) {
  if (!userId) return;
  const user = await db.findOne('ct_users', { id: userId, status: 'active' }, c);
  if (!user) {
    throw AppError.validation([{ field: 'body.responsibleUserId', message: 'Must be an active user in this organisation' }]);
  }
  if (user.user_type === 'staff') {
    const ok = ['admin', 'super_admin'].includes(user.staff_role)
      || Boolean(await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: userId }, c));
    if (!ok) {
      throw AppError.validation([{ field: 'body.responsibleUserId', message: 'Staff member is not assigned to this organisation' }]);
    }
    return;
  }
  const membership = await db.findOne('ct_memberships', { organisation_id: organisationId, user_id: userId }, c);
  if (!membership) {
    throw AppError.validation([{ field: 'body.responsibleUserId', message: 'Client user does not belong to this organisation' }]);
  }
}

async function validateDocumentsInOrg(c, organisationId, documentIds) {
  const uniqueIds = [...new Set(documentIds)];
  for (const docId of uniqueIds) {
    if (!(await documentRepo.existsInOrg(c, organisationId, docId))) {
      throw AppError.notFound();
    }
  }
  return uniqueIds;
}

async function list(scope, query) {
  const { rows, meta } = await repo.list(scope, query);
  return { data: rows.map(toApi), meta };
}

async function get(scope, id) {
  const row = await repo.findVisible(scope, id);
  if (!row) throw AppError.notFound();
  const docs = await repo.linkedDocuments(scope, id);
  return { ...toApi(row), documents: docs.map(toDocApi) };
}

async function create(req, organisationId, body, { meetingId = null } = {}) {
  assertOrgInScope(req.scope, organisationId);
  const org = await db.findOne('ct_organisations', { id: organisationId });
  if (!org) throw AppError.notFound();

  if (body.projectId) {
    const project = await projectRepo.findVisible(req.scope, body.projectId);
    if (!project || project.organisation_id !== organisationId) throw AppError.notFound();
  }
  await assertResponsibleUser(null, organisationId, body.responsibleUserId);

  const id = newId();
  const now = nowSql();
  const status = body.status || 'open';
  let pendingEmails = [];

  await db.transaction(async (trx) => {
    const docIds = body.documentIds !== undefined ? await validateDocumentsInOrg(trx, organisationId, body.documentIds) : [];
    await repo.insert(trx, {
      id,
      organisation_id: organisationId, // always from :orgId path, never body
      project_id: body.projectId ?? null,
      meeting_id: meetingId,
      title: body.title,
      description: body.description ?? null,
      responsible_user_id: body.responsibleUserId ?? null,
      due_date: body.dueDate ?? null,
      status,
      completion_notes: body.completionNotes ?? null,
      created_by: req.principal.id,
      completed_at: status === 'completed' ? now : null,
      created_at: now,
      updated_at: now,
    });
    if (docIds.length) await repo.replaceDocuments(trx, id, docIds);
    await audit(req, {
      action: 'action.created',
      organisationId,
      entityType: 'action',
      entityId: id,
      metadata: { projectId: body.projectId ?? null, meetingId, responsibleUserId: body.responsibleUserId ?? null, status },
    }, trx);
    if (body.responsibleUserId) {
      const res = await notificationService.notify(trx, {
        userIds: [body.responsibleUserId],
        organisationId,
        type: 'action.assigned',
        sourceId: id,
        title: 'An action has been assigned to you',
        linkPath: `/actions/${id}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);

  return get(req.scope, id);
}

async function update(req, id, body) {
  const visible = await repo.findVisible(req.scope, id);
  if (!visible) throw AppError.notFound();

  if (body.projectId) {
    const project = await projectRepo.findVisible(req.scope, body.projectId);
    if (!project || project.organisation_id !== visible.organisation_id) throw AppError.notFound();
  }
  if (body.responsibleUserId !== undefined) {
    await assertResponsibleUser(null, visible.organisation_id, body.responsibleUserId);
  }

  let pendingEmails = [];
  await db.transaction(async (trx) => {
    const existing = await lockAction(trx, id, visible.organisation_id);
    const now = nowSql();
    const patch = compact({
      project_id: body.projectId,
      title: body.title,
      description: body.description,
      responsible_user_id: body.responsibleUserId,
      due_date: body.dueDate,
      status: body.status,
      completion_notes: body.completionNotes,
      updated_at: now,
    });
    if (body.status === 'completed' && existing.status !== 'completed') {
      patch.completed_at = now;
    } else if (body.status && body.status !== 'completed' && existing.completed_at) {
      patch.completed_at = null;
    }

    await repo.update(trx, id, patch);
    if (body.documentIds !== undefined) {
      const docIds = await validateDocumentsInOrg(trx, visible.organisation_id, body.documentIds);
      await repo.replaceDocuments(trx, id, docIds);
    }

    const auditAction = body.status && body.status !== existing.status
      ? (body.status === 'cancelled' ? 'action.cancelled' : 'action.status_changed')
      : body.responsibleUserId !== undefined && body.responsibleUserId !== existing.responsible_user_id
        ? 'action.assigned'
        : 'action.updated';

    await audit(req, {
      action: auditAction,
      organisationId: visible.organisation_id,
      entityType: 'action',
      entityId: id,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at'), from: existing.status, to: body.status },
    }, trx);

    if (body.responsibleUserId && body.responsibleUserId !== existing.responsible_user_id) {
      const res = await notificationService.notify(trx, {
        userIds: [body.responsibleUserId],
        organisationId: visible.organisation_id,
        type: 'action.assigned',
        sourceId: id,
        title: 'An action has been assigned to you',
        linkPath: `/actions/${id}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);

  return get(req.scope, id);
}

async function cancel(req, id) {
  const visible = await repo.findVisible(req.scope, id);
  if (!visible) throw AppError.notFound();

  await db.transaction(async (trx) => {
    const existing = await lockAction(trx, id, visible.organisation_id);
    if (existing.status === 'completed') {
      throw AppError.conflict('Cannot cancel a completed action');
    }
    if (existing.status === 'cancelled') return;

    await repo.update(trx, id, { status: 'cancelled', completed_at: null, updated_at: nowSql() });
    await audit(req, {
      action: 'action.cancelled',
      organisationId: visible.organisation_id,
      entityType: 'action',
      entityId: id,
      metadata: { from: existing.status, to: 'cancelled' },
    }, trx);
  });

  return get(req.scope, id);
}

async function clientUpdate(req, id, body) {
  const visible = await repo.findVisible(req.scope, id);
  if (!visible) throw AppError.notFound();

  await db.transaction(async (trx) => {
    const existing = await lockAction(trx, id, visible.organisation_id);
    if (existing.status === 'cancelled') {
      throw AppError.conflict('Cancelled actions cannot be updated');
    }
    const now = nowSql();
    const patch = compact({
      status: body.status,
      completion_notes: body.completionNotes,
      updated_at: now,
    });
    if (body.status === 'completed' && existing.status !== 'completed') {
      patch.completed_at = now;
    } else if (body.status && body.status !== 'completed' && existing.completed_at) {
      patch.completed_at = null;
    }

    await repo.update(trx, id, patch);
    await audit(req, {
      action: body.status && body.status !== existing.status ? 'action.client_status_changed' : 'action.client_updated',
      organisationId: visible.organisation_id,
      entityType: 'action',
      entityId: id,
      metadata: { fields: Object.keys(patch).filter((k) => k !== 'updated_at'), from: existing.status, to: body.status },
    }, trx);
  });

  return get(req.scope, id);
}

module.exports = { list, get, create, update, cancel, clientUpdate };
