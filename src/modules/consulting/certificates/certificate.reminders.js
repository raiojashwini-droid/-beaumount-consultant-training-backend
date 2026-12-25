'use strict';

/**
 * D1-MP6 automatic renewal reminders.
 *
 * One run (`runCertificateReminders`) is safe to execute repeatedly and from several instances:
 *  - Each (certificate, recipient, offset, expiry date) has one row in ct_certificate_reminders with a
 *    UNIQUE key. The insert is the claim: a second run or instance gets a duplicate-key error and skips.
 *  - Failed or stale rows are retried by an atomic conditional UPDATE, so only one runner takes each row.
 *  - Each candidate is processed in its own try/catch: one failing learner never stops the batch.
 *  - Work is bounded by CERTIFICATE_REMINDER_BATCH_SIZE per offset, so the table is never scanned whole.
 *  - Emails are sent only through the existing notification/mail modules and recorded with their outcome.
 *    The email outcome is recorded as "sent" only when the mail transport resolved without error.
 *  - D1-MP10: a recipient who explicitly turned this email type off in their preferences gets the
 *    in-app notification only; the row records email_status 'opted_out'.
 */

const db = require('../../../database/db');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql } = require('../../../core/utils');
const notificationService = require('../notifications/notification.service');
const emailDelivery = require('../notifications/email-delivery.service');
const lifecycle = require('./certificate.lifecycle');
const { NOTIFY_TYPE } = require('./certificate.service');

const { sql } = db;

const LOCK_MINUTES = 10;
const CERT_LINK = '/training';

const TITLE = {
  [NOTIFY_TYPE.expiring]: 'A training certificate expires soon',
  [NOTIFY_TYPE.expired]: 'A training certificate expires today',
  [NOTIFY_TYPE.overdue]: 'Training renewal is overdue',
};

/** Notification type for a reminder, from its offset: before expiry / on expiry day / after expiry. */
function typeForOffset(offsetDays) {
  if (offsetDays > 0) return NOTIFY_TYPE.expiring;
  if (offsetDays === 0) return NOTIFY_TYPE.expired;
  return NOTIFY_TYPE.overdue;
}

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

/**
 * Deliver one reminder: in-app notification first, then email. Records the outcome on the row.
 * Returns 'sent' | 'failed' | 'skipped'.
 */
