'use strict';

process.env.NODE_ENV = 'test';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const storage = require('../../src/config/storage');
const {
  createStorageDriver,
  LocalStorageDriver,
  S3StorageDriver,
} = require('../../src/config/storage/index');

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

let tempRoot;
let prevRoot;

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-drivers-unit-'));
  prevRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = tempRoot;
});

after(() => {
  storage.setStorageDriver(null);
  if (prevRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevRoot;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

test('createStorageDriver selects local by default, validates unknown drivers and missing S3 config', () => {
  const local = createStorageDriver({}, {
    resolveRoot: storage.resolveStorageRoot,
    validateKey: () => true,
    resolveSafePath: storage.resolveSafePath,
    allowedExtensions: storage.ALLOWED_FILE_TYPES,
  });
  assert.ok(local instanceof LocalStorageDriver);
  assert.equal(local.name, 'local_private');

  assert.throws(
    () => createStorageDriver({ STORAGE_DRIVER: 'ftp' }),
    /Unsupported STORAGE_DRIVER/i,
  );
  assert.throws(
    () => createStorageDriver({ STORAGE_DRIVER: 's3' }),
    /requires S3_BUCKET/i,
  );
  assert.throws(
    () => new S3StorageDriver({
      bucket: 'private-bucket',
      accessKeyId: 'AKIAFAKE',
      secretAccessKey: 'SECRETFAKE',
      endpoint: 'ftp://invalid.example.com',
      fetchImpl: async () => new Response(),
    }),
    /must start with https:\/\/ or http:\/\//i,
  );
});

test('LocalStorageDriver supports stage -> promote, discard, quarantine, exists, stream, remove and blocks traversal', async () => {
  const driver = storage.getStorageDriver();
  assert.ok(driver instanceof LocalStorageDriver);

  const key = storage.generateStorageKey(ORG_A, 'pdf');
  const payload = Buffer.from('%PDF-1.4\n(driver-test)\n%%EOF\n', 'utf8');

  // 1. Stage and promote into permanent key
  const staged = await driver.stageTemp(ORG_A, payload);
  assert.ok(staged.tempHandle);
  assert.equal(fs.existsSync(staged.tempHandle), true);
  assert.equal(await driver.exists(key, ORG_A), false);

  const promoted = await driver.promoteTemp(staged, key, ORG_A);
  assert.equal(promoted.storageDriver, 'local_private');
  assert.equal(promoted.storageKey, key);
  assert.equal(fs.existsSync(staged.tempHandle), false);
  assert.equal(await driver.exists(key, ORG_A), true);
  assert.equal(await driver.exists(key, ORG_B), false);

  const downloaded = await readAll(await driver.openReadStream(key, ORG_A));
  assert.deepEqual(downloaded, payload);

  // Cross-tenant read must fail with 404
  await assert.rejects(() => driver.openReadStream(key, ORG_B), (err) => err.status === 404);

  // Remove cleans up
  const removed = await driver.remove(key, ORG_A);
  assert.equal(removed.removed, true);
  assert.equal(await driver.exists(key, ORG_A), false);

  // 2. Stage and discard
  const stagedDiscard = await driver.stageTemp(ORG_A, payload);
  const discarded = await driver.discardTemp(stagedDiscard);
  assert.equal(discarded.removed, true);
  assert.equal(fs.existsSync(stagedDiscard.tempHandle), false);

  // Discard refuses arbitrary paths
  const badDiscard = await driver.discardTemp({ tempHandle: path.join(tempRoot, 'not-a-stage-file.pdf') });
  assert.equal(badDiscard.removed, false);

  // 3. Stage and quarantine (isolated under .quarantine/<orgId>/)
  const stagedQ = await driver.stageTemp(ORG_A, payload);
  const q = await driver.quarantineTemp(stagedQ, ORG_A, 'malware_detected');
  assert.equal(q.quarantined, true);
  assert.match(q.quarantineRef, /\.quarantined$/);
  assert.equal(fs.existsSync(stagedQ.tempHandle), false);
  assert.equal(fs.existsSync(path.join(tempRoot, '.quarantine', ORG_A, q.quarantineRef)), true);

  // Quarantine file must never be readable through normal openReadStream
  await assert.rejects(
    () => driver.openReadStream(`.quarantine/${ORG_A}/${q.quarantineRef}`, ORG_A),
    (err) => err.status === 404,
  );
});

test('S3StorageDriver signs private SigV4 PUT/HEAD/GET/DELETE requests without public URLs or credential leaks', async () => {
  const secret = 'SUPER-SECRET-S3-KEY-DO-NOT-LEAK';
  const accessKey = 'AKIATESTEXAMPLE123';
  const calls = [];
  const store = new Map();

  const mockFetch = async (url, init = {}) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const parsed = new URL(url);
    const key = parsed.pathname;

    if (init.method === 'PUT') {
      store.set(key, Buffer.from(init.body));
      return new Response(null, { status: 200 });
    }
    if (init.method === 'HEAD') {
      return new Response(null, { status: store.has(key) ? 200 : 404 });
    }
    if (init.method === 'GET') {
      if (!store.has(key)) return new Response(null, { status: 404 });
      return new Response(Readable.toWeb(Readable.from([store.get(key)])), { status: 200 });
    }
    if (init.method === 'DELETE') {
      if (!store.has(key)) return new Response(null, { status: 404 });
      store.delete(key);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 405 });
  };

  const s3 = new S3StorageDriver({
    bucket: 'beaumont-private-docs',
    region: 'eu-west-2',
    endpoint: 'https://s3.eu-west-2.example.test',
    accessKeyId: accessKey,
    secretAccessKey: secret,
    prefix: 'consulting',
    fetchImpl: mockFetch,
  });

  const key = storage.generateStorageKey(ORG_A, 'pdf');
  const payload = Buffer.from('%PDF-1.4\n(s3-mock)\n%%EOF\n', 'utf8');
  const expectedSha = crypto.createHash('sha256').update(payload).digest('hex');

  // Stage -> promote
  const staged = await s3.stageTemp(ORG_A, payload);
  assert.equal(calls.length, 0, 'staging must not upload unscanned bytes to S3');

  const putRes = await s3.promoteTemp(staged, key, ORG_A, { contentType: 'application/pdf' });
  assert.equal(putRes.storageDriver, 's3_private');
  assert.equal(putRes.storageKey, key);
  assert.equal(putRes.sha256Checksum, expectedSha);
  assert.equal(putRes.sizeBytes, payload.length);
  assert.equal(staged.buffer, null, 'staged buffer should be cleared after promote');
  assert.equal('url' in putRes, false, 'driver must not return a public URL');
  assert.equal(JSON.stringify(putRes).includes(secret), false);

  const putCall = calls[0];
  assert.equal(putCall.method, 'PUT');
  assert.equal(putCall.headers['x-amz-acl'], 'private');
  assert.equal(putCall.headers['content-type'], 'application/pdf');
  assert.match(putCall.headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIATESTEXAMPLE123\//);
  assert.equal(putCall.headers.authorization.includes(secret), false);
  assert.ok(putCall.url.includes(`/beaumont-private-docs/consulting/${ORG_A}/`));

  // Exists / cross-tenant blocked
  assert.equal(await s3.exists(key, ORG_A), true);
  await assert.rejects(() => s3.exists(key, ORG_B), (err) => err.status === 404);
  await assert.rejects(() => s3.openReadStream('../evil.pdf', ORG_A), (err) => err.status === 404);

  // Stream GET
  const got = await readAll(await s3.openReadStream(key, ORG_A));
  assert.deepEqual(got, payload);

  // Quarantine discards buffer without uploading to S3
  const beforeQuarantineCalls = calls.length;
  const infectedStage = await s3.stageTemp(ORG_A, Buffer.from('infected'));
  const qRes = await s3.quarantineTemp(infectedStage, ORG_A, 'malware_detected');
  assert.equal(qRes.quarantined, true);
  assert.equal(infectedStage.buffer, null);
  assert.equal(calls.length, beforeQuarantineCalls, 'infected bytes must never be PUT to S3');

  // Remove
  assert.deepEqual(await s3.remove(key, ORG_A), { removed: true });
  assert.deepEqual(await s3.remove(key, ORG_A), { removed: false, reason: 'not_found' });
  assert.equal(await s3.exists(key, ORG_A), false);
});

test('S3StorageDriver handles upstream errors safely without exposing credentials', async () => {
  const secret = 'NEVER-EXPOSE-THIS-SECRET';
  const s3 = new S3StorageDriver({
    bucket: 'private-bucket',
    accessKeyId: 'AKIAFAKE',
    secretAccessKey: secret,
    fetchImpl: async () => new Response('AccessDenied', { status: 403 }),
  });

  const key = storage.generateStorageKey(ORG_A, 'pdf');
  await assert.rejects(
    () => s3.write(key, ORG_A, Buffer.from('%PDF-1.4')),
    (err) => err.message.includes('403') && !err.message.includes(secret),
  );
  await assert.rejects(
    () => s3.openReadStream(key, ORG_A),
    (err) => err.message.includes('403') && !err.message.includes(secret),
  );
  const rm = await s3.remove(key, ORG_A);
  assert.deepEqual(rm, { removed: false, errorCode: 'S3_HTTP_403' });
});
