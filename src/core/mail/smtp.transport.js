'use strict';

const nodemailer = require('nodemailer');
const env = require('../../config/environment');

let cachedTransporter = null;
let cachedKey = null;

function readSmtpConfig() {
  const host = String(process.env.MAIL_HOST ?? env.mail.host ?? '').trim();
  const port = Number(process.env.MAIL_PORT ?? env.mail.port ?? 587);
  const secureEnv = process.env.MAIL_SECURE;
  const secure = secureEnv !== undefined && secureEnv !== ''
    ? ['1', 'true'].includes(String(secureEnv).trim().toLowerCase())
    : port === 465;
  const user = process.env.MAIL_USER !== undefined ? process.env.MAIL_USER : env.mail.user;
  const pass = process.env.MAIL_PASS !== undefined ? process.env.MAIL_PASS : env.mail.pass;
  const from = String(process.env.MAIL_FROM ?? env.mail.from ?? '').trim();
  const replyTo = String(process.env.MAIL_REPLY_TO ?? env.mail.replyTo ?? '').trim();
  const tlsRejectRaw = process.env.MAIL_TLS_REJECT_UNAUTHORIZED;
  const rejectUnauthorized = tlsRejectRaw !== undefined && tlsRejectRaw !== ''
    ? !['0', 'false'].includes(String(tlsRejectRaw).trim().toLowerCase())
    : env.mail.tlsRejectUnauthorized !== false;
  const timeoutMs = Math.max(1000, Number(process.env.MAIL_TIMEOUT_MS ?? env.mail.timeoutMs ?? 15000) || 15000);
  return { host, port, secure, user, pass, from, replyTo, rejectUnauthorized, timeoutMs };
}

function getTransporter() {
  const cfg = readSmtpConfig();
  if (!cfg.host) {
    const err = new Error('MAIL_HOST is required when using the SMTP transport');
    err.code = 'SMTP_NOT_CONFIGURED';
    throw err;
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) {
    const err = new Error('MAIL_PORT must be a valid TCP port (1-65535)');
    err.code = 'SMTP_INVALID_CONFIG';
    throw err;
  }
  const key = `${cfg.host}:${cfg.port}:${cfg.secure}:${cfg.user}:${cfg.rejectUnauthorized}:${cfg.timeoutMs}`;
  if (!cachedTransporter || cachedKey !== key) {
    cachedTransporter = nodemailer.createTransport({
      host: cfg.host,
      port: cfg.port,
      secure: cfg.secure,
      auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
      tls: { rejectUnauthorized: cfg.rejectUnauthorized },
      connectionTimeout: cfg.timeoutMs,
      greetingTimeout: cfg.timeoutMs,
      socketTimeout: cfg.timeoutMs,
    });
    cachedKey = key;
  }
  return { transporter: cachedTransporter, cfg };
}

function resetTransporter() {
  if (cachedTransporter && typeof cachedTransporter.close === 'function') {
    try { cachedTransporter.close(); } catch { /* ignore close error */ }
  }
  cachedTransporter = null;
  cachedKey = null;
}

function isConfigured() {
  const cfg = readSmtpConfig();
  return Boolean(cfg.host && cfg.from && Number.isInteger(cfg.port) && cfg.port >= 1 && cfg.port <= 65535);
}

async function verifyConnection() {
  const { transporter } = getTransporter();
  await transporter.verify();
  return { ok: true };
}

async function send(message) {
  const { transporter, cfg } = getTransporter();
  const payload = {
    from: cfg.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
  };
  if (message.html) payload.html = message.html;
  const replyTo = message.replyTo || cfg.replyTo;
  if (replyTo) payload.replyTo = replyTo;
  if (message.headers && typeof message.headers === 'object') payload.headers = message.headers;

  try {
    const info = await transporter.sendMail(payload);
    return {
      transport: 'smtp',
      accepted: info.accepted || [],
      rejected: info.rejected || [],
      messageId: info.messageId || null,
    };
  } catch (err) {
    // Re-throw a sanitized error so credentials or SMTP secrets never propagate to logs/DB.
    const safeErr = new Error(String(err?.message || 'SMTP send failed').replace(cfg.pass || '\0', '[redacted]'));
    safeErr.code = err?.code || 'SMTP_SEND_ERROR';
    throw safeErr;
  }
}

module.exports = {
  name: 'smtp',
  send,
  isConfigured,
  verifyConnection,
  resetTransporter,
  readSmtpConfig,
};
