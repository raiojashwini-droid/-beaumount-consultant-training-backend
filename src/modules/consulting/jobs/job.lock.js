'use strict';

/**
 * D1-MP11 DB-backed distributed job lease & execution history (ct_job_locks + ct_job_runs).
 * Guarantees no overlapping executions across concurrent triggers, restarts, or multiple instances.
 */

const crypto = require('node:crypto');
const os = require('node:os');
const db = require('../../../database/db');
const { newId, nowSql, toIso } = require('../../../core/utils');
const { getZonedParts } = require('./cron.parser');

const { sql } = db;
const INSTANCE_ID = `${os.hostname()}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`.slice(0, 100);

function sanitizeError(err) {
  const code = String(err?.code || err?.name || 'JOB_ERROR').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 100);
  const message = String(err?.message || 'Background job failed')
    .replace(/(password|pass|token|secret)=[^\s&]+/gi, '$1=[redacted]')
    .slice(0, 500);
  return { code, message };
}

/**
 * Attempt to acquire an exclusive DB lease for `jobName`.
 * Returns true iff this caller owns the lock until `now + ttlMinutes`.
 */
async function acquireJobLock(jobName, { ownerId = INSTANCE_ID, ttlMinutes = 30, now = new Date() } = {}) {
  const nowStr = nowSql(now);
  const lockUntil = nowSql(new Date(now.getTime() + ttlMinutes * 60 * 1000));

  try {
    await db.insert('ct_job_locks', {
      job_name: jobName,
      owner_id: ownerId,
      locked_until: lockUntil,
      last_run_id: null,
      last_run_at: nowStr,
      last_status: 'running',
      updated_at: nowStr,
    }, null);
    return true;
  } catch (err) {
    if (!db.isDuplicateKeyError(err)) throw err;
  }

  // Row already exists: acquire only if expired lease (recovers cleanly from server crash/restart).
  const updated = await db.execute(sql`
    UPDATE ct_job_locks
    SET owner_id = ${ownerId}, locked_until = ${lockUntil}, last_status = 'running', last_run_at = ${nowStr}, updated_at = ${nowStr}
    WHERE job_name = ${jobName} AND locked_until < ${nowStr}`, null);
  return Number(updated) > 0;
}

async function releaseJobLock(jobName, { ownerId = INSTANCE_ID, runId = null, status = 'succeeded', now = new Date() } = {}) {
  const nowStr = nowSql(now);
  // Setting locked_until to 1ms before now releases immediately while keeping last_status/last_run_id intact.
  const unlockedAt = nowSql(new Date(now.getTime() - 1));
  await db.execute(sql`
    UPDATE ct_job_locks
    SET locked_until = ${unlockedAt}, last_run_id = COALESCE(${runId}, last_run_id), last_status = ${status}, updated_at = ${nowStr}
    WHERE job_name = ${jobName} AND owner_id = ${ownerId}`, null);
}

/**
 * Execute `fn({ runId, runDate, timezone, now })` under an exclusive DB lock, recording its full
 * execution record in ct_job_runs. Never throws on lock contention — returns `{ status: 'skipped_locked' }`.
 */
