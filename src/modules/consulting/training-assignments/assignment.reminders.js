'use strict';

/**
 * D1-MP10 deadline reminders and overdue escalation for open training assignments.
 *
 * Same safety model as the D1-MP6 certificate reminders:
 *  - One row per (assignment, recipient, offset, due date) in ct_training_assignment_reminders with a
 *    UNIQUE key. The insert is the claim: a second run or instance gets a duplicate-key error and skips.
 *    A changed due date starts a new cycle; reminders of the old date are cancelled.
 *  - Failed or stale rows are retried by an atomic conditional UPDATE (one runner per row), at most
 *    MAX_REMINDER_ATTEMPTS times. The in-app notification is created once (in_app_created), so a retry
 *    only re-attempts the email.
 *  - Each candidate is isolated in its own try/catch; work is bounded by the batch size.
 *  - Before reminding, the assignment's progress is re-evaluated, so a learner who has just completed
 *    the course is not reminded.
 *  - Emails respect the operator switch (NOTIFICATION_EMAIL_TYPES) and the recipient's explicit opt-out.
 *    An email is recorded as "sent" only when the mail transport resolved without error.
 *
 * Recipients: the learner for every reminder; for MANDATORY assignments that are overdue, also the
 * organisation's client admins, directors and training coordinators, and the person who assigned the
 * training while they still have access to the organisation (escalation).
 */

const db = require('../../../database/db');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql } = require('../../../core/utils');
const notificationService = require('../notifications/notification.service');
const emailDelivery = require('../notifications/email-delivery.service');
const lifecycle = require('../certificates/certificate.lifecycle');
const progress = require('./assignment.progress');

const { sql } = db;

const TABLE = 'ct_training_assignment_reminders';
const LOCK_MINUTES = 10;
const MAX_ATTEMPTS = lifecycle.MAX_REMINDER_ATTEMPTS;
const LINK = '/training';
const DEFAULT_OFFSETS = [14, 7, 1, 0];
const DEFAULT_ESCALATION_DAYS = [1, 7, 14];
const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_RECONCILE_BATCH_SIZE = 500;

const TYPE = Object.freeze({
  dueSoon: 'training.assignment_due_soon',
  due: 'training.assignment_due',
  overdue: 'training.assignment_overdue',
  escalation: 'training.assignment_overdue_escalation',
});

const TITLE = Object.freeze({
  [TYPE.dueSoon]: 'A training assignment is due soon',
  [TYPE.due]: 'A training assignment is due today',
  [TYPE.overdue]: 'A training assignment is overdue',
  [TYPE.escalation]: 'A learner\'s mandatory training is overdue',
});

function addMinutes(date, minutes) {
  return new Date(date.getTime() + minutes * 60 * 1000);
}

/** "7,3,1,0" -> [7, 3, 1, 0]. Unset/empty -> fallback; values outside [min, max] are ignored. */
function parseDayList(raw, fallback, { min, max }) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [...fallback];
  return [...new Set(String(raw).split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= min && n <= max))];
}

function positiveInt(raw, fallback, max) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

/**
 * Configuration from environment values (read at call time):
 *   TRAINING_ASSIGNMENT_REMINDERS_ENABLED          default on
 *   TRAINING_ASSIGNMENT_REMINDER_OFFSETS_DAYS      days before the due date, 0 = due day (default 14,7,1,0)
 *   TRAINING_ASSIGNMENT_OVERDUE_ESCALATION_DAYS    days after the due date (default 1,7,14; "0" disables)
 *   TRAINING_ASSIGNMENT_REMINDER_BATCH_SIZE        max assignments per offset per run (default 200)
 *   TRAINING_ASSIGNMENT_RECONCILE_BATCH_SIZE       max open assignments re-evaluated per run (default 500)
 */
function readAssignmentReminderConfig(env = process.env) {
  return {
    enabled: ['1', 'true', 'yes'].includes(String(env.TRAINING_ASSIGNMENT_REMINDERS_ENABLED ?? '1').trim().toLowerCase()),
    offsets: parseDayList(env.TRAINING_ASSIGNMENT_REMINDER_OFFSETS_DAYS, DEFAULT_OFFSETS, { min: 0, max: 365 }).sort((a, b) => b - a),
    overdueEscalationDays: parseDayList(env.TRAINING_ASSIGNMENT_OVERDUE_ESCALATION_DAYS, DEFAULT_ESCALATION_DAYS, { min: 1, max: 365 })
      .sort((a, b) => a - b),
    batchSize: positiveInt(env.TRAINING_ASSIGNMENT_REMINDER_BATCH_SIZE, DEFAULT_BATCH_SIZE, 5000),
    reconcileBatchSize: positiveInt(env.TRAINING_ASSIGNMENT_RECONCILE_BATCH_SIZE, DEFAULT_RECONCILE_BATCH_SIZE, 20000),
  };
}

