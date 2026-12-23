'use strict';

/**
 * D1-MP11 authoritative email delivery tracking, retry scheduling and monitoring service.
 *
 * Lifecycle in ct_email_deliveries:
 *   pending -> processing -> sent
 *                         -> retry_scheduled -> processing -> ... -> failed (terminal)
 *   skipped    (not_enabled / opted_out / no_address)
 *   cancelled  (underlying certificate revoked/superseded or assignment closed before send)
 *
 * Concurrency & idempotency:
 *   - `idempotency_key` is UNIQUE so duplicate requests/replays never create duplicate sends.
 *   - Conditional UPDATE claim moves only pending / retry_scheduled / stale processing rows
 *     to processing, so two workers can never send the same email simultaneously.
 *   - Controlled exponential backoff spaces retries without hammering SMTP.
 */

const db = require('../../../database/db');
const env = require('../../../config/environment');
const AppError = require('../../../core/errors/AppError');
const mail = require('../../../core/mail');
const templates = require('../../../core/mail/templates');
const { audit } = require('../../../core/middleware/auditLogger');
const { orgScope, assertOrgInScope } = require('../../../core/middleware/authorize');
const { newId, nowSql, toIso } = require('../../../core/utils');
const notificationService = require('../notifications/notification.service');

const { sql, empty } = db;

const TABLE = 'ct_email_deliveries';
const LOCK_MINUTES = 5;

function readRetryConfig(rawEnv = process.env) {
  const maxAttempts = Number(rawEnv.EMAIL_RETRY_MAX_ATTEMPTS || env.emailDelivery?.maxAttempts || 5);
  const retryBaseMinutes = Number(rawEnv.EMAIL_RETRY_BASE_MINUTES || env.emailDelivery?.retryBaseMinutes || 5);
  const retryMaxMinutes = Number(rawEnv.EMAIL_RETRY_MAX_MINUTES || env.emailDelivery?.retryMaxMinutes || 360);
  const batchSize = Number(rawEnv.EMAIL_RETRY_BATCH_SIZE || env.emailDelivery?.batchSize || 100);
  return {
    maxAttempts: Number.isInteger(maxAttempts) && maxAttempts >= 1 ? Math.min(maxAttempts, 20) : 5,
    retryBaseMinutes: Number.isInteger(retryBaseMinutes) && retryBaseMinutes >= 1 ? Math.min(retryBaseMinutes, 1440) : 5,
    retryMaxMinutes: Number.isInteger(retryMaxMinutes) && retryMaxMinutes >= 1 ? Math.min(retryMaxMinutes, 10080) : 360,
    batchSize: Number.isInteger(batchSize) && batchSize >= 1 ? Math.min(batchSize, 500) : 100,
  };
}

function computeNextRetryAt(attemptCount, now = new Date(), cfg = readRetryConfig()) {
  const exp = Math.max(0, Number(attemptCount || 1) - 1);
  const minutes = Math.min(cfg.retryMaxMinutes, cfg.retryBaseMinutes * (2 ** exp));
  return new Date(now.getTime() + minutes * 60 * 1000);
}

function sanitizeFailureReason(err) {
  const code = String(err?.code || err?.name || 'MAIL_ERROR').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 50);
  const msg = String(err?.message || 'Email delivery failed')
    .replace(/(password|pass|token|secret)=[^\s&]+/gi, '$1=[redacted]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .slice(0, 420);
  return `${code}: ${msg}`.slice(0, 500);
}

