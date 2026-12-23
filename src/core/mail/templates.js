'use strict';

/**
 * D1-MP11 responsive, Beaumont-branded HTML and plain-text email templates.
 *
 * Security invariants:
 *  - Every interpolated value is HTML-escaped to prevent injection/XSS in email clients.
 *  - All links are validated to http:// or https:// only (never javascript: or data:).
 *  - Templates never expose internal IDs, storage keys, tokens, or SMTP settings.
 */

const env = require('../../config/environment');

const PALETTE = Object.freeze({
  charcoalDeep: '#171A23',
  charcoal: '#20232D',
  champagne: '#D6B77A',
  champagneInk: '#7A5C22',
  champagneLight: '#F3E9D5',
  coralAction: '#C94E38',
  bgApp: '#F7F6F3',
  bgInset: '#FAF9F6',
  border: '#E7E2D9',
  textPrimary: '#242731',
  textSecondary: '#626673',
  success: '#18794E',
  successBg: '#EAF6EF',
  warning: '#946200',
  warningBg: '#FFF5DC',
  error: '#B42318',
  errorBg: '#FEECEB',
  info: '#315F91',
  infoBg: '#EAF2FA',
});

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safePortalUrl(linkPath = '/training', baseUrl = env.appBaseUrl) {
  const normalizedBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const safeBase = /^https?:\/\//i.test(normalizedBase) ? normalizedBase : 'https://portal.beaumont-consulting.example';
  const normalizedPath = String(linkPath || '/').startsWith('/') ? String(linkPath) : `/${String(linkPath)}`;
  return `${safeBase}/#${normalizedPath}`;
}

function sanitizeHref(url) {
  const raw = String(url || '').trim();
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? raw : '#';
  } catch {
    return '#';
  }
}

