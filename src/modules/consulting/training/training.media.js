'use strict';

/**
 * D1-MP9: pure helpers for protected lesson-material streaming (no I/O, unit-testable).
 */

/**
 * Parse a single-range HTTP Range header against a known size (RFC 9110, byte ranges only).
 *
 * Returns:
 *   - null                    no usable range: serve the whole file (no header, other units,
 *                             multiple ranges, or a syntactically invalid range such as "bytes=5-2")
 *   - { unsatisfiable: true } the range starts past the end of the file (respond 416)
 *   - { start, end }          inclusive byte positions to serve (respond 206)
 */
function parseByteRange(header, size) {
  if (header === undefined || header === null || header === '') return null;
  const total = Number(size);
  if (!Number.isSafeInteger(total) || total < 0) return null;

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  const [, first, last] = match;
  if (first === '' && last === '') return null;

  if (first === '') {
    // Suffix range: the final N bytes.
    const suffix = Number(last);
    if (!Number.isSafeInteger(suffix)) return null;
    if (suffix === 0 || total === 0) return { unsatisfiable: true };
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }

  const start = Number(first);
  if (!Number.isSafeInteger(start)) return { unsatisfiable: true };
  if (last !== '') {
    const requestedEnd = Number(last);
    if (Number.isSafeInteger(requestedEnd) && requestedEnd < start) return null;
  }
  if (start >= total) return { unsatisfiable: true };
  const end = last === '' ? total - 1 : Math.min(Number(last), total - 1);
  if (!Number.isSafeInteger(end)) return { start, end: total - 1 };
  return { start, end };
}

module.exports = { parseByteRange };
