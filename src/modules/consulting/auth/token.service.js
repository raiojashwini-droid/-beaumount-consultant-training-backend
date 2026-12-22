'use strict';

const db = require('../../../database/db');
const { newId, nowSql, randomToken, sha256 } = require('../../../core/utils');
const env = require('../../../config/environment');

const INVITE_TTL_DAYS = 7;
const RESET_TTL_MINUTES = 60;

async function createToken(trx, userId, purpose, expires) {
  const raw = randomToken();
  // Any earlier unused token of the same purpose for this user stops working.
  await db.update('ct_user_tokens', { user_id: userId, purpose, used_at: null }, { used_at: nowSql() }, trx);
  await db.insert('ct_user_tokens', {
    id: newId(),
    user_id: userId,
    purpose,
    token_hash: sha256(raw),
    expires_at: nowSql(expires),
    created_at: nowSql(),
  }, trx);
  return { raw, expiresAt: expires.toISOString() };
}

/**
 * Create a single-use invite token. Only the SHA-256 hash is stored; the raw token is returned once.
 * Any earlier unused invite for the same user is invalidated.
 */
async function createInviteToken(trx, userId) {
  return createToken(trx, userId, 'invite', new Date(Date.now() + INVITE_TTL_DAYS * 24 * 60 * 60 * 1000));
}

/**
 * Create a single-use password-reset token (1-hour expiry). Only the SHA-256 hash is stored.
 * Any earlier unused reset token for the same user is invalidated.
 */
async function createPasswordResetToken(trx, userId) {
  return createToken(trx, userId, 'password_reset', new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000));
}

/**
 * What the API returns about an invite.
 * Outside production, devInviteToken is included for end-to-end testing; in production it is never returned.
 */
function inviteResponse(invite, { delivery = 'email_console' } = {}) {
  const body = { expiresAt: invite.expiresAt, delivery };
  if (!env.isProduction) body.devInviteToken = invite.raw;
  return body;
}

module.exports = { createInviteToken, createPasswordResetToken, inviteResponse, INVITE_TTL_DAYS, RESET_TTL_MINUTES };
