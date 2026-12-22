'use strict';

/**
 * Backup restore verification script (Developer 1).
 *
 * - Picks the latest backup set in BACKUP_DIR that has a valid manifest JSON AND matching
 *   SHA-256 checksums for both the SQL dump and (when archived) the storage archive.
 * - Restores ONLY into a database whose name ends in "_restore_test"
 *   (default: "<DB_NAME>_restore_test"). Refuses all other targets.
 * - Passes credentials via a temporary user-only option file (chmod 0700 on POSIX;
 *   icacls on Windows), deleted in finally.
 * - Compares restored row counts against the counts stored in the backup manifest
 *   (NOT against the live database, so post-backup writes never cause false failures).
 * - Verifies the storage archive checksum, readability (`tar -tzf`), and that every
 *   ct_document_versions.storage_key in the restored snapshot exists in the archive.
 * - Prints PASS or FAIL with full details.
 *
 * Usage:
 *   BACKUP_DIR="C:\backups\beaumont" node src/scripts/restore-check.js
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { pipeline } = require('node:stream/promises');

const env = require('../config/environment');
const {
  resolveBinary,
  createTempOptionFile,
  isSafeFlatFileName,
  sha256File,
  readCompleteManifestSets,
} = require('./backup');

function assertSafeRestoreTarget(dbName) {
  if (!dbName || !/^[a-z0-9_]+_restore_test$/i.test(String(dbName))) {
    throw new Error(`Refusing to restore into unsafe target database "${dbName}" — name must match /^[a-z0-9_]+_restore_test$/i.`);
  }
}

function runMysql(mysqlBin, cnfPath, sql, dbName = null) {
  const args = [`--defaults-extra-file=${cnfPath}`, '--batch', '--skip-column-names'];
  if (dbName) args.push(dbName);
  args.push('-e', sql);
  const res = spawnSync(mysqlBin, args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`mysql command failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

function readChecksumSidecar(sidecarPath) {
  const content = fs.readFileSync(sidecarPath, 'utf8').trim();
  const hash = content.split(/\s+/)[0] || '';
  return hash.toLowerCase();
}

async function verifyArtifactChecksum(filePath, expectedManifestHash) {
  const sidecarPath = `${filePath}.sha256`;
  if (!fs.existsSync(filePath)) return { ok: false, reason: `missing file: ${path.basename(filePath)}` };
  if (!fs.existsSync(sidecarPath)) return { ok: false, reason: `missing checksum file: ${path.basename(sidecarPath)}` };

  const sidecarHash = readChecksumSidecar(sidecarPath);
  const manifestHash = String(expectedManifestHash || '').toLowerCase();
  if (!manifestHash || sidecarHash !== manifestHash) {
    return { ok: false, reason: `checksum mismatch between manifest and ${path.basename(sidecarPath)}` };
  }

  const actualHash = (await sha256File(filePath)).toLowerCase();
  if (actualHash !== manifestHash) {
    return { ok: false, reason: `SHA-256 mismatch for ${path.basename(filePath)}` };
  }
  return { ok: true, sha256: actualHash };
}

/**
 * Find the newest backup set with a valid manifest JSON and verified SHA-256 checksums.
 * Skips *.partial files, orphan dumps, incomplete sets, and checksum-mismatched sets.
 */
