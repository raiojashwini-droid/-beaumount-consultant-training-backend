'use strict';

/**
 * Non-destructive database + private storage backup script (Developer 1).
 *
 * - Dumps only ct_* tables and _prisma_migrations using mysqldump --single-transaction
 *   --routines --triggers (adds --set-gtid-purged=OFF on MySQL, omits it on MariaDB).
 * - Passes credentials via a temporary option file inside a user-only directory
 *   (chmod 0700 on POSIX; icacls restricted NTFS ACL on Windows), deleted in finally.
 *   Never puts passwords on the command line or in logs.
 * - Streams dumps to *.partial files and renames atomically only after exit code 0 and
 *   stream completion. On failure, deletes partial and uncommitted files from this run.
 * - Counts exact row totals directly from the dump stream (same consistent snapshot as
 *   the SQL dump itself) and writes a manifest JSON LAST to mark a complete backup set.
 * - Prunes only complete backup sets (those with a valid manifest), never *.partial or
 *   incomplete/orphan files.
 *
 * Usage:
 *   BACKUP_DIR="C:\backups\beaumont" node src/scripts/backup.js
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const env = require('../config/environment');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(BACKEND_ROOT, '..');
const MANIFEST_RE = /^beaumont-manifest-(.+)\.json$/;

function resolveBinary(name) {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const envDir = process.env.MYSQL_BIN_DIR;
  if (envDir) {
    const candidate = path.join(envDir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  const xamppCandidate = path.join('C:\\xampp\\mysql\\bin', exe);
  if (process.platform === 'win32' && fs.existsSync(xamppCandidate)) return xamppCandidate;
  return name;
}

function escapeOptionValue(val) {
  return String(val ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getWindowsPrincipal() {
  const res = spawnSync('whoami', [], { encoding: 'utf8' });
  if (res.status === 0) {
    const who = res.stdout.trim();
    if (who) return who;
  }
  const user = os.userInfo().username;
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
}

/**
 * Create a temporary MySQL option file inside a private single-user directory.
 * On Windows, chmod 0600 does not restrict NTFS ACLs, so we apply icacls before
 * writing the credentials file so only the current user can read or modify it.
 */
function createTempOptionFile(dbConfig = env.db, prefix = 'beaumont-my-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  };

  try {
    if (process.platform === 'win32') {
      const principal = getWindowsPrincipal();
      const aclRes = spawnSync(
        'icacls',
        [tmpDir, '/inheritance:r', '/grant:r', `${principal}:(OI)(CI)F`],
        { encoding: 'utf8' },
      );
      if (aclRes.status !== 0) {
        throw new Error(`Failed to lock down temporary credentials directory with icacls (exit ${aclRes.status}): ${(aclRes.stderr || aclRes.stdout || '').trim()}`);
      }
    } else {
      fs.chmodSync(tmpDir, 0o700);
    }

    const cnfPath = path.join(tmpDir, 'client.cnf');
    const content = [
      '[client]',
      `host=${dbConfig.host}`,
      `port=${dbConfig.port}`,
      `user="${escapeOptionValue(dbConfig.user)}"`,
      `password="${escapeOptionValue(dbConfig.password || '')}"`,
      'default-character-set=utf8mb4',
      '',
    ].join('\n');
    fs.writeFileSync(cnfPath, content, { mode: 0o600, encoding: 'utf8' });
    return { cnfPath, tmpDir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

function assertBackupDirOutsideRepo(backupDir) {
  const resolved = path.resolve(backupDir);
  const rel = path.relative(REPO_ROOT, resolved);
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(`Refusing to write backups inside the repository (${resolved}). Set BACKUP_DIR outside ${REPO_ROOT}.`);
  }
  return resolved;
}

function isSafeFlatFileName(name) {
  return typeof name === 'string' && name.length > 0 && path.basename(name) === name && !name.includes('/') && !name.includes('\\') && !name.includes('..');
}

function queryScalarList(mysqlBin, cnfPath, sql, dbName = null) {
  const args = [`--defaults-extra-file=${cnfPath}`, '--batch', '--skip-column-names'];
  if (dbName) args.push(dbName);
  args.push('-e', sql);
  const res = spawnSync(mysqlBin, args, { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`mysql query failed (exit ${res.status}): ${res.stderr.trim()}`);
  }
  return res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const s = fs.createReadStream(filePath);
    s.on('data', (chunk) => hash.update(chunk));
    s.on('error', reject);
    s.on('end', resolve);
  });
  return hash.digest('hex');
}

