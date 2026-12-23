'use strict';

/**
 * Private document storage configuration and helpers (Developer 3).
 *
 * Security invariants:
 *  - All files live outside any publicly served directory under STORAGE_ROOT.
 *  - Storage keys are always server-generated (<orgUuid>/<fileUuid>.<ext>); original
 *    filenames are sanitized strictly for display and Content-Disposition headers.
 *  - Every read, write and delete validates UUID/key syntax, resolves canonical paths,
 *    verifies containment inside STORAGE_ROOT, and rejects symlinks escaping the root.
 *  - Uploads are validated for size, extension, double-extension safety, MIME type
 *    and magic-byte signatures before persistence.
 *  - Writes are atomic (temp file -> fsync -> rename) and return SHA-256 checksums.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const AppError = require('../core/errors/AppError');

const BACKEND_ROOT = path.resolve(__dirname, '../..');
const DEFAULT_MAX_UPLOAD_BYTES = 20 * 1024 * 1024; // 20 MB
const ABSOLUTE_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MB hard ceiling
const DEFAULT_MAX_LOGO_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB default for organisation logos
const ABSOLUTE_MAX_LOGO_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB hard ceiling for logos
const MAX_LOGO_DIMENSION_PX = 4096;
const MAX_LOGO_PIXELS = 16_000_000; // 16 MP decompression-bomb guard

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STORAGE_KEY_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([a-z0-9]{1,10})$/i;

const FORBIDDEN_ROOT_SEGMENTS = new Set(['public', 'static', 'www', 'htdocs', 'webroot']);

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'bin', 'msi', 'com', 'scr', 'pif', 'cpl',
  'bat', 'cmd', 'sh', 'bash', 'zsh', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'wsh',
  'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'php', 'phtml', 'php5', 'phar',
  'py', 'pyc', 'rb', 'pl', 'cgi', 'asp', 'aspx', 'jsp', 'jar', 'war', 'class',
  'html', 'htm', 'xhtml', 'svg', 'svgz', 'xml', 'xsl', 'swf', 'lnk', 'reg', 'hta',
]);

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const RTF_MAGIC = Buffer.from('{\\rtf', 'ascii');
const GIF87_MAGIC = Buffer.from('GIF87a', 'ascii');
const GIF89_MAGIC = Buffer.from('GIF89a', 'ascii');
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');
const MZ_MAGIC = Buffer.from('MZ', 'ascii');
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function startsWith(buf, prefix, offset = 0) {
  if (buf.length < offset + prefix.length) return false;
  return buf.subarray(offset, offset + prefix.length).equals(prefix);
}

function isZipHeader(buf) {
  if (buf.length < 4) return false;
  return buf[0] === 0x50 && buf[1] === 0x4b && (
    (buf[2] === 0x03 && buf[3] === 0x04)
    || (buf[2] === 0x05 && buf[3] === 0x06)
    || (buf[2] === 0x07 && buf[3] === 0x08)
  );
}

function isSafeTextBuffer(buf) {
  if (!buf.length) return false;
  // Reject binary NUL bytes and common executable/server-script headers.
  if (buf.includes(0x00)) return false;
  if (startsWith(buf, MZ_MAGIC) || startsWith(buf, ELF_MAGIC)) return false;
  const head = buf.subarray(0, 64).toString('utf8').trimStart();
  if (head.startsWith('#!') || /^<\?php\b/i.test(head)) return false;
  return true;
}

const ALLOWED_FILE_TYPES = Object.freeze({
  pdf: Object.freeze({
    canonicalMime: 'application/pdf',
    acceptedMimes: ['application/pdf', 'application/x-pdf', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, PDF_MAGIC),
  }),
  doc: Object.freeze({
    canonicalMime: 'application/msword',
    acceptedMimes: ['application/msword', 'application/vnd.ms-word', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, OLE2_MAGIC),
  }),
  docx: Object.freeze({
    canonicalMime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    acceptedMimes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/zip',
      'application/octet-stream',
    ],
    verifySignature: isZipHeader,
  }),
  xls: Object.freeze({
    canonicalMime: 'application/vnd.ms-excel',
    acceptedMimes: ['application/vnd.ms-excel', 'application/msexcel', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, OLE2_MAGIC),
  }),
  xlsx: Object.freeze({
    canonicalMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    acceptedMimes: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'application/octet-stream',
    ],
    verifySignature: isZipHeader,
  }),
  ppt: Object.freeze({
    canonicalMime: 'application/vnd.ms-powerpoint',
    acceptedMimes: ['application/vnd.ms-powerpoint', 'application/mspowerpoint', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, OLE2_MAGIC),
  }),
  pptx: Object.freeze({
    canonicalMime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    acceptedMimes: [
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/zip',
      'application/octet-stream',
    ],
    verifySignature: isZipHeader,
  }),
  odt: Object.freeze({
    canonicalMime: 'application/vnd.oasis.opendocument.text',
    acceptedMimes: ['application/vnd.oasis.opendocument.text', 'application/zip', 'application/octet-stream'],
    verifySignature: isZipHeader,
  }),
  ods: Object.freeze({
    canonicalMime: 'application/vnd.oasis.opendocument.spreadsheet',
    acceptedMimes: ['application/vnd.oasis.opendocument.spreadsheet', 'application/zip', 'application/octet-stream'],
    verifySignature: isZipHeader,
  }),
  odp: Object.freeze({
    canonicalMime: 'application/vnd.oasis.opendocument.presentation',
    acceptedMimes: ['application/vnd.oasis.opendocument.presentation', 'application/zip', 'application/octet-stream'],
    verifySignature: isZipHeader,
  }),
  rtf: Object.freeze({
    canonicalMime: 'application/rtf',
    acceptedMimes: ['application/rtf', 'text/rtf', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, RTF_MAGIC),
  }),
  csv: Object.freeze({
    canonicalMime: 'text/csv; charset=utf-8',
    acceptedMimes: ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream'],
    verifySignature: isSafeTextBuffer,
  }),
  txt: Object.freeze({
    canonicalMime: 'text/plain; charset=utf-8',
    acceptedMimes: ['text/plain', 'application/octet-stream'],
    verifySignature: isSafeTextBuffer,
  }),
  md: Object.freeze({
    canonicalMime: 'text/markdown; charset=utf-8',
    acceptedMimes: ['text/markdown', 'text/plain', 'application/octet-stream'],
    verifySignature: isSafeTextBuffer,
  }),
  png: Object.freeze({
    canonicalMime: 'image/png',
    acceptedMimes: ['image/png', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, PNG_MAGIC),
  }),
  jpg: Object.freeze({
    canonicalMime: 'image/jpeg',
    acceptedMimes: ['image/jpeg', 'image/pjpeg', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, JPEG_MAGIC),
  }),
  jpeg: Object.freeze({
    canonicalMime: 'image/jpeg',
    acceptedMimes: ['image/jpeg', 'image/pjpeg', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, JPEG_MAGIC),
  }),
  gif: Object.freeze({
    canonicalMime: 'image/gif',
    acceptedMimes: ['image/gif', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, GIF87_MAGIC) || startsWith(buf, GIF89_MAGIC),
  }),
  webp: Object.freeze({
    canonicalMime: 'image/webp',
    acceptedMimes: ['image/webp', 'application/octet-stream'],
    verifySignature: (buf) => startsWith(buf, RIFF_MAGIC) && startsWith(buf, WEBP_MAGIC, 8),
  }),
});

/**
 * Inspect actual raster image bytes (PNG, JPEG, WebP) and extract width/height.
 * Returns { format, mimeType, width, height } or null when bytes are corrupt/unsupported.
 */
function inspectRasterImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG: 8-byte signature + IHDR chunk (length 13, type 'IHDR', width, height)
  if (startsWith(buf, PNG_MAGIC)) {
    if (buf.length < 24) return null;
    if (buf.readUInt32BE(8) !== 13 || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    return { format: 'png', mimeType: 'image/png', width, height };
  }

  // JPEG: SOI (FF D8 FF) -> walk markers to SOFn frame header
  if (startsWith(buf, JPEG_MAGIC)) {
    let offset = 2;
    while (offset + 1 < buf.length) {
      if (buf[offset] !== 0xff) return null;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      if (offset >= buf.length) return null;
      const marker = buf[offset];
      offset += 1;
      // Standalone markers without length field
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (marker === 0xd9 || marker === 0xda) return null; // EOI or SOS before SOF
      if (offset + 2 > buf.length) return null;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) return null;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof) {
        if (segLen < 7) return null;
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width <= 0 || height <= 0) return null;
        return { format: 'jpeg', mimeType: 'image/jpeg', width, height };
      }
      offset += segLen;
    }
    return null;
  }

  // WebP: RIFF + size + WEBP + VP8 / VP8L / VP8X chunk header
  if (startsWith(buf, RIFF_MAGIC) && startsWith(buf, WEBP_MAGIC, 8)) {
    if (buf.length < 21) return null;
    const riffSize = buf.readUInt32LE(4);
    if (riffSize < 12 || riffSize + 8 > buf.length + 1) return null;
    const chunkType = buf.subarray(12, 16).toString('ascii');
    if (chunkType === 'VP8 ') {
      if (buf.length < 30) return null;
      if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      if (width <= 0 || height <= 0) return null;
      return { format: 'webp', mimeType: 'image/webp', width, height };
    }
    if (chunkType === 'VP8L') {
      if (buf.length < 25 || buf[20] !== 0x2f) return null;
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width <= 0 || height <= 0) return null;
      return { format: 'webp', mimeType: 'image/webp', width, height };
    }
    if (chunkType === 'VP8X') {
      if (buf.length < 30) return null;
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      if (width <= 0 || height <= 0) return null;
      return { format: 'webp', mimeType: 'image/webp', width, height };
    }
    return null;
  }

  return null;
}

