'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { connectionUrl, assertSafeTestDatabase } = require('../../src/config/database');

test('connectionUrl resolves a mysql URL ending with _test when NODE_ENV=test', () => {
  const res = spawnSync(
    process.execPath,
    ['-e', "const { connectionUrl } = require('./src/config/database'); const u = new URL(connectionUrl()); console.log(u.protocol + '|' + u.pathname.slice(1));"],
    {
      cwd: path.join(__dirname, '..', '..'),
      env: { ...process.env, NODE_ENV: 'test' },
      encoding: 'utf8',
    },
  );
  assert.equal(res.status, 0, res.stderr);
  const [protocol, dbName] = res.stdout.trim().split('|');
  assert.equal(protocol, 'mysql:');
  assert.ok(dbName.endsWith('_test'));
});

test('assertSafeTestDatabase rejects non-test database names', () => {
  assert.throws(() => assertSafeTestDatabase('beaumont_dev'), /must end in "_test"/);
  assert.doesNotThrow(() => assertSafeTestDatabase('beaumont_test'));
});

test('prisma-cli exits non-zero when invoked with no Prisma subcommand', () => {
  const scriptPath = path.join(__dirname, '..', '..', 'src', 'scripts', 'prisma-cli.js');
  const res = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8' });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Usage:/);
});
