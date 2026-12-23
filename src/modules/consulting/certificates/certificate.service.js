'use strict';

/**
 * D1-MP6 certificate lifecycle service: issuance, renewal, revocation, learner access,
 * public verification and manager compliance queries.
 *
 * Certificates come from two existing D1-MP5 paths:
 *  - session certificates: attendance recorded for a booking (training.service.issueCertificate)
 *  - e-learning certificates: a passed attempt on a course-level quiz (lms submitAttempt)
 * Both write the same ct_certificates row; the derived status is never stored.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql, randomToken, toIso } = require('../../../core/utils');
const { orgScope } = require('../../../core/middleware/authorize');
const notificationService = require('../notifications/notification.service');
const emailDelivery = require('../notifications/email-delivery.service');
const lifecycle = require('./certificate.lifecycle');
const certificatePdf = require('./certificate.pdf');

const { sql } = db;

const NOTIFY_TYPE = {
  issued: 'training.certificate_issued',
  renewed: 'training.certificate_renewed',
  revoked: 'training.certificate_revoked',
  expiring: 'training.certificate_expiring',
  expired: 'training.certificate_expired',
  overdue: 'training.renewal_overdue',
};

const PUBLIC_TITLE = {
  [NOTIFY_TYPE.issued]: 'A training certificate has been issued to you',
  [NOTIFY_TYPE.renewed]: 'Your training renewal is complete and a new certificate is available',
  [NOTIFY_TYPE.revoked]: 'A training certificate has been revoked',
  [NOTIFY_TYPE.expiring]: 'A training certificate expires soon',
  [NOTIFY_TYPE.expired]: 'A training certificate has expired',
  [NOTIFY_TYPE.overdue]: 'Training renewal is overdue',
};

const CERT_LINK = '/training';
const VERIFICATION_CODE_RE = /^[A-Za-z0-9_-]{20,64}$/;

/** Certificate numbers are BC-YYYY-NNNNN. Locks the latest row so concurrent issuers serialise. */
async function nextCertificateNumber(trx, year) {
  const prefix = `BC-${year}-`;
  const last = await db.first(sql`SELECT certificate_number FROM ct_certificates
    WHERE certificate_number LIKE ${`${prefix}%`}
    ORDER BY certificate_number DESC LIMIT 1 FOR UPDATE`, trx);
  const seq = last ? Number(last.certificate_number.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(seq).padStart(5, '0')}`;
}

function daysBetween(fromSql, toSql) {
  const a = Date.parse(`${fromSql}T00:00:00.000Z`);
  const b = Date.parse(`${toSql}T00:00:00.000Z`);
  return Math.round((b - a) / 86400000);
}

function dateOnlyDto(value) {
  if (!value) return null;
  return lifecycle.toDateOnly(value);
}

/** Learner/manager-facing shape. Never includes storage keys, document paths or answer data. */
function certificateToApi(row, today, expiringSoonDays, { includeVerification = false, includeRevokeReason = false } = {}) {
  const expiresOn = dateOnlyDto(row.expiry_date);
  const status = lifecycle.deriveStatus(row, today, expiringSoonDays);
  const dto = {
    id: row.id,
    certificateNumber: row.certificate_number,
    courseId: row.course_id ?? null,
    courseTitle: row.course_title ?? null,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name ?? null,
    holderName: row.user_full_name || row.attendee_name || null,
    issuerName: row.trainer_name || row.issuer_name || certificatePdf.DEFAULT_ISSUER_NAME,
    source: row.source || 'session',
    status,
    issuedAt: toIso(row.issued_at),
    completedAt: toIso(row.completed_at),
    expiresOn,
    daysUntilExpiry: expiresOn ? daysBetween(today, expiresOn) : null,
    isCurrent: lifecycle.isCurrent(row),
    supersededByCertificateId: row.superseded_by_certificate_id ?? null,
    revokedAt: toIso(row.revoked_at),
    pdfStatus: row.pdf_status || 'pending',
    pdfAvailable: row.pdf_status === 'generated',
    pdfGeneratedAt: toIso(row.pdf_generated_at),
    pdfAttempts: Number(row.pdf_attempts || 0),
  };
  if (includeRevokeReason) dto.revokeReason = row.revoke_reason ?? null;
  if (includeVerification) dto.verificationCode = row.verification_code ?? null;
  return dto;
}

const CERT_SELECT = sql`c.id, c.organisation_id, c.booking_id, c.certificate_number, c.issued_at, c.completed_at,
  c.expiry_date, c.user_id, c.course_id, c.source, c.verification_code, c.revoked_at, c.revoked_by, c.revoke_reason,
  c.superseded_by_certificate_id, c.superseded_at, c.issuer_name,
  c.pdf_status, c.pdf_generated_at, c.pdf_attempts, c.pdf_last_error, c.pdf_next_retry_at,
  co.title AS course_title, o.name AS organisation_name,
  u.full_name AS user_full_name, b.attendee_name, s.id AS session_id, tr.full_name AS trainer_name`;

const CERT_FROM = sql`ct_certificates c
  LEFT JOIN ct_courses co ON co.id = c.course_id
  LEFT JOIN ct_organisations o ON o.id = c.organisation_id
  LEFT JOIN ct_users u ON u.id = c.user_id
  LEFT JOIN ct_training_bookings b ON b.id = c.booking_id
  LEFT JOIN ct_training_sessions s ON s.id = b.session_id
  LEFT JOIN ct_users tr ON tr.id = s.trainer_id`;

// ---- Reminder cancellation ----------------------------------------------------------------------

/** Stop pending reminders for a certificate. Sent/historical reminder rows are kept. */
async function cancelPendingReminders(trx, certificateId) {
  await db.update('ct_certificate_reminders', { certificate_id: certificateId, status: ['processing', 'failed'] }, {
    status: 'cancelled',
    locked_until: null,
    updated_at: nowSql(),
  }, trx);
}

/**
 * Renewal: a new certificate for the same learner and course replaces the current one. The old row is
 * kept (history) and linked to its successor; its pending reminders are cancelled.
 */
async function supersedeCurrent(trx, { userId, courseId, newCertificateId, today, req }) {
  const current = await db.first(sql`SELECT c.id, c.expiry_date, c.certificate_number FROM ct_certificates c
    WHERE c.user_id = ${userId} AND c.course_id = ${courseId} AND c.id <> ${newCertificateId}
      AND c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL
    ORDER BY c.issued_at DESC LIMIT 1 FOR UPDATE`, trx);
  if (!current) return null;
  const now = nowSql();
  await db.update('ct_certificates', { id: current.id }, {
    superseded_by_certificate_id: newCertificateId,
    superseded_at: now,
  }, trx);
  await cancelPendingReminders(trx, current.id);
  await audit(req, {
    action: 'training.certificate_superseded',
    entityType: 'training_certificate',
    entityId: current.id,
    metadata: { supersededBy: newCertificateId, today },
  }, trx);
  return current;
}

/** True when the learner already holds a current certificate that is not yet due for renewal. */
async function alreadyCertified(trx, userId, courseId, today, expiringSoonDays) {
  const current = await db.first(sql`SELECT c.id, c.expiry_date, c.revoked_at, c.superseded_by_certificate_id
    FROM ct_certificates c
    WHERE c.user_id = ${userId} AND c.course_id = ${courseId}
      AND c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL
    ORDER BY c.issued_at DESC LIMIT 1`, trx);
  if (!current) return { certified: false, current: null };
  const status = lifecycle.deriveStatus(current, today, expiringSoonDays);
  return { certified: status === 'active', current };
}

// ---- Issuance -----------------------------------------------------------------------------------

/**
 * Insert a certificate row and its audit/notification records inside the caller's transaction.
 * Returns pending emails for the caller to dispatch after commit.
 */
async function insertCertificate(trx, req, {
  organisationId, bookingId = null, userId, courseId, source, sourceAttemptId = null,
  completedAt, validityMonths, courseTitle, documentId = null, renewal = false, issuerName = null,
}) {
  const today = todaySql();
  const year = Number(today.slice(0, 4));
  const id = newId();
  const certificateNumber = await nextCertificateNumber(trx, year);
  const issuedAt = nowSql();
  const issuedOn = today;
  const expiryDate = lifecycle.computeExpiryDate(issuedOn, validityMonths);
  const verificationCode = randomToken();
  const resolvedIssuer = issuerName ? String(issuerName).trim().slice(0, 150) : null;
  await db.insert('ct_certificates', {
    id,
    organisation_id: organisationId,
    booking_id: bookingId,
    certificate_number: certificateNumber,
    issued_at: issuedAt,
    document_id: documentId,
    user_id: userId,
    course_id: courseId,
    source,
    source_attempt_id: sourceAttemptId,
    completed_at: completedAt,
    expiry_date: expiryDate,
    verification_code: verificationCode,
    issuer_name: resolvedIssuer,
    pdf_status: 'pending',
    pdf_attempts: 0,
  }, trx);
  await audit(req, {
    action: 'training.certificate_issued',
    organisationId,
    entityType: 'training_certificate',
    entityId: id,
    metadata: { certificateNumber, source, renewal, hasExpiry: Boolean(expiryDate) },
  }, trx);
  if (renewal) {
    await audit(req, {
      action: 'training.certificate_renewed',
      organisationId,
      entityType: 'training_certificate',
      entityId: id,
      metadata: { certificateNumber, courseId },
    }, trx);
  }
  let pendingEmails = [];
  let emailEvents = [];
  if (userId) {
    const type = renewal ? NOTIFY_TYPE.renewed : NOTIFY_TYPE.issued;
    const learner = await db.findOne('ct_users', { id: userId }, trx, { columns: ['id', 'full_name', 'email'] });
    const res = await notificationService.notify(trx, {
      userIds: [userId],
      organisationId,
      type,
      sourceId: id,
      title: PUBLIC_TITLE[type],
      linkPath: CERT_LINK,
      deferEmail: true,
    });
    pendingEmails = res.pendingEmails || [];
    emailEvents.push({
      organisationId,
      notificationType: type,
      recipientUserId: userId,
      recipientEmail: learner?.email || null,
      recipientRole: 'learner',
      entityType: 'certificate',
      entityId: id,
      certificateId: id,
      courseId,
      idempotencyKey: `cert:${id}:${type}:${userId}`,
      templateKind: renewal ? 'certificate_renewed' : 'certificate_issued',
      linkPath: CERT_LINK,
      title: PUBLIC_TITLE[type],
      templateData: {
        recipientName: learner?.full_name || null,
        courseTitle: courseTitle || 'Training Course',
        certificateNumber,
        issuedAt,
        expiresOn: expiryDate,
        verificationReference: verificationCode.slice(0, 12),
        renewed: Boolean(renewal),
      },
    });
  }
  return { id, certificateNumber, expiryDate, pendingEmails, emailEvents, courseTitle };
}

/**
 * Post-commit finalisation for an issued or renewed certificate:
 *  1. Automatically generates & stores the branded PDF privately (best-effort; failures enter retry queue).
 *  2. Dispatches tracked branded issuance/renewal email(s) via ct_email_deliveries (idempotent).
 */
async function finalizeIssuedCertificate(issuance, { req = null } = {}) {
  if (!issuance) return { pdf: null, emails: [] };
  let pdfResult = null;
  if (issuance.certificateId && certificatePdf.readPdfConfig(process.env).autoGenerate) {
    try {
      pdfResult = await certificatePdf.generateAndStoreCertificatePdf(issuance.certificateId, { req });
    } catch {
      pdfResult = { status: 'failed' };
    }
  }
  const events = issuance.emailEvents || [];
  const emailResults = [];
  if (events.length) {
    for (const ev of events) {
      try {
        emailResults.push(await emailDelivery.enqueueAndAttemptDelivery({ ...ev, req }));
      } catch (err) {
        console.error('[certificates] issuance_email_failed', { code: err?.code || 'EMAIL_ERROR' });
      }
    }
  } else if (issuance.pendingEmails?.length) {
    await notificationService.dispatchEmails(issuance.pendingEmails);
  }
  return { pdf: pdfResult, emails: emailResults };
}

/**
 * Issue an e-learning certificate after a passed course-level quiz attempt. Called inside the
 * submit transaction. Idempotent: one certificate per attempt (unique source_attempt_id), and no
 * new certificate while the learner's current one is still active and not due for renewal.
 */
async function issueFromPassedAttempt(trx, req, { attempt, quiz, course, issuerName = null }) {
  if (!attempt.passed) return { issued: false, reason: 'not_passed' };
  if (quiz.lesson_id) return { issued: false, reason: 'not_course_assessment' };
  if (course.status !== 'active') return { issued: false, reason: 'course_not_active' };

  const existing = await db.findOne('ct_certificates', { source_attempt_id: attempt.id }, trx);
  if (existing) return { issued: false, reason: 'already_issued', certificateId: existing.id };

  // Serialise per learner so two passes cannot both see "no current certificate".
  await db.findOne('ct_users', { id: attempt.user_id }, trx, { forUpdate: true });

  const today = todaySql();
  const { certified, current } = await alreadyCertified(trx, attempt.user_id, course.id, today,
    lifecycle.readReminderConfig(process.env).expiringSoonDays);
  if (certified) return { issued: false, reason: 'already_certified', certificateId: current.id };

  const issued = await insertCertificate(trx, req, {
    organisationId: attempt.organisation_id,
    userId: attempt.user_id,
    courseId: course.id,
    source: 'elearning',
    sourceAttemptId: attempt.id,
    completedAt: nowSql(),
    validityMonths: course.certificate_validity_months,
    courseTitle: course.title,
    renewal: Boolean(current),
    issuerName: issuerName || certificatePdf.DEFAULT_ISSUER_NAME,
  });
  if (current) {
    await supersedeCurrent(trx, {
      userId: attempt.user_id, courseId: course.id, newCertificateId: issued.id, today, req,
    });
  }
  return {
    issued: true,
    reason: current ? 'renewed' : 'issued',
    certificateId: issued.id,
    pendingEmails: issued.pendingEmails,
    emailEvents: issued.emailEvents,
  };
}

/**
 * Session certificates: called from training.service.issueCertificate inside its transaction.
 * Adds learner, course, completion and expiry to the existing row; does not change the booking rules.
 */
async function issueSessionCertificate(trx, req, { booking, session, course, documentId, issuerName = null }) {
  const today = todaySql();
  const userId = booking.user_id || null;
  let current = null;
  if (userId) {
    await db.findOne('ct_users', { id: userId }, trx, { forUpdate: true });
    ({ current } = await alreadyCertified(trx, userId, session.course_id, today,
      lifecycle.readReminderConfig(process.env).expiringSoonDays));
  }
  const issued = await insertCertificate(trx, req, {
    organisationId: booking.organisation_id,
    bookingId: booking.id,
    userId,
    courseId: session.course_id,
    source: 'session',
    completedAt: session.ends_at || session.starts_at || nowSql(),
    validityMonths: course?.certificate_validity_months ?? null,
    courseTitle: course?.title ?? null,
    documentId,
    renewal: Boolean(current),
    issuerName,
  });
  if (current && userId) {
    await supersedeCurrent(trx, {
      userId, courseId: session.course_id, newCertificateId: issued.id, today, req,
    });
  }
  return {
    id: issued.id,
    certificateId: issued.id,
    certificateNumber: issued.certificateNumber,
    expiryDate: issued.expiryDate,
    pendingEmails: issued.pendingEmails,
    emailEvents: issued.emailEvents,
  };
}

// ---- Revocation ---------------------------------------------------------------------------------

async function revokeCertificate(req, certificateId, reason) {
  const scope = req.scope;
  let result = null;
  await db.transaction(async (trx) => {
    const cert = await db.first(sql`SELECT c.* FROM ct_certificates c
      WHERE c.id = ${certificateId} AND ${orgScope(scope, 'c.organisation_id')} FOR UPDATE`, trx);
    if (!cert) throw AppError.notFound();
    if (cert.revoked_at) throw AppError.conflict('This certificate has already been revoked');
    const now = nowSql();
    await db.update('ct_certificates', { id: certificateId }, {
      revoked_at: now,
      revoked_by: req.principal.id,
      revoke_reason: reason,
    }, trx);
    await cancelPendingReminders(trx, certificateId);
    // Cancel pending/retry-scheduled expiry or renewal emails for this certificate.
    await db.update('ct_email_deliveries', {
      certificate_id: certificateId,
      status: ['pending', 'retry_scheduled'],
    }, {
      status: 'cancelled',
      skip_reason: 'revoked',
      next_retry_at: null,
      locked_until: null,
      updated_at: now,
    }, trx);
    await audit(req, {
      action: 'training.certificate_revoked',
      organisationId: cert.organisation_id,
      entityType: 'training_certificate',
      entityId: certificateId,
      metadata: { certificateNumber: cert.certificate_number },
    }, trx);
    let pendingEmails = [];
    let emailEvents = [];
    if (cert.user_id) {
      const [learner, course] = await Promise.all([
        db.findOne('ct_users', { id: cert.user_id }, trx, { columns: ['id', 'full_name', 'email'] }),
        cert.course_id ? db.findOne('ct_courses', { id: cert.course_id }, trx, { columns: ['title'] }) : null,
      ]);
      const res = await notificationService.notify(trx, {
        userIds: [cert.user_id],
        organisationId: cert.organisation_id,
        type: NOTIFY_TYPE.revoked,
        sourceId: certificateId,
        title: PUBLIC_TITLE[NOTIFY_TYPE.revoked],
        linkPath: CERT_LINK,
        deferEmail: true,
      });
      pendingEmails = res.pendingEmails || [];
      emailEvents.push({
        organisationId: cert.organisation_id,
        notificationType: NOTIFY_TYPE.revoked,
        recipientUserId: cert.user_id,
        recipientEmail: learner?.email || null,
        recipientRole: 'learner',
        entityType: 'certificate',
        entityId: certificateId,
        certificateId,
        courseId: cert.course_id || null,
        idempotencyKey: `cert:${certificateId}:${NOTIFY_TYPE.revoked}:${cert.user_id}`,
        templateKind: 'certificate_revoked',
        linkPath: CERT_LINK,
        title: PUBLIC_TITLE[NOTIFY_TYPE.revoked],
        templateData: {
          recipientName: learner?.full_name || null,
          courseTitle: course?.title || 'Training Course',
          certificateNumber: cert.certificate_number,
        },
      });
    }
    result = { pendingEmails, emailEvents };
  });
  for (const ev of (result.emailEvents || [])) {
    try {
      await emailDelivery.enqueueAndAttemptDelivery({ ...ev, req });
    } catch (err) {
      console.error('[certificates] revoke_email_failed', { code: err?.code || 'EMAIL_ERROR' });
    }
  }
  return getStaffCertificate(req.scope, certificateId);
}

// ---- Learner access -----------------------------------------------------------------------------

async function listForLearner(principal) {
  const today = todaySql();
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  const rows = await db.query(sql`SELECT ${CERT_SELECT} FROM ${CERT_FROM}
    WHERE c.user_id = ${principal.id} AND c.organisation_id = ${principal.organisationId}
    ORDER BY c.issued_at DESC, c.id ASC`);
  const data = rows.map((r) => certificateToApi(r, today, window, { includeVerification: true }));
  const renewalsDue = data.filter((c) => c.isCurrent && (c.status === 'expiring_soon' || c.status === 'expired'));
  return { data, renewalsDue };
}

async function findLearnerCertificate(principal, certificateId) {
  const row = await db.first(sql`SELECT ${CERT_SELECT} FROM ${CERT_FROM}
    WHERE c.id = ${certificateId} AND c.user_id = ${principal.id} AND c.organisation_id = ${principal.organisationId}`);
  if (!row) throw AppError.notFound();
  return row;
}

async function getLearnerCertificate(principal, certificateId) {
  const row = await findLearnerCertificate(principal, certificateId);
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  if (!row.verification_code) {
    // Legacy session certificates issued before D1-MP6 get their verification code on first view.
    const code = randomToken();
    await db.update('ct_certificates', { id: row.id }, { verification_code: code }, null);
    row.verification_code = code;
  }
  return certificateToApi(row, todaySql(), window, { includeVerification: true });
}

async function getLearnerVerification(principal, certificateId) {
  const cert = await getLearnerCertificate(principal, certificateId);
  return {
    verificationCode: cert.verificationCode,
    status: cert.status,
    verifyPath: `/verify-certificate/${cert.verificationCode}`,
  };
}

/** Certificate history for one learner's course (all superseded rows, oldest first). */
async function learnerCourseHistory(principal, courseId) {
  const rows = await db.query(sql`SELECT ${CERT_SELECT} FROM ${CERT_FROM}
    WHERE c.user_id = ${principal.id} AND c.organisation_id = ${principal.organisationId} AND c.course_id = ${courseId}
    ORDER BY c.issued_at ASC, c.id ASC`);
  const today = todaySql();
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  return rows.map((r) => certificateToApi(r, today, window));
}

/** Secure authenticated learner PDF download (stored privately, audited, blocks revoked). */
async function downloadLearnerPdf(req, certificateId) {
  const row = await findLearnerCertificate(req.principal, certificateId);
  return certificatePdf.prepareCertificateDownload(row, { req });
}

/** Secure authenticated staff PDF download (org-scoped, stored privately, audited, blocks revoked). */
async function downloadStaffPdf(req, certificateId) {
  const row = await db.first(sql`SELECT c.id, c.organisation_id, c.certificate_number, c.document_id, c.revoked_at
    FROM ct_certificates c
    WHERE c.id = ${certificateId} AND ${orgScope(req.scope, 'c.organisation_id')} LIMIT 1`);
  if (!row) throw AppError.notFound();
  return certificatePdf.prepareCertificateDownload(row, { req });
}

/** Safe PDF generation status DTO (never exposes documentId, storageKey or paths). */
function pdfStatusDto(row) {
  return {
    certificateId: row.id,
    certificateNumber: row.certificate_number,
    pdfStatus: row.pdf_status || 'pending',
    pdfAvailable: row.pdf_status === 'generated' && !row.revoked_at,
    pdfGeneratedAt: toIso(row.pdf_generated_at),
    pdfAttempts: Number(row.pdf_attempts || 0),
    pdfNextRetryAt: toIso(row.pdf_next_retry_at),
    revoked: Boolean(row.revoked_at),
  };
}

async function getLearnerPdfStatus(principal, certificateId) {
  const row = await findLearnerCertificate(principal, certificateId);
  return pdfStatusDto(row);
}

async function getStaffPdfStatus(scope, certificateId) {
  const row = await db.first(sql`SELECT c.id, c.certificate_number, c.pdf_status, c.pdf_generated_at,
      c.pdf_attempts, c.pdf_last_error, c.pdf_next_retry_at, c.revoked_at
    FROM ct_certificates c
    WHERE c.id = ${certificateId} AND ${orgScope(scope, 'c.organisation_id')} LIMIT 1`);
  if (!row) throw AppError.notFound();
  return { ...pdfStatusDto(row), pdfLastError: row.pdf_last_error ?? null };
}

async function retryStaffCertificatePdf(req, certificateId, { force = true } = {}) {
  const existing = await db.first(sql`SELECT c.id, c.organisation_id, c.certificate_number, c.revoked_at
    FROM ct_certificates c
    WHERE c.id = ${certificateId} AND ${orgScope(req.scope, 'c.organisation_id')} LIMIT 1`);
  if (!existing) throw AppError.notFound();
  if (existing.revoked_at) throw AppError.conflict('Cannot generate a PDF for a revoked certificate');
  await certificatePdf.generateAndStoreCertificatePdf(certificateId, { force, req });
  return getStaffPdfStatus(req.scope, certificateId);
}

/** Legacy helper returning a branded PDF buffer in memory. */
async function renderLearnerPdf(principal, certificateId) {
  const cert = await getLearnerCertificate(principal, certificateId);
  if (cert.status === 'revoked') throw AppError.conflict('A revoked certificate cannot be downloaded');
  return { buffer: await certificatePdf.buildCertificatePdf(cert), certificateNumber: cert.certificateNumber };
}

const buildCertificatePdf = certificatePdf.buildCertificatePdf;

// ---- Public verification ------------------------------------------------------------------------

/**
 * Public, unauthenticated. Returns the minimum needed to check authenticity: the holder name,
 * course, certificate number, dates and current status. No IDs, emails, documents or storage data.
 */
async function verifyByCode(code) {
  if (!VERIFICATION_CODE_RE.test(String(code || ''))) throw AppError.notFound('Certificate not found');
  const row = await db.first(sql`SELECT ${CERT_SELECT} FROM ${CERT_FROM}
    WHERE c.verification_code = ${code}`);
  if (!row) throw AppError.notFound('Certificate not found');
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  const status = lifecycle.deriveStatus(row, todaySql(), window);
  return {
    valid: status === 'active' || status === 'expiring_soon',
    status,
    certificateNumber: row.certificate_number,
    holderName: row.user_full_name || row.attendee_name || null,
    courseTitle: row.course_title ?? null,
    issuedAt: toIso(row.issued_at),
    expiresOn: dateOnlyDto(row.expiry_date),
  };
}

// ---- Staff / manager access ---------------------------------------------------------------------

async function getStaffCertificate(scope, certificateId) {
  const row = await db.first(sql`SELECT ${CERT_SELECT} FROM ${CERT_FROM}
    WHERE c.id = ${certificateId} AND ${orgScope(scope, 'c.organisation_id')}`);
  if (!row) throw AppError.notFound();
  return certificateToApi(row, todaySql(), lifecycle.readReminderConfig(process.env).expiringSoonDays, { includeRevokeReason: true });
}

const STATUS_CASE = (today, soonEnd) => sql`CASE
    WHEN c.revoked_at IS NOT NULL THEN 'revoked'
    WHEN c.superseded_by_certificate_id IS NOT NULL THEN 'superseded'
    WHEN c.expiry_date IS NULL THEN 'active'
    WHEN c.expiry_date < ${today} THEN 'expired'
    WHEN c.expiry_date <= ${soonEnd} THEN 'expiring_soon'
    ELSE 'active' END`;

function complianceFilter(scope, query, today, soonEnd) {
  const parts = [orgScope(scope, 'c.organisation_id')];
  if (query.organisationId) parts.push(sql`c.organisation_id = ${query.organisationId}`);
  if (query.courseId) parts.push(sql`c.course_id = ${query.courseId}`);
  if (query.userId) parts.push(sql`c.user_id = ${query.userId}`);
  if (query.status) parts.push(sql`${STATUS_CASE(today, soonEnd)} = ${query.status}`);
  if (query.expiryFrom) parts.push(sql`c.expiry_date >= ${query.expiryFrom}`);
  if (query.expiryTo) parts.push(sql`c.expiry_date <= ${query.expiryTo}`);
  return db.and(...parts);
}

async function listCompliance(scope, query) {
  const today = todaySql();
  const soonEnd = todaySql(lifecycle.readReminderConfig(process.env).expiringSoonDays);
  const filter = complianceFilter(scope, query, today, soonEnd);
  const { rows, meta } = await db.paginate({
    select: sql`${CERT_SELECT}`,
    from: CERT_FROM,
    filter,
    orderBy: sql`c.expiry_date IS NULL, c.expiry_date ASC, c.id ASC`,
  }, { page: query.page, pageSize: query.pageSize });
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  return { data: rows.map((r) => certificateToApi(r, today, window, { includeRevokeReason: true })), meta };
}

async function complianceSummary(scope, query) {
  const today = todaySql();
  const soonEnd = todaySql(lifecycle.readReminderConfig(process.env).expiringSoonDays);
  const filter = complianceFilter(scope, { ...query, status: undefined }, today, soonEnd);
  const statusRows = await db.query(sql`SELECT ${STATUS_CASE(today, soonEnd)} AS status, COUNT(*) AS n
    FROM ct_certificates c WHERE ${filter} GROUP BY status`);
  const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, Number(r.n)]));
  const courseRows = await db.query(sql`SELECT c.course_id, co.title AS course_title,
      ${STATUS_CASE(today, soonEnd)} AS status, COUNT(*) AS n
    FROM ct_certificates c LEFT JOIN ct_courses co ON co.id = c.course_id
    WHERE ${filter} GROUP BY c.course_id, co.title, status ORDER BY co.title ASC`);
  const byCourse = new Map();
  for (const r of courseRows) {
    const key = r.course_id || 'unknown';
    if (!byCourse.has(key)) byCourse.set(key, { courseId: r.course_id, courseTitle: r.course_title || null, active: 0, expiringSoon: 0, expired: 0, revoked: 0, superseded: 0 });
    const entry = byCourse.get(key);
    const field = { active: 'active', expiring_soon: 'expiringSoon', expired: 'expired', revoked: 'revoked', superseded: 'superseded' }[r.status];
    if (field) entry[field] += Number(r.n);
  }
  const count = (k) => byStatus[k] || 0;
  return {
    asOf: today,
    expiringSoonDays: lifecycle.readReminderConfig(process.env).expiringSoonDays,
    totals: {
      active: count('active'),
      expiringSoon: count('expiring_soon'),
      expired: count('expired'),
      revoked: count('revoked'),
      superseded: count('superseded'),
      outstandingRenewals: count('expired') + count('expiring_soon'),
    },
    byCourse: [...byCourse.values()],
  };
}

module.exports = {
  NOTIFY_TYPE,
  nextCertificateNumber,
  issueFromPassedAttempt,
  issueSessionCertificate,
  finalizeIssuedCertificate,
  revokeCertificate,
  listForLearner,
  getLearnerCertificate,
  getLearnerVerification,
  learnerCourseHistory,
  downloadLearnerPdf,
  downloadStaffPdf,
  getLearnerPdfStatus,
  getStaffPdfStatus,
  retryStaffCertificatePdf,
  renderLearnerPdf,
  buildCertificatePdf,
  verifyByCode,
  getStaffCertificate,
  listCompliance,
  complianceSummary,
  cancelPendingReminders,
  CERT_SELECT,
  CERT_FROM,
  STATUS_CASE,
  certificateToApi,
};