async function deliverRow(row, { req = null, summary, today }) {
  const type = row.notification_type;
  try {
    const res = await notificationService.notify(null, {
      userIds: [row.recipient_user_id],
      organisationId: row.organisation_id,
      type,
      // One notification per reminder row, so two reminders for one certificate never dedupe each other.
      sourceId: row.id,
      title: TITLE[type],
      linkPath: CERT_LINK,
      dedupeDate: today,
      deferEmail: true,
      respectEmailPreferences: true,
    });

    // D1-MP11: load certificate metadata for branded HTML/text reminder template & tracked delivery.
    const meta = await db.first(sql`
      SELECT c.certificate_number, c.course_id, co.title AS course_title, o.name AS organisation_name,
             u.full_name AS recipient_name, u.email AS recipient_email
      FROM ct_certificates c
      LEFT JOIN ct_courses co ON co.id = c.course_id
      LEFT JOIN ct_organisations o ON o.id = c.organisation_id
      LEFT JOIN ct_users u ON u.id = ${row.recipient_user_id}
      WHERE c.id = ${row.certificate_id}
      LIMIT 1`, null);

    const delivery = await emailDelivery.enqueueAndAttemptDelivery({
      organisationId: row.organisation_id,
      notificationType: type,
      recipientUserId: row.recipient_user_id,
      recipientEmail: meta?.recipient_email || null,
      recipientRole: row.recipient_role,
      entityType: 'certificate_reminder',
      entityId: row.id,
      certificateId: row.certificate_id,
      courseId: meta?.course_id || null,
      idempotencyKey: `cert_reminder:${row.id}`,
      scheduledFor: new Date(),
      templateKind: type === NOTIFY_TYPE.overdue ? 'training_renewal' : 'certificate_expiry',
      linkPath: CERT_LINK,
      title: TITLE[type],
      respectEmailPreferences: true,
      attemptImmediately: true,
      req,
      templateData: {
        recipientName: meta?.recipient_name || null,
        recipientRole: row.recipient_role,
        organisationName: meta?.organisation_name || null,
        courseTitle: meta?.course_title || 'Training Course',
        certificateNumber: meta?.certificate_number || null,
        expiresOn: row.expiry_date,
        offsetDays: row.offset_days,
      },
    });

    let emailStatus;
    if (delivery.outcome === 'sent') {
      emailStatus = 'sent';
    } else if (delivery.outcome === 'skipped') {
      emailStatus = ['not_enabled', 'opted_out', 'no_address'].includes(delivery.emailStatus)
        ? delivery.emailStatus
        : 'not_enabled';
    } else {
      emailStatus = 'failed';
    }
    // Preserve D1-MP6 contract: when the in-app reminder row succeeds, status stays 'sent';
    // failed emails are tracked and retried independently by ct_email_deliveries / email_delivery_retry.
    void res;

    await db.update('ct_certificate_reminders', { id: row.id }, {
      status: 'sent',
      in_app_created: true,
      email_status: emailStatus,
      attempts: Number(row.attempts || 0) + 1,
      last_error: null,
      locked_until: null,
      processed_at: nowSql(),
      updated_at: nowSql(),
    }, null);
    await audit(req, {
      action: 'certificate.reminder_sent',
      organisationId: row.organisation_id,
      entityType: 'certificate_reminder',
      entityId: row.id,
      metadata: { offsetDays: row.offset_days, recipientRole: row.recipient_role, emailStatus },
    }, null);
    summary.sent += 1;
    if (emailStatus === 'sent') summary.emailSent += 1;
    else if (emailStatus === 'failed') summary.emailFailed += 1;
    else if (emailStatus === 'no_address') summary.emailNoAddress += 1;
    else if (emailStatus === 'opted_out') summary.emailOptedOut += 1;
    return 'sent';
  } catch (err) {
    const code = String(err?.code || 'REMINDER_ERROR').slice(0, 200);
    await db.update('ct_certificate_reminders', { id: row.id }, {
      status: 'failed',
      attempts: Number(row.attempts || 0) + 1,
      last_error: code,
      locked_until: null,
      updated_at: nowSql(),
    }, null);
    await audit(req, {
      action: 'certificate.reminder_failed',
      organisationId: row.organisation_id,
      entityType: 'certificate_reminder',
      entityId: row.id,
      metadata: { offsetDays: row.offset_days, recipientRole: row.recipient_role, code },
    }, null);
    summary.failed += 1;
    return 'failed';
  }
}

/** Claim a brand-new reminder (insert is the claim). Returns the row, or null when already claimed. */
async function claimNew({ cert, recipientUserId, recipientRole, offsetDays, expiryDate, today, now }) {
  const row = {
    id: newId(),
    organisation_id: cert.organisation_id,
    certificate_id: cert.id,
    recipient_user_id: recipientUserId,
    recipient_role: recipientRole,
    offset_days: offsetDays,
    expiry_date: expiryDate,
    due_date: today,
    notification_type: typeForOffset(offsetDays),
    status: 'processing',
    in_app_created: false,
    email_status: null,
    attempts: 0,
    last_error: null,
    locked_until: addMinutes(now, LOCK_MINUTES),
    processed_at: null,
    created_at: nowSql(now),
    updated_at: nowSql(now),
  };
  try {
    await db.insert('ct_certificate_reminders', row, null);
    return row;
  } catch (err) {
    if (db.isDuplicateKeyError(err)) return null;
    throw err;
  }
}

/** Retry claim: only one runner can move a failed or stale row back to processing. */
async function claimExisting(row, now) {
  const changed = await db.execute(sql`UPDATE ct_certificate_reminders
    SET status = 'processing', locked_until = ${addMinutes(now, LOCK_MINUTES)}, updated_at = ${nowSql(now)}
    WHERE id = ${row.id} AND (status = 'failed' OR (status = 'processing' AND locked_until < ${nowSql(now)}))`, null);
  return Number(changed) > 0;
}

/** Stop pending reminders for certificates that were revoked or renewed since they were claimed. */
async function cancelStaleReminders(now) {
  const changed = await db.execute(sql`UPDATE ct_certificate_reminders r
    JOIN ct_certificates c ON c.id = r.certificate_id
    SET r.status = 'cancelled', r.locked_until = NULL, r.updated_at = ${nowSql(now)}
    WHERE r.status IN ('processing', 'failed')
      AND (c.revoked_at IS NOT NULL OR c.superseded_by_certificate_id IS NOT NULL)`, null);
  return Number(changed) || 0;
}

