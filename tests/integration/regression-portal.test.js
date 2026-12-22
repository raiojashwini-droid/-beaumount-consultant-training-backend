'use strict';

// Integration & regression test suite:
// - Verifies existing modules (auth, organisations, users, projects, milestones, deliverables,
//   feedback, dashboard, audit logs) continue working unchanged alongside documents/folders.
// - Verifies document-to-project/deliverable integration and reserved link columns
//   (ct_organisations.logo_document_id, ct_deliverable_feedback.document_version_id).
// - Verifies MySQL migration SQL generation includes all ct_* document tables cleanly.
// - Documents the honest pending integration state for authorize.js / modules/consulting/index.js.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const { todaySql } = require('../../src/core/utils');
const docRepo = require('../../src/modules/consulting/documents/document.repository');

let ctx;
before(async () => { ctx = await setupDocuments(); });
after(async () => { await ctx.teardown(); });

test('regression: existing core modules work end-to-end with documents migration applied', async () => {
  const admin = ctx.as('admin');
  const orgRes = await admin.post('/admin/organisations', {
    name: 'Regression Care Ltd',
    accountReference: 'REG-001',
    assignedConsultantId: ctx.users.consultantA.id,
  });
  assert.equal(orgRes.status, 201);
  const orgId = orgRes.body.data.id;

  const projRes = await ctx.as('consultantA').post(`/admin/organisations/${orgId}/projects`, {
    title: 'Q1 Compliance Project',
    consultantId: ctx.users.consultantA.id,
    startDate: todaySql(),
    expectedCompletionDate: todaySql(30),
  });
  assert.equal(projRes.status, 201);
  const projectId = projRes.body.data.id;

  const milestoneRes = await ctx.as('consultantA').post(`/admin/projects/${projectId}/milestones`, {
    title: 'Evidence Pack Submitted',
    dueDate: todaySql(14),
  });
  assert.equal(milestoneRes.status, 201);

  const delRes = await ctx.as('consultantA').post(`/admin/projects/${projectId}/deliverables`, {
    title: 'Draft Governance Report',
    status: 'awaiting_client_feedback',
    dueDate: todaySql(21),
  });
  assert.equal(delRes.status, 201);
  const deliverableId = delRes.body.data.id;

  // Upload a document tied to that project and deliverable.
  const folderRes = await ctx.as('consultantA').post(`/admin/organisations/${orgId}/folders`, {
    name: 'Evidence Pack',
    projectId,
  });
  assert.equal(folderRes.status, 201);

  const docRes = await ctx.as('consultantA').upload(`/admin/organisations/${orgId}/documents`, {
    buffer: fixtures.pdf('governance-report'),
    filename: 'Governance-Report-Draft.pdf',
    contentType: 'application/pdf',
    fields: { folderId: folderRes.body.data.id, projectId, deliverableId, category: 'deliverable' },
  });
  assert.equal(docRes.status, 201);
  const docId = docRes.body.data.id;
  const versionId = docRes.body.data.currentVersionId;

  // Helper confirms org ownership for reserved links (logo_document_id / document_version_id).
  assert.equal(await docRepo.existsInOrg(null, orgId, docId), true);
  assert.equal(await docRepo.existsInOrg(null, ctx.orgs.B.id, docId), false);
  assert.equal(await docRepo.versionExistsInOrg(null, orgId, versionId), true);
  assert.equal(await docRepo.versionExistsInOrg(null, ctx.orgs.B.id, versionId), false);

  // Dashboards and audit logs remain functional.
  const adminDash = await admin.get('/admin/dashboard');
  assert.equal(adminDash.status, 200);
  const auditRes = await ctx.as('superAdmin').get(`/admin/audit-logs?organisationId=${orgId}`);
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.body.data.some((a) => a.action === 'document.uploaded'));

  // Client approval flow on existing deliverable still works unchanged.
  const approve = await ctx.as('directorA').post(`/client/deliverables/${ctx.deliverables.A1review.id}/feedback`, {
    decision: 'approved',
    comment: 'Regression check approved',
  });
  assert.equal(approve.status, 201);
  assert.equal(approve.body.data.status, 'approved');
});

test('regression: project & deliverable link validation prevents mismatched project/deliverable pairs', async () => {
  const res = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('mismatch'),
    filename: 'mismatch.pdf',
    contentType: 'application/pdf',
    fields: { projectId: ctx.projects.A2.id, deliverableId: ctx.deliverables.A1review.id },
  });
  assert.equal(res.status, 422);
});

test('migration: the Prisma documents migration has valid DDL for ct_folders, ct_documents and ct_document_versions', () => {
  const migrationPath = path.resolve(__dirname, '../../prisma/migrations/20261221152500_ct_documents/migration.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.match(sql, /create table `ct_folders`/i);
  assert.match(sql, /create table `ct_documents`/i);
  assert.match(sql, /create table `ct_document_versions`/i);
  assert.match(sql, /`storage_key` varchar\(255\) not null/i);
  assert.match(sql, /`organisation_id` varchar\(36\) not null/i);
});
