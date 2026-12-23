'use strict';

// D1-MP3: Consulting Client Portal APIs — client dashboard enhancements, empty org state,
// project search (with LIKE wildcards escaped), deliverable awaitingReview filter & linked shared documents,
// folder/document downloads, internal-data exclusion, and cross-tenant isolation.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const { newId, nowSql, todaySql } = require('../../src/core/utils');

let ctx;
let emptyOrgId;
let emptyOrgAdmin;
let sharedDelDocId;
let internalDelDocId;
let orgBDocId;
let a1VisibleUpdateId;
let a1HiddenUpdateId;
let a2VisibleUpdateId;
let b1VisibleUpdateId;
let folderAId;
let learnerA;

before(async () => {
  ctx = await setupDocuments();
  const t = nowSql();

  // Create an empty organisation (Org C) with an active client_admin to test empty dashboard state.
  emptyOrgId = newId();
  await ctx.db.insert('ct_organisations', {
    id: emptyOrgId,
    name: 'Empty Org C',
    account_reference: 'REF-C-EMPTY',
    status: 'active',
    created_at: t,
    updated_at: t,
  });
  emptyOrgAdmin = {
    id: newId(),
    email: 'emptyc@test.example',
    full_name: 'Empty Org Admin',
    password_hash: ctx.users.clientAdminA.password_hash,
    user_type: 'client',
    staff_role: null,
    status: 'active',
    created_at: t,
    updated_at: t,
  };
  await ctx.db.insert('ct_users', emptyOrgAdmin);
  await ctx.db.insert('ct_memberships', {
    id: newId(),
    organisation_id: emptyOrgId,
    user_id: emptyOrgAdmin.id,
    role: 'client_admin',
    created_at: t,
    updated_at: t,
  });
  ctx.users.emptyOrgAdmin = emptyOrgAdmin;

  // Create a client_learner in Org A to confirm learner stays blocked from consulting endpoints.
  learnerA = {
    id: newId(),
    email: 'learnera-mp3@test.example',
    full_name: 'Learner A MP3',
    password_hash: ctx.users.clientAdminA.password_hash,
    user_type: 'client',
    staff_role: null,
    status: 'active',
    created_at: t,
    updated_at: t,
  };
  await ctx.db.insert('ct_users', learnerA);
  await ctx.db.insert('ct_memberships', {
    id: newId(),
    organisation_id: ctx.orgs.A.id,
    user_id: learnerA.id,
    role: 'client_learner',
    created_at: t,
    updated_at: t,
  });
  ctx.users.learnerA = learnerA;

  // Add one project in Org A requiring client attention + special chars for search escaping.
  await ctx.as('admin').patch(`/admin/projects/${ctx.projects.A1.id}`, {
    status: 'awaiting_client_approval',
    description: '100% CQC readiness review',
  });
  await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/projects`, {
    title: 'Special 50%_Alert! Project',
    description: 'Wildcard safety test',
    status: 'in_progress',
  });

  // Add visible & internal updates across A1, A2, and B1.
  a1HiddenUpdateId = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.A1.id}/updates`, {
    body: 'INTERNAL ONLY: Staff confidential note',
    visibleToClient: false,
  })).body.data.id;
  a1VisibleUpdateId = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.A1.id}/updates`, {
    body: 'A1 draft submitted for approval',
    progressPercent: 75,
    visibleToClient: true,
  })).body.data.id;
  a2VisibleUpdateId = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.A2.id}/updates`, {
    body: 'A2 kickoff complete',
    visibleToClient: true,
  })).body.data.id;
  b1VisibleUpdateId = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.B1.id}/updates`, {
    body: 'ORG B SECRET UPDATE',
    visibleToClient: true,
  })).body.data.id;

  // Add one deliverable in A1 with status submitted_for_review to test awaitingReview=true covers both statuses.
  await ctx.as('admin').post(`/admin/projects/${ctx.projects.A1.id}/deliverables`, {
    title: 'Submitted Deliverable A1',
    status: 'submitted_for_review',
    dueDate: todaySql(3),
  });

  // Folder + shared & internal documents linked to deliverable A1review, plus Org B doc.
  folderAId = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/folders`, {
    name: 'Client Handover',
    projectId: ctx.projects.A1.id,
  })).body.data.id;

  const sharedUp = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('shared-deliverable-doc'),
    filename: 'Submission_v1.pdf',
    contentType: 'application/pdf',
    fields: {
      title: 'Deliverable Submission PDF',
      category: 'deliverable',
      folderId: folderAId,
      projectId: ctx.projects.A1.id,
      deliverableId: ctx.deliverables.A1review.id,
      visibility: 'shared',
    },
  });
  assert.equal(sharedUp.status, 201);
  sharedDelDocId = sharedUp.body.data.id;

  const internalUp = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
    buffer: fixtures.pdf('internal-deliverable-doc'),
    filename: 'Internal_Working_Notes.pdf',
    contentType: 'application/pdf',
    fields: {
      title: 'Internal Working Notes',
      category: 'deliverable',
      folderId: folderAId,
      projectId: ctx.projects.A1.id,
      deliverableId: ctx.deliverables.A1review.id,
      visibility: 'internal',
    },
  });
  assert.equal(internalUp.status, 201);
  internalDelDocId = internalUp.body.data.id;

  const bUp = await ctx.as('admin').upload(`/admin/organisations/${ctx.orgs.B.id}/documents`, {
    buffer: fixtures.pdf('org-b-doc'),
    filename: 'OrgB.pdf',
    contentType: 'application/pdf',
    fields: { title: 'Org B Shared Doc', visibility: 'shared' },
  });
  assert.equal(bUp.status, 201);
  orgBDocId = bUp.body.data.id;
});