function writeFileAtomic(targetPath, content, encoding = 'utf8') {
  const partialPath = `${targetPath}.partial`;
  try {
    fs.writeFileSync(partialPath, content, encoding);
    fs.renameSync(partialPath, targetPath);
  } catch (err) {
    fs.rmSync(partialPath, { force: true });
    throw err;
  }
}

function timestampSlug(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', 'Z');
}

/**
 * Streaming SQL dump row counter.
 * Counts exact row tuples per table directly from the mysqldump output stream so counts
 * come from the exact same consistent snapshot as the dump itself.
 * Handles extended INSERTs, quoted delimiters, backslash escapes, UTF-8 chunk boundaries,
 * comments, and DELIMITER switches used around triggers/routines.
 */
function createSqlDumpRowCounter(tables) {
  const allowed = new Set(tables);
  const counts = Object.fromEntries(tables.map((t) => [t, 0]));
  const decoder = new StringDecoder('utf8');

  let mode = 'idle'; // idle | skip_stmt | insert_header | values | single | double | line_comment | block_comment
  let prevMode = 'idle';
  let escaped = false;
  let parenDepth = 0;
  let headerBuf = '';
  let currentTable = null;
  let atLineStart = true;
  let delimiter = ';';
  let lineBuf = '';
  let inDelimiterDirective = false;

  const INSERT_HEADER_RE = /^INSERT\s+(?:LOW_PRIORITY\s+|DELAYED\s+|HIGH_PRIORITY\s+)?(?:IGNORE\s+)?INTO\s+`?([A-Za-z0-9_]+)`?(?:\s*\([^;]*?\))?\s+VALUES\b/i;

  function processHeaderChar(ch) {
    headerBuf += ch;
    const trimmed = headerBuf.trimStart();
    if (!trimmed) return;
    if (delimiter !== ';' || !/^I/i.test(trimmed)) {
      mode = 'skip_stmt';
      headerBuf = '';
      if (ch === ';') mode = 'idle';
      return;
    }
    if (trimmed.length >= 6 && !/^INSERT\b/i.test(trimmed)) {
      mode = 'skip_stmt';
      headerBuf = '';
      if (ch === ';') mode = 'idle';
      return;
    }
    const m = INSERT_HEADER_RE.exec(trimmed);
    if (m) {
      const tbl = m[1];
      if (allowed.has(tbl)) {
        currentTable = tbl;
        mode = 'values';
        parenDepth = 0;
      } else {
        currentTable = null;
        mode = 'skip_stmt';
      }
      headerBuf = '';
      return;
    }
    if (ch === ';' && parenDepth === 0) {
      mode = 'idle';
      headerBuf = '';
    }
  }

  function feedString(str) {
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      const next = i + 1 < str.length ? str[i + 1] : '';

      if (mode === 'line_comment') {
        if (ch === '\n') {
          mode = prevMode;
          atLineStart = true;
        }
        continue;
      }
      if (mode === 'block_comment') {
        if (ch === '*' && next === '/') {
          mode = prevMode;
          i += 1;
        } else if (ch === '\n') {
          atLineStart = true;
        }
        continue;
      }
      if (mode === 'single') {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === "'") {
          mode = prevMode;
        }
        if (ch === '\n') atLineStart = true;
        continue;
      }
      if (mode === 'double') {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          mode = prevMode;
        }
        if (ch === '\n') atLineStart = true;
        continue;
      }

      if (inDelimiterDirective) {
        if (ch === '\n') {
          const dm = /^DELIMITER\s+(\S+)/i.exec(lineBuf.trim());
          if (dm) delimiter = dm[1];
          lineBuf = '';
          inDelimiterDirective = false;
          atLineStart = true;
          mode = 'idle';
        } else {
          lineBuf += ch;
        }
        continue;
      }

      if (mode === 'idle') {
        if (ch === '\n' || ch === '\r' || ch === ' ' || ch === '\t') {
          if (ch === '\n') atLineStart = true;
          continue;
        }
        if (ch === '#') {
          prevMode = 'idle';
          mode = 'line_comment';
          continue;
        }
        if (ch === '-' && next === '-') {
          prevMode = 'idle';
          mode = 'line_comment';
          i += 1;
          continue;
        }
        if (ch === '/' && next === '*') {
          prevMode = 'idle';
          mode = 'block_comment';
          i += 1;
          continue;
        }
        if (atLineStart && (ch === 'D' || ch === 'd')) {
          // Check DELIMITER directives only at start of line when idle.
          const look = str.slice(i, i + 10);
          if (/^DELIMITER\s/i.test(look) || (look.length < 10 && 'delimiter '.startsWith(look.toLowerCase()))) {
            inDelimiterDirective = true;
            lineBuf = ch;
            atLineStart = false;
            continue;
          }
        }
        atLineStart = false;
        headerBuf = '';
        mode = 'insert_header';
        processHeaderChar(ch);
        continue;
      }

      if (mode === 'insert_header') {
        if (ch === '\n') atLineStart = true;
        else atLineStart = false;
        processHeaderChar(ch);
        continue;
      }

      if (mode === 'skip_stmt') {
        if (ch === "'") { prevMode = 'skip_stmt'; mode = 'single'; escaped = false; }
        else if (ch === '"') { prevMode = 'skip_stmt'; mode = 'double'; escaped = false; }
        else if (delimiter.length > 1 && str.startsWith(delimiter, i)) {
          mode = 'idle';
          i += delimiter.length - 1;
        } else if (delimiter === ';' && ch === ';') {
          mode = 'idle';
        }
        atLineStart = ch === '\n';
        continue;
      }

      if (mode === 'values') {
        if (ch === "'") { prevMode = 'values'; mode = 'single'; escaped = false; }
        else if (ch === '"') { prevMode = 'values'; mode = 'double'; escaped = false; }
        else if (ch === '(') {
          if (parenDepth === 0) counts[currentTable] += 1;
          parenDepth += 1;
        } else if (ch === ')') {
          if (parenDepth > 0) parenDepth -= 1;
        } else if (ch === ';' && parenDepth === 0) {
          mode = 'idle';
          currentTable = null;
        }
        atLineStart = ch === '\n';
      }
    }
  }

  return {
    write(chunk) {
      feedString(decoder.write(chunk));
    },
    end() {
      feedString(decoder.end());
    },
    getCounts() {
      return { ...counts };
    },
  };
}

