'use strict';

process.env.NODE_ENV = 'test';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const storage = require('../../src/config/storage');
const { fixtures } = require('../helpers/documents.helper');

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';

let tempRoot;
let prevRoot;
let prevMax;

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-storage-unit-'));
  prevRoot = process.env.STORAGE_ROOT;
  prevMax = process.env.MAX_UPLOAD_BYTES;
  process.env.STORAGE_ROOT = tempRoot;
});

after(() => {
  if (prevRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevRoot;
  if (prevMax === undefined) delete process.env.MAX_UPLOAD_BYTES;
  else process.env.MAX_UPLOAD_BYTES = prevMax;
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

test('validateUpload accepts supported business file types and normalizes MIME', () => {
  const cases = [
    { name: 'policy.pdf', mime: 'application/pdf', buf: fixtures.pdf(), expectMime: 'application/pdf' },
    { name: 'report.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf: fixtures.officeZip(), expectExt: 'docx' },
    { name: 'sheet.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf: fixtures.officeZip(), expectExt: 'xlsx' },
    { name: 'deck.pptx', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', buf: fixtures.officeZip(), expectExt: 'pptx' },
    { name: 'legacy.doc', mime: 'application/msword', buf: fixtures.ole2(), expectExt: 'doc' },
    { name: 'legacy.xls', mime: 'application/vnd.ms-excel', buf: fixtures.ole2(), expectExt: 'xls' },
    { name: 'legacy.ppt', mime: 'application/vnd.ms-powerpoint', buf: fixtures.ole2(), expectExt: 'ppt' },
    { name: 'open.odt', mime: 'application/vnd.oasis.opendocument.text', buf: fixtures.officeZip(), expectExt: 'odt' },
    { name: 'memo.rtf', mime: 'application/rtf', buf: fixtures.rtf(), expectExt: 'rtf' },
    { name: 'data.csv', mime: 'text/csv', buf: fixtures.csv(), expectExt: 'csv' },
    { name: 'notes.txt', mime: 'text/plain', buf: fixtures.txt(), expectExt: 'txt' },
    { name: 'outline.md', mime: 'text/markdown', buf: fixtures.md(), expectExt: 'md' },
    { name: 'logo.png', mime: 'image/png', buf: fixtures.png(), expectExt: 'png' },
    { name: 'photo.jpg', mime: 'image/jpeg', buf: fixtures.jpeg(), expectExt: 'jpg' },
    { name: 'anim.gif', mime: 'image/gif', buf: fixtures.gif(), expectExt: 'gif' },
    { name: 'banner.webp', mime: 'image/webp', buf: fixtures.webp(), expectExt: 'webp' },
  ];

  for (const c of cases) {
    const result = storage.validateUpload({ originalFilename: c.name, mimeType: c.mime, buffer: c.buf });
    assert.equal(result.originalFilename, c.name);
    if (c.expectMime) assert.equal(result.mimeType, c.expectMime);
    if (c.expectExt) assert.equal(result.extension, c.expectExt);
    assert.equal(result.sizeBytes, c.buf.length);
  }
});

test('validateUpload rejects dangerous extensions, double extensions, spoofed magic bytes, empty and oversized files', () => {
  const bad = [
    { originalFilename: 'shell.php', mimeType: 'application/pdf', buffer: fixtures.php() },
    { originalFilename: 'xss.svg', mimeType: 'image/svg+xml', buffer: fixtures.svg() },
    { originalFilename: 'page.html', mimeType: 'text/html', buffer: fixtures.html() },
    { originalFilename: 'run.exe', mimeType: 'application/octet-stream', buffer: fixtures.exe() },
    { originalFilename: 'invoice.php.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() },
    { originalFilename: 'malware.exe.docx', mimeType: 'application/zip', buffer: fixtures.officeZip() },
    { originalFilename: 'disguised.pdf', mimeType: 'application/pdf', buffer: fixtures.exe() },
    { originalFilename: 'fake.png', mimeType: 'image/png', buffer: fixtures.html() },
    { originalFilename: 'script.txt', mimeType: 'text/plain', buffer: fixtures.php() },
    { originalFilename: 'binary.csv', mimeType: 'text/csv', buffer: Buffer.from([0x61, 0x00, 0x62]) },
    { originalFilename: 'noext', mimeType: 'text/plain', buffer: fixtures.txt() },
    { originalFilename: 'wrongmime.pdf', mimeType: 'image/png', buffer: fixtures.pdf() },
    { originalFilename: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) },
    { originalFilename: '../../etc/passwd.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() },
    { originalFilename: '..\\windows\\evil.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() },
    { originalFilename: 'null\0byte.pdf', mimeType: 'application/pdf', buffer: fixtures.pdf() },
  ];
  for (const item of bad) {
    assert.throws(() => storage.validateUpload(item), (err) => err.status === 422, `Expected 422 for ${item.originalFilename}`);
  }

  process.env.MAX_UPLOAD_BYTES = '10';
  assert.throws(
    () => storage.validateUpload({ originalFilename: 'big.txt', mimeType: 'text/plain', buffer: fixtures.txt('12345678901') }),
    (err) => err.status === 413,
  );
  delete process.env.MAX_UPLOAD_BYTES;
});

test('sanitizeOriginalFilename strips legacy Windows directory prefixes without allowing traversal', () => {
  assert.equal(storage.sanitizeOriginalFilename('C:\\Users\\Alice\\Q4 Report.pdf'), 'Q4 Report.pdf');
  assert.equal(storage.sanitizeOriginalFilename('/tmp/upload/policy v2.docx'), 'policy v2.docx');
  assert.throws(() => storage.sanitizeOriginalFilename('../secret.pdf'), (err) => err.status === 422);
});

test('resolveSafePath blocks traversal, malformed keys, cross-org keys and symlink escapes', async (t) => {
  const validKey = storage.generateStorageKey(ORG_ID, 'pdf');
  assert.match(validKey, new RegExp(`^${ORG_ID}/[0-9a-f-]{36}\\.pdf$`));

  await assert.rejects(() => storage.resolveSafePath('../outside.pdf', ORG_ID), (err) => err.status === 404);
  await assert.rejects(() => storage.resolveSafePath(`${ORG_ID}/../../etc/passwd`, ORG_ID), (err) => err.status === 404);
  await assert.rejects(() => storage.resolveSafePath(validKey, OTHER_ORG_ID), (err) => err.status === 404);
  await assert.rejects(() => storage.resolveSafePath(`${ORG_ID}/file.exe`, ORG_ID), (err) => err.status === 404);

  // Symlink inside tenant dir pointing outside storage root must be refused.
  const outsideFile = path.join(os.tmpdir(), `beaumont-outside-${Date.now()}.txt`);
  fs.writeFileSync(outsideFile, 'SECRET');
  const tenantDir = path.join(tempRoot, ORG_ID);
  fs.mkdirSync(tenantDir, { recursive: true, mode: 0o700 });
  const symlinkKey = `${ORG_ID}/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.txt`;
  const symlinkPath = path.join(tempRoot, symlinkKey);

  let symlinkCreated = false;
  try {
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
      symlinkCreated = true;
    } catch (err) {
      if (err && err.code === 'EPERM') {
        t.skip('Symlink assertion skipped: symlink creation requires administrator rights or Developer Mode on Windows (EPERM)');
        return;
      }
      throw err;
    }

    await assert.rejects(() => storage.openReadStream(symlinkKey, ORG_ID), (err) => err.status === 404);
  } finally {
    if (symlinkCreated && fs.existsSync(symlinkPath)) fs.unlinkSync(symlinkPath);
    if (fs.existsSync(outsideFile)) fs.unlinkSync(outsideFile);
  }
});

test('writeFile, openReadStream and removeFile work atomically with SHA-256 verification', async () => {
  const payload = fixtures.pdf('integrity-test');
  const written = await storage.writeFile(ORG_ID, 'pdf', payload);
  assert.equal(written.storageDriver, 'local_private');
  assert.equal(written.sizeBytes, payload.length);
  assert.equal(written.sha256Checksum, crypto.createHash('sha256').update(payload).digest('hex'));

  const stream = await storage.openReadStream(written.storageKey, ORG_ID);
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  assert.deepEqual(Buffer.concat(chunks), payload);

  const removed = await storage.removeFile(written.storageKey, ORG_ID);
  assert.equal(removed.removed, true);
  const removedAgain = await storage.removeFile(written.storageKey, ORG_ID);
  assert.equal(removedAgain.removed, false);
  assert.equal(removedAgain.reason, 'not_found');
  await assert.rejects(() => storage.openReadStream(written.storageKey, ORG_ID), (err) => err.status === 404);
});

test('removeFile handles invalid keys and cleanup errors safely without throwing or leaking paths', async () => {
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const bad = await storage.removeFile('../escape.pdf', ORG_ID);
    assert.equal(bad.removed, false);
    assert.ok(bad.errorCode);
    assert.ok(logged.length >= 1);
    assert.ok(!JSON.stringify(logged).includes(tempRoot));
  } finally {
    console.error = origError;
  }
});

test('resolveStorageRoot refuses public web directory segments', () => {
  const saved = process.env.STORAGE_ROOT;
  try {
    process.env.STORAGE_ROOT = '/tmp/app/public/uploads';
    assert.throws(() => storage.resolveStorageRoot(), /public/i);
  } finally {
    process.env.STORAGE_ROOT = saved;
  }
});

test('buildContentDisposition always forces attachment with RFC 5987 UTF-8 encoding', () => {
  const header = storage.buildContentDisposition('Q4 "Care" Summary — Final.pdf');
  assert.match(header, /^attachment; filename="Q4 _Care_ Summary _ Final\.pdf"; filename\*=UTF-8''/);
  assert.ok(!header.includes('\r') && !header.includes('\n'));
});
