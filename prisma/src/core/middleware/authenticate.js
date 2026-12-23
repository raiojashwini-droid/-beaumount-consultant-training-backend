'use strict';

/**
 * Authentication for the Consulting module.
 *
 * INTEGRATION POINT: the existing Beaumont platform's authentication code has not been provided.
 * Until it is, this module verifies its own JWTs (issued by POST /api/consulting/auth/login).
 * When the platform auth is available, replace verifyCredentialToken() with the platform's verifier and
 * map the platform user to ct_users via ct_users.platform_user_id. Nothing else in the module needs to change:
 * every route depends only on req.principal.
 *
 * Every request re-reads the user, so deactivation and token revocation take effect immediately.
 */

const jwt = require('jsonwebtoken');
const env = require('../../config/environment');
const db = require('../../database/db');
const AppError = require('../errors/AppError');

const JWT_ALGORITHM = 'HS256';
const JWT_AUDIENCE = 'beaumont-consulting';
const MFA_JWT_AUDIENCE = 'beaumont-consulting-mfa';

function signAccessToken(user) {
  return jwt.sign({ tv: user.token_version, typ: 'access' }, env.jwt.secret, {
    algorithm: JWT_ALGORITHM,
    audience: JWT_AUDIENCE,
    subject: user.id,
    expiresIn: env.jwt.expiresIn,
  });
}

function signMfaPendingToken(user) {
  return jwt.sign({ tv: user.token_version, typ: 'mfa_pending' }, env.jwt.secret, {
    algorithm: JWT_ALGORITHM,
    audience: MFA_JWT_AUDIENCE,
    subject: user.id,
    expiresIn: '5m',
  });
}

function verifyCredentialToken(token) {
  const claims = jwt.verify(token, env.jwt.secret, { algorithms: [JWT_ALGORITHM], audience: JWT_AUDIENCE });
  if (claims.typ && claims.typ !== 'access') throw new Error('Invalid token type');
  return claims;
}

function verifyMfaPendingToken(token) {
  const claims = jwt.verify(token, env.jwt.secret, { algorithms: [JWT_ALGORITHM], audience: MFA_JWT_AUDIENCE });
  if (claims.typ !== 'mfa_pending') throw new Error('Invalid MFA token type');
  return claims;
}

function isStaffMfaRequired() {
  if (process.env.MFA_REQUIRED_FOR_STAFF !== undefined) {
    return ['1', 'true'].includes(String(process.env.MFA_REQUIRED_FOR_STAFF).toLowerCase());
  }
  return env.mfa.requiredForStaff;
}

/** Build the principal every route and repository relies on. Returns null when the user may not act. */
async function loadPrincipal(userId) {
  const user = await db.findOne('ct_users', { id: userId });
  if (!user || user.status !== 'active') return null;

  const principal = {
    id: user.id,
    email: user.email,
    fullName: user.full_name,
    userType: user.user_type,
    tokenVersion: user.token_version,
    mfaEnabled: Boolean(user.mfa_enabled_at),
    staffRole: null,
    clientRole: null,
    organisationId: null,
  };

  if (user.user_type === 'staff') {
    if (!user.staff_role) return null;
    principal.staffRole = user.staff_role;
  } else if (user.user_type === 'client') {
    const membership = await db.first(db.sql`
      SELECT m.organisation_id, m.role, o.status AS org_status
      FROM ct_memberships m
      JOIN ct_organisations o ON o.id = m.organisation_id
      WHERE m.user_id = ${user.id}
      LIMIT 1`);
    // A client without an organisation, or whose organisation is archived, cannot use the portal.
    if (!membership || membership.org_status === 'archived') return null;
    principal.clientRole = membership.role;
    principal.organisationId = membership.organisation_id;
  } else {
    return null;
  }
  return principal;
}

async function authenticate(req, res, next) {
  const header = req.get('authorization') || '';
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return next(AppError.unauthenticated());

  let claims;
  try {
    claims = verifyCredentialToken(token);
  } catch {
    return next(AppError.unauthenticated('Invalid or expired session'));
  }

  const principal = await loadPrincipal(claims.sub);
  if (!principal || principal.tokenVersion !== claims.tv) {
    return next(AppError.unauthenticated('Invalid or expired session'));
  }
  req.principal = principal;
  return next();
}

module.exports = {
  authenticate,
  signAccessToken,
  signMfaPendingToken,
  verifyMfaPendingToken,
  isStaffMfaRequired,
  loadPrincipal,
};
