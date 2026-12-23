'use strict';

const db = require('../../database/db');
const { newId, nowSql } = require('../utils');

const FORBIDDEN_METADATA_KEYS = /password|token|secret|hash/i;

function sanitise(metadata) {
  if (!metadata) return null;
  const clean = Object.fromEntries(Object.entries(metadata).filter(([k]) => !FORBIDDEN_METADATA_KEYS.test(k)));
  return JSON.stringify(clean);
}

/**
 * Append an audit record. Pass `trx` (a Prisma transaction client) to write inside the same
 * transaction as the change, so the change and its audit record succeed or fail together.
 */
async function audit(req, { action, organisationId = null, entityType = null, entityId = null, metadata = null }, trx) {
  await db.insert('ct_audit_log', {
    id: newId(),
    actor_user_id: req?.principal?.id ?? null,
    organisation_id: organisationId,
    action,
    entity_type: entityType,
    entity_id: entityId,
    metadata: sanitise(metadata),
    ip_address: req?.ip ?? null,
    created_at: nowSql(),
  }, trx);
}

module.exports = { audit };
