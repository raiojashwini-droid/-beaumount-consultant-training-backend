'use strict';

/**
 * D1-MP11 background job registry.
 * Reuses existing D1-MP6 certificate reminder and D1-MP10 assignment reminder implementations
 * alongside the new PDF retry, email delivery retry, and manager compliance digest workers.
 */

const env = require('../../../config/environment');
const certLifecycle = require('../certificates/certificate.lifecycle');
const certReminders = require('../certificates/certificate.reminders');
const certPdf = require('../certificates/certificate.pdf');
const assignmentProgress = require('../training-assignments/assignment.progress');
const assignmentReminders = require('../training-assignments/assignment.reminders');
const emailDelivery = require('../notifications/email-delivery.service');
const { runWithJobLock } = require('./job.lock');

function readJobSchedules(rawEnv = process.env) {
  return {
    certificate_expiry_reminders: String(rawEnv.CRON_SCHEDULE_CERT_EXPIRY || env.cron?.schedules?.certificate_expiry_reminders || '0 7 * * *').trim(),
    certificate_renewal_reminders: String(rawEnv.CRON_SCHEDULE_CERT_RENEWAL || env.cron?.schedules?.certificate_renewal_reminders || '30 7 * * *').trim(),
    mandatory_training_reminders: String(rawEnv.CRON_SCHEDULE_TRAINING_DUE || env.cron?.schedules?.mandatory_training_reminders || '0 8 * * *').trim(),
    overdue_training_notifications: String(rawEnv.CRON_SCHEDULE_TRAINING_OVERDUE || env.cron?.schedules?.overdue_training_notifications || '30 8 * * *').trim(),
    certificate_pdf_retry: String(rawEnv.CRON_SCHEDULE_CERT_PDF_RETRY || env.cron?.schedules?.certificate_pdf_retry || '*/15 * * * *').trim(),
    email_delivery_retry: String(rawEnv.CRON_SCHEDULE_EMAIL_RETRY || env.cron?.schedules?.email_delivery_retry || '*/5 * * * *').trim(),
  };
}

function readTimezone(rawEnv = process.env) {
  return String(rawEnv.CRON_TIMEZONE || env.cron?.timezone || 'UTC').trim() || 'UTC';
}

function readLockTtlMinutes(rawEnv = process.env) {
  const n = Number(rawEnv.CRON_LOCK_TTL_MINUTES || env.cron?.lockTtlMinutes || 30);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 120) : 30;
}

const JOB_DEFINITIONS = Object.freeze({
  certificate_expiry_reminders: {
    name: 'certificate_expiry_reminders',
    description: 'Send upcoming and expiry-day certificate reminders (D1-MP6/D1-MP11).',
    async run({ runDate, now, req }) {
      const config = certLifecycle.readReminderConfig(process.env);
      if (!config.enabled) return { skipped: 'CERTIFICATE_REMINDER_ENABLED is off' };
      return certReminders.runCertificateReminders({ config, today: runDate, now, req, mode: 'expiry' });
    },
  },
  certificate_renewal_reminders: {
    name: 'certificate_renewal_reminders',
    description: 'Send overdue training renewal reminders and org-scoped manager compliance deadline digests.',
    async run({ runDate, now, req }) {
      const config = certLifecycle.readReminderConfig(process.env);
      const result = { renewalReminders: null, managerDigests: null };
      if (config.enabled) {
        result.renewalReminders = await certReminders.runCertificateReminders({ config, today: runDate, now, req, mode: 'renewal' });
      } else {
        result.renewalReminders = { skipped: 'CERTIFICATE_REMINDER_ENABLED is off' };
      }
      const windowDays = Math.min(365, Math.max(1, Number(process.env.MANAGER_COMPLIANCE_DIGEST_WINDOW_DAYS || env.cron?.managerDigestWindowDays || 30) || 30));
      const digestEnabled = !['0', 'false', 'no'].includes(String(process.env.MANAGER_COMPLIANCE_DIGEST_ENABLED ?? '1').trim().toLowerCase());
      if (digestEnabled) {
        result.managerDigests = await certReminders.runManagerComplianceDigest({ today: runDate, now, windowDays, req });
      } else {
        result.managerDigests = { skipped: 'MANAGER_COMPLIANCE_DIGEST_ENABLED is off' };
      }
      return result;
    },
  },
  mandatory_training_reminders: {
    name: 'mandatory_training_reminders',
    description: 'Reconcile open assignments and send upcoming/due-today training reminders (D1-MP10/D1-MP11).',
    async run({ runDate, now, req }) {
      const config = assignmentReminders.readAssignmentReminderConfig(process.env);
      const reconciled = await assignmentProgress.reconcileOpenAssignments({ batchSize: config.reconcileBatchSize });
      if (!config.enabled) return { reconciled, skipped: 'TRAINING_ASSIGNMENT_REMINDERS_ENABLED is off' };
      const reminders = await assignmentReminders.runAssignmentReminders({ config, today: runDate, now, req, mode: 'due' });
      return { reconciled, reminders };
    },
  },
  overdue_training_notifications: {
    name: 'overdue_training_notifications',
    description: 'Reconcile open assignments and send overdue training alerts and manager escalations.',
    async run({ runDate, now, req }) {
      const config = assignmentReminders.readAssignmentReminderConfig(process.env);
      const reconciled = await assignmentProgress.reconcileOpenAssignments({ batchSize: config.reconcileBatchSize });
      if (!config.enabled) return { reconciled, skipped: 'TRAINING_ASSIGNMENT_REMINDERS_ENABLED is off' };
      const reminders = await assignmentReminders.runAssignmentReminders({ config, today: runDate, now, req, mode: 'overdue' });
      return { reconciled, reminders };
    },
  },
  certificate_pdf_retry: {
    name: 'certificate_pdf_retry',
    description: 'Generate pending certificate PDFs and retry failed PDF generation with backoff.',
    async run({ now, req }) {
      return certPdf.retryPendingCertificatePdfs({ now, req });
    },
  },
  email_delivery_retry: {
    name: 'email_delivery_retry',
    description: 'Process pending and retry-scheduled email deliveries with exponential backoff.',
    async run({ now, req }) {
      return emailDelivery.processDueEmailRetries({ now, req });
    },
  },
});

const JOB_NAMES = Object.freeze(Object.keys(JOB_DEFINITIONS));

async function executeJob(jobName, {
  triggerSource = 'cron',
  triggeredByUserId = null,
  req = null,
  now = new Date(),
  timezone = readTimezone(process.env),
  ttlMinutes = readLockTtlMinutes(process.env),
  ownerId,
} = {}) {
  const def = JOB_DEFINITIONS[jobName];
  if (!def) throw new Error(`Unknown background job: ${jobName}`);
  const result = await runWithJobLock(
    jobName,
    (ctx) => def.run({ ...ctx, req }),
    { triggerSource, triggeredByUserId, timezone, ttlMinutes, now, ownerId },
  );
  console.log(JSON.stringify({ event: 'background_job', ...result }));
  return result;
}

module.exports = {
  JOB_DEFINITIONS,
  JOB_NAMES,
  readJobSchedules,
  readTimezone,
  readLockTtlMinutes,
  executeJob,
};
