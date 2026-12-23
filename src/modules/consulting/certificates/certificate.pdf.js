'use strict';

/**
 * D1-MP11 branded certificate PDF generation, private storage persistence, secure downloads
 * and retry processing.
 *
 * Security invariants:
 *  - Generated PDFs are stored privately via config/storage inside ct_documents /
 *    ct_document_versions with visibility = 'internal' and category = 'certificate', so they
 *    never appear in the general client document library or any public path.
 *  - Storage keys, storage drivers, document IDs and filesystem paths are NEVER returned by
 *    certificate APIs or embedded in PDF content/metadata.
 *  - Row-level atomic claims prevent duplicate PDF generation across concurrent callers or jobs.
 *  - Failures never lose or roll back an issued certificate: they are recorded with bounded
 *    exponential backoff and retried by the scheduled job or authorised manual retry endpoint.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PDFDocument = require('pdfkit');
const db = require('../../../database/db');
const env = require('../../../config/environment');
const storage = require('../../../config/storage');
const av = require('../../../config/antivirus');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const { newId, nowSql, todaySql, randomToken, toIso } = require('../../../core/utils');
const lifecycle = require('./certificate.lifecycle');
const { encodeQrMatrix } = require('./certificate.qr');

const { sql } = db;

const BRAND = Object.freeze({
  charcoalDeep: '#171A23',
  charcoal: '#20232D',
  champagne: '#D6B77A',
  champagneInk: '#7A5C22',
  champagneLight: '#F3E9D5',
  champagneBorder: '#E5D3AD',
  coral: '#EA765C',
  coralInk: '#A83F2B',
  insetBg: '#FAF9F6',
  border: '#E7E2D9',
  textPrimary: '#242731',
  textSecondary: '#626673',
  textMuted: '#6E727E',
  success: '#18794E',
  warning: '#946200',
  error: '#B42318',
});

const DEFAULT_ISSUER_NAME = 'Beaumont Consulting & Training';
const DEFAULT_PDF_MAX_ATTEMPTS = 5;
const DEFAULT_PDF_RETRY_BASE_MINUTES = 5;
const DEFAULT_PDF_RETRY_MAX_MINUTES = 240;
const DEFAULT_PDF_BATCH_SIZE = 50;
const PDF_LOCK_MINUTES = 5;

const BRAND_ICON_CANDIDATES = [
  path.resolve(__dirname, '../../../assets/branding/beaumont-icon.png'),
  path.resolve(__dirname, '../../../../../frontend/src/assets/branding/beaumont-icon.png'),
];

let cachedLogoBuffer = undefined;
let customPdfRenderer = null;

function resolveLogoBuffer() {
  if (cachedLogoBuffer !== undefined) return cachedLogoBuffer;
  for (const candidate of BRAND_ICON_CANDIDATES) {
    try {
      if (fs.existsSync(candidate)) {
        cachedLogoBuffer = fs.readFileSync(candidate);
        return cachedLogoBuffer;
      }
    } catch {
      // Try next candidate cleanly.
    }
  }
  cachedLogoBuffer = null;
  return null;
}

function readPdfConfig(rawEnv = process.env) {
  const maxAttempts = Number(rawEnv.CERTIFICATE_PDF_MAX_ATTEMPTS || DEFAULT_PDF_MAX_ATTEMPTS);
  const retryBaseMinutes = Number(rawEnv.CERTIFICATE_PDF_RETRY_BASE_MINUTES || DEFAULT_PDF_RETRY_BASE_MINUTES);
  const retryMaxMinutes = Number(rawEnv.CERTIFICATE_PDF_RETRY_MAX_MINUTES || DEFAULT_PDF_RETRY_MAX_MINUTES);
  const batchSize = Number(rawEnv.CERTIFICATE_PDF_BATCH_SIZE || DEFAULT_PDF_BATCH_SIZE);
  const autoGenerateRaw = String(rawEnv.CERTIFICATE_PDF_AUTO_GENERATE ?? '1').trim().toLowerCase();
  return {
    autoGenerate: ['1', 'true', 'yes'].includes(autoGenerateRaw),
    maxAttempts: Number.isInteger(maxAttempts) && maxAttempts >= 1 ? Math.min(maxAttempts, 20) : DEFAULT_PDF_MAX_ATTEMPTS,
    retryBaseMinutes: Number.isInteger(retryBaseMinutes) && retryBaseMinutes >= 1 ? Math.min(retryBaseMinutes, 1440) : DEFAULT_PDF_RETRY_BASE_MINUTES,
    retryMaxMinutes: Number.isInteger(retryMaxMinutes) && retryMaxMinutes >= 1 ? Math.min(retryMaxMinutes, 10080) : DEFAULT_PDF_RETRY_MAX_MINUTES,
    batchSize: Number.isInteger(batchSize) && batchSize >= 1 ? Math.min(batchSize, 500) : DEFAULT_PDF_BATCH_SIZE,
  };
}

function computeNextRetryAt(attempts, now = new Date(), cfg = readPdfConfig()) {
  const exp = Math.max(0, Number(attempts || 1) - 1);
  const minutes = Math.min(cfg.retryMaxMinutes, cfg.retryBaseMinutes * (2 ** exp));
  return new Date(now.getTime() + minutes * 60 * 1000);
}

function sanitizePdfError(err) {
  const code = String(err?.code || err?.name || 'PDF_ERROR').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  const rawMsg = String(err?.message || 'Certificate PDF generation failed')
    .replace(/[A-Za-z]:\\[^\s]+/g, '[path]')
    .replace(/\/[^\s]{4,}/g, '[path]')
    .slice(0, 190);
  return `${code}: ${rawMsg}`.slice(0, 255);
}

function formatDisplayDate(dateStr) {
  if (!dateStr) return 'N/A';
  const d = lifecycle.toDateOnly(dateStr);
  if (!d) return 'N/A';
  const parsed = new Date(`${d}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) return d;
  return parsed.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function buildVerificationUrl(code) {
  if (!code) return null;
  return `${env.appBaseUrl}/#/verify-certificate/${encodeURIComponent(code)}`;
}

function drawQrCode(doc, text, x, y, boxSize) {
  if (!text) return false;
  try {
    const qr = encodeQrMatrix(text);
    const quiet = 2;
    const totalModules = qr.size + quiet * 2;
    const cell = boxSize / totalModules;

    doc.save();
    doc.rect(x, y, boxSize, boxSize).fill('#FFFFFF');
    doc.fillColor(BRAND.charcoalDeep);
    for (let r = 0; r < qr.size; r += 1) {
      for (let c = 0; c < qr.size; c += 1) {
        if (qr.modules[r][c]) {
          doc.rect(x + (c + quiet) * cell, y + (r + quiet) * cell, cell + 0.08, cell + 0.08).fill();
        }
      }
    }
    doc.restore();
    return true;
  } catch {
    return false;
  }
}

function drawOrnamentalCorners(doc, x, y, w, h) {
  const len = 18;
  doc.save();
  doc.strokeColor(BRAND.champagne).lineWidth(1.5);
  // Top-left
  doc.moveTo(x, y + len).lineTo(x, y).lineTo(x + len, y).stroke();
  // Top-right
  doc.moveTo(x + w - len, y).lineTo(x + w, y).lineTo(x + w, y + len).stroke();
  // Bottom-left
  doc.moveTo(x, y + h - len).lineTo(x, y + h).lineTo(x + len, y + h).stroke();
  // Bottom-right
  doc.moveTo(x + w - len, y + h).lineTo(x + w, y + h).lineTo(x + w, y + h - len).stroke();
  doc.restore();
}

/**
 * Render a branded landscape A4 Beaumont Consulting & Training certificate PDF in memory.
 * Accepts the public DTO shape or raw joined certificate metadata.
 */
