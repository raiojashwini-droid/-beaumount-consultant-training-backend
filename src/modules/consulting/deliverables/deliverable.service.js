'use strict';

const db = require('../../../database/db');
const staffService = require('../staff/staff.service');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { hasPermission } = require('../../../core/middleware/authorize');
const { newId, nowSql, todaySql, toDto, compact } = require('../../../core/utils');
const C = require('../../../core/constants/consulting');
const projectRepo = require('../projects/project.repository');
const documentRepo = require('../documents/document.repository');
const notificationService = require('../notifications/notification.service');

const { sql, empty } = db;

const COLUMNS = [
  'id', 'organisation_id', 'project_id', 'project_title', 'title', 'description', 'consultant_id', 'consultant_name',
  'status', 'due_date', 'completed_date', 'created_at', 'updated_at',
];
const FEEDBACK_COLUMNS = ['id', 'deliverable_id', 'user_id', 'user_name', 'decision', 'comment', 'document_version_id', 'created_at'];
const LINKED_DOC_COLUMNS = [
  'id', 'title', 'category', 'visibility', 'current_version_id', 'current_version_number',
  'original_filename', 'extension', 'mime_type', 'size_bytes', 'updated_at',
];
const DONE = ['approved', 'completed'];

const toApi = (row) => toDto(row, COLUMNS);

/**
 * Deliverables are visible only through a visible project, so organisation scope and
 * client_manager project membership both apply automatically. WHERE fragment for alias `d` by default.
 */
function visibleDeliverableFilter(scope, alias = 'd') {
  return sql`${db.id(`${alias}.project_id`)} IN (${projectRepo.visibleProjectIds(scope)})`;
}

const DELIVERABLE_FROM = sql`ct_deliverables d
  JOIN ct_projects dp ON dp.id = d.project_id
  LEFT JOIN ct_users c ON c.id = d.consultant_id`;
const DELIVERABLE_SELECT = sql`d.*, dp.title AS project_title, c.full_name AS consultant_name`;

async function list(scope, { page, pageSize, projectId, organisationId, status, overdue, awaitingReview }) {
  const today = todaySql();
  const filter = db.and(
    visibleDeliverableFilter(scope),
    projectId ? sql`d.project_id = ${projectId}` : empty,
    organisationId ? sql`d.organisation_id = ${organisationId}` : empty,
    status ? sql`d.status = ${status}` : empty,
    overdue === true ? sql`d.due_date < ${today} AND d.status NOT IN (${db.join(DONE)})` : empty,
    overdue === false ? sql`(d.due_date IS NULL OR d.due_date >= ${today} OR d.status IN (${db.join(DONE)}))` : empty,
    awaitingReview === true ? sql`d.status IN (${db.join(C.DELIVERABLE_CLIENT_REVIEWABLE)})` : empty,
    awaitingReview === false ? sql`d.status NOT IN (${db.join(C.DELIVERABLE_CLIENT_REVIEWABLE)})` : empty,
  );
  const { rows, meta } = await db.paginate(
    { select: DELIVERABLE_SELECT, from: DELIVERABLE_FROM, filter, orderBy: sql`d.due_date ASC, d.created_at DESC` },
    { page, pageSize },
  );
  return { data: rows.map(toApi), meta };
}

async function findOr404(scope, id) {
  const row = await db.first(sql`SELECT ${DELIVERABLE_SELECT} FROM ${DELIVERABLE_FROM}
    WHERE ${visibleDeliverableFilter(scope)} AND d.id = ${id} LIMIT 1`);
  if (!row) throw AppError.notFound();
  return row;
}

async function get(scope, id) {
  const row = await findOr404(scope, id);
  const [feedback, linkedDocs] = await Promise.all([
    db.query(sql`
      SELECT f.*, u.full_name AS user_name
      FROM ct_deliverable_feedback f
      JOIN ct_users u ON u.id = f.user_id
      WHERE f.deliverable_id = ${id}
      ORDER BY f.created_at ASC`),
    db.query(sql`
      SELECT d.id, d.title, d.category, d.visibility, d.current_version_id, d.current_version_number,
             cv.original_filename, cv.extension, cv.mime_type, cv.size_bytes, d.updated_at
      FROM ct_documents d
      LEFT JOIN ct_document_versions cv ON cv.id = d.current_version_id
      WHERE ${documentRepo.visibleDocumentFilter(scope, 'd')} AND d.deliverable_id = ${id}
      ORDER BY d.updated_at DESC`),
  ]);
  return {
    ...toApi(row),
    feedback: feedback.map((f) => toDto(f, FEEDBACK_COLUMNS)),
    documents: linkedDocs.map((doc) => {
      const dto = toDto(doc, LINKED_DOC_COLUMNS);
      if (dto && dto.sizeBytes != null) dto.sizeBytes = Number(dto.sizeBytes);
      return dto;
    }),
  };
}

function toRow(b) {
  return compact({
    title: b.title,
    description: b.description,
    consultant_id: b.consultantId,
    status: b.status,
    due_date: b.dueDate,
    completed_date: b.completedDate,
  });
}