async function findLatestValidBackup(backupDir) {
  const { completeSets } = readCompleteManifestSets(backupDir);
  const skippedCandidates = [];

  for (const candidate of completeSets) {
    const { manifest, manifestName, manifestPath } = candidate;
    if (!manifest.rowCounts || typeof manifest.rowCounts !== 'object' || !Array.isArray(manifest.tables)) {
      skippedCandidates.push({ manifest: manifestName, reason: 'manifest missing tables/rowCounts' });
      continue;
    }

    const sqlPath = path.join(backupDir, manifest.sqlBackup.fileName);
    const sqlCheck = await verifyArtifactChecksum(sqlPath, manifest.sqlBackup.sha256);
    if (!sqlCheck.ok) {
      skippedCandidates.push({ manifest: manifestName, reason: sqlCheck.reason });
      continue;
    }

    let storagePath = null;
    if (manifest.storageBackup?.archived === true) {
      if (!isSafeFlatFileName(manifest.storageBackup.fileName)) {
        skippedCandidates.push({ manifest: manifestName, reason: 'unsafe storageBackup fileName' });
        continue;
      }
      storagePath = path.join(backupDir, manifest.storageBackup.fileName);
      const storageCheck = await verifyArtifactChecksum(storagePath, manifest.storageBackup.sha256);
      if (!storageCheck.ok) {
        skippedCandidates.push({ manifest: manifestName, reason: storageCheck.reason });
        continue;
      }
    }

    return {
      manifest,
      manifestName,
      manifestPath,
      sqlPath,
      storagePath,
      skippedCandidates,
    };
  }

  const detail = skippedCandidates.length
    ? ` Skipped: ${skippedCandidates.map((s) => `${s.manifest} (${s.reason})`).join('; ')}`
    : '';
  throw new Error(`No valid complete backup with manifest and matching checksum found in ${backupDir}.${detail}`);
}

/**
 * Pure comparison helper: compare restored DB counts against manifest row counts.
 */
function compareManifestCounts(manifestCounts, restoredCounts) {
  const expected = manifestCounts && typeof manifestCounts === 'object' ? manifestCounts : {};
  const actual = restoredCounts && typeof restoredCounts === 'object' ? restoredCounts : {};
  const allTables = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();
  const mismatches = [];

  for (const table of allTables) {
    const exp = Object.prototype.hasOwnProperty.call(expected, table) ? Number(expected[table]) : null;
    const res = Object.prototype.hasOwnProperty.call(actual, table) ? Number(actual[table]) : null;
    if (exp !== res) {
      mismatches.push({ table, expected: exp, restored: res });
    }
  }

  return {
    passed: mismatches.length === 0 && allTables.length > 0,
    tablesCompared: allTables.length,
    mismatches,
  };
}