const LOGO_IMAGE_TYPES = Object.freeze({
  png: Object.freeze({
    canonicalMime: 'image/png',
    acceptedMimes: ['image/png'],
  }),
  jpg: Object.freeze({
    canonicalMime: 'image/jpeg',
    acceptedMimes: ['image/jpeg', 'image/pjpeg'],
  }),
  jpeg: Object.freeze({
    canonicalMime: 'image/jpeg',
    acceptedMimes: ['image/jpeg', 'image/pjpeg'],
  }),
  webp: Object.freeze({
    canonicalMime: 'image/webp',
    acceptedMimes: ['image/webp'],
  }),
});

function getMaxUploadBytes() {
  const raw = Number(process.env.MAX_UPLOAD_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_UPLOAD_BYTES;
  return Math.min(Math.floor(raw), ABSOLUTE_MAX_UPLOAD_BYTES);
}

function getMaxLogoUploadBytes() {
  const raw = Number(process.env.MAX_LOGO_UPLOAD_BYTES);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MAX_LOGO_UPLOAD_BYTES;
  return Math.min(Math.floor(raw), ABSOLUTE_MAX_LOGO_UPLOAD_BYTES);
}

/**
 * Strict validator for organisation logo uploads.
 *  - Only raster formats: png, jpg, jpeg, webp (explicitly rejects gif, svg, html, pdf, executables).
 *  - Enforces separate MAX_LOGO_UPLOAD_BYTES (default 5 MB, hard cap 10 MB).
 *  - Rejects generic application/octet-stream MIME and verifies extension == MIME == magic-byte format.
 *  - Parses actual image headers and enforces dimension & pixel limits (4096px / 16 MP).
 */
function validateLogoUpload(file, {
  maxBytes = getMaxLogoUploadBytes(),
  maxDimensionPx = MAX_LOGO_DIMENSION_PX,
  maxPixels = MAX_LOGO_PIXELS,
} = {}) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw AppError.validation([{ field: 'file', message: 'A logo image upload is required' }]);
  }
  if (file.buffer.length === 0) {
    throw AppError.validation([{ field: 'file', message: 'Empty image files are not allowed' }]);
  }
  if (file.buffer.length > maxBytes) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', `Logo image exceeds the maximum allowed size of ${maxBytes} bytes`);
  }

  const originalFilename = sanitizeOriginalFilename(file.originalFilename);
  const parts = originalFilename.toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) {
    throw AppError.validation([{ field: 'file', message: 'Logo image must have a supported extension (png, jpg, jpeg, webp)' }]);
  }
  const extension = parts[parts.length - 1];
  const middleParts = parts.slice(1, -1);
  if (middleParts.some((p) => DANGEROUS_EXTENSIONS.has(p))) {
    throw AppError.validation([{ field: 'file', message: 'Filename contains a disallowed double extension' }]);
  }
  const rule = LOGO_IMAGE_TYPES[extension];
  if (DANGEROUS_EXTENSIONS.has(extension) || !rule) {
    throw AppError.validation([{
      field: 'file',
      message: `Unsupported logo format ".${extension}". Allowed formats: ${Object.keys(LOGO_IMAGE_TYPES).join(', ')}`,
    }]);
  }

  const normalizedMime = String(file.mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!rule.acceptedMimes.includes(normalizedMime)) {
    throw AppError.validation([{
      field: 'file',
      message: `Logo MIME type "${normalizedMime || 'missing'}" is not allowed for ".${extension}"`,
    }]);
  }

  const info = inspectRasterImage(file.buffer);
  if (!info) {
    throw AppError.validation([{
      field: 'file',
      message: `File content is not a valid or supported ".${extension}" raster image`,
    }]);
  }
  if (info.mimeType !== rule.canonicalMime) {
    throw AppError.validation([{
      field: 'file',
      message: `Image content (${info.mimeType}) does not match declared extension ".${extension}"`,
    }]);
  }
  if (info.width > maxDimensionPx || info.height > maxDimensionPx || info.width * info.height > maxPixels) {
    throw AppError.validation([{
      field: 'file',
      message: `Logo dimensions (${info.width}x${info.height}) exceed allowed limits (max ${maxDimensionPx}px per side, ${maxPixels} pixels total)`,
    }]);
  }

  return {
    originalFilename,
    extension,
    mimeType: rule.canonicalMime,
    sizeBytes: file.buffer.length,
    width: info.width,
    height: info.height,
    buffer: file.buffer,
  };
}

