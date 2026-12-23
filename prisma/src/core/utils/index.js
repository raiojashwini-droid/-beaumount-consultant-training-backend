'use strict';

const crypto = require('node:crypto');

const newId = () => crypto.randomUUID();

/** UTC timestamp 'YYYY-MM-DD HH:MM:SS.mmm' for MySQL DATETIME(3); sorts correctly as text. */
function nowSql(date = new Date()) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

/** UTC calendar date 'YYYY-MM-DD', optionally offset by whole days. */
function todaySql(offsetDays = 0) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

/** Convert a stored 'YYYY-MM-DD HH:MM:SS(.mmm)' UTC timestamp to ISO 8601. Dates and nulls pass through. */
function toIso(value) {
  if (value == null) return null;
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(s)) return `${s.replace(' ', 'T')}Z`;
  return s;
}

const randomToken = () => crypto.randomBytes(32).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Remove keys whose value is undefined (keeps explicit nulls, which mean "clear this field"). */
function compact(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

const camel = (key) => key.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/**
 * Map a DB row to an API object: snake_case -> camelCase, *_at timestamps -> ISO 8601.
 * `pick` is an explicit allow-list of columns, so new or internal columns are never exposed by accident.
 */
function toDto(row, pick) {
  if (!row) return null;
  const out = {};
  for (const key of pick) {
    const value = row[key] === undefined ? null : row[key];
    out[camel(key)] = key.endsWith('_at') ? toIso(value) : value;
  }
  return out;
}

module.exports = { newId, nowSql, todaySql, toIso, randomToken, sha256, compact, toDto };