function renderBrandedCertificatePdf(cert) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0,
      info: {
        Title: `Beaumont Certificate ${cert.certificateNumber || ''}`.trim(),
        Author: DEFAULT_ISSUER_NAME,
        Subject: `Certificate of Completion — ${cert.courseTitle || 'Training Course'}`,
        Creator: 'Beaumont Consulting & Training Portal',
      },
    });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    const pageW = doc.page.width; // 841.89
    const pageH = doc.page.height; // 595.28
    const outerMargin = 24;
    const innerMargin = 36;

    // Background canvas
    doc.rect(0, 0, pageW, pageH).fill(BRAND.insetBg);
    doc.rect(outerMargin, outerMargin, pageW - outerMargin * 2, pageH - outerMargin * 2).fill('#FFFFFF');

    // Outer charcoal frame + inner champagne gold rule
    doc.rect(outerMargin, outerMargin, pageW - outerMargin * 2, pageH - outerMargin * 2)
      .lineWidth(2.5)
      .strokeColor(BRAND.charcoalDeep)
      .stroke();

    doc.rect(innerMargin, innerMargin, pageW - innerMargin * 2, pageH - innerMargin * 2)
      .lineWidth(1)
      .strokeColor(BRAND.champagneBorder)
      .stroke();

    drawOrnamentalCorners(doc, innerMargin + 6, innerMargin + 6, pageW - (innerMargin + 6) * 2, pageH - (innerMargin + 6) * 2);

    // Subtle top accent bar
    doc.rect(outerMargin + 1, outerMargin + 1, pageW - outerMargin * 2 - 2, 10).fill(BRAND.charcoal);
    doc.rect(outerMargin + 1, outerMargin + 11, pageW - outerMargin * 2 - 2, 2.5).fill(BRAND.champagne);

    // Header: official Beaumont emblem + wordmark
    const logoBuffer = resolveLogoBuffer();
    const headerTop = 58;
    const brandBlockWidth = 310;
    const brandStartX = (pageW - brandBlockWidth) / 2;

    if (logoBuffer) {
      try {
        doc.image(logoBuffer, brandStartX, headerTop, { fit: [44, 44] });
      } catch {
        // Proceed with wordmark if image decoding ever fails.
      }
      doc.font('Helvetica-Bold').fontSize(15).fillColor(BRAND.charcoalDeep)
        .text('BEAUMONT', brandStartX + 54, headerTop + 6, { width: 256, characterSpacing: 2.4, lineBreak: false });
      doc.font('Helvetica').fontSize(9.5).fillColor(BRAND.champagneInk)
        .text('CONSULTING & TRAINING', brandStartX + 54, headerTop + 26, { width: 256, characterSpacing: 1.8, lineBreak: false });
    } else {
      doc.font('Helvetica-Bold').fontSize(15).fillColor(BRAND.charcoalDeep)
        .text('BEAUMONT CONSULTING & TRAINING', 0, headerTop + 12, { width: pageW, align: 'center', characterSpacing: 2 });
    }

    // Gold horizontal divider below header
    const divY = 114;
    doc.moveTo(260, divY).lineTo(pageW - 260, divY).lineWidth(1).strokeColor(BRAND.champagne).stroke();
    doc.circle(pageW / 2, divY, 2.5).fill(BRAND.coral);

    // Title
    doc.font('Times-Bold').fontSize(33).fillColor(BRAND.charcoalDeep)
      .text('Certificate of Completion', 60, 128, { width: pageW - 120, align: 'center' });

    doc.font('Helvetica').fontSize(11).fillColor(BRAND.textSecondary)
      .text('THIS IS TO CERTIFY THAT', 60, 174, { width: pageW - 120, align: 'center', characterSpacing: 1.5 });

    // Learner name
    const holderName = String(cert.holderName || 'Learner').trim();
    doc.font('Times-Bold').fontSize(holderName.length > 36 ? 24 : 30).fillColor(BRAND.charcoalDeep)
      .text(holderName, 80, 198, { width: pageW - 160, align: 'center', lineBreak: false, ellipsis: true });

    // Underline under learner name
    doc.moveTo(210, 236).lineTo(pageW - 210, 236).lineWidth(0.75).strokeColor(BRAND.champagneBorder).stroke();

    // Organisation name
    if (cert.organisationName) {
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor(BRAND.champagneInk)
        .text(String(cert.organisationName).trim(), 80, 244, { width: pageW - 160, align: 'center', lineBreak: false, ellipsis: true });
    }

    // Completion phrasing & course title
    doc.font('Helvetica').fontSize(11.5).fillColor(BRAND.textSecondary)
      .text('has successfully completed the required training and assessment for', 80, 268, { width: pageW - 160, align: 'center' });

    const courseTitle = String(cert.courseTitle || 'Training Course').trim();
    doc.font('Helvetica-Bold').fontSize(courseTitle.length > 52 ? 15 : 19).fillColor(BRAND.charcoal)
      .text(courseTitle, 90, 290, { width: pageW - 180, align: 'center', height: 48, ellipsis: true });

    // Optional status ribbon for non-active current states
    let metaTop = 348;
    if (cert.status === 'expired' || cert.status === 'expiring_soon' || cert.status === 'superseded') {
      const badgeText = cert.status === 'expired'
        ? 'EXPIRED — RENEWAL REQUIRED'
        : cert.status === 'expiring_soon'
          ? 'EXPIRING SOON — RENEWAL DUE'
          : 'SUPERSEDED BY A NEWER CERTIFICATE';
      const badgeColor = cert.status === 'expired' ? BRAND.error : (cert.status === 'expiring_soon' ? BRAND.warning : BRAND.textSecondary);
      const badgeW = 240;
      const badgeX = (pageW - badgeW) / 2;
      doc.roundedRect(badgeX, 336, badgeW, 18, 4).lineWidth(0.75).strokeColor(badgeColor).stroke();
      doc.font('Helvetica-Bold').fontSize(8).fillColor(badgeColor)
        .text(badgeText, badgeX, 341.5, { width: badgeW, align: 'center', characterSpacing: 0.6 });
      metaTop = 362;
    }

    // Metadata panel (4 balanced columns)
    const panelX = 76;
    const panelW = pageW - panelX * 2;
    const panelH = 54;
    doc.roundedRect(panelX, metaTop, panelW, panelH, 5)
      .fillAndStroke(BRAND.insetBg, BRAND.border);

    const cols = [
      { label: 'CERTIFICATE NUMBER', value: cert.certificateNumber || '-' },
      { label: 'COMPLETION DATE', value: formatDisplayDate(cert.completedAt || cert.issuedAt) },
      { label: 'ISSUE DATE', value: formatDisplayDate(cert.issuedAt) },
      { label: 'VALID UNTIL', value: cert.expiresOn ? formatDisplayDate(cert.expiresOn) : 'Does not expire' },
    ];
    const colW = panelW / cols.length;
    cols.forEach((col, i) => {
      const cx = panelX + i * colW;
      if (i > 0) {
        doc.moveTo(cx, metaTop + 10).lineTo(cx, metaTop + panelH - 10).lineWidth(0.75).strokeColor(BRAND.border).stroke();
      }
      doc.font('Helvetica-Bold').fontSize(7.2).fillColor(BRAND.textMuted)
        .text(col.label, cx + 8, metaTop + 13, { width: colW - 16, align: 'center', characterSpacing: 0.8 });
      doc.font('Helvetica-Bold').fontSize(10.5).fillColor(BRAND.charcoalDeep)
        .text(col.value, cx + 8, metaTop + 28, { width: colW - 16, align: 'center', lineBreak: false, ellipsis: true });
    });

    // Footer: Authorised Issuer / Trainer (left) + Source badge (center) + Verification & QR (right)
    const footerY = 446;

    // Left: Issuer / Trainer block
    const issuerLine = String(cert.issuerName || DEFAULT_ISSUER_NAME).trim();
    doc.moveTo(86, footerY + 34).lineTo(316, footerY + 34).lineWidth(0.9).strokeColor(BRAND.charcoal).stroke();
    doc.font('Times-Italic').fontSize(14).fillColor(BRAND.charcoalDeep)
      .text(issuerLine, 86, footerY + 12, { width: 230, align: 'center', lineBreak: false, ellipsis: true });
    doc.font('Helvetica-Bold').fontSize(8).fillColor(BRAND.textMuted)
      .text(cert.trainerName ? 'TRAINER & AUTHORISED ISSUER' : 'AUTHORISED ISSUER', 86, footerY + 41, { width: 230, align: 'center', characterSpacing: 0.7 });
    doc.font('Helvetica').fontSize(8).fillColor(BRAND.textSecondary)
      .text('Beaumont Consulting & Training', 86, footerY + 54, { width: 230, align: 'center' });

    // Center: Delivery method seal
    const sealX = pageW / 2;
    const sealY = footerY + 32;
    doc.circle(sealX, sealY, 31).fill(BRAND.champagneLight);
    doc.circle(sealX, sealY, 27).lineWidth(1).strokeColor(BRAND.champagne).stroke();
    doc.font('Helvetica-Bold').fontSize(6.5).fillColor(BRAND.champagneInk)
      .text('VERIFIED', sealX - 24, sealY - 12, { width: 48, align: 'center', characterSpacing: 0.8 });
    doc.font('Helvetica-Bold').fontSize(7.2).fillColor(BRAND.charcoalDeep)
      .text(cert.source === 'elearning' ? 'E-LEARNING' : 'ATTENDED', sealX - 26, sealY - 2, { width: 52, align: 'center' });
    doc.font('Helvetica').fontSize(6).fillColor(BRAND.textSecondary)
      .text('RECORD', sealX - 24, sealY + 9, { width: 48, align: 'center', characterSpacing: 0.6 });

    // Right: QR Code + Verification Code
    const verifyCode = cert.verificationCode || null;
    const verifyUrl = buildVerificationUrl(verifyCode);
    const qrSize = 72;
    const qrX = pageW - 76 - qrSize;
    const qrY = footerY - 2;
    const drewQr = verifyUrl ? drawQrCode(doc, verifyUrl, qrX, qrY, qrSize) : false;

    if (verifyCode) {
      const textRightW = drewQr ? 200 : 260;
      const textRightX = drewQr ? qrX - textRightW - 12 : pageW - 76 - textRightW;
      doc.font('Helvetica-Bold').fontSize(7.5).fillColor(BRAND.textMuted)
        .text('VERIFY AUTHENTICITY', textRightX, footerY + 8, { width: textRightW, align: 'right', characterSpacing: 0.7 });
      doc.font('Courier-Bold').fontSize(7.2).fillColor(BRAND.charcoalDeep)
        .text(verifyCode, textRightX, footerY + 21, { width: textRightW, align: 'right', lineBreak: false, ellipsis: true });
      doc.font('Helvetica').fontSize(7).fillColor(BRAND.textSecondary)
        .text('Scan the QR code or verify at the Beaumont Portal using the reference above.', textRightX, footerY + 36, { width: textRightW, align: 'right' });
    }

    // Fine print bottom bar
    doc.font('Helvetica').fontSize(7).fillColor(BRAND.textMuted)
      .text('This certificate is issued electronically by Beaumont Consulting & Training and remains valid subject to verification against the live register.', innerMargin + 12, pageH - innerMargin - 18, {
        width: pageW - (innerMargin + 12) * 2,
        align: 'center',
      });

    doc.end();
  });
}

