'use strict';

/**
 * StorageDriver factory (Developer 3 — D3-MP5).
 * Selects LocalStorageDriver ("local") or S3StorageDriver ("s3") from environment variables.
 */

const { LocalStorageDriver } = require('./localDriver');
const { S3StorageDriver } = require('./s3Driver');

function createStorageDriver(env = process.env, localHelpers = {}) {
  const driver = String(env.STORAGE_DRIVER || 'local').trim().toLowerCase();
  if (driver === 'local' || driver === 'local_private') {
    return new LocalStorageDriver(localHelpers);
  }
  if (driver === 's3' || driver === 's3_private') {
    return new S3StorageDriver({
      bucket: env.S3_BUCKET,
      region: env.S3_REGION || 'eu-west-2',
      endpoint: env.S3_ENDPOINT || '',
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      prefix: env.S3_PREFIX || '',
      timeoutMs: env.S3_TIMEOUT_MS,
    });
  }
  throw new Error(`Unsupported STORAGE_DRIVER: "${driver}". Allowed values: local, s3.`);
}

module.exports = { createStorageDriver, LocalStorageDriver, S3StorageDriver };