function formatDateLabel(value) {
  if (!value) return null;
  const s = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function renderBrandedEmail({
  badge = null,
  badgeTone = 'info',
  heading,
  greeting,
  paragraphs = [],
  details = [],
  bulletItems = [],
  ctaLabel = null,
  ctaUrl = null,
  footerNote = 'This is an automated message from Beaumont Consulting & Training. Please do not reply directly to this email.',
  subject,
}) {
  const toneStyles = {
    success: { fg: PALETTE.success, bg: PALETTE.successBg },
    warning: { fg: PALETTE.warning, bg: PALETTE.warningBg },
    error: { fg: PALETTE.error, bg: PALETTE.errorBg },
    info: { fg: PALETTE.info, bg: PALETTE.infoBg },
  }[badgeTone] || { fg: PALETTE.info, bg: PALETTE.infoBg };

  const safeHref = ctaUrl ? sanitizeHref(ctaUrl) : null;
  const detailRows = details
    .filter((d) => d && d.value !== undefined && d.value !== null && String(d.value).trim() !== '')
    .map((d) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid ${PALETTE.border};color:${PALETTE.textSecondary};font-size:13px;font-weight:600;width:38%;vertical-align:top;">${escapeHtml(d.label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid ${PALETTE.border};color:${PALETTE.textPrimary};font-size:13px;vertical-align:top;">${escapeHtml(d.value)}</td>
      </tr>`)
    .join('');

  const listHtml = bulletItems.length
    ? `<ul style="margin:12px 0 0;padding-left:20px;color:${PALETTE.textPrimary};font-size:14px;line-height:1.6;">
        ${bulletItems.map((item) => `<li style="margin-bottom:6px;">${escapeHtml(item)}</li>`).join('')}
      </ul>`
    : '';

  const badgeHtml = badge
    ? `<div style="display:inline-block;padding:4px 10px;border-radius:999px;background:${toneStyles.bg};color:${toneStyles.fg};font-size:11px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;margin-bottom:12px;">${escapeHtml(badge)}</div>`
    : '';

  const paragraphsHtml = paragraphs
    .filter(Boolean)
    .map((p) => `<p style="margin:0 0 12px;color:${PALETTE.textPrimary};font-size:14px;line-height:1.6;">${escapeHtml(p)}</p>`)
    .join('');

  const detailsHtml = detailRows
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;background:${PALETTE.bgInset};border:1px solid ${PALETTE.border};border-radius:8px;border-collapse:separate;overflow:hidden;">
        ${detailRows}
      </table>`
    : '';

  const ctaHtml = ctaLabel && safeHref && safeHref !== '#'
    ? `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:22px 0 8px;">
        <tr>
          <td style="border-radius:6px;background:${PALETTE.coralAction};">
            <a href="${escapeHtml(safeHref)}" style="display:inline-block;padding:12px 22px;color:#FFFFFF;font-size:14px;font-weight:600;text-decoration:none;border-radius:6px;">${escapeHtml(ctaLabel)}</a>
          </td>
        </tr>
      </table>
      <p style="margin:8px 0 0;color:${PALETTE.textSecondary};font-size:12px;line-height:1.5;">If the button does not work, sign in to the portal at <a href="${escapeHtml(safeHref)}" style="color:${PALETTE.info};word-break:break-all;">${escapeHtml(safeHref)}</a></p>`
    : '';

  const supportEmail = String(env.mail?.supportEmail || 'support@beaumont-consulting.example');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${PALETTE.bgApp};font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${PALETTE.bgApp};padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#FFFFFF;border:1px solid ${PALETTE.border};border-radius:10px;overflow:hidden;">
          <tr>
            <td style="background:${PALETTE.charcoal};padding:20px 28px;border-bottom:3px solid ${PALETTE.champagne};">
              <div style="color:#FFFFFF;font-size:16px;font-weight:700;letter-spacing:1.8px;">BEAUMONT</div>
              <div style="color:${PALETTE.champagne};font-size:11px;font-weight:600;letter-spacing:1.4px;margin-top:2px;">CONSULTING &amp; TRAINING</div>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 24px;">
              ${badgeHtml}
              <h1 style="margin:0 0 16px;color:${PALETTE.charcoalDeep};font-size:21px;line-height:1.3;font-weight:700;">${escapeHtml(heading)}</h1>
              <p style="margin:0 0 12px;color:${PALETTE.textPrimary};font-size:14px;line-height:1.6;">${escapeHtml(greeting)}</p>
              ${paragraphsHtml}
              ${detailsHtml}
              ${listHtml}
              ${ctaHtml}
            </td>
          </tr>
          <tr>
            <td style="background:${PALETTE.bgInset};padding:16px 28px;border-top:1px solid ${PALETTE.border};">
              <p style="margin:0 0 4px;color:${PALETTE.textSecondary};font-size:12px;line-height:1.5;">${escapeHtml(footerNote)}</p>
              <p style="margin:0;color:${PALETTE.textSecondary};font-size:12px;">Need help? Contact ${escapeHtml(supportEmail)}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = [
    'BEAUMONT CONSULTING & TRAINING',
    '==============================',
    '',
    heading,
    '',
    greeting,
    '',
    ...paragraphs.filter(Boolean).map((p) => `${p}\n`),
    ...details
      .filter((d) => d && d.value !== undefined && d.value !== null && String(d.value).trim() !== '')
      .map((d) => `- ${d.label}: ${d.value}`),
    ...(bulletItems.length ? ['', ...bulletItems.map((i) => `* ${i}`)] : []),
    ...(safeHref && safeHref !== '#' ? ['', `${ctaLabel || 'Open portal'}: ${safeHref}`] : []),
    '',
    footerNote,
    `Support: ${supportEmail}`,
  ];

  return {
    subject,
    html,
    text: textLines.join('\n'),
  };
}

// ---- Specific D1-MP11 Notification Templates ----------------------------------------------------

function certificateIssuedTemplate(data = {}) {
  const renewed = Boolean(data.renewed);
  const courseTitle = data.courseTitle || 'Training Course';
  const subject = renewed
    ? `Training certificate renewed: ${courseTitle}`
    : `Your training certificate is ready: ${courseTitle}`;
  const portalUrl = safePortalUrl(data.linkPath || '/training');
  return renderBrandedEmail({
    subject,
    badge: renewed ? 'Certificate Renewed' : 'Certificate Issued',
    badgeTone: 'success',
    heading: renewed ? 'Your Certificate Has Been Renewed' : 'Congratulations on Completing Your Training',
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [
      renewed
        ? 'Your training renewal is complete. A new Beaumont Consulting & Training certificate has been issued and supersedes your previous record.'
        : 'You have successfully completed the required training and assessment. Your official Beaumont Consulting & Training certificate is now available for secure download.',
    ],
    details: [
      { label: 'Course', value: courseTitle },
      { label: 'Certificate Number', value: data.certificateNumber || '-' },
      { label: 'Issue Date', value: formatDateLabel(data.issuedAt) || '-' },
      { label: 'Valid Until', value: data.expiresOn ? formatDateLabel(data.expiresOn) : 'Does not expire' },
      { label: 'Verification Reference', value: data.verificationReference || null },
    ],
    ctaLabel: 'Sign In to Download Certificate',
    ctaUrl: portalUrl,
    footerNote: 'For security, certificates are never attached publicly. Sign in to the Beaumont Portal to download your authenticated PDF copy.',
  });
}

function certificateRevokedTemplate(data = {}) {
  const courseTitle = data.courseTitle || 'Training Course';
  return renderBrandedEmail({
    subject: `Training certificate revoked: ${courseTitle}`,
    badge: 'Certificate Revoked',
    badgeTone: 'error',
    heading: 'Training Certificate Status Update',
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [
      'A training certificate on your Beaumont Consulting & Training record has been revoked and is no longer valid for compliance or download.',
      'Please sign in to the portal or contact your training coordinator for next steps.',
    ],
    details: [
      { label: 'Course', value: courseTitle },
      { label: 'Certificate Number', value: data.certificateNumber || '-' },
      { label: 'Status', value: 'Revoked' },
    ],
    ctaLabel: 'View Training Records',
    ctaUrl: safePortalUrl(data.linkPath || '/training'),
  });
}

function certificateExpiryTemplate(data = {}) {
  const courseTitle = data.courseTitle || 'Training Course';
  const isToday = Number(data.offsetDays) === 0;
  const days = Number(data.offsetDays);
  const subject = isToday
    ? `Certificate expires today: ${courseTitle}`
    : `Certificate expiring in ${days} day${days === 1 ? '' : 's'}: ${courseTitle}`;
  const isManager = data.recipientRole === 'manager';

  return renderBrandedEmail({
    subject,
    badge: isToday ? 'Expires Today' : 'Expiry Reminder',
    badgeTone: isToday ? 'error' : 'warning',
    heading: isToday ? 'Training Certificate Expires Today' : 'Upcoming Certificate Expiry Reminder',
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [
      isManager
        ? `A training certificate within ${data.organisationName || 'your organisation'} requires renewal attention.`
        : isToday
          ? 'Your training certificate reaches its expiry date today. Please complete the renewal assessment or attend a scheduled session to maintain compliance.'
          : `Your training certificate is scheduled to expire in ${days} day${days === 1 ? '' : 's'}. Please plan your renewal before the expiry date to avoid a compliance gap.`,
    ],
    details: [
      { label: 'Organisation', value: isManager ? (data.organisationName || null) : null },
      { label: 'Course', value: courseTitle },
      { label: 'Certificate Number', value: data.certificateNumber || '-' },
      { label: 'Expiry Date', value: formatDateLabel(data.expiresOn) || '-' },
      { label: 'Days Remaining', value: Number.isFinite(days) && days >= 0 ? String(days) : null },
    ],
    ctaLabel: isManager ? 'Review Compliance Dashboard' : 'Renew Training Now',
    ctaUrl: safePortalUrl(data.linkPath || '/training'),
  });
}

function trainingRenewalTemplate(data = {}) {
  const courseTitle = data.courseTitle || 'Training Course';
  const daysOverdue = Math.max(0, Math.abs(Number(data.offsetDays || 0)));
  const isManager = data.recipientRole === 'manager';
  return renderBrandedEmail({
    subject: `Action required — Training renewal overdue: ${courseTitle}`,
    badge: 'Renewal Overdue',
    badgeTone: 'error',
    heading: 'Mandatory Training Renewal Required',
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [
      isManager
        ? `A certificate renewal within ${data.organisationName || 'your organisation'} is overdue and requires follow-up.`
        : 'Your training certificate has expired and your renewal is now overdue. Please complete the steps below to restore full compliance.',
    ],
    details: [
      { label: 'Organisation', value: isManager ? (data.organisationName || null) : null },
      { label: 'Course', value: courseTitle },
      { label: 'Certificate Number', value: data.certificateNumber || '-' },
      { label: 'Expired On', value: formatDateLabel(data.expiresOn) || '-' },
      { label: 'Days Overdue', value: daysOverdue > 0 ? String(daysOverdue) : null },
    ],
    bulletItems: isManager
      ? ['Open the Training Compliance dashboard to review outstanding renewals and assign refresher training if needed.']
      : [
          'Sign in to the Beaumont Consulting & Training portal.',
          `Open "${courseTitle}" from your Training dashboard.`,
          'Complete all required modules and pass the course assessment (or attend a scheduled training session).',
          'Your renewed certificate PDF will be generated automatically once complete.',
        ],
    ctaLabel: isManager ? 'Open Compliance Dashboard' : 'Complete Renewal',
    ctaUrl: safePortalUrl(data.linkPath || '/training'),
  });
}

function mandatoryTrainingReminderTemplate(data = {}) {
  const courseTitle = data.courseTitle || 'Training Course';
  const eventKind = data.eventKind || 'due_soon'; // assigned | updated | cancelled | due_soon | due | overdue
  const days = Number(data.offsetDays);
  const typeLabel = data.assignmentType === 'mandatory' ? 'Mandatory Training' : 'Assigned Training';

  let subject;
  let badge;
  let badgeTone;
  let heading;
  let bodyLine;

  switch (eventKind) {
    case 'assigned':
      subject = `New ${typeLabel.toLowerCase()} assigned: ${courseTitle}`;
      badge = typeLabel;
      badgeTone = data.assignmentType === 'mandatory' ? 'warning' : 'info';
      heading = 'You Have Been Assigned New Training';
      bodyLine = `You have been assigned "${courseTitle}". Please sign in to the portal to review the course content and complete it by the due date.`;
      break;
    case 'updated':
      subject = `Training deadline updated: ${courseTitle}`;
      badge = 'Deadline Updated';
      badgeTone = 'info';
      heading = 'Training Assignment Deadline Changed';
      bodyLine = `The due date for "${courseTitle}" has been updated. Please review the latest schedule in your portal.`;
      break;
    case 'cancelled':
      subject = `Training assignment cancelled: ${courseTitle}`;
      badge = 'Cancelled';
      badgeTone = 'info';
      heading = 'Training Assignment Cancelled';
      bodyLine = `Your training assignment for "${courseTitle}" has been cancelled. No further action is required.`;
      break;
    case 'due':
      subject = `${typeLabel} due today: ${courseTitle}`;
      badge = 'Due Today';
      badgeTone = 'warning';
      heading = 'Assigned Training Is Due Today';
      bodyLine = `Your assigned training "${courseTitle}" is due today. Please complete all remaining lessons and assessments to stay compliant.`;
      break;
    case 'overdue': {
      const overdueDays = Number.isFinite(days) ? Math.abs(days) : null;
      subject = `OVERDUE — ${typeLabel}: ${courseTitle}`;
      badge = 'Overdue';
      badgeTone = 'error';
      heading = 'Your Training Assignment Is Overdue';
      bodyLine = overdueDays
        ? `Your assigned training "${courseTitle}" is ${overdueDays} day${overdueDays === 1 ? '' : 's'} overdue. Please complete it as soon as possible.`
        : `Your assigned training "${courseTitle}" is now overdue. Please complete it as soon as possible.`;
      break;
    }
    default:
      subject = `Reminder: ${courseTitle} due${Number.isFinite(days) && days > 0 ? ` in ${days} day${days === 1 ? '' : 's'}` : ' soon'}`;
      badge = 'Upcoming Deadline';
      badgeTone = 'warning';
      heading = 'Upcoming Mandatory Training Reminder';
      bodyLine = Number.isFinite(days) && days > 0
        ? `Your assigned training "${courseTitle}" is due in ${days} day${days === 1 ? '' : 's'}. Please sign in to continue your progress.`
        : `Your assigned training "${courseTitle}" has an upcoming deadline. Please sign in to continue your progress.`;
      break;
  }

  return renderBrandedEmail({
    subject,
    badge,
    badgeTone,
    heading,
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [bodyLine],
    details: [
      { label: 'Course', value: courseTitle },
      { label: 'Assignment Type', value: typeLabel },
      { label: 'Priority', value: data.priority ? String(data.priority).toUpperCase() : null },
      { label: 'Due Date', value: data.dueDate ? formatDateLabel(data.dueDate) : 'No deadline set' },
    ],
    ctaLabel: eventKind === 'cancelled' ? 'Open Training Portal' : 'Open Course & Continue',
    ctaUrl: safePortalUrl(data.linkPath || '/training'),
  });
}

function managerComplianceNotificationTemplate(data = {}) {
  const orgName = data.organisationName || 'your organisation';
  const kind = data.kind || 'escalation'; // escalation | digest
  if (kind === 'digest') {
    const overdueCount = Number(data.overdueAssignments || 0);
    const expiringCount = Number(data.expiringCertificates || 0);
    const expiredCount = Number(data.expiredCertificates || 0);
    const windowDays = Number(data.windowDays || 30);
    return renderBrandedEmail({
      subject: `Compliance deadline summary — ${orgName}`,
      badge: 'Compliance Summary',
      badgeTone: overdueCount > 0 || expiredCount > 0 ? 'warning' : 'info',
      heading: 'Upcoming Training & Certificate Deadlines',
      greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
      paragraphs: [
        `Here is the latest automated compliance deadline summary for ${orgName}. Only data belonging to your authorised organisation is included.`,
      ],
      details: [
        { label: 'Organisation', value: orgName },
        { label: 'Overdue Mandatory Assignments', value: String(overdueCount) },
        { label: `Certificates Expiring (Next ${windowDays} Days)`, value: String(expiringCount) },
        { label: 'Expired Certificates Requiring Renewal', value: String(expiredCount) },
        { label: 'Report Date (UTC)', value: formatDateLabel(data.asOf) || '-' },
      ],
      bulletItems: Array.isArray(data.highlights) ? data.highlights : [],
      ctaLabel: 'Open Compliance Dashboard',
      ctaUrl: safePortalUrl(data.linkPath || '/training'),
      footerNote: 'You are receiving this notification as an authorised training manager for this organisation.',
    });
  }

  const courseTitle = data.courseTitle || 'Mandatory Training';
  const daysOverdue = Number.isFinite(Number(data.offsetDays)) ? Math.abs(Number(data.offsetDays)) : null;
  return renderBrandedEmail({
    subject: `Overdue mandatory training alert — ${orgName}`,
    badge: 'Manager Escalation',
    badgeTone: 'error',
    heading: 'Mandatory Training Overdue',
    greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
    paragraphs: [
      `A mandatory training assignment within ${orgName} is overdue and requires manager visibility.`,
      'Sign in to the Beaumont Portal to view full learner and compliance details.',
    ],
    details: [
      { label: 'Organisation', value: orgName },
      { label: 'Course', value: courseTitle },
      { label: 'Due Date', value: data.dueDate ? formatDateLabel(data.dueDate) : '-' },
      { label: 'Days Overdue', value: daysOverdue ? String(daysOverdue) : null },
    ],
    ctaLabel: 'Review Overdue Training',
    ctaUrl: safePortalUrl(data.linkPath || '/training'),
    footerNote: 'You are receiving this escalation because you manage training compliance for this organisation.',
  });
}

function buildTemplateByKind(kind, data = {}) {
  switch (kind) {
    case 'certificate_issued':
      return certificateIssuedTemplate({ ...data, renewed: false });
    case 'certificate_renewed':
      return certificateIssuedTemplate({ ...data, renewed: true });
    case 'certificate_revoked':
      return certificateRevokedTemplate(data);
    case 'certificate_expiry':
      return certificateExpiryTemplate(data);
    case 'training_renewal':
      return trainingRenewalTemplate(data);
    case 'mandatory_training':
      return mandatoryTrainingReminderTemplate(data);
    case 'manager_compliance':
      return managerComplianceNotificationTemplate(data);
    default:
      return renderBrandedEmail({
        subject: data.subject || 'Beaumont Consulting & Training notification',
        heading: data.heading || 'Portal Notification',
        greeting: data.recipientName ? `Hello ${data.recipientName},` : 'Hello,',
        paragraphs: [data.title || 'You have a new notification in Beaumont Consulting & Training.'],
        ctaLabel: 'Sign In to Portal',
        ctaUrl: safePortalUrl(data.linkPath || '/training'),
      });
  }
}

module.exports = {
  PALETTE,
  escapeHtml,
  safePortalUrl,
  formatDateLabel,
  renderBrandedEmail,
  certificateIssuedTemplate,
  certificateRevokedTemplate,
  certificateExpiryTemplate,
  trainingRenewalTemplate,
  mandatoryTrainingReminderTemplate,
  managerComplianceNotificationTemplate,
  buildTemplateByKind,
};