function buildCertificatePdf(cert) {
  if (customPdfRenderer) return customPdfRenderer(cert);
  return renderBrandedCertificatePdf(cert);
}

/** Dependency injection hook strictly for automated failure-recovery tests. */
function setPdfRendererForTest(fn) {
  customPdfRenderer = fn || null;
}

function loadCertificateRowForPdf(certificateId, c = null) {
  return db.first(sql`
    SELECT c.id, c.organisation_id, c.booking_id, c.certificate_number, c.issued_at, c.completed_at,
           c.expiry_date, c.user_id, c.course_id, c.source, c.verification_code, c.document_id,
           c.revoked_at, c.superseded_by_certificate_id, c.issuer_name,
           c.pdf_status, c.pdf_generated_at, c.pdf_attempts, c.pdf_last_error, c.pdf_next_retry_at, c.pdf_locked_until,
           co.title AS course_title, o.name AS organisation_name,
           u.full_name AS user_full_name, b.attendee_name,
           tr.full_name AS trainer_name
    FROM ct_certificates c
    LEFT JOIN ct_courses co ON co.id = c.course_id
    LEFT JOIN ct_organisations o ON o.id = c.organisation_id
    LEFT JOIN ct_users u ON u.id = c.user_id
    LEFT JOIN ct_training_bookings b ON b.id = c.booking_id
    LEFT JOIN ct_training_sessions s ON s.id = b.session_id
    LEFT JOIN ct_users tr ON tr.id = s.trainer_id
    WHERE c.id = ${certificateId}
    LIMIT 1`, c);
}