/**
 * Run mysqldump, stream through row counter + gzip to `<sqlFilePath>.partial`, and rename
 * to `<sqlFilePath>` ONLY after mysqldump exits with code 0 and the gzip stream finishes.
 * Deletes the partial file on any failure.
 */
async function dumpSqlToGzipAtomic({
  mysqldumpBin,
  dumpArgs,
  sqlFilePath,
  tables,
  spawnImpl = spawn,
}) {
  const partialPath = `${sqlFilePath}.partial`;
  const rowCounter = createSqlDumpRowCounter(tables);
  const countingStream = new Transform({
    transform(chunk, _enc, cb) {
      try {
        rowCounter.write(chunk);
        cb(null, chunk);
      } catch (err) {
        cb(err);
      }
    },
    flush(cb) {
      try {
        rowCounter.end();
        cb();
      } catch (err) {
        cb(err);
      }
    },
  });

  const child = spawnImpl(mysqldumpBin, dumpArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  if (child.stderr) {
    child.stderr.on('data', (d) => { stderr += d.toString(); });
  }

  const exitPromise = new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`mysqldump failed (exit ${code}): ${stderr.trim()}`));
    });
  });

  const outStream = fs.createWriteStream(partialPath);
  const pipePromise = pipeline(child.stdout, countingStream, zlib.createGzip({ level: 9 }), outStream);

  try {
    const results = await Promise.allSettled([pipePromise, exitPromise]);
    const failure = results.find((r) => r.status === 'rejected');
    if (failure) throw failure.reason;
    fs.renameSync(partialPath, sqlFilePath);
    return { rowCounts: rowCounter.getCounts() };
  } catch (err) {
    outStream.destroy();
    fs.rmSync(partialPath, { force: true });
    throw err;
  }
}

/**
 * Create a tar.gz archive of STORAGE_ROOT via `<storageFilePath>.partial`, renaming only
 * after tar exits with code 0. Deletes the partial file on failure.
 */
function archiveStorageAtomic({ storageRoot, storageFilePath, spawnSyncImpl = spawnSync }) {
  const partialPath = `${storageFilePath}.partial`;
  try {
    const tarRes = spawnSyncImpl(
      'tar',
      ['-czf', partialPath, '-C', path.dirname(storageRoot), path.basename(storageRoot)],
      { encoding: 'utf8' },
    );
    if (tarRes.error) throw tarRes.error;
    if (tarRes.status !== 0) {
      throw new Error(`tar archive failed (exit ${tarRes.status}): ${(tarRes.stderr || '').trim()}`);
    }
    fs.renameSync(partialPath, storageFilePath);
  } catch (err) {
    fs.rmSync(partialPath, { force: true });
    throw err;
  }
}

