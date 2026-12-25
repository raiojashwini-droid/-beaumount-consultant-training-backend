'use strict';

/**
 * D1-MP14 assignment submissions: a learner hands in work for their own training assignment and a
 * trainer approves it or asks for changes.
 *
 * - One submission is under review at a time. After "changes requested" the learner submits again as a
 *   new numbered submission, so earlier work and feedback are never overwritten.
 * - Files use the documents upload pipeline (validation, malware scan, private storage) but are not
 *   library documents, so other client users never see a learner's work.
 * - A review does not change course completion, which stays based on lessons, quizzes and sessions.
 * - Anything outside the caller's scope is a 404.
 */

const db = require('../../../database/db');
const storage = require('../../../config/storage');
const av = require('../../../config/antivirus');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { orgScope, assertOrgInScope } = require('../../../core/middleware/authorize');
const { newId, nowSql, toIso } = require('../../../core/utils');
const documentService = require('../documents/document.service');
const notificationService = require('../notifications/notification.service');

const { sql, empty } = db;
const TRAINING_LINK = '/training';

const SUBMISSION_SELECT = sql`s.id, s.organisation_id, o.name AS organisation_name, s.assignment_id, s.user_id,
  u.full_name AS learner_name, a.course_id, co.title AS course_title, a.due_date, s.submission_number, s.status,
  s.note, s.original_filename, s.mime_type, s.size_bytes, s.submitted_at, s.reviewed_by,
  r.full_name AS reviewer_name, s.reviewed_at, s.feedback`;
const SUBMISSION_FROM = sql`ct_assignment_submissions s
  JOIN ct_training_assignments a ON a.id = s.assignment_id
  JOIN ct_organisations o ON o.id = s.organisation_id
  JOIN ct_courses co ON co.id = a.course_id
  JOIN ct_users u ON u.id = s.user_id
  LEFT JOIN ct_users r ON r.id = s.reviewed_by`;

function toApi(row) {
  const submittedAt = toIso(row.submitted_at);
  return {
    id: row.id,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name,
    assignmentId: row.assignment_id,
    course: { id: row.course_id, title: row.course_title },
    learner: { id: row.user_id, fullName: row.learner_name },
    submissionNumber: Number(row.submission_number),
    status: row.status,
    note: row.note ?? null,
    file: { name: row.original_filename, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes) },
    submittedAt,
    isLate: Boolean(row.due_date && submittedAt.slice(0, 10) > row.due_date),
    reviewedBy: row.reviewed_by ? { id: row.reviewed_by, fullName: row.reviewer_name || null } : null,
    reviewedAt: toIso(row.reviewed_at),
    feedback: row.feedback ?? null,
  };
}

async function findAssignment(scope, assignmentId, { selfUserId = null, c = null, forUpdate = false } = {}) {
  const row = await db.first(sql`SELECT a.* FROM ct_training_assignments a
    WHERE a.id = ${assignmentId} AND ${orgScope(scope, 'a.organisation_id')}
      ${selfUserId ? sql`AND a.user_id = ${selfUserId}` : empty}
    LIMIT 1${forUpdate ? sql` FOR UPDATE` : empty}`, c);
  if (!row) throw AppError.notFound();
  return row;
}

function latestSubmission(assignmentId, c = null) {
  return db.first(sql`SELECT status, submission_number FROM ct_assignment_submissions
    WHERE assignment_id = ${assignmentId} ORDER BY submission_number DESC LIMIT 1`, c);
}

/** Why the learner cannot hand in work right now, or null when they can. */
function blockedReason(assignment, latest) {
  if (assignment.status === 'cancelled') return 'This assignment has been cancelled';
  if (latest?.status === 'submitted') return 'Your last submission is still waiting for review';
  if (latest?.status === 'approved') return 'Your submission has already been approved';
  return null;
}

async function listForAssignment(scope, assignmentId, { selfUserId = null } = {}) {
  const assignment = await findAssignment(scope, assignmentId, { selfUserId });
  const rows = await db.query(sql`SELECT ${SUBMISSION_SELECT} FROM ${SUBMISSION_FROM}
    WHERE s.assignment_id = ${assignmentId} ORDER BY s.submission_number DESC`);
  const data = { items: rows.map(toApi) };
  if (selfUserId) {
    data.submitBlockedReason = blockedReason(assignment, await latestSubmission(assignmentId));
    data.canSubmit = data.submitBlockedReason === null;
  }
  return data;
}

async function listAll(scope, query) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const { rows, meta } = await db.paginate({
    select: SUBMISSION_SELECT,
    from: SUBMISSION_FROM,
    filter: db.and(
      orgScope(scope, 's.organisation_id'),
      query.organisationId ? sql`s.organisation_id = ${query.organisationId}` : empty,
      query.courseId ? sql`a.course_id = ${query.courseId}` : empty,
      query.status ? sql`s.status = ${query.status}` : empty,
    ),
    // The longest-waiting work comes first in the review queue; otherwise newest first.
    orderBy: query.status === 'submitted' ? sql`s.submitted_at ASC, s.id ASC` : sql`s.submitted_at DESC, s.id DESC`,
  }, query);
  return { data: rows.map(toApi), meta };
}

/** Trainers assigned to the organisation plus the staff member who assigned the course; else the admins. */
async function reviewerIds(c, assignment) {
  const rows = await db.query(sql`SELECT u.id FROM ct_users u
    WHERE u.user_type = 'staff' AND u.status = 'active' AND (
      u.id = ${assignment.assigned_by}
      OR (u.staff_role = 'trainer' AND EXISTS (SELECT 1 FROM ct_staff_assignments sa
        WHERE sa.user_id = u.id AND sa.organisation_id = ${assignment.organisation_id})))`, c);
  if (rows.length) return rows.map((r) => r.id);
  return notificationService.staffRecipientsForOrg(c, assignment.organisation_id);
}