async function ensureVerificationCode(row) {
  if (row.verification_code) return row.verification_code;
  const code = randomToken();
  await db.execute(sql`UPDATE ct_certificates SET verification_code = ${code} WHERE id = ${row.id} AND verification_code IS NULL`, null);
  const refreshed = await db.findOne('ct_certificates', { id: row.id }, null, { columns: ['verification_code'] });
  return refreshed?.verification_code || code;
}

async function resolveCurrentStoredVersion(documentId, organisationId) {
  if (!documentId) return null;
  const docRow = await db.findOne('ct_documents', { id: documentId, organisation_id: organisationId, archived_at: null }, null);
  if (!docRow || !docRow.current_version_id) return null;
  const version = await db.first(sql`
    SELECT id, organisation_id, document_id, version_number, original_filename, extension,
           mime_type, size_bytes, sha256_checksum, storage_driver, storage_key
    FROM ct_document_versions
    WHERE id = ${docRow.current_version_id} AND document_id = ${documentId} AND organisation_id = ${organisationId}
    LIMIT 1`, null);
  return version || null;
}

function pdfModelFromRow(row, verificationCode) {
  const today = todaySql();
  const window = lifecycle.readReminderConfig(process.env).expiringSoonDays;
  const expiresOn = row.expiry_date ? lifecycle.toDateOnly(row.expiry_date) : null;
  const status = lifecycle.deriveStatus(row, today, window);
  const issuerName = row.trainer_name || row.issuer_name || DEFAULT_ISSUER_NAME;
  return {
    id: row.id,
    certificateNumber: row.certificate_number,
    courseTitle: row.course_title || 'Training Course',
    organisationName: row.organisation_name || null,
    holderName: row.user_full_name || row.attendee_name || 'Learner',
    source: row.source || 'session',
    status,
    issuedAt: toIso(row.issued_at),
    completedAt: toIso(row.completed_at),
    expiresOn,
    verificationCode,
    issuerName,
    trainerName: row.trainer_name || null,
  };
}

