'use strict';

// D1-MP11 unit tests: pure ISO/IEC 18004 QR code generator, branded PDF rendering,
// timezone-aware cron parser, and branded responsive email templates (XSS & URL safety).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const qr = require('../../src/modules/consulting/certificates/certificate.qr');
const { renderBrandedCertificatePdf } = require('../../src/modules/consulting/certificates/certificate.pdf');
const cron = require('../../src/modules/consulting/jobs/cron.parser');
const templates = require('../../src/core/mail/templates');

test('qr: generates valid ISO/IEC 18004 ECC-M matrices with finder, timing and format bits', () => {
  // Known ISO 18004 Table C.1 BCH format vectors for ECC Level M.
  assert.equal(qr.bchFormatBits(0), 0x5412);
  assert.equal(qr.bchFormatBits(1), 0x5125);
  assert.equal(qr.bchFormatBits(2), 0x5e7c);
  assert.equal(qr.bchFormatBits(7), 0x4aa0);

  const payload = 'https://portal.beaumont-consulting.example/#/verify-certificate/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_12345';
  const result = qr.encodeQrMatrix(payload);
  assert.ok(result.version >= 1 && result.version <= 10);
  assert.equal(result.size, 17 + result.version * 4);
  assert.equal(result.modules.length, result.size);

  // Verify all 3 finder patterns (7x7 outer ring dark, 5x5 middle light, 3x3 center dark).
  const checkFinder = (top, left) => {
    for (let r = 0; r < 7; r += 1) {
      for (let c = 0; c < 7; c += 1) {
        const expected = r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4) ? 1 : 0;
        assert.equal(result.modules[top + r][left + c], expected, `Finder mismatch at (${top + r},${left + c})`);
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(0, result.size - 7);
  checkFinder(result.size - 7, 0);

  // Dark module at (4*V + 9, 8) = (size - 8, 8).
  assert.equal(result.modules[result.size - 8][8], 1);

  // Timing patterns alternate dark/light.
  for (let i = 8; i < result.size - 8; i += 1) {
    assert.equal(result.modules[6][i], i % 2 === 0 ? 1 : 0);
    assert.equal(result.modules[i][6], i % 2 === 0 ? 1 : 0);
  }

  // Reed-Solomon check: empty payload rejected, oversize payload rejected.
  assert.throws(() => qr.encodeQrMatrix(''), /empty/i);
  assert.throws(() => qr.encodeQrMatrix('x'.repeat(300)), /too long/i);
  assert.equal(qr.rsComputeEcc([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10).length, 10);
});

test('pdf: renders a real branded landscape A4 PDF with Beaumont metadata and embedded assets', async () => {
  const buf = await renderBrandedCertificatePdf({
    certificateNumber: 'BC-2026-00042',
    holderName: 'Jane Nightingale',
    organisationName: 'Beaumont Care Group',
    courseTitle: 'Safeguarding Adults Level 2',
    source: 'elearning',
    status: 'active',
    issuedAt: '2026-12-23T10:00:00.000Z',
    completedAt: '2026-12-23T09:45:00.000Z',
    expiresOn: '2028-12-23',
    verificationCode: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_12345',
    issuerName: 'Dr. Alice Trainer',
    trainerName: 'Dr. Alice Trainer',
  });
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(buf.length > 5000, `Expected branded PDF with logo and QR to exceed 5 KB, got ${buf.length}`);
  const textSample = buf.toString('latin1');
  assert.ok(textSample.includes('BC-2026-00042') || buf.includes(Buffer.from('Beaumont')));
  assert.ok(textSample.includes('/XObject') || textSample.includes('/Image'), 'Official Beaumont emblem should be embedded');
});

test('cron parser: parses 5-field expressions, rejects invalid syntax, and handles IANA timezones', () => {
  const every15 = cron.parseCronExpression('*/15 * * * *');
  assert.deepEqual([...every15.minute.values], [0, 15, 30, 45]);

  const dailyLondon = cron.parseCronExpression('30 7 * * 1-5');
  // 2026-07-06 is Monday during BST (UTC+1): 06:30 UTC == 07:30 Europe/London.
  const bstParts = cron.getZonedParts(new Date('2026-07-06T06:30:00.000Z'), 'Europe/London');
  assert.equal(bstParts.hour, 7);
  assert.equal(bstParts.minute, 30);
  assert.equal(bstParts.dayOfWeek, 1);
  assert.equal(bstParts.dateString, '2026-07-06');
  assert.equal(cron.matchesCron(dailyLondon, bstParts), true);

  // 2026-01-05 is Monday during GMT (UTC+0): 06:30 UTC == 06:30 Europe/London (does not match 07:30).
  const gmtParts = cron.getZonedParts(new Date('2026-01-05T06:30:00.000Z'), 'Europe/London');
  assert.equal(gmtParts.hour, 6);
  assert.equal(cron.matchesCron(dailyLondon, gmtParts), false);

  // Day-of-week 7 means Sunday (0).
  const sunday = cron.parseCronExpression('0 9 * * 7');
  assert.equal(sunday.dayOfWeek.values.has(0), true);
  assert.equal(cron.matchesCron(sunday, cron.getZonedParts(new Date('2026-07-05T09:00:00.000Z'), 'UTC')), true);

  // Invalid expressions fail loudly.
  assert.throws(() => cron.parseCronExpression('* * *'), /5 fields/);
  assert.throws(() => cron.parseCronExpression('61 * * * *'), /out of range/);
  assert.throws(() => cron.parseCronExpression('*/0 * * * *'), /step/);
  assert.equal(cron.isValidTimeZone('Europe/London'), true);
  assert.equal(cron.isValidTimeZone('Mars/Olympus_Mons'), false);
});

test('email templates: render branded HTML + text for all 5 categories and escape unsafe input', () => {
  const xssName = '<script>alert("xss")</script> Learner';
  const issued = templates.certificateIssuedTemplate({
    recipientName: xssName,
    courseTitle: 'Fire Safety <b>Pro</b>',
    certificateNumber: 'BC-2026-00001',
    issuedAt: '2026-12-23T10:00:00.000Z',
    expiresOn: '2027-12-23',
    verificationReference: 'VERIFY123456',
    linkPath: '/training',
  });
  assert.match(issued.subject, /Fire Safety/);
  assert.ok(issued.html.includes('BEAUMONT'));
  assert.ok(issued.html.includes('BC-2026-00001'));
  assert.ok(!issued.html.includes('<script>'), 'Must HTML-escape script tags');
  assert.ok(issued.html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  assert.ok(!issued.html.includes('<b>Pro</b>'));
  assert.ok(issued.text.includes('BC-2026-00001'));

  const expiry = templates.certificateExpiryTemplate({
    recipientName: 'Sam',
    courseTitle: 'Manual Handling',
    certificateNumber: 'BC-2026-00002',
    expiresOn: '2027-01-22',
    offsetDays: 30,
  });
  assert.match(expiry.subject, /30 days/);
  assert.ok(expiry.html.includes('22 January 2027'));

  const renewal = templates.trainingRenewalTemplate({
    recipientName: 'Sam',
    courseTitle: 'Manual Handling',
    certificateNumber: 'BC-2026-00002',
    expiresOn: '2026-12-09',
    offsetDays: -14,
  });
  assert.match(renewal.subject, /renewal overdue/i);
  assert.ok(renewal.text.includes('Complete all required modules'));

  const training = templates.mandatoryTrainingReminderTemplate({
    eventKind: 'overdue',
    recipientName: 'Sam',
    courseTitle: 'Data Protection',
    assignmentType: 'mandatory',
    priority: 'urgent',
    dueDate: '2026-12-20',
    offsetDays: -3,
  });
  assert.match(training.subject, /OVERDUE/i);
  assert.ok(training.html.includes('URGENT'));

  const digest = templates.managerComplianceNotificationTemplate({
    kind: 'digest',
    organisationName: 'Org Alpha',
    recipientName: 'Manager One',
    overdueAssignments: 2,
    expiringCertificates: 3,
    expiredCertificates: 1,
    windowDays: 30,
    asOf: '2026-12-23',
    highlights: ['2 mandatory training assignments past due date.'],
  });
  assert.match(digest.subject, /Org Alpha/);
  assert.ok(digest.html.includes('Overdue Mandatory Assignments'));

  // Unsafe javascript: URLs must never appear as clickable hrefs.
  const badUrl = templates.renderBrandedEmail({
    subject: 'Test',
    heading: 'Test',
    greeting: 'Hello,',
    ctaLabel: 'Click',
    ctaUrl: 'javascript:alert(1)',
  });
  assert.ok(!badUrl.html.includes('javascript:alert(1)'));
});