/** Candidates whose expiry falls exactly on `expiryDate` and who still hold a current certificate. */
function candidatesFor(expiryDate, limit) {
  return db.query(sql`
    SELECT c.id, c.organisation_id, c.user_id, c.expiry_date
    FROM ct_certificates c
    WHERE c.expiry_date = ${expiryDate}
      AND c.revoked_at IS NULL
      AND c.superseded_by_certificate_id IS NULL
      AND c.user_id IS NOT NULL
    ORDER BY c.id ASC
    LIMIT ${Number(limit)}`, null);
}

/** Learner plus the organisation's client admins, directors and training coordinators. */
async function recipientsFor(cert) {
  const managers = await notificationService.clientRecipientsForOrg(null, cert.organisation_id, {
    projectId: null,
    allowManagerOrgWide: false,
    includeTrainingCoord: true,
  });
  const list = [{ userId: cert.user_id, role: 'learner' }];
  for (const id of managers) {
    if (id !== cert.user_id) list.push({ userId: id, role: 'manager' });
  }
  return list;
}

async function processCandidate(cert, { offsetDays, expiryDate, today, now, summary, req }) {
  const recipients = await recipientsFor(cert);
  for (const r of recipients) {
    const claimed = await claimNew({
      cert,
      recipientUserId: r.userId,
      recipientRole: r.role,
      offsetDays,
      expiryDate,
      today,
      now,
    });
    if (!claimed) {
      summary.skipped += 1;
      continue;
    }
    summary.created += 1;
    if (offsetDays === 0 && r.role === 'learner') {
      await audit(req, {
        action: 'certificate.expiry_detected',
        organisationId: cert.organisation_id,
        entityType: 'training_certificate',
        entityId: cert.id,
        metadata: { expiryDate },
      }, null);
    }
    await deliverRow(claimed, { req, summary, today });
  }
}

/**
 * One reminder run. `config` comes from readReminderConfig(); `today` defaults to the UTC date.
 * Returns a summary object (no personal data) for logging.
 */
async function runCertificateReminders({
  config = lifecycle.readReminderConfig(process.env),
  today = todaySql(),
  now = new Date(),
  req = null,
  mode = 'all',
} = {}) {
  const summary = {
    today,
    mode,
    offsets: config.offsets,
    overdueFollowupDays: config.overdueFollowupDays,
    cancelled: 0,
    created: 0,
    sent: 0,
    emailSent: 0,
    emailFailed: 0,
    emailNoAddress: 0,
    emailOptedOut: 0,
    failed: 0,
    skipped: 0,
    retried: 0,
    errors: 0,
  };

  summary.cancelled = await cancelStaleReminders(now);

  // Snapshot the retry set BEFORE processing, so a failure in this run is retried on the NEXT run.
  const retryRows = await db.query(sql`
    SELECT r.* FROM ct_certificate_reminders r
    JOIN ct_certificates c ON c.id = r.certificate_id
    WHERE ((r.status = 'failed' AND r.attempts < ${lifecycle.MAX_REMINDER_ATTEMPTS})
           OR (r.status = 'processing' AND r.locked_until < ${nowSql(now)}))
      AND c.revoked_at IS NULL AND c.superseded_by_certificate_id IS NULL
    ORDER BY r.updated_at ASC
    LIMIT ${Number(config.batchSize)}`, null);

  const targets = [];
  if (mode === 'all' || mode === 'expiry') {
    for (const offset of config.offsets) {
      targets.push({ offsetDays: offset, expiryDate: lifecycle.addDaysUtc(today, offset) });
    }
  }
  if ((mode === 'all' || mode === 'renewal') && config.overdueFollowupDays > 0) {
    const days = -config.overdueFollowupDays;
    targets.push({ offsetDays: days, expiryDate: lifecycle.addDaysUtc(today, days) });
  }

  for (const target of targets) {
    const candidates = await candidatesFor(target.expiryDate, config.batchSize);
    for (const cert of candidates) {
      try {
        await processCandidate(cert, { ...target, today, now, summary, req });
      } catch (err) {
        summary.errors += 1;
        console.error('[certificate-reminders] candidate_failed', { code: err?.code || 'REMINDER_ERROR' });
      }
    }
  }

  // Retry failed rows (bounded attempts) and rows left in processing by a crashed run.
  for (const row of retryRows) {
    try {
      if (!(await claimExisting(row, now))) continue;
      summary.retried += 1;
      await deliverRow(row, { req, summary, today });
    } catch (err) {
      summary.errors += 1;
      console.error('[certificate-reminders] retry_failed', { code: err?.code || 'REMINDER_ERROR' });
    }
  }

  return summary;
}