/** Notification type for a learner reminder: before the due date / on it / after it. */
function learnerTypeForOffset(offsetDays) {
  if (offsetDays > 0) return TYPE.dueSoon;
  if (offsetDays === 0) return TYPE.due;
  return TYPE.overdue;
}

/** Whether the person who assigned the training can still see this organisation. */
async function assignerStillHasAccess(assignment) {
  if (!assignment.assigned_by) return false;
  const user = await db.findOne('ct_users', { id: assignment.assigned_by });
  if (!user || user.status !== 'active') return false;
  if (user.user_type === 'client') {
    return Boolean(await db.findOne('ct_memberships', { user_id: user.id, organisation_id: assignment.organisation_id }));
  }
  if (user.staff_role === 'super_admin' || user.staff_role === 'admin') return true;
  return Boolean(await db.findOne('ct_staff_assignments', { user_id: user.id, organisation_id: assignment.organisation_id }));
}

async function escalationRecipients(assignment) {
  const ids = new Set(await notificationService.clientRecipientsForOrg(null, assignment.organisation_id, {
    projectId: null,
    allowManagerOrgWide: false,
    includeTrainingCoord: true,
  }));
  if (await assignerStillHasAccess(assignment)) ids.add(assignment.assigned_by);
  ids.delete(assignment.user_id);
  return [...ids];
}

async function claimNew({ assignment, recipientUserId, recipientRole, offsetDays, type, today, now }) {
  const row = {
    id: newId(),
    organisation_id: assignment.organisation_id,
    assignment_id: assignment.id,
    recipient_user_id: recipientUserId,
    recipient_role: recipientRole,
    offset_days: offsetDays,
    due_date: assignment.due_date,
    run_date: today,
    notification_type: type,
    status: 'processing',
    in_app_created: false,
    email_status: null,
    attempts: 0,
    last_error: null,
    locked_until: nowSql(addMinutes(now, LOCK_MINUTES)),
    processed_at: null,
    created_at: nowSql(now),
    updated_at: nowSql(now),
  };
  try {
    await db.insert(TABLE, row, null);
    return row;
  } catch (err) {
    if (db.isDuplicateKeyError(err)) return null;
    throw err;
  }
}

async function claimExisting(row, now) {
  const changed = await db.execute(sql`UPDATE ct_training_assignment_reminders
    SET status = 'processing', locked_until = ${nowSql(addMinutes(now, LOCK_MINUTES))}, updated_at = ${nowSql(now)}
    WHERE id = ${row.id} AND (status = 'failed' OR (status = 'processing' AND locked_until < ${nowSql(now)}))`, null);
  return Number(changed) > 0;
}

/** Pending reminders whose assignment closed or whose due date changed are cancelled (history kept). */
async function cancelStaleReminders(now) {
  const changed = await db.execute(sql`UPDATE ct_training_assignment_reminders r
    JOIN ct_training_assignments a ON a.id = r.assignment_id
    SET r.status = 'cancelled', r.locked_until = NULL, r.updated_at = ${nowSql(now)}
    WHERE r.status IN ('processing', 'failed')
      AND (a.status NOT IN ('not_started', 'in_progress') OR a.due_date IS NULL OR a.due_date <> r.due_date)`, null);
  return Number(changed) || 0;
}

