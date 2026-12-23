'use strict';

/**
 * Hardened, zero-dependency RFC 7578 multipart/form-data parser for single-file uploads.
 *
 * Designed so Developer 3 does not need to modify Developer 1's package.json/package-lock.json.
 * Controls enforced:
 *  - Requires explicit Content-Type: multipart/form-data with a valid bounded boundary token.
 *  - Streams request body with strict byte cap (maxFileBytes + header/field overhead),
 *    aborting immediately with 413 PAYLOAD_TOO_LARGE before exhausting memory.
 *  - Allows at most 1 file part (field name "file") and rejects unexpected/duplicate file parts.
 *  - Rejects duplicate text fields (prevents HTTP parameter pollution).
 *  - Caps text field count (20) and individual field size (8 KB).
 *  - Handles RFC 5987 filename* and standard quoted filename parameters cleanly.
 */

const AppError = require('../../../core/errors/AppError');
const storage = require('../../../config/storage');

const MAX_FIELDS = 20;
const MAX_FIELD_BYTES = 8 * 1024;
const MULTIPART_OVERHEAD_BYTES = 128 * 1024; // headers + boundaries + text metadata
const BOUNDARY_TOKEN_RE = /^[A-Za-z0-9'()+_,\-./:=?]{1,70}$/;

function extractBoundary(contentType) {
  if (!contentType || typeof contentType !== 'string') return null;
  if (!/^multipart\/form-data\s*;/i.test(contentType)) return null;
  const match = /;\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = match ? (match[1] ?? match[2]) : null;
  if (!boundary || !BOUNDARY_TOKEN_RE.test(boundary)) return null;
  return boundary;
}

function parseContentDisposition(headerValue) {
  if (!headerValue) return null;
  const nameMatch = /;\s*name\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(headerValue);
  if (!nameMatch) return null;
  const name = (nameMatch[1] ?? nameMatch[2] ?? '').trim();

  // Prefer RFC 5987 filename* when present, otherwise fall back to filename.
  let filename = null;
  const extMatch = /;\s*filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(headerValue);
  if (extMatch) {
    try {
      filename = decodeURIComponent(extMatch[1]);
    } catch {
      throw AppError.badRequest('Malformed encoded filename header');
    }
  } else {
    const fnMatch = /;\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))/i.exec(headerValue);
    if (fnMatch) {
      filename = fnMatch[1] !== undefined
        ? fnMatch[1].replace(/\\(.)/g, '$1')
        : fnMatch[2];
    }
  }
  return { name, filename };
}

function parsePartHeaders(headerBuffer) {
  const raw = headerBuffer.toString('utf8');
  const headers = {};
  for (const line of raw.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[key] = value;
  }
  return headers;
}

function splitParts(body, boundary) {
  const delimiter = Buffer.from(`--${boundary}`, 'ascii');
  const headerSep = Buffer.from('\r\n\r\n', 'ascii');
  const parts = [];

  let cursor = body.indexOf(delimiter);
  if (cursor === -1) throw AppError.badRequest('Malformed multipart payload');

  while (cursor !== -1) {
    cursor += delimiter.length;
    // Closing boundary "--boundary--"
    if (body[cursor] === 0x2d && body[cursor + 1] === 0x2d) break;
    // Expect CRLF immediately after boundary
    if (body[cursor] !== 0x0d || body[cursor + 1] !== 0x0a) {
      throw AppError.badRequest('Malformed multipart boundary');
    }
    cursor += 2;

    const nextBoundary = body.indexOf(delimiter, cursor);
    if (nextBoundary === -1) throw AppError.badRequest('Unterminated multipart payload');

    // Part ends with CRLF before the next boundary
    let partEnd = nextBoundary;
    if (partEnd >= cursor + 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else {
      throw AppError.badRequest('Malformed multipart part terminator');
    }

    const headerEnd = body.indexOf(headerSep, cursor);
    if (headerEnd === -1 || headerEnd > partEnd) {
      throw AppError.badRequest('Malformed multipart part headers');
    }

    const headers = parsePartHeaders(body.subarray(cursor, headerEnd));
    const content = body.subarray(headerEnd + headerSep.length, partEnd);
    parts.push({ headers, content });

    cursor = nextBoundary;
  }

  return parts;
}

function readBoundedStream(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.get('content-length');
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Upload request exceeds maximum allowed size'));
        return;
      }
    }

    const chunks = [];
    let total = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
      req.removeListener('aborted', onAborted);
      req.resume();
      reject(err);
    };

    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new AppError(413, 'PAYLOAD_TOO_LARGE', 'Upload request exceeds maximum allowed size'));
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    };

    const onError = () => fail(AppError.badRequest('Upload stream failed'));
    const onAborted = () => fail(AppError.badRequest('Upload request was aborted'));

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