function parsePayload(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function deliveryToApi(row, { maskEmail = true } = {}) {
  const email = row.recipient_email || null;
  return {
    id: row.id,
    organisationId: row.organisation_id,
    organisationName: row.organisation_name ?? null,
    notificationType: row.notification_type,
    recipient: {
      id: row.recipient_user_id ?? null,
      fullName: row.recipient_name ?? null,
      role: row.recipient_role,
      email: email ? (maskEmail ? mail.maskEmail(email) : email) : null,
    },
    subject: row.subject,
    entityType: row.entity_type,
    entityId: row.entity_id,
    certificateId: row.certificate_id ?? null,
    assignmentId: row.assignment_id ?? null,
    courseId: row.course_id ?? null,
    courseTitle: row.course_title ?? null,
    scheduledFor: toIso(row.scheduled_for),
    status: row.status,
    skipReason: row.skip_reason ?? null,
    attemptCount: Number(row.attempt_count || 0),
    maxAttempts: Number(row.max_attempts || 0),
    lastAttemptAt: toIso(row.last_attempt_at),
    nextRetryAt: toIso(row.next_retry_at),
    failureReason: row.failure_reason ?? null,
    providerMessageId: row.provider_message_id ?? null,
    sentAt: toIso(row.sent_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

/** Sync legacy reminder row email_status when a retried delivery eventually succeeds or exhausts. */
async function syncParentReminderStatus(row, outcome) {
  const now = nowSql();
  if (row.entity_type === 'certificate_reminder' && row.entity_id) {
    if (outcome === 'sent') {
      await db.update('ct_certificate_reminders', { id: row.entity_id }, {
        email_status: 'sent',
        updated_at: now,
      }, null).catch(() => {});
    } else if (outcome === 'cancelled') {
      await db.update('ct_certificate_reminders', { id: row.entity_id, status: ['processing', 'failed'] }, {
        status: 'cancelled',
        locked_until: null,
        updated_at: now,
      }, null).catch(() => {});
    }
  }
  if (row.entity_type === 'training_assignment_reminder' && row.entity_id) {
    if (outcome === 'sent') {
      await db.update('ct_training_assignment_reminders', { id: row.entity_id }, {
        status: 'sent',
        email_status: 'sent',
        last_error: null,
        locked_until: null,
        processed_at: now,
        updated_at: now,
      }, null).catch(() => {});
    } else if (outcome === 'cancelled') {
      await db.update('ct_training_assignment_reminders', { id: row.entity_id, status: ['processing', 'failed'] }, {
        status: 'cancelled',
        locked_until: null,
        updated_at: now,
      }, null).catch(() => {});
    }
  }
}

/** Verify underlying entity is still eligible before sending a delayed/retried email. */
async function checkStillEligible(row) {
  if (row.recipient_user_id) {
    const user = await db.findOne('ct_users', { id: row.recipient_user_id }, null, { columns: ['id', 'status', 'email'] });
    if (!user || user.status !== 'active') return { ok: false, reason: 'recipient_inactive' };
    if (!user.email) return { ok: false, reason: 'no_address' };
  }
  if (row.certificate_id && ['training.certificate_expiring', 'training.certificate_expired', 'training.renewal_overdue'].includes(row.notification_type)) {
    const cert = await db.findOne('ct_certificates', { id: row.certificate_id }, null, {
      columns: ['id', 'revoked_at', 'superseded_by_certificate_id'],
    });
    if (!cert) return { ok: false, reason: 'certificate_missing' };
    if (cert.revoked_at) return { ok: false, reason: 'revoked' };
    if (cert.superseded_by_certificate_id) return { ok: false, reason: 'superseded' };
  }
  if (row.assignment_id && [
    'training.assignment_due_soon',
    'training.assignment_due',
    'training.assignment_overdue',
    'training.assignment_overdue_escalation',
  ].includes(row.notification_type)) {
    const assignment = await db.findOne('ct_training_assignments', { id: row.assignment_id }, null, {
      columns: ['id', 'status'],
    });
    if (!assignment) return { ok: false, reason: 'assignment_missing' };
    if (assignment.status === 'completed') return { ok: false, reason: 'completed' };
    if (assignment.status === 'cancelled') return { ok: false, reason: 'cancelled' };
  }
  return { ok: true };
}

/** Atomically claim one delivery row for processing. Returns true iff this caller owns the lock. */
async function claimDeliveryRow(id, now = new Date(), { allowFailedManual = false } = {}) {
  const nowStr = nowSql(now);
  const lockUntil = nowSql(new Date(now.getTime() + LOCK_MINUTES * 60 * 1000));
  const statusCond = allowFailedManual
    ? sql`(status IN ('pending', 'retry_scheduled', 'failed') OR (status = 'processing' AND (locked_until IS NULL OR locked_until < ${nowStr})))`
    : sql`((status IN ('pending', 'retry_scheduled') AND scheduled_for <= ${nowStr} AND (next_retry_at IS NULL OR next_retry_at <= ${nowStr})) OR (status = 'processing' AND (locked_until IS NULL OR locked_until < ${nowStr})))`;
  const changed = await db.execute(sql`
    UPDATE ct_email_deliveries
    SET status = 'processing', locked_until = ${lockUntil}, updated_at = ${nowStr}
    WHERE id = ${id} AND ${statusCond}`, null);
  return Number(changed) > 0;
}

/**
 * Send one claimed delivery row, update its final status, and handle retry backoff.
 * Returns { outcome: 'sent'|'retry_scheduled'|'failed'|'cancelled'|'skipped', emailStatus, error? }.
 */
async function executeClaimedDelivery(row, { now = new Date(), req = null, sendFn = null, checkEligibility = true } = {}) {
  const cfg = readRetryConfig(process.env);
  if (checkEligibility) {
    const elig = await checkStillEligible(row);
    if (!elig.ok) {
      const ts = nowSql(now);
      await db.update(TABLE, { id: row.id }, {
        status: 'cancelled',
        skip_reason: elig.reason,
        next_retry_at: null,
        locked_until: null,
        updated_at: ts,
      }, null);
      await syncParentReminderStatus(row, 'cancelled');
      return { outcome: 'cancelled', emailStatus: 'cancelled', reason: elig.reason };
    }
  }

  const payload = parsePayload(row.payload_json) || {};
  const rendered = templates.buildTemplateByKind(payload.templateKind, {
    ...(payload.templateData || {}),
    linkPath: payload.linkPath || '/training',
    subject: row.subject,
  });

  const sender = sendFn || mail.sendNotificationEmail;
  const attemptNo = Number(row.attempt_count || 0) + 1;
  const attemptTs = nowSql(now);

  try {
    const info = await sender({
      to: row.recipient_email,
      title: payload.title || rendered.subject,
      linkPath: payload.linkPath || '/training',
      subject: rendered.subject,
      text: rendered.text,
      html: rendered.html,
    });
    const doneTs = nowSql();
    await db.update(TABLE, { id: row.id }, {
      status: 'sent',
      attempt_count: attemptNo,
      last_attempt_at: attemptTs,
      next_retry_at: null,
      failure_reason: null,
      provider_message_id: info?.messageId ? String(info.messageId).slice(0, 255) : null,
      sent_at: doneTs,
      locked_until: null,
      updated_at: doneTs,
    }, null);
    await syncParentReminderStatus(row, 'sent');
    await audit(req, {
      action: 'email_delivery.sent',
      organisationId: row.organisation_id,
      entityType: 'email_delivery',
      entityId: row.id,
      metadata: {
        notificationType: row.notification_type,
        recipientRole: row.recipient_role,
        attemptCount: attemptNo,
        transport: info?.transport || null,
      },
    }, null).catch(() => {});
    return { outcome: 'sent', emailStatus: 'sent', messageId: info?.messageId || null };
  } catch (err) {
    const reason = sanitizeFailureReason(err);
    const maxTry = Math.max(1, Number(row.max_attempts || cfg.maxAttempts));
    const willRetry = attemptNo < maxTry;
    const nextRetryAt = willRetry ? nowSql(computeNextRetryAt(attemptNo, now, cfg)) : null;
    const nextStatus = willRetry ? 'retry_scheduled' : 'failed';
    const failTs = nowSql();

    await db.update(TABLE, { id: row.id }, {
      status: nextStatus,
      attempt_count: attemptNo,
      last_attempt_at: attemptTs,
      next_retry_at: nextRetryAt,
      failure_reason: reason,
      locked_until: null,
      updated_at: failTs,
    }, null);

    await audit(req, {
      action: willRetry ? 'email_delivery.retry_scheduled' : 'email_delivery.failed',
      organisationId: row.organisation_id,
      entityType: 'email_delivery',
      entityId: row.id,
      metadata: {
        notificationType: row.notification_type,
        recipientRole: row.recipient_role,
        attemptCount: attemptNo,
        maxAttempts: maxTry,
        errorCode: String(err?.code || err?.name || 'MAIL_ERROR').slice(0, 50),
      },
    }, null).catch(() => {});

    console.error('[email-delivery] send_failed', {
      deliveryId: row.id,
      notificationType: row.notification_type,
      attemptCount: attemptNo,
      nextStatus,
      errorCode: String(err?.code || err?.name || 'MAIL_ERROR').slice(0, 50),
    });
    return { outcome: nextStatus, emailStatus: 'failed', error: reason, nextRetryAt: nextRetryAt ? toIso(nextRetryAt) : null };
  }
}

/**
 * Create a tracked email delivery row (idempotent via UNIQUE idempotencyKey) and optionally
 * attempt immediate delivery. Never fakes success when email is disabled, opted out, or fails.
 */
async function enqueueAndAttemptDelivery({
  organisationId,
  notificationType,
  recipientUserId = null,
  recipientEmail = null,
  recipientRole = 'learner',
  entityType,
  entityId,
  certificateId = null,
  assignmentId = null,
  courseId = null,
  idempotencyKey,
  scheduledFor = new Date(),
  maxAttempts = null,
  templateKind,
  templateData = {},
  linkPath = '/training',
  title = null,
  respectEmailPreferences = false,
  attemptImmediately = true,
  sendFn = null,
  req = null,
  now = new Date(),
}) {
  const cfg = readRetryConfig(process.env);
  const effectiveMax = Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : cfg.maxAttempts;
  const rendered = templates.buildTemplateByKind(templateKind, { ...templateData, linkPath, title });
  const nowStr = nowSql(now);
  const schedStr = nowSql(scheduledFor instanceof Date ? scheduledFor : new Date(scheduledFor));

  let skipReason = null;
  if (!notificationService.isEmailEnabledForType(notificationType)) {
    skipReason = 'not_enabled';
  } else if (recipientUserId && respectEmailPreferences) {
    const optedOut = await notificationService.emailOptedOutUserIds(null, [recipientUserId], notificationType);
    if (optedOut.has(recipientUserId)) skipReason = 'opted_out';
  }

  let resolvedEmail = recipientEmail ? String(recipientEmail).trim().toLowerCase() : null;
  if (!skipReason && !resolvedEmail && recipientUserId) {
    const user = await db.findOne('ct_users', { id: recipientUserId }, null, { columns: ['id', 'status', 'email'] });
    if (!user || user.status !== 'active' || !user.email) skipReason = 'no_address';
    else resolvedEmail = user.email;
  }
  if (!skipReason && !resolvedEmail) skipReason = 'no_address';

  const row = {
    id: newId(),
    organisation_id: organisationId,
    notification_type: notificationType,
    recipient_user_id: recipientUserId,
    recipient_email: resolvedEmail,
    recipient_role: recipientRole,
    subject: rendered.subject.slice(0, 255),
    entity_type: entityType,
    entity_id: entityId,
    certificate_id: certificateId,
    assignment_id: assignmentId,
    course_id: courseId,
    idempotency_key: String(idempotencyKey).slice(0, 160),
    scheduled_for: schedStr,
    status: skipReason ? 'skipped' : 'pending',
    skip_reason: skipReason,
    attempt_count: 0,
    max_attempts: effectiveMax,
    last_attempt_at: null,
    next_retry_at: null,
    failure_reason: null,
    provider_message_id: null,
    sent_at: null,
    locked_until: null,
    payload_json: JSON.stringify({ templateKind, templateData, linkPath, title: title || rendered.subject }),
    created_at: nowStr,
    updated_at: nowStr,
  };

  try {
    await db.insert(TABLE, row, null);
  } catch (err) {
    if (db.isDuplicateKeyError(err)) {
      const existing = await db.findOne(TABLE, { idempotency_key: row.idempotency_key }, null);
      return {
        deliveryId: existing?.id || null,
        duplicate: true,
        outcome: existing?.status || 'skipped',
        emailStatus: existing?.status === 'sent'
          ? 'sent'
          : (existing?.status === 'skipped' ? existing.skip_reason : (existing?.status === 'cancelled' ? 'cancelled' : 'failed')),
      };
    }
    throw err;
  }

  if (skipReason) {
    return { deliveryId: row.id, duplicate: false, outcome: 'skipped', emailStatus: skipReason };
  }

  if (!attemptImmediately || schedStr > nowStr) {
    return { deliveryId: row.id, duplicate: false, outcome: 'pending', emailStatus: 'pending' };
  }

  const claimed = await claimDeliveryRow(row.id, now);
  if (!claimed) {
    return { deliveryId: row.id, duplicate: false, outcome: 'processing', emailStatus: 'processing' };
  }
  const result = await executeClaimedDelivery(row, { now, req, sendFn, checkEligibility: false });
  return { deliveryId: row.id, duplicate: false, ...result };
}

/** Batch worker for `email_delivery_retry` cron job. */
async function processDueEmailRetries({ now = new Date(), batchSize, req = null, sendFn = null } = {}) {
  const cfg = readRetryConfig(process.env);
  const limit = Number.isInteger(batchSize) && batchSize > 0 ? Math.min(batchSize, 500) : cfg.batchSize;
  const nowStr = nowSql(now);

  const summary = {
    checked: 0,
    sent: 0,
    retryScheduled: 0,
    failed: 0,
    cancelled: 0,
    skippedLocked: 0,
  };

  const rows = await db.query(sql`
    SELECT * FROM ct_email_deliveries
    WHERE (
      (status IN ('pending', 'retry_scheduled') AND scheduled_for <= ${nowStr} AND (next_retry_at IS NULL OR next_retry_at <= ${nowStr}))
      OR (status = 'processing' AND (locked_until IS NULL OR locked_until < ${nowStr}))
    )
    ORDER BY next_retry_at IS NOT NULL, next_retry_at ASC, scheduled_for ASC, id ASC
    LIMIT ${limit}`, null);

  for (const row of rows) {
    summary.checked += 1;
    const claimed = await claimDeliveryRow(row.id, now);
    if (!claimed) {
      summary.skippedLocked += 1;
      continue;
    }
    const res = await executeClaimedDelivery(row, { now, req, sendFn, checkEligibility: true });
    if (res.outcome === 'sent') summary.sent += 1;
    else if (res.outcome === 'retry_scheduled') summary.retryScheduled += 1;
    else if (res.outcome === 'cancelled') summary.cancelled += 1;
    else summary.failed += 1;
  }

  return summary;
}

/** Authorised manual retry for a failed or retry_scheduled delivery. Never resends already-sent emails. */
async function manualRetryDelivery(req, deliveryId, { sendFn = null } = {}) {
  const row = await db.first(sql`SELECT * FROM ct_email_deliveries
    WHERE id = ${deliveryId} AND ${orgScope(req.scope, 'organisation_id')} LIMIT 1`, null);
  if (!row) throw AppError.notFound('Email delivery record not found');

  if (row.status === 'sent') throw AppError.conflict('This email has already been delivered successfully');
  if (row.status === 'cancelled') throw AppError.conflict('A cancelled email delivery cannot be retried');
  if (row.status === 'skipped') throw AppError.conflict(`This email delivery was skipped (${row.skip_reason || 'policy'}) and cannot be retried`);

  const now = new Date();
  const nowStr = nowSql(now);
  if (row.status === 'processing' && row.locked_until && row.locked_until >= nowStr) {
    throw AppError.conflict('This email delivery is currently being processed');
  }

  // If terminal failure already reached max_attempts, allow one explicit operator retry attempt.
  if (Number(row.attempt_count || 0) >= Number(row.max_attempts || 5)) {
    await db.update(TABLE, { id: row.id }, {
      max_attempts: Number(row.attempt_count || 0) + 1,
      next_retry_at: nowStr,
      updated_at: nowStr,
    }, null);
    row.max_attempts = Number(row.attempt_count || 0) + 1;
  }

  const claimed = await claimDeliveryRow(row.id, now, { allowFailedManual: true });
  if (!claimed) throw AppError.conflict('Could not acquire retry lock for this email delivery');

  await audit(req, {
    action: 'email_delivery.manual_retry_requested',
    organisationId: row.organisation_id,
    entityType: 'email_delivery',
    entityId: row.id,
    metadata: { notificationType: row.notification_type, previousStatus: row.status },
  }, null);

  await executeClaimedDelivery(row, { now, req, sendFn, checkEligibility: true });
  return getDelivery(req.scope, deliveryId);
}

// ---- Query / Monitoring APIs --------------------------------------------------------------------

const DELIVERY_SELECT = sql`
  ed.id, ed.organisation_id, o.name AS organisation_name, ed.notification_type,
  ed.recipient_user_id, u.full_name AS recipient_name, ed.recipient_email, ed.recipient_role,
  ed.subject, ed.entity_type, ed.entity_id, ed.certificate_id, ed.assignment_id, ed.course_id,
  co.title AS course_title, ed.scheduled_for, ed.status, ed.skip_reason, ed.attempt_count,
  ed.max_attempts, ed.last_attempt_at, ed.next_retry_at, ed.failure_reason, ed.provider_message_id,
  ed.sent_at, ed.created_at, ed.updated_at`;

const DELIVERY_FROM = sql`ct_email_deliveries ed
  JOIN ct_organisations o ON o.id = ed.organisation_id
  LEFT JOIN ct_users u ON u.id = ed.recipient_user_id
  LEFT JOIN ct_courses co ON co.id = ed.course_id`;

async function listDeliveries(scope, query, { forceFailed = false, maskEmail = true } = {}) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const statusCond = forceFailed
    ? sql`ed.status IN ('failed', 'retry_scheduled')`
    : (query.status ? sql`ed.status = ${query.status}` : empty);

  const filter = db.and(
    orgScope(scope, 'ed.organisation_id'),
    query.organisationId ? sql`ed.organisation_id = ${query.organisationId}` : empty,
    statusCond,
    query.notificationType ? sql`ed.notification_type = ${query.notificationType}` : empty,
    query.recipientRole ? sql`ed.recipient_role = ${query.recipientRole}` : empty,
    query.certificateId ? sql`ed.certificate_id = ${query.certificateId}` : empty,
    query.assignmentId ? sql`ed.assignment_id = ${query.assignmentId}` : empty,
    query.courseId ? sql`ed.course_id = ${query.courseId}` : empty,
    query.from ? sql`ed.created_at >= ${`${query.from} 00:00:00.000`}` : empty,
    query.to ? sql`ed.created_at <= ${`${query.to} 23:59:59.999`}` : empty,
  );
  const { rows, meta } = await db.paginate({
    select: DELIVERY_SELECT,
    from: DELIVERY_FROM,
    filter,
    orderBy: sql`ed.created_at DESC, ed.id DESC`,
  }, { page: query.page, pageSize: query.pageSize });
  return { data: rows.map((r) => deliveryToApi(r, { maskEmail })), meta };
}

async function getDelivery(scope, deliveryId, { maskEmail = true } = {}) {
  const row = await db.first(sql`SELECT ${DELIVERY_SELECT} FROM ${DELIVERY_FROM}
    WHERE ed.id = ${deliveryId} AND ${orgScope(scope, 'ed.organisation_id')} LIMIT 1`, null);
  if (!row) throw AppError.notFound('Email delivery record not found');
  return deliveryToApi(row, { maskEmail });
}

async function notificationsSummary(scope, query = {}, { includeMailStatus = false } = {}) {
  if (query.organisationId) assertOrgInScope(scope, query.organisationId);
  const orgFilter = db.and(
    orgScope(scope, 'organisation_id'),
    query.organisationId ? sql`organisation_id = ${query.organisationId}` : empty,
  );
  const [emailRows, pdfRows, certReminderRows, assignReminderRows] = await Promise.all([
    db.query(sql`SELECT status, COUNT(*) AS n FROM ct_email_deliveries WHERE ${orgFilter} GROUP BY status`),
    db.query(sql`SELECT pdf_status AS status, COUNT(*) AS n FROM ct_certificates WHERE ${orgFilter} AND revoked_at IS NULL GROUP BY pdf_status`),
    db.query(sql`SELECT status, COUNT(*) AS n FROM ct_certificate_reminders WHERE ${orgFilter} GROUP BY status`),
    db.query(sql`SELECT status, COUNT(*) AS n FROM ct_training_assignment_reminders WHERE ${orgFilter} GROUP BY status`),
  ]);
  const mapCounts = (rows, keys) => {
    const map = Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
    return Object.fromEntries(keys.map((k) => [k, map[k] || 0]));
  };
  const result = {
    emailDeliveries: mapCounts(emailRows, ['pending', 'processing', 'sent', 'retry_scheduled', 'failed', 'skipped', 'cancelled']),
    certificatePdfs: mapCounts(pdfRows, ['pending', 'processing', 'generated', 'failed']),
    certificateReminders: mapCounts(certReminderRows, ['processing', 'sent', 'failed', 'cancelled']),
    assignmentReminders: mapCounts(assignReminderRows, ['processing', 'sent', 'failed', 'cancelled']),
  };
  if (includeMailStatus) {
    result.mailConfiguration = mail.getMailConfigurationStatus();
  }
  return result;
}

module.exports = {
  TABLE,
  readRetryConfig,
  computeNextRetryAt,
  sanitizeFailureReason,
  deliveryToApi,
  enqueueAndAttemptDelivery,
  processDueEmailRetries,
  manualRetryDelivery,
  listDeliveries,
  getDelivery,
  notificationsSummary,
};
