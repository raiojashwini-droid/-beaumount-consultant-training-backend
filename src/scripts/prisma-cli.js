'use strict';

/**
 * Safe Prisma CLI wrapper for development/deployment commands.
 * Resolves DATABASE_URL via src/config/database.js (from DATABASE_URL or DB_* env vars)
 * without printing credentials or connection strings.
 */

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { connectionUrl } = require('../config/database');

const args = process.argv.slice(2);
if (!args.length) {
  console.error('Usage: node src/scripts/prisma-cli.js <prisma-subcommand> [args...]');
  process.exit(1);
}

const url = connectionUrl();
const prismaCli = path.join(__dirname, '..', '..', 'node_modules', 'prisma', 'build', 'index.js');
const result = spawnSync(process.execPath, [prismaCli, ...args], {
  cwd: path.join(__dirname, '..', '..'),
  stdio: 'inherit',
  env: { ...process.env, DATABASE_URL: url },
});

process.exit(result.status ?? 1);