async function runWithJobLock(jobName, fn, {
  triggerSource = 'cron',
  triggeredByUserId = null,
  timezone = 'UTC',
  ttlMinutes = 30,
  now = new Date(),
  ownerId = INSTANCE_ID,
} = {}) {
  const zoned = getZonedParts(now, timezone);
  const acquired = await acquireJobLock(jobName, { ownerId, ttlMinutes, now });
  const runId = newId();
  const startedAtMs = Date.now();
  const startedAtSql = nowSql(now);

  if (!acquired) {
    await db.insert('ct_job_runs', {
      id: runId,
      job_name: jobName,
      trigger_source: triggerSource,
      triggered_by_user_id: triggeredByUserId,
      instance_id: ownerId,
      timezone: zoned.timeZone,
      run_date: zoned.dateString,
      status: 'skipped_locked',
      started_at: startedAtSql,
      finished_at: startedAtSql,
      duration_ms: 0,
      summary_json: JSON.stringify({ skipped: 'lock_held' }),
      error_code: null,
      error_message: null,
    }, null).catch(() => {});
    return {
      runId,
      jobName,
      status: 'skipped_locked',
      runDate: zoned.dateString,
      timezone: zoned.timeZone,
      summary: { skipped: 'lock_held' },
    };
  }

  await db.insert('ct_job_runs', {
    id: runId,
    job_name: jobName,
    trigger_source: triggerSource,
    triggered_by_user_id: triggeredByUserId,
    instance_id: ownerId,
    timezone: zoned.timeZone,
    run_date: zoned.dateString,
    status: 'running',
    started_at: startedAtSql,
    finished_at: null,
    duration_ms: null,
    summary_json: null,
    error_code: null,
    error_message: null,
  }, null);

  try {
    const summary = await fn({ runId, runDate: zoned.dateString, timezone: zoned.timeZone, now });
    const finishedAt = new Date();
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    await db.update('ct_job_runs', { id: runId }, {
      status: 'succeeded',
      finished_at: nowSql(finishedAt),
      duration_ms: durationMs,
      summary_json: summary ? JSON.stringify(summary) : null,
    }, null);
    await releaseJobLock(jobName, { ownerId, runId, status: 'succeeded', now: finishedAt });
    return {
      runId,
      jobName,
      status: 'succeeded',
      runDate: zoned.dateString,
      timezone: zoned.timeZone,
      durationMs,
      summary,
    };
  } catch (err) {
    const { code, message } = sanitizeError(err);
    const finishedAt = new Date();
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    await db.update('ct_job_runs', { id: runId }, {
      status: 'failed',
      finished_at: nowSql(finishedAt),
      duration_ms: durationMs,
      error_code: code,
      error_message: message,
    }, null).catch(() => {});
    await releaseJobLock(jobName, { ownerId, runId, status: 'failed', now: finishedAt }).catch(() => {});
    return {
      runId,
      jobName,
      status: 'failed',
      runDate: zoned.dateString,
      timezone: zoned.timeZone,
      durationMs,
      errorCode: code,
      errorMessage: message,
    };
  }
}

async function listJobLocks() {
  const rows = await db.query(sql`SELECT * FROM ct_job_locks ORDER BY job_name ASC`, null);
  return rows.map((r) => ({
    jobName: r.job_name,
    ownerId: r.owner_id,
    lockedUntil: toIso(r.locked_until),
    isCurrentlyLocked: Boolean(r.locked_until && r.locked_until > nowSql()),
    lastRunId: r.last_run_id ?? null,
    lastRunAt: toIso(r.last_run_at),
    lastStatus: r.last_status ?? null,
  }));
}

async function listJobRuns({ jobName = null, status = null, page = 1, pageSize = 25 } = {}) {
  const filter = db.and(
    jobName ? sql`jr.job_name = ${jobName}` : db.empty,
    status ? sql`jr.status = ${status}` : db.empty,
  );
  const { rows, meta } = await db.paginate({
    select: sql`jr.*, u.full_name AS triggered_by_name`,
    from: sql`ct_job_runs jr LEFT JOIN ct_users u ON u.id = jr.triggered_by_user_id`,
    filter,
    orderBy: sql`jr.started_at DESC, jr.id DESC`,
  }, { page, pageSize });
  return {
    data: rows.map((r) => {
      let summary = null;
      if (r.summary_json) {
        try { summary = JSON.parse(r.summary_json); } catch { summary = null; }
      }
      return {
        id: r.id,
        jobName: r.job_name,
        triggerSource: r.trigger_source,
        triggeredBy: r.triggered_by_user_id ? { id: r.triggered_by_user_id, fullName: r.triggered_by_name || null } : null,
        timezone: r.timezone,
        runDate: r.run_date,
        status: r.status,
        startedAt: toIso(r.started_at),
        finishedAt: toIso(r.finished_at),
        durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
        summary,
        errorCode: r.error_code ?? null,
        errorMessage: r.error_message ?? null,
      };
    }),
    meta,
  };
}

module.exports = {
  INSTANCE_ID,
  acquireJobLock,
  releaseJobLock,
  runWithJobLock,
  listJobLocks,
  listJobRuns,
};