async function submit(req, assignmentId, rawFile, { note }) {
  const selfUserId = req.principal.id;
  const assignment = await findAssignment(req.scope, assignmentId, { selfUserId });
  const early = blockedReason(assignment, await latestSubmission(assignmentId));
  if (early) throw AppError.conflict(early);

  const organisationId = assignment.organisation_id;
  const file = storage.validateUpload(rawFile);
  const stored = await documentService.stageScanAndPromote(req, organisationId, file, null);
  const id = newId();
  let pendingEmails = [];
  try {
    await db.transaction(async (trx) => {
      // The row lock serialises double clicks: the second request sees the first submission.
      const locked = await findAssignment(req.scope, assignmentId, { selfUserId, c: trx, forUpdate: true });
      const latest = await latestSubmission(assignmentId, trx);
      const reason = blockedReason(locked, latest);
      if (reason) throw AppError.conflict(reason);
      const now = nowSql();
      const submissionNumber = Number(latest?.submission_number || 0) + 1;
      await db.insert('ct_assignment_submissions', {
        id,
        organisation_id: organisationId,
        assignment_id: assignmentId,
        user_id: selfUserId,
        submission_number: submissionNumber,
        status: 'submitted',
        note: note || null,
        original_filename: file.originalFilename,
        extension: file.extension,
        mime_type: file.mimeType,
        size_bytes: stored.sizeBytes,
        sha256_checksum: stored.sha256Checksum,
        storage_driver: stored.storageDriver,
        storage_key: stored.storageKey,
        av_scan_status: stored.avScanStatus,
        submitted_at: now,
        created_at: now,
        updated_at: now,
      }, trx);
      await audit(req, {
        action: 'training.submission_created',
        organisationId,
        entityType: 'assignment_submission',
        entityId: id,
        metadata: { assignmentId, submissionNumber, sizeBytes: stored.sizeBytes, avScanStatus: stored.avScanStatus },
      }, trx);
      ({ pendingEmails } = await notificationService.notify(trx, {
        userIds: await reviewerIds(trx, locked),
        organisationId,
        type: 'training.submission_received',
        sourceId: id,
        title: 'A learner has submitted work for review',
        linkPath: TRAINING_LINK,
        excludeUserId: selfUserId,
        respectEmailPreferences: true,
      }));
    });
  } catch (err) {
    const removed = await storage.removeFile(stored.storageKey, organisationId);
    if (removed?.removed === false && removed.reason !== 'not_found') {
      console.error('[training-submissions] orphaned_file_cleanup_failed', { reason: removed.reason || 'unknown' });
    }
    throw err;
  }
  await notificationService.dispatchEmails(pendingEmails);
  return listForAssignment(req.scope, assignmentId, { selfUserId });
}

async function findSubmission(scope, submissionId, { selfUserId = null, c = null, forUpdate = false } = {}) {
  const row = await db.first(sql`SELECT s.* FROM ct_assignment_submissions s
    WHERE s.id = ${submissionId} AND ${orgScope(scope, 's.organisation_id')}
      ${selfUserId ? sql`AND s.user_id = ${selfUserId}` : empty}
    LIMIT 1${forUpdate ? sql` FOR UPDATE` : empty}`, c);
  if (!row) throw AppError.notFound();
  return row;
}

async function review(req, submissionId, { decision, feedback }) {
  let pendingEmails = [];
  await db.transaction(async (trx) => {
    const s = await findSubmission(req.scope, submissionId, { c: trx, forUpdate: true });
    if (s.status !== 'submitted') throw AppError.conflict('This submission has already been reviewed');
    const now = nowSql();
    await db.update('ct_assignment_submissions', { id: s.id }, {
      status: decision,
      feedback: feedback || null,
      reviewed_by: req.principal.id,
      reviewed_at: now,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.submission_reviewed',
      organisationId: s.organisation_id,
      entityType: 'assignment_submission',
      entityId: s.id,
      metadata: { assignmentId: s.assignment_id, decision },
    }, trx);
    ({ pendingEmails } = await notificationService.notify(trx, {
      userIds: [s.user_id],
      organisationId: s.organisation_id,
      type: 'training.submission_reviewed',
      sourceId: s.id,
      title: decision === 'approved' ? 'Your submitted work has been approved' : 'Changes were requested on your submitted work',
      linkPath: TRAINING_LINK,
      excludeUserId: req.principal.id,
      respectEmailPreferences: true,
    }));
  });
  await notificationService.dispatchEmails(pendingEmails);
  return toApi(await db.first(sql`SELECT ${SUBMISSION_SELECT} FROM ${SUBMISSION_FROM} WHERE s.id = ${submissionId}`));
}

async function prepareDownload(req, submissionId, { selfUserId = null } = {}) {
  const s = await findSubmission(req.scope, submissionId, { selfUserId });
  if (av.isCleanScanRequiredForDownload() && s.av_scan_status !== av.SCAN_STATUSES.CLEAN) {
    throw new AppError(403, 'SCAN_REQUIRED', 'This file cannot be downloaded until it passes a security scan');
  }
  const stream = await storage.openReadStream(s.storage_key, s.organisation_id);
  try {
    await audit(req, {
      action: 'training.submission_downloaded',
      organisationId: s.organisation_id,
      entityType: 'assignment_submission',
      entityId: s.id,
      metadata: { assignmentId: s.assignment_id },
    });
  } catch (err) {
    stream.destroy();
    throw err;
  }
  return { stream, filename: s.original_filename, mimeType: s.mime_type, sizeBytes: Number(s.size_bytes) };
}

module.exports = { listForAssignment, listAll, submit, review, prepareDownload };