async function sendEmail(row, assignment = null) {
  const type = row.notification_type;
  const meta = await db.first(sql`
    SELECT co.title AS course_title, o.name AS organisation_name,
           u.full_name AS recipient_name, u.email AS recipient_email
    FROM ct_training_assignments a
    LEFT JOIN ct_courses co ON co.id = a.course_id
    LEFT JOIN ct_organisations o ON o.id = a.organisation_id
    LEFT JOIN ct_users u ON u.id = ${row.recipient_user_id}
    WHERE a.id = ${row.assignment_id}
    LIMIT 1`, null);

  const isEscalation = type === TYPE.escalation;
  const eventKind = type === TYPE.due ? 'due' : (type === TYPE.overdue ? 'overdue' : 'due_soon');
  const delivery = await emailDelivery.enqueueAndAttemptDelivery({
    organisationId: row.organisation_id,
    notificationType: type,
    recipientUserId: row.recipient_user_id,
    recipientEmail: meta?.recipient_email || null,
    recipientRole: row.recipient_role,
    entityType: 'training_assignment_reminder',
    entityId: row.id,
    assignmentId: row.assignment_id,
    courseId: assignment?.course_id || null,
    idempotencyKey: `assignment_reminder:${row.id}`,
    scheduledFor: new Date(),
    templateKind: isEscalation ? 'manager_compliance' : 'mandatory_training',
    linkPath: LINK,
    title: TITLE[type],
    respectEmailPreferences: true,
    attemptImmediately: true,
    templateData: isEscalation
      ? {
          kind: 'escalation',
          recipientName: meta?.recipient_name || null,
          organisationName: meta?.organisation_name || null,
          courseTitle: meta?.course_title || 'Mandatory Training',
          dueDate: row.due_date,
          offsetDays: row.offset_days,
        }
      : {
          eventKind,
          recipientName: meta?.recipient_name || null,
          courseTitle: meta?.course_title || 'Training Course',
          assignmentType: assignment?.assignment_type || 'mandatory',
          priority: assignment?.priority || 'normal',
          dueDate: row.due_date,
          offsetDays: row.offset_days,
        },
  });

  if (delivery.outcome === 'sent') return 'sent';
  if (delivery.outcome === 'skipped') {
    return ['not_enabled', 'opted_out', 'no_address'].includes(delivery.emailStatus)
      ? delivery.emailStatus
      : 'not_enabled';
  }
  return 'failed';
}

const EMAIL_COUNTER = {
  sent: 'emailSent', failed: 'emailFailed', no_address: 'emailNoAddress', opted_out: 'emailOptedOut', not_enabled: 'emailNotEnabled',
};

/** Deliver one reminder row: in-app first (once), then email. Returns 'sent' | 'failed' | 'cancelled'. */
async function deliverRow(row, { summary, req = null }) {
  const now = new Date();
  try {
    const assignment = await db.findOne('ct_training_assignments', { id: row.assignment_id });
    if (!assignment || !progress.OPEN_STATUSES.includes(assignment.status) || assignment.due_date !== row.due_date) {
      await db.update(TABLE, { id: row.id }, { status: 'cancelled', locked_until: null, updated_at: nowSql(now) }, null);
      summary.cancelled += 1;
      return 'cancelled';
    }
    if (!row.in_app_created) {
      await notificationService.notify(null, {
        userIds: [row.recipient_user_id],
        organisationId: row.organisation_id,
        type: row.notification_type,
        // One notification per reminder row, so reminders of different offsets never dedupe each other.
        sourceId: row.id,
        title: TITLE[row.notification_type],
        linkPath: LINK,
        dedupeDate: row.run_date,
        deferEmail: true,
      });
      await db.update(TABLE, { id: row.id }, { in_app_created: true, updated_at: nowSql() }, null);
    }
    const emailStatus = await sendEmail(row, assignment);
    const failedEmail = emailStatus === 'failed';
    await db.update(TABLE, { id: row.id }, {
      status: failedEmail ? 'failed' : 'sent',
      email_status: emailStatus,
      attempts: Number(row.attempts || 0) + 1,
      last_error: failedEmail ? 'EMAIL_SEND_FAILED' : null,
      locked_until: null,
      processed_at: nowSql(),
      updated_at: nowSql(),
    }, null);
    await audit(req, {
      action: failedEmail ? 'training.assignment_reminder_failed' : 'training.assignment_reminder_sent',
      organisationId: row.organisation_id,
      entityType: 'training_assignment_reminder',
      entityId: row.id,
      metadata: { assignmentId: row.assignment_id, offsetDays: row.offset_days, recipientRole: row.recipient_role, emailStatus },
    }, null);
    summary[EMAIL_COUNTER[emailStatus]] += 1;
    if (failedEmail) {
      summary.failed += 1;
      return 'failed';
    }
    summary.sent += 1;
    return 'sent';
  } catch (err) {
    const code = String(err?.code || 'REMINDER_ERROR').slice(0, 200);
    await db.update(TABLE, { id: row.id }, {
      status: 'failed',
      attempts: Number(row.attempts || 0) + 1,
      last_error: code,
      locked_until: null,
      updated_at: nowSql(),
    }, null);
    await audit(req, {
      action: 'training.assignment_reminder_failed',
      organisationId: row.organisation_id,
      entityType: 'training_assignment_reminder',
      entityId: row.id,
      metadata: { assignmentId: row.assignment_id, offsetDays: row.offset_days, recipientRole: row.recipient_role, code },
    }, null);
    summary.failed += 1;
    return 'failed';
  }
}

