'use strict';

const nodemailer = require('nodemailer');
const env = require('../../config/environment');

let cachedTransporter = null;

function getTransporter() {
  if (!env.mail.host) {
    throw new Error('MAIL_HOST is required when using the SMTP transport');
  }
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      host: env.mail.host,
      port: env.mail.port,
      secure: env.mail.port === 465,
      auth: env.mail.user ? { user: env.mail.user, pass: env.mail.pass } : undefined,
    });
  }
  return cachedTransporter;
}

async function send(message) {
  const transporter = getTransporter();
  const info = await transporter.sendMail({
    from: env.mail.from,
    to: message.to,
    subject: message.subject,
    text: message.text,
  });
  return { transport: 'smtp', accepted: info.accepted || [], messageId: info.messageId };
}

module.exports = { name: 'smtp', send };