/**
 * Generate and persist a certificate PDF inside private storage (ct_documents + ct_document_versions,
 * visibility = 'internal', category = 'certificate'). Safe for concurrent callers and background retries.
 * Never throws on PDF/storage failure unless `throwOnError: true`; records failure & retry schedule instead.
 */
async function generateAndStoreCertificatePdf(certificateId, {
  force = false,
  req = null,
  now = new Date(),
  throwOnError = false,
} = {}) {
  const cfg = readPdfConfig(process.env);
  const existing = await loadCertificateRowForPdf(certificateId);
  if (!existing) throw AppError.notFound('Certificate not found');
  if (existing.revoked_at) {
    return { status: 'skipped', reason: 'revoked', certificateId };
  }

  // Fast path: already generated and file still exists in private storage (prevents duplicate PDFs).
  if (!force && existing.pdf_status === 'generated' && existing.document_id) {
    const version = await resolveCurrentStoredVersion(existing.document_id, existing.organisation_id);
    if (version && await storage.fileExists(version.storage_key, existing.organisation_id)) {
      return {
        status: 'already_generated',
        certificateId,
        certificateNumber: existing.certificate_number,
        version,
      };
    }
  }

  // Atomic claim so two concurrent callers / workers never generate duplicate documents.
  const lockUntil = nowSql(new Date(now.getTime() + PDF_LOCK_MINUTES * 60 * 1000));
  const claimWhere = force
    ? sql`id = ${certificateId} AND revoked_at IS NULL AND (pdf_status <> 'processing' OR pdf_locked_until IS NULL OR pdf_locked_until < ${nowSql(now)})`
    : sql`id = ${certificateId} AND revoked_at IS NULL AND (pdf_status IN ('pending', 'failed') OR (pdf_status = 'generated' AND document_id IS NULL) OR (pdf_status = 'processing' AND (pdf_locked_until IS NULL OR pdf_locked_until < ${nowSql(now)})))`;
  const claimed = await db.execute(sql`
    UPDATE ct_certificates
    SET pdf_status = 'processing', pdf_locked_until = ${lockUntil}
    WHERE ${claimWhere}`, null);

  if (!Number(claimed)) {
    // Re-check if already generated right before our claim.
    const latest = await loadCertificateRowForPdf(certificateId);
    if (latest?.pdf_status === 'generated' && latest.document_id) {
      const version = await resolveCurrentStoredVersion(latest.document_id, latest.organisation_id);
      if (version) {
        return { status: 'already_generated', certificateId, certificateNumber: latest.certificate_number, version };
      }
    }
    return { status: 'skipped', reason: 'locked_or_already_processing', certificateId };
  }

  let stored = null;
  let staged = null;
  try {
    const row = await loadCertificateRowForPdf(certificateId);
    if (!row || row.revoked_at) {
      await db.update('ct_certificates', { id: certificateId }, {
        pdf_status: 'pending',
        pdf_locked_until: null,
      }, null);
      return { status: 'skipped', reason: 'revoked', certificateId };
    }

    const verificationCode = await ensureVerificationCode(row);
    const certModel = pdfModelFromRow(row, verificationCode);
    const buffer = await buildCertificatePdf(certModel);
    if (!Buffer.isBuffer(buffer) || buffer.length < 16 || buffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new Error('Generated PDF payload is invalid');
    }

    const sha256Checksum = crypto.createHash('sha256').update(buffer).digest('hex');
    const storageKey = storage.generateStorageKey(row.organisation_id, 'pdf');
    staged = await storage.stageTempFile(row.organisation_id, buffer);

    let avScanStatus = av.SCAN_STATUSES.PENDING;
    let avEngine = null;
    if (av.isScannerEnabled()) {
      const verdict = await av.getMalwareScanner().scanBuffer(buffer, {
        extension: 'pdf',
        mimeType: 'application/pdf',
        organisationId: row.organisation_id,
      });
      if (verdict?.status !== av.SCAN_STATUSES.CLEAN) {
        await storage.discardTempFile(staged);
        staged = null;
        throw new Error(`Security scan failed for generated certificate (${verdict?.status || 'error'})`);
      }
      avScanStatus = av.SCAN_STATUSES.CLEAN;
      avEngine = verdict.engine || null;
    }

    const promoted = await storage.promoteTempFile(staged, storageKey, row.organisation_id, {
      contentType: 'application/pdf',
    });
    staged = null;
    stored = {
      storageDriver: promoted.storageDriver,
      storageKey: promoted.storageKey || storageKey,
      sizeBytes: buffer.length,
      sha256Checksum,
      avScanStatus,
      avEngine,
    };

    const ts = nowSql();
    const filename = `certificate-${row.certificate_number}.pdf`;
    let documentId = row.document_id;
    let versionId = newId();
    let versionNumber = 1;
    const actorUserId = req?.principal?.id ?? null;

    await db.transaction(async (trx) => {
      const lockedCert = await db.findOne('ct_certificates', { id: certificateId }, trx, { forUpdate: true });
      if (!lockedCert || lockedCert.revoked_at) {
        throw AppError.conflict('Certificate was revoked during PDF generation');
      }

      if (lockedCert.document_id) {
        const existingDoc = await db.findOne('ct_documents', {
          id: lockedCert.document_id,
          organisation_id: row.organisation_id,
          category: 'certificate',
          archived_at: null,
        }, trx, { forUpdate: true });
        if (existingDoc) {
          documentId = existingDoc.id;
          versionNumber = Number(existingDoc.current_version_number || 0) + 1;
          await db.insert('ct_document_versions', {
            id: versionId,
            organisation_id: row.organisation_id,
            document_id: documentId,
            version_number: versionNumber,
            original_filename: filename,
            extension: 'pdf',
            mime_type: 'application/pdf',
            size_bytes: stored.sizeBytes,
            sha256_checksum: stored.sha256Checksum,
            storage_driver: stored.storageDriver,
            storage_key: stored.storageKey,
            change_note: force ? 'Regenerated certificate PDF' : 'Generated certificate PDF',
            uploaded_by: actorUserId,
            created_at: ts,
          }, trx);
          await db.update('ct_documents', { id: documentId }, {
            current_version_id: versionId,
            current_version_number: versionNumber,
            updated_by: actorUserId,
            updated_at: ts,
          }, trx);
        } else {
          documentId = null;
        }
      }

      if (!documentId) {
        documentId = newId();
        versionNumber = 1;
        await db.insert('ct_documents', {
          id: documentId,
          organisation_id: row.organisation_id,
          folder_id: null,
          project_id: null,
          deliverable_id: null,
          title: `Certificate ${row.certificate_number}`,
          description: 'System-generated training completion certificate PDF',
          category: 'certificate',
          visibility: 'internal',
          current_version_id: null,
          current_version_number: 0,
          created_by: actorUserId,
          updated_by: actorUserId,
          archived_at: null,
          created_at: ts,
          updated_at: ts,
        }, trx);
        await db.insert('ct_document_versions', {
          id: versionId,
          organisation_id: row.organisation_id,
          document_id: documentId,
          version_number: 1,
          original_filename: filename,
          extension: 'pdf',
          mime_type: 'application/pdf',
          size_bytes: stored.sizeBytes,
          sha256_checksum: stored.sha256Checksum,
          storage_driver: stored.storageDriver,
          storage_key: stored.storageKey,
          change_note: 'Generated certificate PDF',
          uploaded_by: actorUserId,
          created_at: ts,
        }, trx);
        await db.update('ct_documents', { id: documentId }, {
          current_version_id: versionId,
          current_version_number: 1,
        }, trx);
      }

      await db.update('ct_certificates', { id: certificateId }, {
        document_id: documentId,
        pdf_status: 'generated',
        pdf_generated_at: ts,
        pdf_attempts: Number(lockedCert.pdf_attempts || 0) + 1,
        pdf_last_error: null,
        pdf_next_retry_at: null,
        pdf_locked_until: null,
      }, trx);

      await audit(req, {
        action: 'certificate.pdf_generated',
        organisationId: row.organisation_id,
        entityType: 'training_certificate',
        entityId: certificateId,
        metadata: {
          certificateNumber: row.certificate_number,
          versionNumber,
          sizeBytes: stored.sizeBytes,
          regenerated: Boolean(force),
          avScanStatus: stored.avScanStatus,
        },
      }, trx);
    });

    const version = await resolveCurrentStoredVersion(documentId, row.organisation_id);
    return {
      status: 'generated',
      certificateId,
      certificateNumber: row.certificate_number,
      version,
      sizeBytes: stored.sizeBytes,
      sha256Checksum: stored.sha256Checksum,
    };
  } catch (err) {
    if (staged) await storage.discardTempFile(staged).catch(() => {});
    if (stored?.storageKey) await storage.removeFile(stored.storageKey, existing.organisation_id).catch(() => {});

    const safeError = sanitizePdfError(err);
    const nextAttempts = Number(existing.pdf_attempts || 0) + 1;
    const retryAt = nextAttempts < cfg.maxAttempts
      ? nowSql(computeNextRetryAt(nextAttempts, now, cfg))
      : null;

    await db.update('ct_certificates', { id: certificateId }, {
      pdf_status: 'failed',
      pdf_attempts: nextAttempts,
      pdf_last_error: safeError,
      pdf_next_retry_at: retryAt,
      pdf_locked_until: null,
    }, null).catch(() => {});

    await audit(req, {
      action: 'certificate.pdf_generation_failed',
      organisationId: existing.organisation_id,
      entityType: 'training_certificate',
      entityId: certificateId,
      metadata: {
        certificateNumber: existing.certificate_number,
        attempts: nextAttempts,
        errorCode: String(err?.code || err?.name || 'PDF_ERROR').slice(0, 60),
        retryScheduled: Boolean(retryAt),
      },
    }, null).catch(() => {});

    console.error('[certificates] pdf_generation_failed', {
      certificateId,
      attempts: nextAttempts,
      errorCode: String(err?.code || err?.name || 'PDF_ERROR').slice(0, 60),
    });

    if (throwOnError) throw err;
    return {
      status: 'failed',
      certificateId,
      certificateNumber: existing.certificate_number,
      attempts: nextAttempts,
      retryScheduledAt: retryAt ? toIso(retryAt) : null,
      error: safeError,
    };
  }
}