/** Open assignments due on `dueDate` that have no learner reminder yet for this offset (bounded). */
function candidatesFor(dueDate, offsetDays, limit) {
  return db.query(sql`
    SELECT a.id
    FROM ct_training_assignments a
    JOIN ct_users u ON u.id = a.user_id AND u.status = 'active'
    WHERE a.status IN ('not_started', 'in_progress') AND a.due_date = ${dueDate}
      AND NOT EXISTS (SELECT 1 FROM ct_training_assignment_reminders r
        WHERE r.assignment_id = a.id AND r.recipient_user_id = a.user_id
          AND r.offset_days = ${offsetDays} AND r.due_date = a.due_date)
    ORDER BY a.id ASC
    LIMIT ${Number(limit)}`, null);
}

async function processCandidate(assignmentId, { offsetDays, today, now, summary, req }) {
  // Re-evaluate first: a learner who has just completed the training is not reminded.
  const { assignment } = await progress.refreshAssignment(assignmentId);
  if (!assignment || !progress.OPEN_STATUSES.includes(assignment.status)) {
    summary.skipped += 1;
    return;
  }
  const recipients = [{ userId: assignment.user_id, role: 'learner', type: learnerTypeForOffset(offsetDays) }];
  if (offsetDays < 0 && assignment.assignment_type === 'mandatory') {
    for (const id of await escalationRecipients(assignment)) recipients.push({ userId: id, role: 'manager', type: TYPE.escalation });
  }
  for (const r of recipients) {
    const claimed = await claimNew({
      assignment, recipientUserId: r.userId, recipientRole: r.role, offsetDays, type: r.type, today, now,
    });
    if (!claimed) {
      summary.skipped += 1;
      continue;
    }
    summary.created += 1;
    if (r.role === 'manager') summary.escalations += 1;
    await deliverRow(claimed, { summary, req });
  }
}

/**
 * One reminder run. `today` defaults to the UTC date. Returns a summary without personal data.
 */
async function runAssignmentReminders({
  config = readAssignmentReminderConfig(process.env),
  today = todaySql(),
  now = new Date(),
  req = null,
  mode = 'all',
} = {}) {
  const summary = {
    today,
    mode,
    offsets: config.offsets,
    overdueEscalationDays: config.overdueEscalationDays,
    staleCancelled: 0,
    cancelled: 0,
    created: 0,
    escalations: 0,
    sent: 0,
    emailSent: 0,
    emailFailed: 0,
    emailNoAddress: 0,
    emailOptedOut: 0,
    emailNotEnabled: 0,
    failed: 0,
    skipped: 0,
    retried: 0,
    errors: 0,
  };

  summary.staleCancelled = await cancelStaleReminders(now);

  // Snapshot the retry set BEFORE processing, so a failure in this run is retried on the NEXT run.
  const retryRows = await db.query(sql`
    SELECT r.* FROM ct_training_assignment_reminders r
    JOIN ct_training_assignments a ON a.id = r.assignment_id
    WHERE ((r.status = 'failed' AND r.attempts < ${MAX_ATTEMPTS})
           OR (r.status = 'processing' AND r.locked_until < ${nowSql(now)}))
      AND a.status IN ('not_started', 'in_progress') AND a.due_date = r.due_date
    ORDER BY r.updated_at ASC
    LIMIT ${Number(config.batchSize)}`, null);

  const targets = [];
  if (mode === 'all' || mode === 'due') {
    for (const offset of config.offsets) {
      targets.push({ offsetDays: offset, dueDate: lifecycle.addDaysUtc(today, offset) });
    }
  }
  if (mode === 'all' || mode === 'overdue') {
    for (const days of config.overdueEscalationDays) {
      targets.push({ offsetDays: -days, dueDate: lifecycle.addDaysUtc(today, -days) });
    }
  }

  for (const target of targets) {
    const candidates = await candidatesFor(target.dueDate, target.offsetDays, config.batchSize);
    for (const candidate of candidates) {
      try {
        await processCandidate(candidate.id, { offsetDays: target.offsetDays, today, now, summary, req });
      } catch (err) {
        summary.errors += 1;
        console.error('[assignment-reminders] candidate_failed', { code: err?.code || 'REMINDER_ERROR' });
      }
    }
  }

  for (const row of retryRows) {
    try {
      if (!(await claimExisting(row, now))) continue;
      summary.retried += 1;
      await deliverRow(row, { summary, req });
    } catch (err) {
      summary.errors += 1;
      console.error('[assignment-reminders] retry_failed', { code: err?.code || 'REMINDER_ERROR' });
    }
  }

  return summary;
}

module.exports = {
  TYPE,
  TITLE,
  readAssignmentReminderConfig,
  learnerTypeForOffset,
  runAssignmentReminders,
};
