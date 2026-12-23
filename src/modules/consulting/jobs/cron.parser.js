'use strict';

/**
 * Pure zero-dependency 5-field cron expression parser and IANA timezone date/time evaluator.
 * Supports: "*", single values, comma lists, ranges (a-b), and steps (* / n, a-b / n, a / n).
 * Day-of-week accepts 0-7 (0 and 7 both mean Sunday). Uses Intl.DateTimeFormat for DST-safe zones.
 */

const FIELD_BOUNDS = Object.freeze([
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
]);

const WEEKDAY_MAP = Object.freeze({
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
});

function isValidTimeZone(timeZone) {
  try {
    Intl.DateTimeFormat('en-GB', { timeZone });
    return true;
  } catch {
    return false;
  }
}

function getZonedParts(date = new Date(), timeZone = 'UTC') {
  const tz = isValidTimeZone(timeZone) ? timeZone : 'UTC';
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(date)) {
    map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? 0 : Number(map.hour);
  const year = Number(map.year);
  const month = Number(map.month);
  const day = Number(map.day);
  const minute = Number(map.minute);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    timeZone: tz,
    year,
    month,
    dayOfMonth: day,
    hour,
    minute,
    dayOfWeek: WEEKDAY_MAP[map.weekday] ?? date.getUTCDay(),
    dateString: `${year}-${pad(month)}-${pad(day)}`,
    minuteKey: `${tz}:${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}`,
  };
}

function parseField(raw, { name, min, max }) {
  const values = new Set();
  const segments = String(raw || '').trim().split(',');
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed) throw new Error(`Invalid cron ${name} field: "${raw}"`);
    const parts = trimmed.split('/');
    if (parts.length > 2) throw new Error(`Invalid cron ${name} step syntax: "${trimmed}"`);
    const rangeExpr = parts[0];
    const step = parts.length === 2 ? Number(parts[1]) : 1;
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) {
      throw new Error(`Invalid cron ${name} step: "${trimmed}"`);
    }

    let start;
    let end;
    if (rangeExpr === '*') {
      start = min;
      end = max;
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) throw new Error(`Invalid cron ${name} range: "${trimmed}"`);
      start = Number(bounds[0]);
      end = Number(bounds[1]);
    } else {
      start = Number(rangeExpr);
      end = parts.length === 2 ? max : start;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new Error(`Cron ${name} value out of range [${min}-${max}]: "${trimmed}"`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(name === 'dayOfWeek' && v === 7 ? 0 : v);
    }
  }
  return {
    isWildcard: raw.trim() === '*',
    values,
  };
}

function parseCronExpression(expr) {
  const raw = String(expr || '').trim();
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields: "${expr}"`);
  }
  return {
    expression: raw,
    minute: parseField(fields[0], FIELD_BOUNDS[0]),
    hour: parseField(fields[1], FIELD_BOUNDS[1]),
    dayOfMonth: parseField(fields[2], FIELD_BOUNDS[2]),
    month: parseField(fields[3], FIELD_BOUNDS[3]),
    dayOfWeek: parseField(fields[4], FIELD_BOUNDS[4]),
  };
}

function matchesCron(parsed, zonedParts) {
  if (!parsed.minute.values.has(zonedParts.minute)) return false;
  if (!parsed.hour.values.has(zonedParts.hour)) return false;
  if (!parsed.month.values.has(zonedParts.month)) return false;

  const domMatch = parsed.dayOfMonth.values.has(zonedParts.dayOfMonth);
  const dowMatch = parsed.dayOfWeek.values.has(zonedParts.dayOfWeek);
  // Standard Vixie cron semantics: when both DOM and DOW are restricted, match if EITHER matches.
  if (!parsed.dayOfMonth.isWildcard && !parsed.dayOfWeek.isWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

module.exports = {
  isValidTimeZone,
  getZonedParts,
  parseCronExpression,
  matchesCron,
};
