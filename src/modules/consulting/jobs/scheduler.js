'use strict';

/**
 * D1-MP11 single in-process cron scheduler coordinated by DB-backed locks (ct_job_locks).
 * Disabled by default in test mode and when CRON_ENABLED is not 1/true.
 * Handles timezone evaluation, overlapping-run prevention, graceful shutdown, and restart safety.
 */

const { isValidTimeZone, getZonedParts, parseCronExpression, matchesCron } = require('./cron.parser');
const { JOB_DEFINITIONS, readJobSchedules, readTimezone, executeJob } = require('./job.registry');

let timer = null;
let started = false;
let lastMinuteKey = null;
const inFlight = new Set();
const compiledJobs = [];

function isCronEnabled(rawEnv = process.env) {
  if (rawEnv.NODE_ENV === 'test') return false;
  return ['1', 'true', 'yes'].includes(String(rawEnv.CRON_ENABLED || '0').trim().toLowerCase());
}

function loadCompiledJobs(rawEnv = process.env) {
  const schedules = readJobSchedules(rawEnv);
  const timezone = readTimezone(rawEnv);
  const safeTz = isValidTimeZone(timezone) ? timezone : 'UTC';
  if (safeTz !== timezone) {
    console.error(JSON.stringify({ event: 'cron_scheduler', warning: `Invalid CRON_TIMEZONE "${timezone}", falling back to UTC` }));
  }

  const jobs = [];
  for (const [name, def] of Object.entries(JOB_DEFINITIONS)) {
    const expr = schedules[name];
    try {
      const parsed = parseCronExpression(expr);
      jobs.push({ name, description: def.description, schedule: expr, parsed, timezone: safeTz });
    } catch (err) {
      console.error(JSON.stringify({
        event: 'cron_scheduler',
        jobName: name,
        error: `Invalid cron expression "${expr}": ${err.message}`,
      }));
    }
  }
  return jobs;
}

async function tick(now = new Date(), { jobs = compiledJobs, runJob = executeJob } = {}) {
  if (!jobs.length) return [];
  const tz = jobs[0].timezone;
  const parts = getZonedParts(now, tz);
  if (parts.minuteKey === lastMinuteKey) return [];
  lastMinuteKey = parts.minuteKey;

  const due = jobs.filter((j) => matchesCron(j.parsed, parts));
  const triggered = [];
  for (const job of due) {
    if (inFlight.has(job.name)) continue;
    inFlight.add(job.name);
    const promise = runJob(job.name, { triggerSource: 'cron', timezone: job.timezone, now })
      .catch((err) => {
        console.error(JSON.stringify({ event: 'cron_scheduler', jobName: job.name, fatal: true, code: err?.code || 'JOB_ERROR' }));
      })
      .finally(() => {
        inFlight.delete(job.name);
      });
    triggered.push({ jobName: job.name, promise });
  }
  return triggered;
}

function start({ rawEnv = process.env, force = false } = {}) {
  if (started) return { started: true, alreadyRunning: true, jobs: compiledJobs.map((j) => ({ name: j.name, schedule: j.schedule, timezone: j.timezone })) };
  if (!force && !isCronEnabled(rawEnv)) {
    return { started: false, reason: 'CRON_ENABLED is off' };
  }

  compiledJobs.length = 0;
  compiledJobs.push(...loadCompiledJobs(rawEnv));
  lastMinuteKey = null;
  started = true;

  // Poll every 30 seconds; lastMinuteKey ensures each matching minute fires at most once per process,
  // while ct_job_locks guarantees at most once across restarts and multiple instances.
  timer = setInterval(() => {
    tick(new Date()).catch(() => {});
  }, 30_000);
  if (typeof timer.unref === 'function') timer.unref();

  console.log(JSON.stringify({
    event: 'cron_scheduler_started',
    timezone: compiledJobs[0]?.timezone || readTimezone(rawEnv),
    jobs: compiledJobs.map((j) => ({ name: j.name, schedule: j.schedule })),
  }));
  return { started: true, jobs: compiledJobs.map((j) => ({ name: j.name, schedule: j.schedule, timezone: j.timezone })) };
}

async function stop() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  lastMinuteKey = null;
  // Wait briefly for any active in-process job tick to release its lock gracefully on shutdown.
  const deadline = Date.now() + 10_000;
  while (inFlight.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
}

function getSchedulerStatus(rawEnv = process.env) {
  const jobs = started ? compiledJobs : loadCompiledJobs(rawEnv);
  return {
    enabled: isCronEnabled(rawEnv),
    running: started,
    timezone: jobs[0]?.timezone || readTimezone(rawEnv),
    inFlightJobs: [...inFlight],
    schedules: jobs.map((j) => ({
      jobName: j.name,
      description: j.description,
      schedule: j.schedule,
      timezone: j.timezone,
    })),
  };
}

module.exports = {
  isCronEnabled,
  loadCompiledJobs,
  tick,
  start,
  stop,
  getSchedulerStatus,
};
