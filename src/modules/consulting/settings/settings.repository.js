'use strict';

const db = require('../../../database/db');

const { sql } = db;
const SETTINGS = 'ct_settings';
const USER_PREFS = 'ct_user_preferences';

const listSettings = (c) => db.query(sql`SELECT \`key\`, value_json, updated_by, updated_at FROM ct_settings`, c);

async function upsertSetting(trx, key, valueJson, updatedBy, updatedAt) {
  const existing = await db.findOne(SETTINGS, { key }, trx);
  if (existing) {
    await db.update(SETTINGS, { key }, { value_json: valueJson, updated_by: updatedBy, updated_at: updatedAt }, trx);
  } else {
    await db.insert(SETTINGS, { key, value_json: valueJson, updated_by: updatedBy, updated_at: updatedAt }, trx);
  }
}

const findUserPreferences = (userId, c) => db.first(
  sql`SELECT user_id, notification_email_json, updated_at FROM ct_user_preferences WHERE user_id = ${userId} LIMIT 1`,
  c,
);

async function upsertUserPreferences(trx, userId, notificationEmailJson, updatedAt) {
  const existing = await db.findOne(USER_PREFS, { user_id: userId }, trx);
  if (existing) {
    await db.update(USER_PREFS, { user_id: userId }, { notification_email_json: notificationEmailJson, updated_at: updatedAt }, trx);
  } else {
    await db.insert(USER_PREFS, { user_id: userId, notification_email_json: notificationEmailJson, updated_at: updatedAt }, trx);
  }
}

module.exports = {
  SETTINGS,
  USER_PREFS,
  listSettings,
  upsertSetting,
  findUserPreferences,
  upsertUserPreferences,
};
