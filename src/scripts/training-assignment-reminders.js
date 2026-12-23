'use strict';

/**
 * D1-MP10 training assignment job (run from cron or a scheduler once a day, like certificate-reminders.js).
 *
 *   1. Reconciliation: re-evaluates open assignments from persisted evidence (bounded batch, the ones
 *      checked longest ago first), so completions and "in progress" never depend on a missed hook.
 *   2. Deadline reminders before / on the due date and overdue escalation after it.
 *
 * Safe to run repeatedly and from several servers: duplicate reminders are prevented by a unique key
 * in ct_training_assignment_reminders, not by the schedule. This script does not schedule itself.
 *
 * Usage:
 *   node src/scripts/training-assignment-reminders.js
 *
 * Configuration (see .env.example): TRAINING_ASSIGNMENT_REMINDERS_ENABLED,
 * TRAINING_ASSIGNMENT_REMINDER_OFFSETS_DAYS, TRAINING_ASSIGNMENT_OVERDUE_ESCALATION_DAYS,
 * TRAINING_ASSIGNMENT_REMINDER_BATCH_SIZE, TRAINING_ASSIGNMENT_RECONCILE_BATCH_SIZE.
 */

require('../config/environment');
const { closeDb } = require('../config/database');
const progress = require('../modules/consulting/training-assignments/assignment.progress');
const reminders = require('../modules/consulting/training-assignments/assignment.reminders');

async function main() {
  const config = reminders.readAssignmentReminderConfig(process.env);
  const reconciled = await progress.reconcileOpenAssignments({ batchSize: config.reconcileBatchSize });
  if (!config.enabled) {
    console.log(JSON.stringify({ event: 'training_assignment_reminders', reconciled, skipped: 'TRAINING_ASSIGNMENT_REMINDERS_ENABLED is off' }));
    return;
  }
  const summary = await reminders.runAssignmentReminders({ config });
  console.log(JSON.stringify({ event: 'training_assignment_reminders', reconciled, ...summary }));
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(JSON.stringify({ event: 'training_assignment_reminders', fatal: true, code: err?.code || 'REMINDER_ERROR' }));
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

module.exports = { main };
