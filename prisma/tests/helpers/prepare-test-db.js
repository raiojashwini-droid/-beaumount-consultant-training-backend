'use strict';

/**
 * Run before the test suite (`npm test`): applies the Prisma migrations to the TEST database only.
 *
 * The URL comes from src/config/database.js in test mode, which refuses any database whose name does not
 * end in _test (TEST_DATABASE_URL, or the DB_* / DATABASE_URL settings with the name replaced by
 * TEST_DB_NAME or beaumont_test). `prisma migrate deploy` only applies pending migrations: it never
 * resets or drops anything.
 */

process.env.NODE_ENV = 'test';

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { connectionUrl } = require('../../src/config/database');

const url = connectionUrl();
const dbName = new URL(url).pathname.slice(1);
console.log(`[test-db] applying Prisma migrations to test database "${dbName}"`);

const prismaCli = path.join(__dirname, '..', '..', 'node_modules', 'prisma', 'build', 'index.js');
const result = spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
  cwd: path.join(__dirname, '..', '..'),
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: url },
});
process.exit(result.status ?? 1);