async function create(req, projectId, body) {
  const project = await projectRepo.findVisible(req.scope, projectId);
  if (!project) throw AppError.notFound();
  await staffService.assertProjectConsultant(null, project.organisation_id, body.consultantId);

  const id = newId();
  const now = nowSql();
  await db.transaction(async (trx) => {
    await db.insert('ct_deliverables', {
      ...toRow(body),
      id,
      organisation_id: project.organisation_id, // always taken from the parent project, never from the request
      project_id: projectId,
      status: body.status || 'not_started',
      created_by: req.principal.id,
      created_at: now,
      updated_at: now,
    }, trx);
    await audit(req, { action: 'deliverable.created', organisationId: project.organisation_id, entityType: 'deliverable', entityId: id }, trx);
  });
  return get(req.scope, id);
}

async function update(req, id, body) {
  const existing = await findOr404(req.scope, id);
  if (body.consultantId) await staffService.assertProjectConsultant(null, existing.organisation_id, body.consultantId);
  const patch = toRow(body);
  if (patch.status === 'completed' && !existing.completed_date && !patch.completed_date) patch.completed_date = todaySql();

  let pendingEmails = [];
  await db.transaction(async (trx) => {
    await db.update('ct_deliverables', { id }, { ...patch, updated_at: nowSql() }, trx);
    await audit(req, {
      action: patch.status && patch.status !== existing.status ? 'deliverable.status_changed' : 'deliverable.updated',
      organisationId: existing.organisation_id,
      entityType: 'deliverable',
      entityId: id,
      metadata: { fields: Object.keys(patch), from: existing.status, to: patch.status },
    }, trx);
    if (
      patch.status
      && patch.status !== existing.status
      && C.DELIVERABLE_CLIENT_REVIEWABLE.includes(patch.status)
    ) {
      const recipients = await notificationService.clientRecipientsForOrg(trx, existing.organisation_id, {
        projectId: existing.project_id,
        allowManagerOrgWide: false,
      });
      const res = await notificationService.notify(trx, {
        userIds: recipients,
        organisationId: existing.organisation_id,
        type: 'deliverable.submitted_for_review',
        sourceId: id,
        title: 'A deliverable has been submitted for your review',
        linkPath: `/deliverables/${id}`,
        excludeUserId: req.principal.id,
      });
      pendingEmails = res.pendingEmails;
    }
  });
  await notificationService.dispatchEmails(pendingEmails);
  return get(req.scope, id);
}

/**
 * Client feedback. Append-only: earlier feedback and approvals are never changed.
 *  - comment: allowed whenever the deliverable is visible
 *  - amendments_requested / approved: only while the deliverable is awaiting client review
 *  - approved: additionally needs the client.deliverables.approve permission
 */
async function addFeedback(req, id, body) {
  const existing = await findOr404(req.scope, id);

  if (body.decision === 'approved' && !hasPermission(req.principal, 'client.deliverables.approve')) {
    throw AppError.forbidden('Your role cannot approve deliverables');
  }
  if (body.decision !== 'comment' && !C.DELIVERABLE_CLIENT_REVIEWABLE.includes(existing.status)) {
    throw AppError.conflict('This deliverable is not currently awaiting your review');
  }

  const nextStatus = { approved: 'approved', amendments_requested: 'amendments_required' }[body.decision];
  const documentVersionId = body.documentVersionId || null;
  const feedbackId = newId();
  await db.transaction(async (trx) => {
    if (documentVersionId) {
      // Ensure the version exists in this organisation AND its parent document is visible in req.scope
      // (prevents linking cross-tenant or internal-only document versions).
      const inOrg = await documentRepo.versionExistsInOrg(trx, existing.organisation_id, documentVersionId);
      if (!inOrg) throw AppError.notFound();
      const version = await db.findOne('ct_document_versions', { id: documentVersionId, organisation_id: existing.organisation_id }, trx);
      if (!version) throw AppError.notFound();
      const doc = await documentRepo.findVisible(req.scope, version.document_id, trx);
      if (!doc || doc.organisation_id !== existing.organisation_id) throw AppError.notFound();
    }

    await db.insert('ct_deliverable_feedback', {
      id: feedbackId,
      organisation_id: existing.organisation_id,
      deliverable_id: id,
      user_id: req.principal.id,
      decision: body.decision,
      comment: body.comment || null,
      document_version_id: documentVersionId,
      created_at: nowSql(),
    }, trx);
    if (nextStatus) {
      // Conditional update guards against two reviewers deciding at the same moment.
      const changed = await db.update('ct_deliverables', { id, status: C.DELIVERABLE_CLIENT_REVIEWABLE }, { status: nextStatus, updated_at: nowSql() }, trx);
      if (!changed) throw AppError.conflict('This deliverable is not currently awaiting your review');
    }
    await audit(req, {
      action: `deliverable.client_${body.decision}`,
      organisationId: existing.organisation_id,
      entityType: 'deliverable',
      entityId: id,
      metadata: { from: existing.status, to: nextStatus, documentVersionId },
    }, trx);
  });
  return get(req.scope, id);
}

module.exports = { list, get, create, update, addFeedback, visibleDeliverableFilter, COLUMNS };
