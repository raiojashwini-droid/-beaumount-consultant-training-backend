'use strict';

const env = require('../../config/environment');

const MAX_OUTBOX = 100;
const outbox = [];

function maskEmail(address) {
  const raw = String(address || '').trim();
  const at = raw.indexOf('@');
  if (at <= 0 || at === raw.length - 1) return '***';
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  return `${local[0]}***@${domain}`;
}

/** Console transport for development and test environments. Never allowed in production. */
async function send(message) {
  if (env.isProduction) {
    throw new Error('Console mail transport is disabled in production. Configure SMTP (MAIL_HOST).');
  }
  const showBody = String(process.env.MAIL_CONSOLE_SHOW_BODY || '').trim() === '1' || env.mail.consoleShowBody;
  const entry = { ...message, sentAt: new Date().toISOString() };
  if (env.isTest) {
    outbox.push(entry);
    if (outbox.length > MAX_OUTBOX) outbox.shift();
    return { transport: 'console', accepted: [message.to] };
  }
  const masked = maskEmail(message.to);
  if (showBody) {
    console.log(`[mail:console] to=${masked} subject=${JSON.stringify(message.subject)}\n${message.text}`);
  } else {
    console.log(`[mail:console] to=${masked} subject=${JSON.stringify(message.subject)} (body hidden)`);
  }
  return { transport: 'console', accepted: [message.to] };
}

const getOutbox = () => [...outbox];
const clearOutbox = () => { outbox.length = 0; };

module.exports = { name: 'console', send, maskEmail, getOutbox, clearOutbox };
