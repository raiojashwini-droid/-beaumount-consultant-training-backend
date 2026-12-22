'use strict';

const { rateLimit } = require('express-rate-limit');
const env = require('../../config/environment');

const errorBody = { error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' } };

// Pluggable store factory. Default undefined uses express-rate-limit's built-in in-memory store,
// which is safe for a single server instance only. When running more than one instance, supply a
// shared store (for example Redis or a MySQL-backed store) via configureRateLimitStore().
let storeFactory = null;

function createLimiter({ windowMs, limit, name }) {
  const options = {
    windowMs,
    limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: errorBody,
  };
  if (storeFactory) {
    options.store = storeFactory(name);
  }
  return rateLimit(options);
}

const authLimit = env.isTest ? 1000 : (env.nodeEnv === 'development' ? 200 : 20);

let authLimiterInstance = createLimiter({
  name: 'auth',
  windowMs: 15 * 60 * 1000,
  limit: authLimit,
});

let apiLimiterInstance = createLimiter({
  name: 'api',
  windowMs: 60 * 1000,
  limit: env.isTest ? 10000 : 300,
});

/**
 * Swap in a shared store factory `(limiterName) => ExpressRateLimitStore` before serving traffic.
 * Passing null resets back to the default in-memory store.
 */
function configureRateLimitStore(factory) {
  storeFactory = factory || null;
  authLimiterInstance = createLimiter({
    name: 'auth',
    windowMs: 15 * 60 * 1000,
    limit: authLimit,
  });
  apiLimiterInstance = createLimiter({
    name: 'api',
    windowMs: 60 * 1000,
    limit: env.isTest ? 10000 : 300,
  });
}

const authLimiter = (req, res, next) => authLimiterInstance(req, res, next);
const apiLimiter = (req, res, next) => apiLimiterInstance(req, res, next);

module.exports = { authLimiter, apiLimiter, configureRateLimitStore };