/**
 * Prepare a secure authenticated download stream from private storage.
 * If the stored PDF is not yet generated or missing in storage, generates and persists it first.
 * Never exposes storage keys or paths. Audits every successful download.
 */
async function prepareCertificateDownload(certificateRow, { req = null } = {}) {
  if (!certificateRow) throw AppError.notFound('Certificate not found');
  if (certificateRow.revoked_at) {
    throw AppError.conflict('A revoked certificate cannot be downloaded');
  }

  let version = await resolveCurrentStoredVersion(certificateRow.document_id, certificateRow.organisation_id);
  let exists = version ? await storage.fileExists(version.storage_key, certificateRow.organisation_id) : false;

  if (!version || !exists) {
    const generated = await generateAndStoreCertificatePdf(certificateRow.id, {
      force: Boolean(version && !exists),
      req,
    });
    if (generated.status === 'generated' || generated.status === 'already_generated') {
      version = generated.version;
      exists = version ? await storage.fileExists(version.storage_key, certificateRow.organisation_id) : false;
    } else if (generated.status === 'skipped' && generated.reason === 'locked_or_already_processing') {
      // Another worker is finishing generation right now — serve in-memory branded PDF without double-writing.
      const fresh = await loadCertificateRowForPdf(certificateRow.id);
      const code = await ensureVerificationCode(fresh);
      const buffer = await buildCertificatePdf(pdfModelFromRow(fresh, code));
      await audit(req, {
        action: 'certificate.downloaded',
        organisationId: fresh.organisation_id,
        entityType: 'training_certificate',
        entityId: fresh.id,
        metadata: { certificateNumber: fresh.certificate_number, source: 'ephemeral_while_processing' },
      }, null);
      return {
        buffer,
        stream: null,
        filename: `certificate-${fresh.certificate_number}.pdf`,
        mimeType: 'application/pdf',
        sizeBytes: buffer.length,
        sha256Checksum: crypto.createHash('sha256').update(buffer).digest('hex'),
      };
    } else {
      throw new AppError(503, 'CERTIFICATE_PDF_UNAVAILABLE', 'Certificate PDF could not be generated right now. Please retry shortly.');
    }
  }

  if (!version || !exists) {
    throw new AppError(503, 'CERTIFICATE_PDF_UNAVAILABLE', 'Certificate PDF is temporarily unavailable. Please retry shortly.');
  }

  const stream = await storage.openReadStream(version.storage_key, certificateRow.organisation_id);
  await audit(req, {
    action: 'certificate.downloaded',
    organisationId: certificateRow.organisation_id,
    entityType: 'training_certificate',
    entityId: certificateRow.id,
    metadata: {
      certificateNumber: certificateRow.certificate_number,
      versionNumber: version.version_number,
      sizeBytes: Number(version.size_bytes),
    },
  }, null);

  return {
    stream,
    buffer: null,
    filename: `certificate-${certificateRow.certificate_number}.pdf`,
    mimeType: 'application/pdf',
    sizeBytes: Number(version.size_bytes),
    sha256Checksum: version.sha256_checksum,
  };
}

