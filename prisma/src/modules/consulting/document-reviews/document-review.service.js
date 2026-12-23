'use strict';

/**
 * Append-only document version reviews (Developer 1).
 *
 * Calls Developer 3's document.repository.js for visibility/scope.
 * Every review, amendment request, review request, and approval binds to ONE specific
 * document_version_id and never mutates or overwrites ct_document_versions rows.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { hasPermission } = require('../../../core/middleware/authorize');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, toDto } = require('../../../core/utils');
const documentRepo = require('../documents/document.repository');
const notificationService = require('../notifications/notification.service');

const { sql, empty } = db;
const T = 'ct_document_reviews';
const COLUMNS = [
  'id',
  'organisation_id',
  'document_id',
  'document_version_id',
  'version_number',
  'user_id',
  'user_name',
  'action',
  'comment',
  'created_at',
];

const toApi = (row) => toDto(row, COLUMNS);

const REVIEW_SELECT = sql`
  SELECT r.id, r.organisation_id, r.document_id, r.document_version_id, v.version_number,
         r.user_id, u.full_name AS user_name, r.action, r.comment, r.created_at
  FROM ct_document_reviews r
  JOIN ct_document_versions v ON v.id = r.document_version_id
  JOIN ct_users u ON u.id = r.user_id`;

async function lockDocument(trx, documentId, organisationId) {
  const row = await db.findOne('ct_documents', { id: documentId, organisation_id: organisationId, archived_at: null }, trx, { forUpdate: true });
  if (!row) throw AppError.notFound();
  return row;
}

async function findVersionOr404(c, documentId, organisationId, versionId) {
  const version = await db.findOne('ct_document_versions', { id: versionId, document_id: documentId, organisation_id: organisationId }, c);
  if (!version) throw AppError.notFound();
  return version;
}

async function list(scope, documentId, { versionId } = {}) {
  const doc = await documentRepo.findVisible(scope, documentId);
  if (!doc) throw AppError.notFound();

  if (versionId) {
    await findVersionOr404(null, documentId, doc.organisation_id, versionId);
  }

  const rows = await db.query(sql`${REVIEW_SELECT}
    WHERE r.document_id = ${documentId} AND r.organisation_id = ${doc.organisation_id}
      ${versionId ? sql`AND r.document_version_id = ${versionId}` : empty}
    ORDER BY r.created_at ASC`);
  return rows.map(toApi);
}

async function getOne(id, organisationId) {
  const row = await db.first(sql`${REVIEW_SELECT} WHERE r.id = ${id} AND r.organisation_id = ${organisationId} LIMIT 1`);
  return toApi(row);
}

async function hasReviewAction(trx, documentId, versionId, organisationId, action) {
  return Boolean(await db.findOne(T, {
    document_id: documentId, document_version_id: versionId, organisation_id: organisationId, action,
  }, trx));
}

async function requestReview(req, documentId, versionId, body) {
  if (req.principal.userType !== 'staff') {
    throw AppError.forbidden('Only Beaumont staff may request a document review');
  }

  const visible = await documentRepo.findVisible(req.scope, documentId);
  if (!visible) throw AppError.notFound();

  const reviewId = newId();
  let pendingEmails = [];
  await db.transaction(async (trx) => {
    const doc = await lockDocument(trx, documentId, visible.organisation_id);
    if (doc.visibility === 'internal') {
      throw AppError.conflict('Cannot request a client review on an internal document; share it first');
    }
    const version = await findVersionOr404(trx, documentId, doc.organisation_id, versionId);

    if (await hasReviewAction(trx, documentId, versionId, doc.organisation_id, 'approved')) {
      throw AppError.conflict('This document version has already been approved');
    }

    await db.insert(T, {
      id: reviewId,
      organisation_id: doc.organisation_id,
      document_id: documentId,
      document_version_id: versionId,
      user_id: req.principal.id,
      action: 'review_requested',
      comment: body.comment || null,
      created_at: nowSql(),
    }, trx);

    await audit(req, {
      action: 'document.review_requested',
      organisationId: doc.organisation_id,
      entityType: 'document',
      entityId: documentId,
      metadata: { reviewId, documentVersionId: versionId, versionNumber: version.version_number },
    }, trx);

    const recipients = await notificationService.clientRecipientsForOrg(trx, doc.organisation_id, {
      projectId: doc.project_id || null,
      allowManagerOrgWide: true,
    });
    const res = await notificationService.notify(trx, {
      userIds: recipients,
      organisationId: doc.organisation_id,
      type: 'document.review_requested',
      sourceId: versionId,
      title: 'A document review has been requested',
      linkPath: `/documents/${documentId}`,
      excludeUserId: req.principal.id,
    });
    pendingEmails = res.pendingEmails;
  });
  await notificationService.dispatchEmails(pendingEmails);

  return getOne(reviewId, visible.organisation_id);
}

async function submitReview(req, documentId, versionId, body) {
  // Defense in depth: staff may never record a client review or approve on a client's behalf.
  if (req.principal.userType !== 'client') {
    throw AppError.forbidden('Only client users may submit document reviews or approvals');
  }
  if (body.action === 'approved' && !hasPermission(req.principal, 'client.documents.approve')) {
    throw AppError.forbidden('Your role cannot approve document versions');
  }

  const visible = await documentRepo.findVisible(req.scope, documentId);
  if (!visible) throw AppError.notFound();

  const reviewId = newId();
  await db.transaction(async (trx) => {
    const doc = await lockDocument(trx, documentId, visible.organisation_id);
    if (doc.visibility !== 'shared') throw AppError.notFound();
    const version = await findVersionOr404(trx, documentId, doc.organisation_id, versionId);

    if (body.action !== 'comment') {
      if (!(await hasReviewAction(trx, documentId, versionId, doc.organisation_id, 'review_requested'))) {
        throw AppError.conflict('This document version is not currently awaiting review');
      }
      if (await hasReviewAction(trx, documentId, versionId, doc.organisation_id, 'approved')) {
        throw AppError.conflict('This document version has already been approved');
      }
    }

    await db.insert(T, {
      id: reviewId,
      organisation_id: doc.organisation_id,
      document_id: documentId,
      document_version_id: versionId,
      user_id: req.principal.id,
      action: body.action,
      comment: body.comment || null,
      created_at: nowSql(),
    }, trx);

    await audit(req, {
      action: `document.review_${body.action}`,
      organisationId: doc.organisation_id,
      entityType: 'document',
      entityId: documentId,
      metadata: { reviewId, documentVersionId: versionId, versionNumber: version.version_number },
    }, trx);
  });

  return getOne(reviewId, visible.organisation_id);
}

module.exports = { list, requestReview, submitReview };