/**
 * Resolve STORAGE_ROOT safely. Defaults to backend/private-storage.
 * Reads process.env.STORAGE_ROOT dynamically so tests can isolate temp directories safely.
 */
function resolveStorageRoot() {
  const configured = (process.env.STORAGE_ROOT || './private-storage').trim();
  if (!configured || configured.includes('\0')) {
    throw new Error('Invalid STORAGE_ROOT configuration');
  }
  const resolved = path.isAbsolute(configured)
    ? path.resolve(configured)
    : path.resolve(BACKEND_ROOT, configured);

  if (resolved === path.parse(resolved).root) {
    throw new Error('STORAGE_ROOT cannot be the filesystem root');
  }
  const segments = resolved.split(path.sep).map((s) => s.toLowerCase());
  if (segments.some((s) => FORBIDDEN_ROOT_SEGMENTS.has(s))) {
    throw new Error('STORAGE_ROOT must not reside inside a public web directory');
  }
  return resolved;
}

function isContained(rootPath, targetPath) {
  const normalizedRoot = rootPath.endsWith(path.sep) ? rootPath : `${rootPath}${path.sep}`;
  return targetPath.startsWith(normalizedRoot);
}

async function ensureRootDir(rootPath) {
  await fsp.mkdir(rootPath, { recursive: true, mode: 0o700 });
  const stat = await fsp.lstat(rootPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('STORAGE_ROOT must be a real directory, not a symbolic link');
  }
  return fsp.realpath(rootPath);
}

/**
 * Strip directory paths, null bytes, control chars and unsafe punctuation from an uploaded filename.
 * The result is strictly for display metadata — NEVER used as a filesystem path.
 */
function sanitizeOriginalFilename(rawName) {
  if (typeof rawName !== 'string') {
    throw AppError.validation([{ field: 'file', message: 'Filename is required' }]);
  }
  if (rawName.includes('\0')) {
    throw AppError.validation([{ field: 'file', message: 'Filename contains invalid characters' }]);
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(rawName)) {
    throw AppError.validation([{ field: 'file', message: 'Filename contains invalid path traversal sequences' }]);
  }
  // Take only basename across both POSIX and Windows separators.
  const base = rawName.split(/[\\/]/).pop() || '';
  const cleaned = base
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw AppError.validation([{ field: 'file', message: 'Filename is invalid' }]);
  }
  // Cap length while preserving extension.
  if (cleaned.length <= 200) return cleaned;
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, 200 - ext.length);
  return `${stem}${ext}`;
}

