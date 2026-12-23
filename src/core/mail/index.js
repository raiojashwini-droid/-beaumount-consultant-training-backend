'use strict';

/**
 * Mail interface (Developer 1).
 * Uses SMTP when MAIL_HOST is set outside test mode; otherwise uses the console transport.
 * Generic portal notifications preserve confidentiality (generic title + app link only).
 * D1-MP11 training/certificate emails may supply branded responsive HTML + plain-text content
 * built by core/mail/templates.js.
 */

const env = require('../../config/environment');
const consoleTransport = require('./console.transport');
const smtpTransport = require('./smtp.transport');

function selectTransport() {
  const liveHost = String(process.env.MAIL_HOST ?? env.mail.host ?? '').trim();
  if (env.isProduction) {
    if (!liveHost) {
      const err = new Error('SMTP mail transport is required in production (MAIL_HOST is missing); refusing to fall back to console.');
      err.code = 'SMTP_NOT_CONFIGURED';
      throw err;
    }
    return smtpTransport;
  }
  if (!env.isTest && liveHost) return smtpTransport;
  return consoleTransport;
}

async function sendMail({ to, subject, text, html, replyTo, headers }) {
  return selectTransport().send({ to, subject, text, html, replyTo, headers });
}

async function sendInviteEmail({ to, token }) {
  const link = `${env.appBaseUrl}/#/accept-invite?token=${encodeURIComponent(token)}`;
  return sendMail({
    to,
    subject: 'Your Beaumont Consulting & Training invitation',
    text: [
      'Hello,',
      '',
      'You have been invited to set up your account on Beaumont Consulting & Training.',
      `Accept your invitation here: ${link}`,
      '',
      'This link is single-use and expires in 7 days.',
      'If you were not expecting this email, you can ignore it.',
    ].join('\n'),
  });
}

async function sendPasswordResetEmail({ to, token }) {
  const link = `${env.appBaseUrl}/#/reset-password?token=${encodeURIComponent(token)}`;
  return sendMail({
    to,
    subject: 'Reset your Beaumont Consulting & Training password',
    text: [
      'Hello,',
      '',
      'A password reset was requested for your Beaumont Consulting & Training account.',
      `Reset your password here: ${link}`,
      '',
      'This link is single-use and expires in 1 hour.',
      'If you did not request a password reset, you can ignore this email.',
    ].join('\n'),
  });
}

async function sendNotificationEmail({ to, title, linkPath, subject, text, html, replyTo, headers }) {
  const normalizedPath = String(linkPath || '/').startsWith('/') ? linkPath : `/${linkPath}`;
  const link = `${env.appBaseUrl}/#${normalizedPath}`;
  return sendMail({
    to,
    subject: subject || 'Beaumont Consulting & Training notification',
    text: text || [
      'Hello,',
      '',
      title,
      `Sign in to view details: ${link}`,
      '',
      'For confidentiality, no document or message content is included in this email.',
    ].join('\n'),
    html,
    replyTo,
    headers,
  });
}

function getMailConfigurationStatus() {
  const smtpReady = smtpTransport.isConfigured();
  let transport = 'console';
  let error = null;
  try {
    transport = selectTransport().name;
  } catch (err) {
    transport = 'unconfigured';
    error = err.code || 'SMTP_NOT_CONFIGURED';
  }
  return {
    transport,
    smtpConfigured: smtpReady,
    hasFromAddress: Boolean(String(process.env.MAIL_FROM ?? env.mail.from ?? '').trim()),
    error,
  };
}

module.exports = {
  sendMail,
  sendInviteEmail,
  sendPasswordResetEmail,
  sendNotificationEmail,
  activeTransportName: () => selectTransport().name,
  getMailConfigurationStatus,
  maskEmail: consoleTransport.maskEmail,
  getOutbox: consoleTransport.getOutbox,
  clearOutbox: consoleTransport.clearOutbox,
  resetSmtpTransporter: smtpTransport.resetTransporter,
};
