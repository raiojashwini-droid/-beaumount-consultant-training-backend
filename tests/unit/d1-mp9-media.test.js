'use strict';

// D1-MP9: byte-range parsing and ranged reads in both storage drivers (no database needed).

process.env.NODE_ENV = 'test';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

const storage = require('../../src/config/storage');
const { S3StorageDriver } = require('../../src/config/storage/index');
const { parseByteRange } = require('../../src/modules/consulting/training/training.media');

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

let tempRoot;
let prevRoot;

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mp9-media-'));
  prevRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = tempRoot;
});

after(() => {
  if (prevRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevRoot;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

test('parseByteRange: single ranges, suffixes, clamping, unsatisfiable and ignored forms', () => {
  assert.equal(parseByteRange(undefined, 100), null);
  assert.equal(parseByteRange('', 100), null);
  assert.deepEqual(parseByteRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange('bytes=-500', 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=0-999', 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange(' bytes=5-5 ', 100), { start: 5, end: 5 });

  assert.deepEqual(parseByteRange('bytes=100-', 100), { unsatisfiable: true });
  assert.deepEqual(parseByteRange('bytes=-0', 100), { unsatisfiable: true });
  assert.deepEqual(parseByteRange('bytes=0-', 0), { unsatisfiable: true });
  assert.deepEqual(parseByteRange('bytes=99999999999999999999-', 100), { unsatisfiable: true });

  // Ignored (serve the whole file): invalid order, multiple ranges, other units, junk.
  assert.equal(parseByteRange('bytes=5-2', 100), null);
  assert.equal(parseByteRange('bytes=0-1,4-5', 100), null);
  assert.equal(parseByteRange('items=0-1', 100), null);
  assert.equal(parseByteRange('bytes=-', 100), null);
  assert.equal(parseByteRange('bytes=a-b', 100), null);
  assert.equal(parseByteRange('bytes=0-9', 'not-a-size'), null);
});

test('LocalStorageDriver: ranged reads return exactly the requested bytes and stay tenant-isolated', async () => {
  const driver = storage.getStorageDriver();
  const key = storage.generateStorageKey(ORG_A, 'pdf');
  const payload = Buffer.from('%PDF-1.4\n(range-test-0123456789)\n%%EOF\n', 'utf8');
  await driver.promoteTemp(await driver.stageTemp(ORG_A, payload), key, ORG_A);

  assert.deepEqual(await readAll(await driver.openReadStream(key, ORG_A)), payload, 'no options: whole file, as before');
  assert.deepEqual(await readAll(await driver.openReadStream(key, ORG_A, { start: 0, end: 4 })), payload.subarray(0, 5));
  assert.deepEqual(await readAll(await driver.openReadStream(key, ORG_A, { start: 10 })), payload.subarray(10));
  // An end before the start is ignored rather than producing an empty or negative read.
  assert.deepEqual(await readAll(await driver.openReadStream(key, ORG_A, { start: 3, end: 1 })), payload.subarray(3));

  await assert.rejects(() => driver.openReadStream(key, ORG_B, { start: 0, end: 4 }), (err) => err.status === 404);
  await driver.remove(key, ORG_A);
});

test('S3StorageDriver: a ranged read sends a signed Range header; a plain read sends none', async () => {
  const calls = [];
  const payload = Buffer.from('0123456789', 'utf8');
  const mockFetch = async (url, init) => {
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ method: init.method, headers });
    const range = headers.range ? /bytes=(\d+)-(\d*)/.exec(headers.range) : null;
    const body = range ? payload.subarray(Number(range[1]), range[2] === '' ? undefined : Number(range[2]) + 1) : payload;
    return new Response(Readable.toWeb(Readable.from([body])), { status: range ? 206 : 200 });
  };
  const s3 = new S3StorageDriver({
    bucket: 'beaumont-private-docs',
    region: 'eu-west-2',
    endpoint: 'https://s3.eu-west-2.example.test',
    accessKeyId: 'AKIATESTEXAMPLE123',
    secretAccessKey: 'test-secret-not-real',
    prefix: 'consulting',
    fetchImpl: mockFetch,
  });
  const key = storage.generateStorageKey(ORG_A, 'pdf');

  assert.deepEqual(await readAll(await s3.openReadStream(key, ORG_A)), payload);
  assert.equal(calls[0].headers.range, undefined);

  assert.deepEqual(await readAll(await s3.openReadStream(key, ORG_A, { start: 2, end: 5 })), Buffer.from('2345'));
  assert.equal(calls[1].headers.range, 'bytes=2-5');
  assert.match(calls[1].headers.authorization, /SignedHeaders=[^,]*range/);

  assert.deepEqual(await readAll(await s3.openReadStream(key, ORG_A, { start: 7 })), Buffer.from('789'));
  assert.equal(calls[2].headers.range, 'bytes=7-');

  await assert.rejects(() => s3.openReadStream(key, ORG_B, { start: 0, end: 1 }), (err) => err.status === 404);
});