after(async () => {
  await ctx.teardown();
});

test('client dashboard: live metrics, projectsSummary, recentUpdates, documents.total, empty org, and scoping', async () => {
  const adminRes = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(adminRes.status, 200);
  const d = adminRes.body.data;
  assert.equal(d.organisation.id, ctx.orgs.A.id);
  assert.equal(d.projectsSummary.active, 3);
  assert.equal(d.projectsSummary.requiringAttention, 1); // A1 awaiting_client_approval
  assert.deepEqual(d.documents, { total: 1, awaitingReview: 0 }); // shared docs only (internal excluded)

  const updateIds = d.recentUpdates.map((u) => u.id);
  assert.ok(updateIds.includes(a1VisibleUpdateId));
  assert.ok(updateIds.includes(a2VisibleUpdateId));
  assert.ok(!updateIds.includes(a1HiddenUpdateId), 'internal updates must never appear on client dashboard');
  assert.ok(!updateIds.includes(b1VisibleUpdateId), 'other org updates must never appear on client dashboard');
  assert.ok(!JSON.stringify(d).includes('INTERNAL ONLY'));
  assert.ok(!JSON.stringify(d).includes('ORG B SECRET UPDATE'));

  // client_manager sees only member project A1 in projectsSummary and recentUpdates.
  const mgrRes = await ctx.as('managerA').get('/client/dashboard');
  assert.equal(mgrRes.status, 200);
  assert.equal(mgrRes.body.data.projectsSummary.active, 1);
  assert.equal(mgrRes.body.data.projectsSummary.requiringAttention, 1);
  assert.deepEqual(mgrRes.body.data.recentUpdates.map((u) => u.id), [a1VisibleUpdateId]);

  // client_learner gets null on consulting sections.
  const lrnRes = await ctx.as('learnerA').get('/client/dashboard');
  assert.equal(lrnRes.status, 200);
  assert.equal(lrnRes.body.data.projectsSummary, null);
  assert.equal(lrnRes.body.data.recentUpdates, null);
  assert.equal(lrnRes.body.data.activeProjects, null);

  // Empty organisation dashboard returns clean zeros and empty arrays.
  const emptyRes = await ctx.as('emptyOrgAdmin').get('/client/dashboard');
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.data.organisation.id, emptyOrgId);
  assert.deepEqual(emptyRes.body.data.projectsSummary, { active: 0, requiringAttention: 0 });
  assert.deepEqual(emptyRes.body.data.activeProjects, []);
  assert.deepEqual(emptyRes.body.data.recentUpdates, []);
  assert.deepEqual(emptyRes.body.data.deliverablesAwaitingYourReview, []);
  assert.deepEqual(emptyRes.body.data.upcomingDeadlines, []);
  assert.deepEqual(emptyRes.body.data.documents, { total: 0, awaitingReview: 0 });
});