function extractAndCheckExtension(safeFilename) {
  const parts = safeFilename.toLowerCase().split('.').filter(Boolean);
  if (parts.length < 2) {
    throw AppError.validation([{ field: 'file', message: 'File must have a supported extension' }]);
  }
  const ext = parts[parts.length - 1];
  // Block dangerous double extensions such as invoice.php.pdf or payload.exe.txt
  const middleParts = parts.slice(1, -1);
  if (middleParts.some((p) => DANGEROUS_EXTENSIONS.has(p))) {
    throw AppError.validation([{ field: 'file', message: 'Filename contains a disallowed double extension' }]);
  }
  if (DANGEROUS_EXTENSIONS.has(ext) || !ALLOWED_FILE_TYPES[ext]) {
    throw AppError.validation([{
      field: 'file',
      message: `Unsupported file type ".${ext}". Allowed types: ${Object.keys(ALLOWED_FILE_TYPES).join(', ')}`,
    }]);
  }
  return ext;
}

/**
 * Validate an uploaded file object: { originalFilename, mimeType, buffer }.
 * Returns normalized metadata ready for safe persistence.
 */
function validateUpload(file) {
  if (!file || !Buffer.isBuffer(file.buffer)) {
    throw AppError.validation([{ field: 'file', message: 'A file upload is required' }]);
  }
  const maxBytes = getMaxUploadBytes();
  if (file.buffer.length === 0) {
    throw AppError.validation([{ field: 'file', message: 'Empty files are not allowed' }]);
  }
  if (file.buffer.length > maxBytes) {
    throw new AppError(413, 'PAYLOAD_TOO_LARGE', `File exceeds the maximum allowed size of ${maxBytes} bytes`);
  }

  const originalFilename = sanitizeOriginalFilename(file.originalFilename);
  const extension = extractAndCheckExtension(originalFilename);
  const rule = ALLOWED_FILE_TYPES[extension];

  const normalizedMime = String(file.mimeType || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();

  if (!rule.acceptedMimes.includes(normalizedMime)) {
    throw AppError.validation([{
      field: 'file',
      message: `File MIME type "${normalizedMime}" does not match extension ".${extension}"`,
    }]);
  }

  if (!rule.verifySignature(file.buffer)) {
    throw AppError.validation([{
      field: 'file',
      message: `File content does not match the declared ".${extension}" format`,
    }]);
  }

  return {
    originalFilename,
    extension,
    mimeType: rule.canonicalMime,
    sizeBytes: file.buffer.length,
    buffer: file.buffer,
  };
}

/** Generate an opaque, tenant-prefixed storage key that never includes user input. */
function generateStorageKey(organisationId, extension) {
  if (!UUID_RE.test(String(organisationId || ''))) {
    throw new Error('Invalid organisation ID for storage key');
  }
  const ext = String(extension || '').toLowerCase();
  if (!ALLOWED_FILE_TYPES[ext]) {
    throw new Error('Invalid extension for storage key');
  }
  return `${organisationId}/${crypto.randomUUID()}.${ext}`;
}

/**
 * Validate storageKey syntax, tenant prefix, canonical path containment and symlink safety.
 * Returns { rootReal, tenantDir, fullPath }.
 */
async function resolveSafePath(storageKey, expectedOrganisationId, { mustExist = false } = {}) {
  const match = STORAGE_KEY_RE.exec(String(storageKey || ''));
  if (!match) throw AppError.notFound();
  const [, keyOrgId, , keyExt] = match;
  if (!ALLOWED_FILE_TYPES[keyExt.toLowerCase()]) throw AppError.notFound();
  if (expectedOrganisationId && keyOrgId.toLowerCase() !== expectedOrganisationId.toLowerCase()) {
    throw AppError.notFound();
  }

  const rootReal = await ensureRootDir(resolveStorageRoot());
  const tenantDir = path.resolve(rootReal, keyOrgId);
  if (!isContained(rootReal, tenantDir)) throw AppError.notFound();

  const fullPath = path.resolve(tenantDir, path.basename(storageKey));
  if (!isContained(tenantDir, fullPath) || !isContained(rootReal, fullPath)) {
    throw AppError.notFound();
  }

  // If tenant dir already exists, reject symlinks escaping the root.
  try {
    const dirStat = await fsp.lstat(tenantDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw AppError.notFound();
    const dirReal = await fsp.realpath(tenantDir);
    if (!isContained(rootReal, dirReal)) throw AppError.notFound();
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err.code !== 'ENOENT') throw err;
    if (mustExist) throw AppError.notFound();
  }

  if (mustExist) {
    let fileStat;
    try {
      fileStat = await fsp.lstat(fullPath);
    } catch (err) {
      if (err.code === 'ENOENT') throw AppError.notFound();
      throw err;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw AppError.notFound();
    const fileReal = await fsp.realpath(fullPath);
    if (!isContained(rootReal, fileReal) || !isContained(tenantDir, fileReal)) {
      throw AppError.notFound();
    }
  }

  return { rootReal, tenantDir, fullPath };
}

const { createStorageDriver, LocalStorageDriver, S3StorageDriver } = require('./storage/index');

let overrideDriver = null;

function buildDefaultDriver() {
  return createStorageDriver(process.env, {
    resolveRoot: resolveStorageRoot,
    validateKey: (k) => STORAGE_KEY_RE.test(String(k || '')),
    resolveSafePath,
    allowedExtensions: ALLOWED_FILE_TYPES,
  });
}

function getStorageDriver() {
  if (overrideDriver) return overrideDriver;
  return buildDefaultDriver();
}

/** Dependency injection hook strictly for tests. Pass null to reset. */
function setStorageDriver(driver) {
  overrideDriver = driver || null;
}

async function stageTempFile(organisationId, buffer) {
  return getStorageDriver().stageTemp(organisationId, buffer);
}

async function promoteTempFile(staged, storageKey, expectedOrganisationId, options = {}) {
  return getStorageDriver().promoteTemp(staged, storageKey, expectedOrganisationId, options);
}

async function discardTempFile(staged) {
  return getStorageDriver().discardTemp(staged);
}

async function quarantineTempFile(staged, organisationId, reasonCode) {
  return getStorageDriver().quarantineTemp(staged, organisationId, reasonCode);
}

async function fileExists(storageKey, expectedOrganisationId) {
  return getStorageDriver().exists(storageKey, expectedOrganisationId);
}

/**
 * Atomically persist a validated buffer via the active StorageDriver.
 * Preserves existing return shape: { storageDriver, storageKey, sizeBytes, sha256Checksum }.
 */
async function writeFile(organisationId, extension, buffer, options = {}) {
  const storageKey = generateStorageKey(organisationId, extension);
  return getStorageDriver().write(storageKey, organisationId, buffer, options);
}

/** Open a safe, verified read stream for an authenticated download. */
async function openReadStream(storageKey, expectedOrganisationId, options) {
  return getStorageDriver().openReadStream(storageKey, expectedOrganisationId, options);
}

/**
 * Safely remove a stored object (used for rollback cleanup on DB insert failure).
 * Never throws over the original transaction error and never leaks filesystem paths.
 */
async function removeFile(storageKey, expectedOrganisationId) {
  return getStorageDriver().remove(storageKey, expectedOrganisationId);
}

/** Build a safe RFC 5987 Content-Disposition header value (defaults to attachment). */
function buildContentDisposition(filename, { disposition = 'attachment' } = {}) {
  const safeDisposition = disposition === 'inline' ? 'inline' : 'attachment';
  const asciiFallback = filename
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_');
  const utf8Encoded = encodeURIComponent(filename)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${safeDisposition}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

module.exports = {
  ALLOWED_FILE_TYPES,
  LOGO_IMAGE_TYPES,
  DANGEROUS_EXTENSIONS,
  DEFAULT_MAX_UPLOAD_BYTES,
  ABSOLUTE_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_LOGO_UPLOAD_BYTES,
  ABSOLUTE_MAX_LOGO_UPLOAD_BYTES,
  MAX_LOGO_DIMENSION_PX,
  MAX_LOGO_PIXELS,
  getMaxUploadBytes,
  getMaxLogoUploadBytes,
  inspectRasterImage,
  resolveStorageRoot,
  sanitizeOriginalFilename,
  validateUpload,
  validateLogoUpload,
  generateStorageKey,
  resolveSafePath,
  getStorageDriver,
  setStorageDriver,
  createStorageDriver,
  LocalStorageDriver,
  S3StorageDriver,
  stageTempFile,
  promoteTempFile,
  discardTempFile,
  quarantineTempFile,
  fileExists,
  writeFile,
  openReadStream,
  removeFile,
  buildContentDisposition,
};
