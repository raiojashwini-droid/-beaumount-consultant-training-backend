'use strict';

const env = require('../../config/environment');

function getAllowedOrigins() {
  const raw = process.env.CORS_ORIGINS !== undefined ? process.env.CORS_ORIGINS : env.corsOrigins.join(',');
  return new Set(
    String(raw || '')
      .split(',')
      .map((s) => s.trim().replace(/\/+$/, ''))
      .filter(Boolean),
  );
}

/**
 * Strict CORS allow-list middleware.
 * - Allows nothing by default (when CORS_ORIGINS is empty).
 * - Grants credentials ONLY to explicitly listed exact origins.
 * - Never emits wildcard Access-Control-Allow-Origin: *.
 */
function corsAllowList(req, res, next) {
  const origin = req.get('origin');
  if (!origin) return next();

  const normalized = origin.trim().replace(/\/+$/, '');
  const allowed = getAllowedOrigins();
  res.vary('Origin');

  if (!allowed.has(normalized)) {
    if (req.method === 'OPTIONS') return res.status(403).end();
    return next();
  }

  res.set('Access-Control-Allow-Origin', normalized);
  res.set('Access-Control-Allow-Credentials', 'true');

  if (req.method === 'OPTIONS') {
    res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Authorization,Content-Type');
    res.set('Access-Control-Max-Age', '600');
    return res.status(204).end();
  }
  return next();
}

module.exports = { corsAllowList, getAllowedOrigins };
