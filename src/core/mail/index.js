'use strict';

/**
 * Mail interface (Developer 1).
 * Uses SMTP when MAIL_HOST is set outside test mode; otherwise uses the console transport.
 * Emails contain only generic text and a link — never organisation data, roles or document names.
 */

const env = require('../../config/environment');
const consoleTransport = require('./console.transport');
const smtpTransport = require('./smtp.transport');

function selectTransport() {
  if (env.isProduction) {
    if (!env.mail.host) {
      throw new Error('SMTP mail transport is required in production (MAIL_HOST is missing); refusing to fall back to console.');
    }
    return smtpTransport;
  }
  if (!env.isTest && env.mail.host) return smtpTransport;
  return consoleTransport;
}

async function sendMail({ to, subject, text }) {
  return selectTransport().send({ to, subject, text });
}

async function sendInviteEmail({ to, token }) {
  const link = `${env.appBaseUrl}/#/accept-invite?token=${encodeURIComponent(token)}`;
  return sendMail({
    to,
    subject: 'Your Beaumont Consulting Portal invitation',
    text: [
      'Hello,',
      '',
      'You have been invited to set up your account on the Beaumont Consulting Portal.',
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
    subject: 'Reset your Beaumont Consulting Portal password',
    text: [
      'Hello,',
      '',
      'A password reset was requested for your Beaumont Consulting Portal account.',
      `Reset your password here: ${link}`,
      '',
      'This link is single-use and expires in 1 hour.',
      'If you did not request a password reset, you can ignore this email.',
    ].join('\n'),
  });
}

async function sendNotificationEmail({ to, title, linkPath }) {
  const normalizedPath = String(linkPath || '/').startsWith('/') ? linkPath : `/${linkPath}`;
  const link = `${env.appBaseUrl}/#${normalizedPath}`;
  return sendMail({
    to,
    subject: 'Beaumont Consulting Portal notification',
    text: [
      'Hello,',
      '',
      title,
      `Sign in to view details: ${link}`,
      '',
      'For confidentiality, no document or message content is included in this email.',
    ].join('\n'),
  });
}

module.exports = {
  sendMail,
  sendInviteEmail,
  sendPasswordResetEmail,
  sendNotificationEmail,
  activeTransportName: () => selectTransport().name,
  getOutbox: consoleTransport.getOutbox,
  clearOutbox: consoleTransport.clearOutbox,
};