function readCompleteManifestSets(backupDir) {
  const entries = fs.readdirSync(backupDir);
  const completeSets = [];
  let incompleteManifests = 0;

  for (const name of entries) {
    if (!MANIFEST_RE.test(name)) continue;
    const manifestPath = path.join(backupDir, name);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      incompleteManifests += 1;
      continue;
    }

    const sqlName = manifest?.sqlBackup?.fileName;
    if (!isSafeFlatFileName(sqlName)) {
      incompleteManifests += 1;
      continue;
    }
    const sqlPath = path.join(backupDir, sqlName);
    const sqlShaPath = `${sqlPath}.sha256`;
    if (!fs.existsSync(sqlPath) || !fs.existsSync(sqlShaPath)) {
      incompleteManifests += 1;
      continue;
    }

    const storageArchived = manifest?.storageBackup?.archived === true;
    const storageName = storageArchived ? manifest?.storageBackup?.fileName : null;
    if (storageArchived) {
      if (!isSafeFlatFileName(storageName)) {
        incompleteManifests += 1;
        continue;
      }
      const storagePath = path.join(backupDir, storageName);
      const storageShaPath = `${storagePath}.sha256`;
      if (!fs.existsSync(storagePath) || !fs.existsSync(storageShaPath)) {
        incompleteManifests += 1;
        continue;
      }
    }

    completeSets.push({
      manifestName: name,
      manifestPath,
      manifest,
      createdAt: String(manifest.createdAt || ''),
      files: [
        name,
        sqlName,
        `${sqlName}.sha256`,
        ...(storageArchived ? [storageName, `${storageName}.sha256`] : []),
      ],
    });
  }

  completeSets.sort((a, b) => {
    if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
    return b.manifestName.localeCompare(a.manifestName);
  });

  return { completeSets, incompleteManifests };
}

/**
 * Prune ONLY complete backup sets (those with a valid manifest and present artifacts).
 * Never deletes *.partial files or orphan/incomplete backups.
 */
function pruneOldBackups(backupDir, keep) {
  const { completeSets, incompleteManifests } = readCompleteManifestSets(backupDir);
  const partialCount = fs.readdirSync(backupDir).filter((f) => f.endsWith('.partial')).length;

  let prunedFiles = 0;
  let prunedSets = 0;
  for (const oldSet of completeSets.slice(keep)) {
    prunedSets += 1;
    for (const fileName of oldSet.files) {
      const fullPath = path.join(backupDir, fileName);
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath, { force: true });
        prunedFiles += 1;
      }
    }
  }

  return {
    keptCount: Math.min(completeSets.length, keep),
    prunedSets,
    prunedFiles,
    ignoredPartials: partialCount,
    ignoredIncompleteManifests: incompleteManifests,
  };
}

