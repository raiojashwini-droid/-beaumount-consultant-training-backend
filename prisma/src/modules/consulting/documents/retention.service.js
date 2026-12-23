'use strict';

/**
 * Document retention & safe purge service (Developer 3 — D3-MP5).
 *
 * Safety invariants:
 *  - Default mode is strictly DRY-RUN (apply: false). Never deletes anything implicitly.
 *  - Only targets soft-archived documents (`archived_at IS NOT NULL AND archived_at < cutoff`).
 *  - Explicit typed confirmation phrase (`PURGE <N> DOCUMENTS`) is mandatory when apply=true.
 *  - Removes stored version files via StorageDriver before removing metadata rows only when
 *    every version file is confirmed deleted or already absent; failures are logged safely
 *    and recorded in audit trail without exposing storage paths or secrets.
 */

const db = require('../../../database/db');
const storage = require('../../../config/storage');
const { audit } = require('../../../core/middleware/auditLogger');

const DEFAULT_DOCUMENT_RETENTION_DAYS = 2555; // ~7 years default for regulated care records

function getRetentionDays(overrideDays) {
  const raw = overrideDays ?? process.env.DOCUMENT_RETENTION_DAYS;
  const parsed = Number.parseInt(String(raw || ''), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_DOCUMENT_RETENTION_DAYS;
}

function cutoffSql(retentionDays, now = new Date()) {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  return cutoff.toISOString().replace('T', ' ').replace('Z', '');
}

async function findExpiredArchivedDocuments(c, { retentionDays, organisationId = null, now = new Date() } = {}) {
  const days = getRetentionDays(retentionDays);
  const cutoff = cutoffSql(days, now);
  const docs = await db.query(db.sql`
    SELECT id, organisation_id, title, archived_at, current_version_number
    FROM ct_documents
    WHERE archived_at IS NOT NULL AND archived_at < ${cutoff}
      ${organisationId ? db.sql`AND organisation_id = ${organisationId}` : db.empty}
    ORDER BY archived_at ASC`, c);
  return { retentionDays: days, cutoff, documents: docs };
}

/**
 * Evaluate or purge expired soft-archived documents.
 * Pass `{ apply: true, confirmPhrase: 'PURGE <N> DOCUMENTS' }` explicitly to execute deletion.
 */
async function runRetentionPurge({
  req = null,
  retentionDays,
  organisationId = null,
  apply = false,
  confirmPhrase = '',
  now = new Date(),
} = {}) {
  const { retentionDays: days, cutoff, documents } = await findExpiredArchivedDocuments(null, {
    retentionDays,
    organisationId,
    now,
  });

  const expectedPhrase = `PURGE ${documents.length} DOCUMENTS`;
  if (!apply) {
    return {
      mode: 'dry_run',
      retentionDays: days,
      cutoff,
      eligibleCount: documents.length,
      documents: documents.map((d) => ({
        id: d.id,
        organisationId: d.organisation_id,
        archivedAt: d.archived_at,
        versionCount: Number(d.current_version_number || 0),
      })),
      confirmationRequired: expectedPhrase,
      purgedCount: 0,
      failedCount: 0,
    };
  }

  if (documents.length === 0) {
    return {
      mode: 'apply',
      retentionDays: days,
      cutoff,
      eligibleCount: 0,
      purgedCount: 0,
      failedCount: 0,
      results: [],
    };
  }

  if (confirmPhrase !== expectedPhrase) {
    throw new Error(`Confirmation phrase mismatch. Expected exactly "${expectedPhrase}".`);
  }

  const results = [];
  let purgedCount = 0;
  let failedCount = 0;

  for (const doc of documents) {
    const versions = await db.findMany('ct_document_versions', { document_id: doc.id, organisation_id: doc.organisation_id }, null, { columns: ['id', 'storage_key'] });

    let storageFailed = false;
    const failedFiles = [];
    for (const v of versions) {
      const outcome = await storage.removeFile(v.storage_key, doc.organisation_id);
      if (!outcome.removed && outcome.reason !== 'not_found') {
        storageFailed = true;
        failedFiles.push({ versionId: v.id, errorCode: outcome.errorCode || outcome.reason || 'DELETE_FAILED' });
      }
    }

    if (storageFailed) {
      failedCount += 1;
      await audit(req, {
        action: 'document.storage_failed',
        organisationId: doc.organisation_id,
        entityType: 'document',
        entityId: doc.id,
        metadata: { operation: 'retention_purge', failedCount: failedFiles.length },
      });
      results.push({ documentId: doc.id, status: 'storage_failed', failedFiles });
      continue;
    }

    // Check referential safety: never delete rows referenced by reviews/actions/meetings/training/messages.
    const refCounts = await db.transaction(async (trx) => {
      const versionIds = versions.map((v) => v.id);
      // Every referencing table exists: the schema is created in full by the Prisma migrations.
      const count = (table, col, val) => db.count(table, { [col]: val }, trx);
      const reviewRefs = versionIds.length
        ? await db.count('ct_document_reviews', { document_version_id: versionIds }, trx)
        : 0;
      const docRefs =
        (await count('ct_action_documents', 'document_id', doc.id))
        + (await count('ct_meetings', 'agenda_document_id', doc.id))
        + (await count('ct_session_materials', 'document_id', doc.id))
        + (await count('ct_certificates', 'document_id', doc.id))
        + (await count('ct_message_threads', 'document_id', doc.id));

      return { reviewRefs, docRefs };
    });

    if (refCounts.reviewRefs > 0 || refCounts.docRefs > 0) {
      await audit(req, {
        action: 'document.retention_purged',
        organisationId: doc.organisation_id,
        entityType: 'document',
        entityId: doc.id,
        metadata: { outcome: 'files_purged_metadata_retained', versionCount: versions.length },
      });
      purgedCount += 1;
      results.push({ documentId: doc.id, status: 'files_purged_metadata_retained', versionCount: versions.length });
      continue;
    }

    await db.transaction(async (trx) => {
      await db.remove('ct_document_versions', { document_id: doc.id, organisation_id: doc.organisation_id }, trx);
      await db.remove('ct_documents', { id: doc.id, organisation_id: doc.organisation_id }, trx);
      await audit(req, {
        action: 'document.retention_purged',
        organisationId: doc.organisation_id,
        entityType: 'document',
        entityId: doc.id,
        metadata: { outcome: 'purged', versionCount: versions.length, retentionDays: days },
      }, trx);
    });
    purgedCount += 1;
    results.push({ documentId: doc.id, status: 'purged', versionCount: versions.length });
  }

  return {
    mode: 'apply',
    retentionDays: days,
    cutoff,
    eligibleCount: documents.length,
    purgedCount,
    failedCount,
    results,
  };
}

module.exports = {
  DEFAULT_DOCUMENT_RETENTION_DAYS,
  getRetentionDays,
  cutoffSql,
  findExpiredArchivedDocuments,
  runRetentionPurge,
};
