'use strict';

const db = require('../../../database/db');
const { audit } = require('../../../core/middleware/auditLogger');
const { nowSql, toIso } = require('../../../core/utils');
const C = require('../../../core/constants/consulting');
const repo = require('./settings.repository');

function defaultNotificationMap() {
  return Object.fromEntries(C.NOTIFICATION_TYPES.map((type) => [type, false]));
}

function getDefaults() {
  return {
    portalName: 'Beaumont Consulting & Training',
    supportEmail: 'support@beaumont-consulting.example',
    defaultNotificationPreferences: defaultNotificationMap(),
    documentUploadLimits: { maxFileSizeBytes: 26214400, maxFilesPerRequest: 5 },
    sessionLength: { expiresInHours: 8 },
  };
}

function safeParseJson(str, fallback) {
  try {
    const parsed = JSON.parse(str);
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

async function getSettings(c) {
  const rows = await repo.listSettings(c);
  const result = getDefaults();
  let updatedAt = null;
  let updatedBy = null;

  for (const row of rows) {
    if (row.key === 'defaultNotificationPreferences') {
      const stored = safeParseJson(row.value_json, {});
      result.defaultNotificationPreferences = { ...defaultNotificationMap(), ...stored };
    } else if (Object.prototype.hasOwnProperty.call(result, row.key)) {
      result[row.key] = safeParseJson(row.value_json, result[row.key]);
    }
    const iso = toIso(row.updated_at);
    if (iso && (!updatedAt || iso > updatedAt)) {
      updatedAt = iso;
      updatedBy = row.updated_by;
    }
  }

  return { ...result, updatedBy, updatedAt };
}

async function updateSettings(req, body) {
  const keys = Object.keys(body);
  if (!keys.length) return getSettings();

  const current = await getSettings();
  const now = nowSql();

  await db.transaction(async (trx) => {
    for (const key of keys) {
      let nextVal = body[key];
      if (key === 'defaultNotificationPreferences') {
        nextVal = { ...current.defaultNotificationPreferences, ...body[key] };
      }
      await repo.upsertSetting(trx, key, JSON.stringify(nextVal), req.principal.id, now);
    }
    await audit(req, {
      action: 'settings.updated',
      entityType: 'settings',
      metadata: { keys },
    }, trx);
  });

  return getSettings();
}

async function getUserPreferences(principal) {
  const [settings, pref] = await Promise.all([
    getSettings(),
    repo.findUserPreferences(principal.id),
  ]);
  const stored = pref ? safeParseJson(pref.notification_email_json, {}) : {};
  return {
    userId: principal.id,
    notificationEmail: { ...settings.defaultNotificationPreferences, ...stored },
    updatedAt: pref ? toIso(pref.updated_at) : null,
  };
}

async function updateUserPreferences(req, body) {
  const existing = await repo.findUserPreferences(req.principal.id);
  const stored = existing ? safeParseJson(existing.notification_email_json, {}) : {};
  const merged = { ...stored, ...body.notificationEmail };
  const now = nowSql();

  await db.transaction(async (trx) => {
    await repo.upsertUserPreferences(trx, req.principal.id, JSON.stringify(merged), now);
    await audit(req, {
      action: 'user.preferences_updated',
      organisationId: req.principal.organisationId || null,
      entityType: 'user_preferences',
      entityId: req.principal.id,
      metadata: { keys: Object.keys(body.notificationEmail) },
    }, trx);
  });

  return getUserPreferences(req.principal);
}

module.exports = {
  getSettings,
  updateSettings,
  getUserPreferences,
  updateUserPreferences,
};