async function main() {
  const rawBackupDir = process.env.BACKUP_DIR;
  if (!rawBackupDir) {
    throw new Error('BACKUP_DIR is required and must point to a folder outside the repository.');
  }
  if (!env.db.database) {
    throw new Error('DB_NAME is required in backend/.env.');
  }

  const keep = Math.max(1, Number.parseInt(process.env.BACKUP_KEEP || '14', 10) || 14);
  const backupDir = assertBackupDirOutsideRepo(rawBackupDir);
  fs.mkdirSync(backupDir, { recursive: true });

  const mysqlBin = resolveBinary('mysql');
  const mysqldumpBin = resolveBinary('mysqldump');
  const optionFile = createTempOptionFile(env.db, 'beaumont-my-');
  const createdArtifacts = [];

  try {
    const [version] = queryScalarList(mysqlBin, optionFile.cnfPath, 'SELECT VERSION();');
    const isMariaDb = /mariadb/i.test(version || '');

    const tables = queryScalarList(
      mysqlBin,
      optionFile.cnfPath,
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${env.db.database.replace(/'/g, '')}' AND (TABLE_NAME LIKE 'ct\\_%' OR TABLE_NAME = '_prisma_migrations') ORDER BY TABLE_NAME;`,
    );
    if (!tables.length) {
      throw new Error(`No ct_* or _prisma_migrations tables found in ${env.db.database}.`);
    }

    const now = new Date();
    const stamp = timestampSlug(now);
    const sqlFileName = `beaumont-db-${env.db.database}-${stamp}.sql.gz`;
    const sqlFilePath = path.join(backupDir, sqlFileName);
    const sqlShaPath = `${sqlFilePath}.sha256`;

    const dumpArgs = [
      `--defaults-extra-file=${optionFile.cnfPath}`,
      '--single-transaction',
      '--routines',
      '--triggers',
    ];
    if (!isMariaDb) dumpArgs.push('--set-gtid-purged=OFF');
    dumpArgs.push(env.db.database, ...tables);

    const { rowCounts } = await dumpSqlToGzipAtomic({
      mysqldumpBin,
      dumpArgs,
      sqlFilePath,
      tables,
    });
    createdArtifacts.push(sqlFilePath);

    const sqlSizeBytes = fs.statSync(sqlFilePath).size;
    const sqlSha256 = await sha256File(sqlFilePath);
    writeFileAtomic(sqlShaPath, `${sqlSha256}  ${sqlFileName}\n`, 'utf8');
    createdArtifacts.push(sqlShaPath);

    // Archive private document storage root (STORAGE_ROOT).
    const storageRoot = path.resolve(BACKEND_ROOT, env.storageRoot);
    let storageInfo = { archived: false, reason: 'STORAGE_ROOT does not exist' };
    if (fs.existsSync(storageRoot)) {
      const storageFileName = `beaumont-storage-${env.db.database}-${stamp}.tar.gz`;
      const storageFilePath = path.join(backupDir, storageFileName);
      const storageShaPath = `${storageFilePath}.sha256`;

      archiveStorageAtomic({ storageRoot, storageFilePath });
      createdArtifacts.push(storageFilePath);

      const storageSizeBytes = fs.statSync(storageFilePath).size;
      const storageSha256 = await sha256File(storageFilePath);
      writeFileAtomic(storageShaPath, `${storageSha256}  ${storageFileName}\n`, 'utf8');
      createdArtifacts.push(storageShaPath);

      storageInfo = {
        archived: true,
        fileName: storageFileName,
        sizeBytes: storageSizeBytes,
        sha256: storageSha256,
      };
    }

    // Write manifest LAST so incomplete runs are never considered complete backups.
    const manifestFileName = `beaumont-manifest-${env.db.database}-${stamp}.json`;
    const manifestPath = path.join(backupDir, manifestFileName);
    const manifest = {
      schemaVersion: 1,
      createdAt: now.toISOString(),
      database: env.db.database,
      serverVersion: version,
      isMariaDb,
      gtidFlagOmitted: isMariaDb,
      countSource: 'dump_stream',
      tables,
      rowCounts,
      sqlBackup: {
        fileName: sqlFileName,
        sizeBytes: sqlSizeBytes,
        sha256: sqlSha256,
      },
      storageBackup: storageInfo,
    };
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const retention = pruneOldBackups(backupDir, keep);
    console.log(JSON.stringify({
      database: env.db.database,
      serverVersion: version,
      isMariaDb,
      gtidFlagOmitted: isMariaDb,
      tablesBackedUp: tables.length,
      backupDir,
      manifestFile: manifestPath,
      sqlBackup: {
        file: sqlFilePath,
        sizeBytes: sqlSizeBytes,
        sha256: sqlSha256,
        checksumFile: sqlShaPath,
      },
      storageBackup: storageInfo.archived
        ? {
          ...storageInfo,
          file: path.join(backupDir, storageInfo.fileName),
          checksumFile: path.join(backupDir, `${storageInfo.fileName}.sha256`),
        }
        : storageInfo,
      retention,
    }, null, 2));
  } catch (err) {
    for (const file of createdArtifacts) {
      fs.rmSync(file, { force: true });
    }
    throw err;
  } finally {
    optionFile.cleanup();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('backup failed:', err.message);
    process.exitCode = 1;
  });
}

module.exports = {
  MANIFEST_RE,
  assertBackupDirOutsideRepo,
  resolveBinary,
  createTempOptionFile,
  isSafeFlatFileName,
  sha256File,
  writeFileAtomic,
  createSqlDumpRowCounter,
  dumpSqlToGzipAtomic,
  archiveStorageAtomic,
  readCompleteManifestSets,
  pruneOldBackups,
};