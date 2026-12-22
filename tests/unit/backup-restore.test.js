'use strict';

// Unit tests for backup.js and restore-check.js using temp folders and mocked child processes.
// Never invokes real mysqldump, mysql, or tar.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

const backup = require('../../src/scripts/backup');
const restoreCheck = require('../../src/scripts/restore-check');

function makeTempDir(prefix = 'beaumont-backup-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeCompleteSet(dir, stamp, {
  db = 'beaumont_dev',
  createdAt,
  sqlContent = '-- sql dump',
  storageContent = null,
  rowCounts = { ct_organisations: 1 },
  tables = ['ct_organisations'],
  corruptSqlHash = false,
  omitSqlFile = false,
  omitStorageFile = false,
} = {}) {
  const sqlFileName = `beaumont-db-${db}-${stamp}.sql.gz`;
  const sqlBuf = zlib.gzipSync(Buffer.from(sqlContent, 'utf8'));
  const sqlSha = sha256Buffer(sqlBuf);
  if (!omitSqlFile) {
    fs.writeFileSync(path.join(dir, sqlFileName), sqlBuf);
    fs.writeFileSync(path.join(dir, `${sqlFileName}.sha256`), `${sqlSha}  ${sqlFileName}\n`, 'utf8');
  }

  let storageBackup = { archived: false, reason: 'none' };
  if (storageContent !== null) {
    const storageFileName = `beaumont-storage-${db}-${stamp}.tar.gz`;
    const storageBuf = Buffer.from(storageContent, 'utf8');
    const storageSha = sha256Buffer(storageBuf);
    if (!omitStorageFile) {
      fs.writeFileSync(path.join(dir, storageFileName), storageBuf);
      fs.writeFileSync(path.join(dir, `${storageFileName}.sha256`), `${storageSha}  ${storageFileName}\n`, 'utf8');
    }
    storageBackup = {
      archived: true,
      fileName: storageFileName,
      sizeBytes: storageBuf.length,
      sha256: storageSha,
    };
  }

  const manifestFileName = `beaumont-manifest-${db}-${stamp}.json`;
  const manifest = {
    schemaVersion: 1,
    createdAt,
    database: db,
    serverVersion: '8.0.36',
    isMariaDb: false,
    countSource: 'dump_stream',
    tables,
    rowCounts,
    sqlBackup: {
      fileName: sqlFileName,
      sizeBytes: sqlBuf.length,
      sha256: corruptSqlHash ? '0'.repeat(64) : sqlSha,
    },
    storageBackup,
  };
  fs.writeFileSync(path.join(dir, manifestFileName), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { manifestFileName, sqlFileName, storageBackup };
}

function makeMockSpawn({ chunks = [], exitCode = 0, stderrText = '', emitError = null }) {
  return () => {
    const child = new EventEmitter();
    const stream = Readable.from(chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'))));
    child.stdout = stream;
    child.stderr = new EventEmitter();
    if (emitError) {
      setImmediate(() => {
        if (stderrText) child.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
        stream.destroy(emitError);
        child.emit('error', emitError);
      });
    } else {
      stream.on('end', () => {
        setImmediate(() => {
          if (stderrText) child.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
          child.emit('close', exitCode);
        });
      });
      stream.on('error', (err) => child.emit('error', err));
    }
    return child;
  };
}

test('dumpSqlToGzipAtomic deletes partial file on mysqldump failure and never creates final file', async () => {
  const dir = makeTempDir();
  try {
    const sqlPath = path.join(dir, 'beaumont-db-beaumont_dev-fail.sql.gz');
    await assert.rejects(
      () => backup.dumpSqlToGzipAtomic({
        mysqldumpBin: 'mock-mysqldump',
        dumpArgs: [],
        sqlFilePath: sqlPath,
        tables: ['ct_users'],
        spawnImpl: makeMockSpawn({
          chunks: ["INSERT INTO `ct_users` VALUES ('u1','a@b.test');"],
          exitCode: 2,
          stderrText: 'mocked mysqldump crash',
        }),
      }),
      /mysqldump failed \(exit 2\)/,
    );
    assert.equal(fs.existsSync(sqlPath), false);
    assert.equal(fs.existsSync(`${sqlPath}.partial`), false);

    await assert.rejects(
      () => backup.dumpSqlToGzipAtomic({
        mysqldumpBin: 'mock-mysqldump',
        dumpArgs: [],
        sqlFilePath: sqlPath,
        tables: ['ct_users'],
        spawnImpl: makeMockSpawn({ emitError: new Error('ENOENT mock') }),
      }),
      /ENOENT mock/,
    );
    assert.equal(fs.existsSync(sqlPath), false);
    assert.equal(fs.existsSync(`${sqlPath}.partial`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dumpSqlToGzipAtomic atomically renames on exit 0 and counts rows across chunk boundaries, quotes, escapes, emojis, and triggers', async () => {
  const dir = makeTempDir();
  try {
    const sqlPath = path.join(dir, 'beaumont-db-beaumont_dev-ok.sql.gz');
    const dumpSql = [
      '-- comment line',
      'CREATE TABLE `ct_empty` (`id` varchar(36));',
      "INSERT INTO `ct_audit_log` VALUES ('a1','{\\\"k\\\":\\\"),(\\\",\\\"q\\\":\\\"it\\'s\\\\\\\"}','2026-12-21 10:00:00.123'),('a2','emoji 🚀 café','2026-12-21 10:00:01.000');",
      'INSERT INTO `ct_users` (`id`, `name`) VALUES (\'u1\',\'O\'\'Brien\');',
      'DELIMITER ;;',
      'CREATE TRIGGER `trg_x` AFTER INSERT ON `ct_users` FOR EACH ROW BEGIN',
      "INSERT INTO `ct_audit_log` VALUES ('should-not-count');",
      'END ;;',
      'DELIMITER ;',
      '',
    ].join('\n');

    // Slice into tiny chunks so multi-byte emoji UTF-8 and escape sequences cross chunk boundaries.
    const raw = Buffer.from(dumpSql, 'utf8');
    const chunks = [];
    for (let i = 0; i < raw.length; i += 7) chunks.push(raw.subarray(i, i + 7));

    const { rowCounts } = await backup.dumpSqlToGzipAtomic({
      mysqldumpBin: 'mock-mysqldump',
      dumpArgs: [],
      sqlFilePath: sqlPath,
      tables: ['ct_audit_log', 'ct_users', 'ct_empty'],
      spawnImpl: makeMockSpawn({ chunks, exitCode: 0 }),
    });

    assert.equal(fs.existsSync(sqlPath), true);
    assert.equal(fs.existsSync(`${sqlPath}.partial`), false);
    assert.deepEqual(rowCounts, {
      ct_audit_log: 2,
      ct_users: 1,
      ct_empty: 0,
    });
    const unzipped = zlib.gunzipSync(fs.readFileSync(sqlPath)).toString('utf8');
    assert.equal(unzipped, dumpSql);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('archiveStorageAtomic cleans up partial file on failure and renames on exit 0', () => {
  const dir = makeTempDir();
  try {
    const outPath = path.join(dir, 'beaumont-storage-beaumont_dev-test.tar.gz');
    assert.throws(
      () => backup.archiveStorageAtomic({
        storageRoot: dir,
        storageFilePath: outPath,
        spawnSyncImpl: (_cmd, args) => {
          fs.writeFileSync(args[1], 'half-tar');
          return { status: 1, stderr: 'tar mock failure' };
        },
      }),
      /tar archive failed/,
    );
    assert.equal(fs.existsSync(outPath), false);
    assert.equal(fs.existsSync(`${outPath}.partial`), false);

    backup.archiveStorageAtomic({
      storageRoot: dir,
      storageFilePath: outPath,
      spawnSyncImpl: (_cmd, args) => {
        fs.writeFileSync(args[1], 'ok-tar');
        return { status: 0, stderr: '' };
      },
    });
    assert.equal(fs.existsSync(outPath), true);
    assert.equal(fs.existsSync(`${outPath}.partial`), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('pruneOldBackups prunes only complete sets and ignores *.partial and incomplete/orphan files', () => {
  const dir = makeTempDir();
  try {
    const s1 = writeCompleteSet(dir, '2026-12-01_00-00-00-000Z', { createdAt: '2026-12-01T00:00:00.000Z', storageContent: 'tar1' });
    const s2 = writeCompleteSet(dir, '2026-12-02_00-00-00-000Z', { createdAt: '2026-12-02T00:00:00.000Z', storageContent: 'tar2' });
    const s3 = writeCompleteSet(dir, '2026-12-03_00-00-00-000Z', { createdAt: '2026-12-03T00:00:00.000Z', storageContent: 'tar3' });

    // Incomplete / orphan / partial artifacts that MUST be ignored and kept.
    const orphanSql = 'beaumont-db-beaumont_dev-2026-12-04_00-00-00-000Z.sql.gz';
    const partialSql = 'beaumont-db-beaumont_dev-2026-12-05_00-00-00-000Z.sql.gz.partial';
    const partialManifest = 'beaumont-manifest-beaumont_dev-2026-12-05_00-00-00-000Z.json.partial';
    const partialStorage = 'beaumont-storage-beaumont_dev-2026-12-05_00-00-00-000Z.tar.gz.partial';
    fs.writeFileSync(path.join(dir, orphanSql), 'orphan');
    fs.writeFileSync(path.join(dir, partialSql), 'partial');
    fs.writeFileSync(path.join(dir, partialManifest), 'partial');
    fs.writeFileSync(path.join(dir, partialStorage), 'partial');
    const incomplete = writeCompleteSet(dir, '2026-11-30_00-00-00-000Z', { createdAt: '2026-11-30T00:00:00.000Z', omitSqlFile: true });

    const res = backup.pruneOldBackups(dir, 1);
    assert.equal(res.keptCount, 1);
    assert.equal(res.prunedSets, 2);
    assert.equal(res.ignoredPartials, 3);
    assert.equal(res.ignoredIncompleteManifests, 1);

    // Newest complete set kept; older 2 complete sets removed.
    assert.equal(fs.existsSync(path.join(dir, s3.manifestFileName)), true);
    assert.equal(fs.existsSync(path.join(dir, s3.sqlFileName)), true);
    assert.equal(fs.existsSync(path.join(dir, s1.manifestFileName)), false);
    assert.equal(fs.existsSync(path.join(dir, s1.sqlFileName)), false);
    assert.equal(fs.existsSync(path.join(dir, s2.manifestFileName)), false);

    // Partial, orphan, and incomplete manifest untouched.
    assert.equal(fs.existsSync(path.join(dir, orphanSql)), true);
    assert.equal(fs.existsSync(path.join(dir, partialSql)), true);
    assert.equal(fs.existsSync(path.join(dir, partialManifest)), true);
    assert.equal(fs.existsSync(path.join(dir, partialStorage)), true);
    assert.equal(fs.existsSync(path.join(dir, incomplete.manifestFileName)), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('findLatestValidBackup skips partial, orphan, and checksum-mismatched sets', async () => {
  const dir = makeTempDir();
  try {
    const valid = writeCompleteSet(dir, '2026-12-01_00-00-00-000Z', { createdAt: '2026-12-01T00:00:00.000Z', storageContent: 'tar-ok' });
    writeCompleteSet(dir, '2026-12-02_00-00-00-000Z', { createdAt: '2026-12-02T00:00:00.000Z', corruptSqlHash: true });
    fs.writeFileSync(path.join(dir, 'beaumont-db-beaumont_dev-2026-12-03_00-00-00-000Z.sql.gz'), 'orphan-newer');
    fs.writeFileSync(path.join(dir, 'beaumont-db-beaumont_dev-2026-12-04_00-00-00-000Z.sql.gz.partial'), 'partial-newest');

    const picked = await restoreCheck.findLatestValidBackup(dir);
    assert.equal(picked.manifestName, valid.manifestFileName);
    assert.equal(picked.skippedCandidates.length, 1);
    assert.match(picked.skippedCandidates[0].reason, /checksum mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compareManifestCounts compares strictly against manifest counts and reports mismatches', () => {
  const ok = restoreCheck.compareManifestCounts(
    { ct_users: 5, ct_organisations: 2, ct_settings: 0 },
    { ct_users: 5, ct_organisations: 2, ct_settings: 0 },
  );
  assert.equal(ok.passed, true);
  assert.equal(ok.tablesCompared, 3);
  assert.deepEqual(ok.mismatches, []);

  const bad = restoreCheck.compareManifestCounts(
    { ct_users: 5, ct_missing: 1 },
    { ct_users: 4, ct_extra: 2 },
  );
  assert.equal(bad.passed, false);
  assert.deepEqual(bad.mismatches, [
    { table: 'ct_extra', expected: null, restored: 2 },
    { table: 'ct_missing', expected: 1, restored: null },
    { table: 'ct_users', expected: 5, restored: 4 },
  ]);

  assert.equal(restoreCheck.compareManifestCounts({}, {}).passed, false);
});

test('verifyStorageArchiveEntries matches storage keys beneath archive root and flags missing keys', () => {
  const k1 = '11111111-1111-1111-1111-111111111111/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.pdf';
  const k2 = '11111111-1111-1111-1111-111111111111/bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.docx';

  const ok = restoreCheck.verifyStorageArchiveEntries(
    ['private-storage/', `private-storage/${k1}`, `./private-storage\\${k2.replace('/', '\\')}`],
    [k1, k2],
  );
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.missingKeys, []);

  const bad = restoreCheck.verifyStorageArchiveEntries(
    ['private-storage/', `private-storage/${k1}`],
    [k1, k2],
  );
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.missingKeys, [k2]);
});

test('assertSafeRestoreTarget allows only safe *_restore_test names and blocks everything else', () => {
  assert.doesNotThrow(() => restoreCheck.assertSafeRestoreTarget('beaumont_dev_restore_test'));
  assert.doesNotThrow(() => restoreCheck.assertSafeRestoreTarget('app_restore_test'));

  for (const unsafe of [
    'beaumont_dev',
    'beaumont_prod',
    'beaumont_test',
    'restore_test_db',
    '',
    null,
    'foo_restore_test; DROP TABLE ct_users',
    'foo-bar_restore_test',
  ]) {
    assert.throws(() => restoreCheck.assertSafeRestoreTarget(unsafe), /Refusing to restore/);
  }
});

test('assertBackupDirOutsideRepo blocks paths inside repository and allows temp folder', () => {
  assert.throws(() => backup.assertBackupDirOutsideRepo(path.resolve(__dirname, '../..')), /inside the repository/);
  const ext = makeTempDir();
  try {
    assert.equal(backup.assertBackupDirOutsideRepo(ext), path.resolve(ext));
  } finally {
    fs.rmSync(ext, { recursive: true, force: true });
  }
});

test('createTempOptionFile writes private option file and cleans up directory', () => {
  const opt = backup.createTempOptionFile({
    host: '127.0.0.1',
    port: 3306,
    user: 'dummy_user',
    password: 'dummy-password-not-real',
  }, 'beaumont-opt-test-');
  try {
    assert.equal(fs.existsSync(opt.cnfPath), true);
    const content = fs.readFileSync(opt.cnfPath, 'utf8');
    assert.match(content, /^\[client\]/m);
    assert.match(content, /default-character-set=utf8mb4/);
  } finally {
    opt.cleanup();
  }
  assert.equal(fs.existsSync(opt.cnfPath), false);
  assert.equal(fs.existsSync(opt.tmpDir), false);
});