/**
 * D1-MP11 org-scoped manager compliance deadline digest.
 * Sends at most one summary email per manager per organisation per UTC day (idempotency key),
 * strictly isolating every organisation's data.
 */
async function runManagerComplianceDigest({
  today = todaySql(),
  now = new Date(),
  windowDays = 30,
  req = null,
} = {}) {
  const soonEnd = lifecycle.addDaysUtc(today, windowDays);
  const summary = {
    today,
    windowDays,
    organisationsChecked: 0,
    digestsSent: 0,
    digestsSkipped: 0,
    digestsFailed: 0,
  };

  const orgs = await db.query(sql`
    SELECT id, name FROM ct_organisations WHERE status <> 'archived' ORDER BY id ASC`, null);

  for (const org of orgs) {
    summary.organisationsChecked += 1;
    const [certAgg, assignAgg] = await Promise.all([
      db.first(sql`
        SELECT
          SUM(CASE WHEN expiry_date >= ${today} AND expiry_date <= ${soonEnd} THEN 1 ELSE 0 END) AS expiring_count,
          SUM(CASE WHEN expiry_date < ${today} THEN 1 ELSE 0 END) AS expired_count
        FROM ct_certificates
        WHERE organisation_id = ${org.id}
          AND revoked_at IS NULL
          AND superseded_by_certificate_id IS NULL
          AND expiry_date IS NOT NULL`, null),
      db.first(sql`
        SELECT COUNT(*) AS overdue_count
        FROM ct_training_assignments a
        JOIN ct_users u ON u.id = a.user_id AND u.status = 'active'
        WHERE a.organisation_id = ${org.id}
          AND a.assignment_type = 'mandatory'
          AND a.status IN ('not_started', 'in_progress')
          AND a.due_date IS NOT NULL
          AND a.due_date < ${today}`, null),
    ]);

    const expiringCertificates = Number(certAgg?.expiring_count || 0);
    const expiredCertificates = Number(certAgg?.expired_count || 0);
    const overdueAssignments = Number(assignAgg?.overdue_count || 0);
    if (!expiringCertificates && !expiredCertificates && !overdueAssignments) continue;

    const managerIds = await notificationService.clientRecipientsForOrg(null, org.id, {
      projectId: null,
      allowManagerOrgWide: false,
      includeTrainingCoord: true,
    });
    if (!managerIds.length) continue;

    const managerUsers = await db.findMany('ct_users', { id: managerIds, status: 'active' }, null, {
      columns: ['id', 'full_name', 'email'],
    });
    const notificationType = overdueAssignments > 0 ? 'training.assignment_overdue_escalation' : NOTIFY_TYPE.expiring;

    const highlights = [];
    if (overdueAssignments > 0) {
      highlights.push(`${overdueAssignments} mandatory training assignment${overdueAssignments === 1 ? '' : 's'} past due date.`);
    }
    if (expiredCertificates > 0) {
      highlights.push(`${expiredCertificates} certificate${expiredCertificates === 1 ? '' : 's'} expired and awaiting renewal.`);
    }
    if (expiringCertificates > 0) {
      highlights.push(`${expiringCertificates} certificate${expiringCertificates === 1 ? '' : 's'} expiring within ${windowDays} days.`);
    }

    for (const mgr of managerUsers) {
      const res = await emailDelivery.enqueueAndAttemptDelivery({
        organisationId: org.id,
        notificationType,
        recipientUserId: mgr.id,
        recipientEmail: mgr.email,
        recipientRole: 'manager',
        entityType: 'manager_digest',
        entityId: org.id,
        idempotencyKey: `mgr_digest:${org.id}:${mgr.id}:${today}`,
        scheduledFor: now,
        templateKind: 'manager_compliance',
        linkPath: CERT_LINK,
        respectEmailPreferences: true,
        attemptImmediately: true,
        req,
        now,
        templateData: {
          kind: 'digest',
          organisationName: org.name,
          recipientName: mgr.full_name,
          overdueAssignments,
          expiringCertificates,
          expiredCertificates,
          windowDays,
          asOf: today,
          highlights,
        },
      });
      if (res.duplicate || res.outcome === 'skipped') summary.digestsSkipped += 1;
      else if (res.outcome === 'sent') summary.digestsSent += 1;
      else summary.digestsFailed += 1;
    }
  }

  return summary;
}

module.exports = {
  runCertificateReminders,
  runManagerComplianceDigest,
  typeForOffset,
  TITLE,
};
