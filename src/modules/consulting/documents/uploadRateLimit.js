'use strict';

/**
 * Upload-specific rate limiting & concurrency guard (Developer 3 — D3-MP5).
 *
 * Lives strictly inside documents/ so Developer 1's shared core/middleware/rateLimiter.js
 * is untouched. Enforces:
 *  - Per-user sliding window upload limit (UPLOAD_RATE_LIMIT, default 60/15min; 1000 in test).
 *  - Per-organisation sliding window limit (2x per-user limit).
 *  - Per-user in-flight concurrent upload cap (UPLOAD_MAX_CONCURRENT, default 4).
 *
 * Store interface is pluggable via configureUploadLimitStore() so Redis/MySQL can be
 * swapped in before multi-instance production deployment. Default is single-instance in-memory.
 */

const AppError = require('../../../core/errors/AppError');

class InMemoryUploadLimitStore {
  constructor() {
    this.windows = new Map();
    this.inflight = new Map();
  }

  hit(key, windowMs, now = Date.now()) {
    const cutoff = now - windowMs;
    const prev = this.windows.get(key) || [];
    const active = prev.filter((ts) => ts > cutoff);
    active.push(now);
    this.windows.set(key, active);
    return active.length;
  }

  incrementInflight(key) {
    const next = (this.inflight.get(key) || 0) + 1;
    this.inflight.set(key, next);
    return next;
  }

  decrementInflight(key) {
    const next = Math.max(0, (this.inflight.get(key) || 1) - 1);
    if (next === 0) this.inflight.delete(key);
    else this.inflight.set(key, next);
    return next;
  }

  reset() {
    this.windows.clear();
    this.inflight.clear();
  }
}

let activeStore = new InMemoryUploadLimitStore();
let overrideConfig = null;

function configureUploadLimitStore(store) {
  activeStore = store || new InMemoryUploadLimitStore();
}

function setUploadLimitConfig(cfg) {
  overrideConfig = cfg || null;
}

function resetUploadLimits() {
  if (typeof activeStore.reset === 'function') activeStore.reset();
  overrideConfig = null;
}

function getConfig() {
  const isTest = (process.env.NODE_ENV || 'development') === 'test';
  const userMax = overrideConfig?.userMax
    ?? (Number.parseInt(process.env.UPLOAD_RATE_LIMIT || '', 10) || (isTest ? 1000 : 60));
  const orgMax = overrideConfig?.orgMax ?? userMax * 2;
  const windowMs = overrideConfig?.windowMs
    ?? (Number.parseInt(process.env.UPLOAD_RATE_WINDOW_MS || '', 10) || 15 * 60 * 1000);
  const maxConcurrent = overrideConfig?.maxConcurrent
    ?? (Number.parseInt(process.env.UPLOAD_MAX_CONCURRENT || '', 10) || (isTest ? 20 : 4));
  return { userMax, orgMax, windowMs, maxConcurrent };
}

function uploadRateLimit(req, res, next) {
  const { userMax, orgMax, windowMs, maxConcurrent } = getConfig();
  const userId = req.principal?.id || req.ip || 'anonymous';
  const orgId = req.valid?.params?.orgId || req.principal?.organisationId || null;

  const userKey = `user:${userId}`;
  const userCount = activeStore.hit(userKey, windowMs);
  if (userCount > userMax) {
    return next(new AppError(429, 'RATE_LIMITED', 'Upload rate limit exceeded. Please try again later.'));
  }

  if (orgId) {
    const orgCount = activeStore.hit(`org:${orgId}`, windowMs);
    if (orgCount > orgMax) {
      return next(new AppError(429, 'RATE_LIMITED', 'Organisation upload rate limit exceeded. Please try again later.'));
    }
  }

  const inflightKey = `inflight:${userId}`;
  const active = activeStore.incrementInflight(inflightKey);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeStore.decrementInflight(inflightKey);
  };

  if (active > maxConcurrent) {
    release();
    return next(new AppError(429, 'RATE_LIMITED', 'Too many concurrent uploads. Please wait for current uploads to finish.'));
  }

  res.once('finish', release);
  res.once('close', release);
  return next();
}

module.exports = {
  InMemoryUploadLimitStore,
  configureUploadLimitStore,
  setUploadLimitConfig,
  resetUploadLimits,
  uploadRateLimit,
};