/**
 * Express middleware that parses a single-file multipart/form-data upload into:
 *   req.uploadedFile = { fieldName, originalFilename, mimeType, buffer }
 *   req.body         = { [fieldName]: stringValue }
 * Pass `maxBytes` (number or getter function) to enforce a tighter limit during streaming.
 */
function parseSingleFileUpload({ fieldName = 'file', maxBytes = null } = {}) {
  return async (req, res, next) => {
    try {
      const boundary = extractBoundary(req.get('content-type'));
      if (!boundary) {
        return next(AppError.badRequest('Expected multipart/form-data request with a valid boundary'));
      }

      const resolvedMax = typeof maxBytes === 'function' ? maxBytes() : maxBytes;
      const maxFileBytes = Number.isFinite(resolvedMax) && resolvedMax > 0
        ? resolvedMax
        : storage.getMaxUploadBytes();
      const rawBody = await readBoundedStream(req, maxFileBytes + MULTIPART_OVERHEAD_BYTES);
      const parts = splitParts(rawBody, boundary);

      const fields = {};
      let uploadedFile = null;
      let fieldCount = 0;

      for (const part of parts) {
        const disposition = parseContentDisposition(part.headers['content-disposition']);
        if (!disposition || !disposition.name) {
          return next(AppError.badRequest('Invalid multipart content-disposition header'));
        }

        if (disposition.filename !== null) {
          if (disposition.name !== fieldName) {
            return next(AppError.validation([{
              field: disposition.name,
              message: `Unexpected file field "${disposition.name}". Use "${fieldName}".`,
            }]));
          }
          if (uploadedFile) {
            return next(AppError.validation([{
              field: fieldName,
              message: 'Only one file may be uploaded per request',
            }]));
          }
          if (part.content.length > maxFileBytes) {
            return next(new AppError(413, 'PAYLOAD_TOO_LARGE', `File exceeds the maximum allowed size of ${maxFileBytes} bytes`));
          }
          uploadedFile = {
            fieldName: disposition.name,
            originalFilename: disposition.filename,
            mimeType: part.headers['content-type'] || 'application/octet-stream',
            buffer: part.content,
          };
        } else {
          fieldCount += 1;
          if (fieldCount > MAX_FIELDS) {
            return next(AppError.validation([{ field: 'body', message: 'Too many form fields' }]));
          }
          if (Object.prototype.hasOwnProperty.call(fields, disposition.name)) {
            return next(AppError.validation([{
              field: `body.${disposition.name}`,
              message: 'Duplicate form field is not allowed',
            }]));
          }
          if (part.content.length > MAX_FIELD_BYTES) {
            return next(AppError.validation([{
              field: `body.${disposition.name}`,
              message: 'Form field value is too large',
            }]));
          }
          fields[disposition.name] = part.content.toString('utf8');
        }
      }

      if (!uploadedFile) {
        return next(AppError.validation([{ field: fieldName, message: 'A file upload is required' }]));
      }

      req.uploadedFile = uploadedFile;
      req.body = fields;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Reusable single-file upload middleware for organisation logos.
 * Enforces MAX_LOGO_UPLOAD_BYTES (default 5 MB) during streaming before buffering the payload.
 */
function parseLogoUpload({ fieldName = 'file' } = {}) {
  return parseSingleFileUpload({
    fieldName,
    maxBytes: () => storage.getMaxLogoUploadBytes(),
  });
}

module.exports = { parseSingleFileUpload, parseLogoUpload };
