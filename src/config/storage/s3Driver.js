'use strict';

/**
 * Zero-dependency S3-compatible private StorageDriver (Developer 3 — D3-MP5).
 *
 * Security invariants:
 *  - Uses AWS Signature Version 4 with Node built-in crypto & fetch (no extra dependencies).
 *  - Always writes objects with private ACL semantics (no public-read, no public URL generation).
 *  - Never logs or returns access keys, secret keys, session tokens, or Authorization headers.
 *  - Validates storage key syntax and tenant prefix before every remote operation.
 *  - Supports injectable `fetchImpl` so adapter contract tests run completely offline.
 *
 * NOTE: Live cloud S3 integration is UNVERIFIED until bucket credentials & network access
 * are provisioned by Infrastructure.
 */

const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const AppError = require('../../core/errors/AppError');

const STORAGE_KEY_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9]{1,10})$/i;

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function encodeS3Path(key) {
  return key.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function formatAmzDate(date = new Date()) {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return { amzDate: iso, dateStamp: iso.slice(0, 8) };
}

class S3StorageDriver {
  constructor(options = {}) {
    this.name = 's3_private';
    this.bucket = String(options.bucket || '').trim();
    this.region = String(options.region || 'eu-west-2').trim();
    this.endpoint = String(options.endpoint || '').trim().replace(/\/+$/, '');
    this.accessKeyId = String(options.accessKeyId || '').trim();
    this.secretAccessKey = String(options.secretAccessKey || '').trim();
    this.prefix = String(options.prefix || '').trim().replace(/^\/+|\/+$/g, '');
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.timeoutMs = Math.max(1000, Number(options.timeoutMs || 30000));

    if (!this.bucket || !this.accessKeyId || !this.secretAccessKey) {
      throw new Error('S3 storage driver requires S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY');
    }
    if (this.endpoint && !/^https?:\/\//i.test(this.endpoint)) {
      throw new Error('S3_ENDPOINT must start with https:// or http://');
    }
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Fetch implementation is unavailable for S3StorageDriver');
    }
  }

  _assertKey(storageKey, expectedOrganisationId) {
    const match = STORAGE_KEY_RE.exec(String(storageKey || ''));
    if (!match) throw AppError.notFound();
    const [, keyOrgId] = match;
    if (expectedOrganisationId && keyOrgId.toLowerCase() !== expectedOrganisationId.toLowerCase()) {
      throw AppError.notFound();
    }
    return this.prefix ? `${this.prefix}/${storageKey}` : storageKey;
  }

  _buildUrl(objectKey) {
    const encodedKey = encodeS3Path(objectKey);
    if (this.endpoint) {
      return new URL(`${this.endpoint}/${encodeURIComponent(this.bucket)}/${encodedKey}`);
    }
    return new URL(`https://${this.bucket}.s3.${this.region}.amazonaws.com/${encodedKey}`);
  }

  _signRequest(method, url, headers = {}, payload = Buffer.alloc(0), now = new Date()) {
    const { amzDate, dateStamp } = formatAmzDate(now);
    const payloadHash = sha256Hex(payload);
    const reqHeaders = {
      ...headers,
      host: url.host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
    };

    const sortedKeys = Object.keys(reqHeaders).map((k) => k.toLowerCase()).sort();
    const lowered = Object.fromEntries(Object.entries(reqHeaders).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${lowered[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');

    const canonicalRequest = [
      method.toUpperCase(),
      url.pathname,
      url.searchParams.toString(),
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${this.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

    lowered.authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    return lowered;
  }

  async _send(method, objectKey, { headers = {}, body } = {}) {
    const url = this._buildUrl(objectKey);
    const payload = body === undefined ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(body));
    const signedHeaders = this._signRequest(method, url, headers, payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.fetchImpl(url.toString(), {
        method,
        headers: signedHeaders,
        body: method === 'PUT' ? payload : undefined,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async stageTemp(organisationId, buffer) {
    // S3 uploads are only written after AV scanning passes; hold staged bytes in memory temporarily.
    return { tempHandle: null, buffer, organisationId, stageId: crypto.randomUUID() };
  }

  async promoteTemp(staged, storageKey, expectedOrganisationId, options = {}) {
    if (!staged || !Buffer.isBuffer(staged.buffer)) {
      throw new Error('Invalid staged S3 payload');
    }
    const result = await this.write(storageKey, expectedOrganisationId, staged.buffer, options);
    staged.buffer = null;
    return result;
  }

  async discardTemp(staged) {
    if (staged) staged.buffer = null;
    return { removed: true };
  }

  async quarantineTemp(staged, organisationId, reasonCode = 'malware_detected') {
    // Never upload infected payloads to permanent storage prefix; discard staged buffer safely.
    if (staged) staged.buffer = null;
    return { quarantined: true, quarantineRef: `discarded-${crypto.randomUUID()}`, reasonCode, organisationId };
  }

  async write(storageKey, expectedOrganisationId, buffer, { contentType = 'application/octet-stream' } = {}) {
    const objectKey = this._assertKey(storageKey, expectedOrganisationId);
    const sha256Checksum = sha256Hex(buffer);
    const res = await this._send('PUT', objectKey, {
      headers: {
        'content-type': contentType,
        'content-length': String(buffer.length),
        'x-amz-acl': 'private',
      },
      body: buffer,
    });
    if (!res.ok) {
      throw new Error(`S3 PUT failed with status ${res.status}`);
    }
    return {
      storageDriver: this.name,
      storageKey,
      sizeBytes: buffer.length,
      sha256Checksum,
    };
  }

  async exists(storageKey, expectedOrganisationId) {
    const objectKey = this._assertKey(storageKey, expectedOrganisationId);
    const res = await this._send('HEAD', objectKey);
    if (res.status === 404) return false;
    if (!res.ok) throw new Error(`S3 HEAD failed with status ${res.status}`);
    return true;
  }

  async openReadStream(storageKey, expectedOrganisationId, options = {}) {
    const objectKey = this._assertKey(storageKey, expectedOrganisationId);
    // D1-MP9: optional inclusive byte range (HTTP Range playback). Without options the request is unchanged.
    const hasRange = Number.isInteger(options.start) && options.start >= 0;
    const rangeEnd = hasRange && Number.isInteger(options.end) && options.end >= options.start ? options.end : '';
    const res = await this._send('GET', objectKey, hasRange ? { headers: { Range: `bytes=${options.start}-${rangeEnd}` } } : {});
    if (res.status === 404) throw AppError.notFound();
    if (!res.ok) throw new Error(`S3 GET failed with status ${res.status}`);
    if (res.body && typeof res.body.getReader === 'function') {
      return Readable.fromWeb(res.body);
    }
    if (res.body && typeof res.body.pipe === 'function') {
      return res.body;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    return Readable.from([buf]);
  }

  async remove(storageKey, expectedOrganisationId) {
    try {
      const objectKey = this._assertKey(storageKey, expectedOrganisationId);
      const res = await this._send('DELETE', objectKey);
      if (res.status === 404) return { removed: false, reason: 'not_found' };
      if (!res.ok) {
        console.error('[storage] s3_cleanup_failed', { status: res.status, organisationId: expectedOrganisationId || null });
        return { removed: false, errorCode: `S3_HTTP_${res.status}` };
      }
      return { removed: true };
    } catch (err) {
      const errorCode = err?.code || err?.name || 'S3_CLEANUP_ERROR';
      console.error('[storage] s3_cleanup_failed', { errorCode, organisationId: expectedOrganisationId || null });
      return { removed: false, errorCode };
    }
  }
}

module.exports = { S3StorageDriver };
