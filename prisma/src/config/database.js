'use strict';

// Single Prisma Client per process. Prisma is the only database library in this backend:
// it owns the schema and migrations (prisma/schema.prisma) and runs every query.

const { PrismaClient } = require('@prisma/client');
const env = require('./environment');

let instance = null;

/** Build the MySQL connection URL from DATABASE_URL, or from DB_* settings when it is not set. */
function connectionUrl() {
  const base = process.env.DATABASE_URL
    || `mysql://${encodeURIComponent(env.db.user || '')}:${encodeURIComponent(env.db.password || '')}@${env.db.host}:${env.db.port}/${env.db.database || ''}`;
  if (!env.isTest) return base;

  // Tests always run against a separate database whose name ends in _test (never the dev database).
  const url = new URL(process.env.TEST_DATABASE_URL || base);
  if (!process.env.TEST_DATABASE_URL) url.pathname = `/${process.env.TEST_DB_NAME || 'beaumont_test'}`;
  assertSafeTestDatabase(url.pathname.slice(1));
  return url.toString();
}

function assertSafeTestDatabase(dbName) {
  if (!dbName || !/_test$/i.test(String(dbName))) {
    throw new Error(`Refusing to run tests against database "${dbName}": the name must end in "_test".`);
  }
}

// Test-only: tests can watch the SQL Prisma sends (e.g. to prove user input is bound, not concatenated).
const queryListeners = new Set();

/** Shared Prisma Client. One per process. */
function getPrisma() {
  if (!instance) {
    instance = new PrismaClient({
      datasources: { db: { url: connectionUrl() } },
      transactionOptions: { maxWait: 10000, timeout: 30000 },
      log: env.isTest ? [{ emit: 'event', level: 'query' }] : [],
    });
    if (env.isTest) instance.$on('query', (event) => queryListeners.forEach((fn) => fn(event)));
  }
  return instance;
}

/** Test-only: call fn({ query, params }) for every query; returns a function that stops listening. */
function onQuery(fn) {
  if (!env.isTest) throw new Error('onQuery is available in tests only');
  queryListeners.add(fn);
  return () => queryListeners.delete(fn);
}

async function closeDb() {
  if (instance) {
    await instance.$disconnect();
    instance = null;
  }
}

module.exports = { getPrisma, closeDb, connectionUrl, assertSafeTestDatabase, onQuery };