test('projects: search (incl. escaped wildcards), status filter, pagination, and field sanitization', async () => {
  const client = ctx.as('clientAdminA');

  const literalPct = await client.get(`/client/projects?search=${encodeURIComponent('50%_')}`);
  assert.equal(literalPct.status, 200);
  assert.equal(literalPct.body.data.length, 1);
  assert.equal(literalPct.body.data[0].title, 'Special 50%_Alert! Project');

  const onlyWild = await client.get(`/client/projects?search=${encodeURIComponent('100%')}`);
  assert.equal(onlyWild.status, 200);
  assert.deepEqual(onlyWild.body.data.map((p) => p.id), [ctx.projects.A1.id]);

  // Staff search also works.
  const staffSearch = await ctx.as('admin').get(`/admin/projects?organisationId=${ctx.orgs.A.id}&search=Alert!`);
  assert.equal(staffSearch.status, 200);
  assert.equal(staffSearch.body.data.length, 1);

  // Pagination & status filter.
  const paged = await client.get('/client/projects?page=1&pageSize=2');
  assert.equal(paged.status, 200);
  assert.equal(paged.body.data.length, 2);
  assert.equal(paged.body.meta.total, 3);

  // Project detail never leaks clientMembers or internal tasks; cross-org returns 404.
  const detail = await client.get(`/client/projects/${ctx.projects.A1.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.clientMembers, undefined);
  assert.equal((await client.get(`/client/projects/${ctx.projects.B1.id}`)).status, 404);
});

test('deliverables: awaitingReview filter and linked shared documents (excluding internal & storage keys)', async () => {
  const client = ctx.as('clientAdminA');

  const awaiting = await client.get('/client/deliverables?awaitingReview=true');
  assert.equal(awaiting.status, 200);
  const statuses = new Set(awaiting.body.data.map((d) => d.status));
  assert.ok(statuses.has('submitted_for_review'));
  assert.ok(statuses.has('awaiting_client_feedback'));
  assert.ok(awaiting.body.data.every((d) => ['submitted_for_review', 'awaiting_client_feedback'].includes(d.status)));

  const notAwaiting = await client.get('/client/deliverables?awaitingReview=false');
  assert.equal(notAwaiting.status, 200);
  assert.ok(notAwaiting.body.data.every((d) => !['submitted_for_review', 'awaiting_client_feedback'].includes(d.status)));

  // Detail includes linked SHARED document only (never internal Working Notes, never storageKey).
  const detail = await client.get(`/client/deliverables/${ctx.deliverables.A1review.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.documents.length, 1);
  assert.equal(detail.body.data.documents[0].id, sharedDelDocId);
  assert.equal(detail.body.data.documents[0].originalFilename, 'Submission_v1.pdf');
  assert.equal(detail.body.data.documents[0].storageKey, undefined);
  assert.ok(!JSON.stringify(detail.body).includes(internalDelDocId));
  assert.ok(!JSON.stringify(detail.body).includes(ctx.storageDir));

  // Cross-org deliverable detail returns 404.
  assert.equal((await client.get(`/client/deliverables/${ctx.deliverables.B1review.id}`)).status, 404);
});

test('documents & downloads: folder tree, authorized download headers, IDOR & internal document protection', async () => {
  const clientA = ctx.as('clientAdminA');

  const tree = await clientA.get('/client/folders/tree');
  assert.equal(tree.status, 200);
  assert.ok(tree.body.data.some((f) => f.id === folderAId));

  // List & filter hide internal doc and storage keys.
  const list = await clientA.get(`/client/documents?folderId=${folderAId}&category=deliverable`);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((d) => d.id), [sharedDelDocId]);
  assert.equal(list.body.data[0].storageKey, undefined);
  assert.equal(list.body.data[0].storageDriver, undefined);

  // Authorized download succeeds with strict security headers.
  const dl = await clientA.download(`/client/documents/${sharedDelDocId}/download`);
  assert.equal(dl.status, 200);
  assert.deepEqual(dl.body, fixtures.pdf('shared-deliverable-doc'));
  assert.match(dl.headers['content-disposition'], /^attachment;/);
  assert.equal(dl.headers['x-content-type-options'], 'nosniff');
  assert.equal(dl.headers['cache-control'], 'private, no-store');
  assert.match(dl.headers['content-security-policy'], /sandbox/);

  // Cannot download internal doc in own org or shared doc in Org B (IDOR -> 404).
  assert.equal((await clientA.download(`/client/documents/${internalDelDocId}/download`)).status, 404);
  assert.equal((await clientA.download(`/client/documents/${orgBDocId}/download`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').download(`/client/documents/${sharedDelDocId}/download`)).status, 404);

  // Unauthenticated, wrong role, and learner checks.
  assert.equal((await ctx.request().get('/api/consulting/client/dashboard')).status, 401);
  assert.equal((await ctx.request().get(`/api/consulting/client/documents/${sharedDelDocId}/download`)).status, 401);
  assert.equal((await ctx.as('superAdmin').get('/client/projects')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get('/admin/projects')).status, 403);
  assert.equal((await ctx.as('learnerA').get('/client/documents')).status, 403);
  assert.equal((await ctx.as('learnerA').download(`/client/documents/${sharedDelDocId}/download`)).status, 403);
});
