'use strict';

/**
 * Idempotent daily deadline notification job (Developer 1).
 *
 * Finds deliverables and actions in non-archived organisations due within the next 3 UTC days
 * (inclusive of today) and calls notify() with dedupeDate = today (YYYY-MM-DD).
 * Safe to run multiple times per day: UNIQUE (user_id, type, source_id, dedupe_date) +
 * INSERT IGNORE / pre-check guarantees zero duplicate rows or duplicate emails.
 *
 * Usage:
 *   node src/scripts/notify-deadlines.js
 */

require('../config/environment');
const { closeDb } = require('../config/database');
const db = require('../database/db');
const { todaySql } = require('../core/utils');
const notificationService = require('../modules/consulting/notifications/notification.service');

const DONE_DELIVERABLE = ['approved', 'completed'];
const OPEN_ACTION = ['open', 'in_progress'];

function addDaysSql(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function runDeadlineNotifications(tx = null, { daysAhead = 3, today = todaySql() } = {}) {
  const windowEnd = addDaysSql(today, daysAhead);

  const deliverables = await db.query(
    db.sql`
      SELECT d.id, d.organisation_id, d.project_id, d.consultant_id
      FROM ct_deliverables d
      INNER JOIN ct_organisations o ON o.id = d.organisation_id
      WHERE o.status <> 'archived'
        AND d.status NOT IN (${db.join(DONE_DELIVERABLE)})
        AND d.due_date IS NOT NULL
        AND d.due_date BETWEEN ${today} AND ${windowEnd}
    `,
    tx,
  );

  const actions = await db.query(
    db.sql`
      SELECT a.id, a.organisation_id, a.responsible_user_id
      FROM ct_actions a
      INNER JOIN ct_organisations o ON o.id = a.organisation_id
      WHERE o.status <> 'archived'
        AND a.status IN (${db.join(OPEN_ACTION)})
        AND a.due_date IS NOT NULL
        AND a.due_date BETWEEN ${today} AND ${windowEnd}
    `,
    tx,
  );

  let created = 0;
  let skippedDuplicates = 0;

  for (const d of deliverables) {
    const clientIds = await notificationService.clientRecipientsForOrg(tx, d.organisation_id, {
      projectId: d.project_id,
      allowManagerOrgWide: false,
    });
    const staffIds = d.consultant_id
      ? [d.consultant_id]
      : await notificationService.staffRecipientsForOrg(tx, d.organisation_id);
    const res = await notificationService.notify(tx, {
      userIds: [...staffIds, ...clientIds],
      organisationId: d.organisation_id,
      type: 'deadline.deliverable_due',
      sourceId: d.id,
      title: 'A deliverable deadline is approaching',
      linkPath: `/deliverables/${d.id}`,
      dedupeDate: today,
    });
    created += res.created;
    skippedDuplicates += res.skippedDuplicates;
  }

  for (const a of actions) {
    const userIds = a.responsible_user_id
      ? [a.responsible_user_id]
      : await notificationService.staffRecipientsForOrg(tx, a.organisation_id);
    const res = await notificationService.notify(tx, {
      userIds,
      organisationId: a.organisation_id,
      type: 'deadline.action_due',
      sourceId: a.id,
      title: 'An action deadline is approaching',
      linkPath: `/actions/${a.id}`,
      dedupeDate: today,
    });
    created += res.created;
    skippedDuplicates += res.skippedDuplicates;
  }

  return {
    today,
    windowEnd,
    daysAhead,
    deliverablesChecked: deliverables.length,
    actionsChecked: actions.length,
    created,
    skippedDuplicates,
  };
}

async function main() {
  const result = await runDeadlineNotifications();
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error('notify-deadlines failed:', err.message);
      process.exitCode = 1;
    })
    .finally(() => closeDb());
}

module.exports = { runDeadlineNotifications, addDaysSql };
