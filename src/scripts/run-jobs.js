'use strict';

/**
 * D1-MP11 standalone CLI runner for background jobs (usable from OS cron, Task Scheduler, or ops).
 * Uses the exact same DB-backed locks and job registry as the in-process scheduler.
 *
 * Usage:
 *   node src/scripts/run-jobs.js all
 *   node src/scripts/run-jobs.js certificate_pdf_retry
 *   node src/scripts/run-jobs.js email_delivery_retry
 */

require('../config/environment');
const { closeDb } = require('../config/database');
const { JOB_NAMES, executeJob } = require('../modules/consulting/jobs/job.registry');

async function main() {
  const arg = String(process.argv[2] || 'all').trim();
  const targets = arg === 'all' ? JOB_NAMES : [arg];
  for (const name of targets) {
    if (!JOB_NAMES.includes(name)) {
      throw new Error(`Unknown job "${name}". Available jobs: all, ${JOB_NAMES.join(', ')}`);
    }
  }
  const results = [];
  for (const name of targets) {
    results.push(await executeJob(name, { triggerSource: 'cli' }));
  }
  console.log(JSON.stringify({ event: 'run_jobs_complete', results }));
  if (results.some((r) => r.status === 'failed')) process.exitCode = 1;
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(JSON.stringify({ event: 'run_jobs_complete', fatal: true, message: err.message }));
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

module.exports = { main };
