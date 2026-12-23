'use strict';

/**
 * Local private filesystem StorageDriver (Developer 3 — D3-MP5).
 *
 * Security invariants:
 *  - Root must reside outside public web directories and cannot be a symlink.
 *  - Staging writes go to a hidden `.staging-<uuid>` file inside the tenant directory
 *    so unscanned uploads are never placed at their permanent storage key.
 *  - Quarantine moves/writes go under `<root>/.quarantine/<orgId>/<uuid>.quarantined`
 *    and are strictly inaccessible to download APIs.
 *  - All reads/writes/deletes verify UUID key syntax, canonical path containment,
 *    and reject symlink escapes.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const AppError = require('../../core/errors/AppError');

const QUARANTINE_DIR = '.quarantine';

function isContained(rootPath, targetPath) {
  const normalizedRoot = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(normalizedRoot);
}

class LocalStorageDriver {
  constructor({ resolveRoot, validateKey, resolveSafePath, allowedExtensions }) {
    this.name = 'local_private';
    this._resolveRoot = resolveRoot;
    this._validateKey = validateKey;
    this._resolveSafePath = resolveSafePath;
    this._allowedExtensions = allowedExtensions;
  }

  async _ensureRoot() {
    const rootPath = this._resolveRoot();
    await fsp.mkdir(rootPath, { recursive: true, mode: 0o700 });
    const stat = await fsp.lstat(rootPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('STORAGE_ROOT must be a real directory, not a symbolic link');
    }
    return fsp.realpath(rootPath);
  }

  async _ensureTenantDir(tenantDir, rootReal) {
    if (!isContained(rootReal, tenantDir)) throw AppError.notFound();
    await fsp.mkdir(tenantDir, { recursive: true, mode: 0o700 });
    const dirStat = await fsp.lstat(tenantDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error('Tenant storage path is invalid');
    }
    const dirReal = await fsp.realpath(tenantDir);
    if (!isContained(rootReal, dirReal)) {
      throw new Error('Tenant storage path escapes storage root');
    }
    return dirReal;
  }

  async stageTemp(organisationId, buffer) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(organisationId || ''))) {
      throw new Error('Invalid organisation ID for staging');
    }
    const rootReal = await this._ensureRoot();
    const tenantDir = path.resolve(rootReal, organisationId);
    await this._ensureTenantDir(tenantDir, rootReal);

    const stageId = crypto.randomUUID();
    const tempPath = path.join(tenantDir, `.staging-${stageId}`);
    if (!isContained(tenantDir, tempPath)) throw new Error('Invalid staging path');

    let fh;
    try {
      fh = await fsp.open(tempPath, 'wx', 0o600);
      await fh.writeFile(buffer);
      await fh.sync();
      await fh.close();
      fh = null;
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(tempPath).catch(() => {});
      throw err;
    }

    return { tempHandle: tempPath, stageId, organisationId };
  }

  async promoteTemp(staged, storageKey, expectedOrganisationId) {
    const { fullPath, tenantDir, rootReal } = await this._resolveSafePath(storageKey, expectedOrganisationId, { mustExist: false });
    await this._ensureTenantDir(tenantDir, rootReal);
    const tempPath = staged?.tempHandle;
    if (!tempPath || !isContained(tenantDir, path.resolve(tempPath))) {
      throw new Error('Invalid staged file handle');
    }
    await fsp.rename(tempPath, fullPath);
    return {
      storageDriver: this.name,
      storageKey,
    };
  }

  async discardTemp(staged) {
    const tempPath = staged?.tempHandle;
    if (!tempPath || typeof tempPath !== 'string') return { removed: false, reason: 'not_found' };
    try {
      const rootReal = await this._ensureRoot();
      const resolved = path.resolve(tempPath);
      if (!isContained(rootReal, resolved) || !path.basename(resolved).startsWith('.staging-')) {
        return { removed: false, errorCode: 'INVALID_TEMP_PATH' };
      }
      const stat = await fsp.lstat(resolved).catch((err) => {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      });
      if (!stat) return { removed: false, reason: 'not_found' };
      if (!stat.isFile() || stat.isSymbolicLink()) return { removed: false, reason: 'invalid_target' };
      await fsp.unlink(resolved);
      return { removed: true };
    } catch (err) {
      const errorCode = err?.code || err?.name || 'TEMP_CLEANUP_ERROR';
      console.error('[storage] temp_cleanup_failed', { errorCode });
      return { removed: false, errorCode };
    }
  }

  async quarantineTemp(staged, organisationId, reasonCode = 'malware_detected') {
    const tempPath = staged?.tempHandle;
    if (!tempPath || typeof tempPath !== 'string') return { quarantined: false, reason: 'not_found' };
    try {
      const rootReal = await this._ensureRoot();
      const qDir = path.resolve(rootReal, QUARANTINE_DIR, organisationId);
      if (!isContained(rootReal, qDir)) return { quarantined: false, errorCode: 'INVALID_QUARANTINE_PATH' };
      await fsp.mkdir(qDir, { recursive: true, mode: 0o700 });
      const quarantineKey = `${QUARANTINE_DIR}/${organisationId}/${crypto.randomUUID()}.quarantined`;
      const target = path.resolve(rootReal, quarantineKey);
      if (!isContained(qDir, target)) return { quarantined: false, errorCode: 'INVALID_QUARANTINE_PATH' };
      await fsp.rename(path.resolve(tempPath), target);
      return { quarantined: true, quarantineRef: path.basename(quarantineKey), reasonCode };
    } catch (err) {
      await this.discardTemp(staged);
      const errorCode = err?.code || err?.name || 'QUARANTINE_ERROR';
      console.error('[storage] quarantine_failed', { errorCode, organisationId: organisationId || null });
      return { quarantined: false, errorCode };
    }
  }

  async write(storageKey, expectedOrganisationId, buffer) {
    const { tenantDir, fullPath, rootReal } = await this._resolveSafePath(storageKey, expectedOrganisationId, { mustExist: false });
    await this._ensureTenantDir(tenantDir, rootReal);

    const sha256Checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    const tmpPath = path.join(tenantDir, `.tmp-${crypto.randomUUID()}`);

    let fh;
    try {
      fh = await fsp.open(tmpPath, 'wx', 0o600);
      await fh.writeFile(buffer);
      await fh.sync();
      await fh.close();
      fh = null;
      await fsp.rename(tmpPath, fullPath);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fsp.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return {
      storageDriver: this.name,
      storageKey,
      sizeBytes: buffer.length,
      sha256Checksum,
    };
  }

  async exists(storageKey, expectedOrganisationId) {
    try {
      await this._resolveSafePath(storageKey, expectedOrganisationId, { mustExist: true });
      return true;
    } catch (err) {
      if (err instanceof AppError && err.status === 404) return false;
      throw err;
    }
  }

  async openReadStream(storageKey, expectedOrganisationId, options = {}) {
    const { fullPath } = await this._resolveSafePath(storageKey, expectedOrganisationId, { mustExist: true });
    const streamOptions = { flags: 'r' };
    // D1-MP9: optional inclusive byte range (HTTP Range playback). Without options the behaviour is unchanged.
    if (Number.isInteger(options.start) && options.start >= 0) {
      streamOptions.start = options.start;
      if (Number.isInteger(options.end) && options.end >= options.start) streamOptions.end = options.end;
    }
    return fs.createReadStream(fullPath, streamOptions);
  }

  async remove(storageKey, expectedOrganisationId) {
    try {
      const { fullPath } = await this._resolveSafePath(storageKey, expectedOrganisationId, { mustExist: false });
      const stat = await fsp.lstat(fullPath).catch((err) => {
        if (err && err.code === 'ENOENT') return null;
        throw err;
      });
      if (!stat) return { removed: false, reason: 'not_found' };
      if (!stat.isFile() || stat.isSymbolicLink()) return { removed: false, reason: 'invalid_target' };
      await fsp.unlink(fullPath);
      return { removed: true };
    } catch (err) {
      const errorCode = err?.code || err?.name || 'CLEANUP_ERROR';
      console.error('[storage] cleanup_failed', { errorCode, organisationId: expectedOrganisationId || null });
      return { removed: false, errorCode };
    }
  }
}

module.exports = { LocalStorageDriver, QUARANTINE_DIR };
