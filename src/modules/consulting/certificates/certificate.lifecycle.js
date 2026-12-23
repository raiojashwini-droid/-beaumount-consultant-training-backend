'use strict';

/**
 * D1-MP6 certificate lifecycle rules (pure functions, no database access).
 *
 * Dates are calendar dates in UTC (YYYY-MM-DD). A certificate is valid up to and including its
 * expiry date. Courses without `certificate_validity_months` issue non-expiring certificates.
 */

const EXPIRING_SOON_DAYS_DEFAULT = 30;
const DEFAULT_REMINDER_OFFSETS = [30, 14, 7, 0];
const DEFAULT_OVERDUE_FOLLOWUP_DAYS = 14;
const DEFAULT_BATCH_SIZE = 200;
const MAX_REMINDER_ATTEMPTS = 3;

const isDateSql = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || ''));

function toDateOnly(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = String(value);
  return isDateSql(text) ? text : text.slice(0, 10);
}

function addDaysUtc(dateSql, days) {
  const d = new Date(`${toDateOnly(dateSql)}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Add whole calendar months in UTC. If the target month is shorter, the day is clamped to its last
 * day (31 Jan + 1 month = 28/29 Feb). Leap years are handled by the Date calendar itself.
 */
function addMonthsUtc(dateSql, months) {
  const base = new Date(`${toDateOnly(dateSql)}T00:00:00.000Z`);
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const day = base.getUTCDate();
  const targetMonthIndex = month + months;
  const lastDayOfTarget = new Date(Date.UTC(year, targetMonthIndex + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTarget);
  return new Date(Date.UTC(year, targetMonthIndex, clampedDay)).toISOString().slice(0, 10);
}

/** Expiry date for a certificate issued on `issuedOn`, or null when the course never expires. */
function computeExpiryDate(issuedOn, validityMonths) {
  if (validityMonths === null || validityMonths === undefined || validityMonths === '') return null;
  const months = Number(validityMonths);
  if (!Number.isInteger(months) || months < 1) return null;
  return addMonthsUtc(issuedOn, months);
}

/**
 * Derived lifecycle status. Never stored: it is calculated from the dates and revocation/supersession
 * fields so it cannot drift out of date.
 *   revoked        -> revoked_at set (never becomes active again automatically)
 *   superseded     -> replaced by a newer certificate for the same course (renewal)
 *   expired        -> expiry date is before today
 *   expiring_soon  -> expires within `expiringSoonDays` days (inclusive of today)
 *   active         -> valid, not expiring soon, or non-expiring
 */
function deriveStatus(cert, today, expiringSoonDays = EXPIRING_SOON_DAYS_DEFAULT) {
  if (cert.revokedAt || cert.revoked_at) return 'revoked';
  if (cert.supersededByCertificateId || cert.superseded_by_certificate_id) return 'superseded';
  const expiry = toDateOnly(cert.expiresOn ?? cert.expiry_date);
  if (!expiry) return 'active';
  if (expiry < today) return 'expired';
  if (expiry <= addDaysUtc(today, expiringSoonDays)) return 'expiring_soon';
  return 'active';
}

/** Whether a certificate still counts as the learner's current proof of this course. */
function isCurrent(cert) {
  return !(cert.revoked_at || cert.revokedAt) && !(cert.superseded_by_certificate_id || cert.supersededByCertificateId);
}

/**
 * Reminder configuration from environment values (read at call time, never hardcoded in logic).
 *   CERTIFICATE_REMINDER_OFFSETS_DAYS  e.g. "30,14,7,0": days before expiry (0 = on expiry day)
 *   CERTIFICATE_OVERDUE_FOLLOWUP_DAYS  one follow-up this many days AFTER expiry, 0 disables it
 *   CERTIFICATE_EXPIRING_SOON_DAYS     window used for the EXPIRING_SOON status
 *   CERTIFICATE_REMINDER_BATCH_SIZE    max certificates processed per offset per run
 */
function readReminderConfig(env = process.env) {
  const offsetsRaw = String(env.CERTIFICATE_REMINDER_OFFSETS_DAYS ?? '').trim();
  const offsets = offsetsRaw
    ? [...new Set(offsetsRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 365))]
    : DEFAULT_REMINDER_OFFSETS;
  const overdueRaw = env.CERTIFICATE_OVERDUE_FOLLOWUP_DAYS;
  const overdue = overdueRaw === undefined || overdueRaw === '' ? DEFAULT_OVERDUE_FOLLOWUP_DAYS : Number(overdueRaw);
  const expiringSoon = Number(env.CERTIFICATE_EXPIRING_SOON_DAYS || EXPIRING_SOON_DAYS_DEFAULT);
  const batch = Number(env.CERTIFICATE_REMINDER_BATCH_SIZE || DEFAULT_BATCH_SIZE);
  return {
    enabled: ['1', 'true', 'yes'].includes(String(env.CERTIFICATE_REMINDER_ENABLED ?? '1').trim().toLowerCase()),
    offsets: offsets.sort((a, b) => b - a),
    overdueFollowupDays: Number.isInteger(overdue) && overdue > 0 ? overdue : 0,
    expiringSoonDays: Number.isInteger(expiringSoon) && expiringSoon >= 0 ? expiringSoon : EXPIRING_SOON_DAYS_DEFAULT,
    batchSize: Number.isInteger(batch) && batch > 0 ? Math.min(batch, 5000) : DEFAULT_BATCH_SIZE,
  };
}

module.exports = {
  EXPIRING_SOON_DAYS_DEFAULT,
  MAX_REMINDER_ATTEMPTS,
  addDaysUtc,
  addMonthsUtc,
  computeExpiryDate,
  deriveStatus,
  isCurrent,
  readReminderConfig,
  toDateOnly,
};