function normalizeArchiveEntry(entry) {
  return String(entry || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
}

/**
 * Pure helper: verify every expected storage_key (`<orgUuid>/<fileUuid>.<ext>`) is present
 * in the archive listing (either verbatim or beneath the archive's single top-level directory).
 */
function verifyStorageArchiveEntries(entries, expectedStorageKeys) {
  const normalizedEntries = new Set();
  for (const raw of entries) {
    const clean = normalizeArchiveEntry(raw);
    if (!clean) continue;
    normalizedEntries.add(clean);
    const firstSlash = clean.indexOf('/');
    if (firstSlash > 0) {
      normalizedEntries.add(clean.slice(firstSlash + 1));
    }
  }

  const missingKeys = [];
  for (const rawKey of expectedStorageKeys) {
    const key = normalizeArchiveEntry(rawKey);
    if (!key) continue;
    if (!normalizedEntries.has(key)) missingKeys.push(key);
  }

  return {
    ok: missingKeys.length === 0,
    archiveEntryCount: entries.length,
    expectedDocumentKeys: expectedStorageKeys.length,
    missingKeys,
  };
}

function listTarArchiveEntries(storagePath, spawnSyncImpl = spawnSync) {
  const res = spawnSyncImpl('tar', ['-tzf', storagePath], { encoding: 'utf8' });
  if (res.error) return { ok: false, error: res.error.message, entries: [] };
  if (res.status !== 0) {
    return { ok: false, error: `tar -tzf failed (exit ${res.status}): ${(res.stderr || '').trim()}`, entries: [] };
  }
  const entries = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return { ok: true, entries };
}

function getCounts(mysqlBin, cnfPath, dbName) {
  const tables = runMysql(
    mysqlBin,
    cnfPath,
    `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${dbName.replace(/'/g, '')}' AND (TABLE_NAME LIKE 'ct\\_%' OR TABLE_NAME = '_prisma_migrations') ORDER BY TABLE_NAME;`,
  );
  const counts = {};
  for (const t of tables) {
    if (!/^(ct_[a-z0-9_]+|_prisma_migrations)$/i.test(t)) continue;
    const [n] = runMysql(mysqlBin, cnfPath, `SELECT COUNT(*) FROM \`${t}\`;`, dbName);
    counts[t] = Number(n || 0);
  }
  return counts;
}

async function main() {
  const backupDir = process.env.BACKUP_DIR;
  if (!backupDir) throw new Error('BACKUP_DIR is required.');

  const sourceDb = env.db.database;
  const targetDb = (process.env.RESTORE_TEST_DB || `${sourceDb}_restore_test`).trim();
  assertSafeRestoreTarget(targetDb);

  const selected = await findLatestValidBackup(path.resolve(backupDir));
  const { manifest, manifestPath, sqlPath, storagePath, skippedCandidates } = selected;

  const mysqlBin = resolveBinary('mysql');
  const optionFile = createTempOptionFile(env.db, 'beaumont-restore-');
  try {
    const exists = runMysql(mysqlBin, optionFile.cnfPath, `SHOW DATABASES LIKE '${targetDb.replace(/'/g, '')}';`);
    if (!exists.length) {
      throw new Error(`Target database "${targetDb}" does not exist. Create it first after owner approval before running restore-check.`);
    }

    // Stream gunzip straight into mysql targeting ONLY *_restore_test.
    const child = spawn(mysqlBin, [`--defaults-extra-file=${optionFile.cnfPath}`, targetDb], {
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const exitPromise = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`mysql restore failed (exit ${code}): ${stderr.trim()}`));
      });
    });

    await Promise.all([
      pipeline(fs.createReadStream(sqlPath), zlib.createGunzip(), child.stdin),
      exitPromise,
    ]);

    const restoredCounts = getCounts(mysqlBin, optionFile.cnfPath, targetDb);
    const dbCheck = compareManifestCounts(manifest.rowCounts, restoredCounts);

    // Check expected document version storage keys from the RESTORED snapshot (not live DB).
    const docVersionCount = Number(restoredCounts.ct_document_versions || 0);
    const docCount = Number(restoredCounts.ct_documents || 0);
    let expectedKeys = [];
    if (docVersionCount > 0 || docCount > 0) {
      if (Object.prototype.hasOwnProperty.call(restoredCounts, 'ct_document_versions')) {
        expectedKeys = runMysql(mysqlBin, optionFile.cnfPath, 'SELECT storage_key FROM ct_document_versions;', targetDb);
      }
    }

    let storageCheck;
    if (!storagePath) {
      const ok = expectedKeys.length === 0;
      storageCheck = {
        archived: false,
        checksumVerified: false,
        tarReadable: false,
        archiveEntryCount: 0,
        expectedDocumentKeys: expectedKeys.length,
        missingKeys: expectedKeys,
        ok,
        reason: ok ? 'No storage archive and no ct_document_versions rows in snapshot' : 'Storage archive missing for snapshot containing document versions',
      };
    } else {
      const tarList = listTarArchiveEntries(storagePath);
      if (!tarList.ok) {
        storageCheck = {
          archived: true,
          file: storagePath,
          checksumVerified: true,
          tarReadable: false,
          archiveEntryCount: 0,
          expectedDocumentKeys: expectedKeys.length,
          missingKeys: [],
          ok: false,
          reason: tarList.error,
        };
      } else {
        const entryCheck = verifyStorageArchiveEntries(tarList.entries, expectedKeys);
        storageCheck = {
          archived: true,
          file: storagePath,
          checksumVerified: true,
          tarReadable: true,
          ...entryCheck,
        };
      }
    }

    const passed = dbCheck.passed && storageCheck.ok;
    console.log(JSON.stringify({
      result: passed ? 'PASS' : 'FAIL',
      manifestFile: manifestPath,
      backupFile: sqlPath,
      backupCreatedAt: manifest.createdAt,
      serverVersion: manifest.serverVersion,
      checksumVerified: true,
      targetDb,
      comparedAgainst: 'manifest',
      tablesCompared: dbCheck.tablesCompared,
      mismatches: dbCheck.mismatches,
      storageCheck,
      skippedCandidates,
    }, null, 2));

    if (!passed) process.exitCode = 1;
  } finally {
    optionFile.cleanup();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('restore-check failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  assertSafeRestoreTarget,
  findLatestValidBackup,
  compareManifestCounts,
  verifyStorageArchiveEntries,
  listTarArchiveEntries,
};