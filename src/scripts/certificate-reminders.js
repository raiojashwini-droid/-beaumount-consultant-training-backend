'use strict';

/**
 * D1-MP6 renewal reminder job (run from cron or a scheduler once a day, like notify-deadlines.js).
 *
 * Safe to run repeatedly and from several servers: duplicate reminders are prevented by a unique
 * key in ct_certificate_reminders, not by the schedule.
 *
 * Usage:
 *   node src/scripts/certificate-reminders.js
 *
 * Configuration (see .env.example): CERTIFICATE_REMINDER_ENABLED, CERTIFICATE_REMINDER_OFFSETS_DAYS,
 * CERTIFICATE_OVERDUE_FOLLOWUP_DAYS, CERTIFICATE_EXPIRING_SOON_DAYS, CERTIFICATE_REMINDER_BATCH_SIZE.
 */

require('../config/environment');
const { closeDb } = require('../config/database');
const lifecycle = require('../modules/consulting/certificates/certificate.lifecycle');
const reminders = require('../modules/consulting/certificates/certificate.reminders');

async function main() {
  const config = lifecycle.readReminderConfig(process.env);
  if (!config.enabled) {
    console.log(JSON.stringify({ event: 'certificate_reminders', skipped: 'CERTIFICATE_REMINDER_ENABLED is off' }));
    return;
  }
  const summary = await reminders.runCertificateReminders({ config });
  console.log(JSON.stringify({ event: 'certificate_reminders', ...summary }));
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error(JSON.stringify({ event: 'certificate_reminders', fatal: true, code: err?.code || 'REMINDER_ERROR' }));
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

module.exports = { main };
