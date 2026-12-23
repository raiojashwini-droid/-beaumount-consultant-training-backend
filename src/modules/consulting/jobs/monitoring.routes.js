'use strict';

/**
 * D1-MP11 admin and manager monitoring routes for email deliveries, failed notification monitoring,
 * authorised manual retries, notifications/PDF summaries, and background cron jobs.
 *
 * Reuses existing permissions (no authorize.js changes):
 *   staff   training.compliance.read (read monitoring), training.course.manage (retry email),
 *           settings.write (manual job trigger)
 *   client  client.training.compliance.read (own org only; project-restricted client_manager denied)
 */

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const { manualRetryLimiter } = require('../../../core/middleware/rateLimiter');
const { audit } = require('../../../core/middleware/auditLogger');
const AppError = require('../../../core/errors/AppError');
const { z, uuid, isoDate, pagination, idParam } = require('../common.validation');
const emailDelivery = require('../notifications/email-delivery.service');
const { listJobLocks, listJobRuns } = require('./job.lock');
const { JOB_NAMES, executeJob } = require('./job.registry');
const scheduler = require('./scheduler');

const EMAIL_STATUSES = ['pending', 'processing', 'sent', 'retry_scheduled', 'failed', 'skipped', 'cancelled'];
const JOB_STATUSES = ['running', 'succeeded', 'failed', 'skipped_locked'];
const RECIPIENT_ROLES = ['learner', 'manager', 'staff'];

const deliveryIdParam = idParam('deliveryId');
const jobNameParam = z.object({
  jobName: z.enum(JOB_NAMES),
}).strict();

const deliveryFiltersBase = {
  status: z.enum(EMAIL_STATUSES).optional(),
  notificationType: z.string().trim().min(1).max(60).optional(),
  recipientRole: z.enum(RECIPIENT_ROLES).optional(),
  certificateId: uuid.optional(),
  assignmentId: uuid.optional(),
  courseId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...pagination,
};

const dateRangeRefine = (schema) => schema.refine(
  (q) => !q.from || !q.to || q.from <= q.to,
  { message: 'from must not be after to', path: ['to'] },
);

const adminDeliveryQuery = dateRangeRefine(z.object({ organisationId: uuid.optional(), ...deliveryFiltersBase }).strict());
const clientDeliveryQuery = dateRangeRefine(z.object({ ...deliveryFiltersBase }).strict());
const adminSummaryQuery = z.object({ organisationId: uuid.optional() }).strict();
const clientSummaryQuery = z.object({}).strict();
const jobRunsQuery = z.object({
  jobName: z.enum(JOB_NAMES).optional(),
  status: z.enum(JOB_STATUSES).optional(),
  ...pagination,
}).strict();

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/training-compliance/email-deliveries',
  requirePermission('training.compliance.read'),
  validate({ query: adminDeliveryQuery }),
  async (req, res) => {
    res.json(await emailDelivery.listDeliveries(req.scope, req.valid.query, { maskEmail: true }));
  },
);

adminRouter.get(
  '/training-compliance/email-deliveries/failed',
  requirePermission('training.compliance.read'),
  validate({ query: adminDeliveryQuery }),
  async (req, res) => {
    res.json(await emailDelivery.listDeliveries(req.scope, req.valid.query, { forceFailed: true, maskEmail: true }));
  },
);

adminRouter.get(
  '/training-compliance/email-deliveries/:deliveryId',
  requirePermission('training.compliance.read'),
  validate({ params: deliveryIdParam }),
  async (req, res) => {
    res.json({ data: await emailDelivery.getDelivery(req.scope, req.valid.params.deliveryId, { maskEmail: true }) });
  },
);

adminRouter.post(
  '/training-compliance/email-deliveries/:deliveryId/retry',
  requirePermission('training.course.manage'),
  manualRetryLimiter,
  validate({ params: deliveryIdParam }),
  async (req, res) => {
    res.json({ data: await emailDelivery.manualRetryDelivery(req, req.valid.params.deliveryId) });
  },
);

adminRouter.get(
  '/training-compliance/notifications-summary',
  requirePermission('training.compliance.read'),
  validate({ query: adminSummaryQuery }),
  async (req, res) => {
    res.json({ data: await emailDelivery.notificationsSummary(req.scope, req.valid.query, { includeMailStatus: true }) });
  },
);

adminRouter.get(
  '/training-compliance/jobs',
  requirePermission('training.compliance.read'),
  async (req, res) => {
    const [locks, status] = await Promise.all([listJobLocks(), Promise.resolve(scheduler.getSchedulerStatus())]);
    const lockMap = new Map(locks.map((l) => [l.jobName, l]));
    res.json({
      data: {
        scheduler: {
          enabled: status.enabled,
          running: status.running,
          timezone: status.timezone,
          inFlightJobs: status.inFlightJobs,
        },
        jobs: status.schedules.map((s) => ({
          ...s,
          lock: lockMap.get(s.jobName) || null,
        })),
      },
    });
  },
);

adminRouter.get(
  '/training-compliance/jobs/runs',
  requirePermission('training.compliance.read'),
  validate({ query: jobRunsQuery }),
  async (req, res) => {
    res.json(await listJobRuns(req.valid.query));
  },
);

adminRouter.post(
  '/training-compliance/jobs/:jobName/run',
  requirePermission('settings.write'),
  manualRetryLimiter,
  validate({ params: jobNameParam }),
  async (req, res) => {
    const { jobName } = req.valid.params;
    const result = await executeJob(jobName, {
      triggerSource: 'manual_api',
      triggeredByUserId: req.principal.id,
      req,
    });
    await audit(req, {
      action: 'background_job.manual_triggered',
      entityType: 'background_job',
      entityId: result.runId,
      metadata: { jobName, status: result.status },
    }, null).catch(() => {});
    if (result.status === 'skipped_locked') {
      throw AppError.conflict(`Job "${jobName}" is already running`);
    }
    res.json({ data: result });
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

function denyProjectScoped(req, res, next) {
  if (req.scope?.restrictToProjectMembership) {
    return next(new AppError(403, 'FORBIDDEN', 'Training compliance monitoring is not available for project-restricted users'));
  }
  return next();
}

clientRouter.get(
  '/training/compliance/email-deliveries',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: clientDeliveryQuery }),
  async (req, res) => {
    res.json(await emailDelivery.listDeliveries(req.scope, req.valid.query, { maskEmail: true }));
  },
);

clientRouter.get(
  '/training/compliance/email-deliveries/failed',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: clientDeliveryQuery }),
  async (req, res) => {
    res.json(await emailDelivery.listDeliveries(req.scope, req.valid.query, { forceFailed: true, maskEmail: true }));
  },
);

clientRouter.get(
  '/training/compliance/notifications-summary',
  requirePermission('client.training.compliance.read'),
  denyProjectScoped,
  validate({ query: clientSummaryQuery }),
  async (req, res) => {
    res.json({ data: await emailDelivery.notificationsSummary(req.scope, {}, { includeMailStatus: false }) });
  },
);

module.exports = { adminRouter, clientRouter };