/**
 * Batch worker for the scheduled `certificate_pdf_retry` cron job.
 * Processes pending, due failed (under max attempts) and stale processing certificates safely.
 */
async function retryPendingCertificatePdfs({ now = new Date(), batchSize, maxAttempts, req = null } = {}) {
  const cfg = readPdfConfig(process.env);
  const limit = Number.isInteger(batchSize) && batchSize > 0 ? Math.min(batchSize, 500) : cfg.batchSize;
  const maxTry = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : cfg.maxAttempts;
  const nowStr = nowSql(now);

  const summary = {
    checked: 0,
    generated: 0,
    alreadyGenerated: 0,
    failed: 0,
    skipped: 0,
  };

  const rows = await db.query(sql`
    SELECT id FROM ct_certificates
    WHERE revoked_at IS NULL
      AND (
        pdf_status = 'pending'
        OR (pdf_status = 'failed' AND pdf_attempts < ${maxTry} AND (pdf_next_retry_at IS NULL OR pdf_next_retry_at <= ${nowStr}))
        OR (pdf_status = 'processing' AND (pdf_locked_until IS NULL OR pdf_locked_until < ${nowStr}))
      )
    ORDER BY pdf_next_retry_at IS NOT NULL, pdf_next_retry_at ASC, issued_at ASC, id ASC
    LIMIT ${limit}`, null);

  for (const row of rows) {
    summary.checked += 1;
    try {
      const res = await generateAndStoreCertificatePdf(row.id, { req, now });
      if (res.status === 'generated') summary.generated += 1;
      else if (res.status === 'already_generated') summary.alreadyGenerated += 1;
      else if (res.status === 'failed') summary.failed += 1;
      else summary.skipped += 1;
    } catch {
      summary.failed += 1;
    }
  }

  return summary;
}

module.exports = {
  BRAND,
  DEFAULT_ISSUER_NAME,
  readPdfConfig,
  computeNextRetryAt,
  buildVerificationUrl,
  renderBrandedCertificatePdf,
  buildCertificatePdf,
  setPdfRendererForTest,
  loadCertificateRowForPdf,
  generateAndStoreCertificatePdf,
  prepareCertificateDownload,
  retryPendingCertificatePdfs,
};
