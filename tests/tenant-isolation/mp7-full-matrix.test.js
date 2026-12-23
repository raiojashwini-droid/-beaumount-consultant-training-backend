'use strict';

// D3-MP7 comprehensive tenant-isolation, 8-role matrix, API-contract, and
// performance/reliability smoke test suite against the real createApp().

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupDocuments, fixtures } = require('../helpers/documents.helper');
const { STAFF_PERMISSIONS, CLIENT_PERMISSIONS } = require('../../src/core/middleware/authorize');
const { todaySql } = require('../../src/core/utils');
const { runRetentionPurge } = require('../../src/modules/consulting/documents/retention.service');

let ctx;
let orgBData = {};

before(async () => {
  ctx = await setupDocuments();

  // Seed Org B resources across EVERY module so cross-tenant IDOR checks have real targets.
  const sa = ctx.as('superAdmin');
  const orgBId = ctx.orgs.B.id;

  const folderB = await sa.post(`/admin/organisations/${orgBId}/folders`, { name: 'MP7 Org B Root' });
  assert.equal(folderB.status, 201);
  orgBData.folderId = folderB.body.data.id;

  const docB = await sa.upload(`/admin/organisations/${orgBId}/documents`, {
    buffer: fixtures.pdf('mp7-org-b-confidential'),
    filename: 'MP7-B-Confidential.pdf',
    contentType: 'application/pdf',
    fields: { folderId: orgBData.folderId, projectId: ctx.projects.B1.id, visibility: 'shared' },
  });
  assert.equal(docB.status, 201);
  orgBData.documentId = docB.body.data.id;
  orgBData.versionId = docB.body.data.currentVersionId;

  const actionB = await sa.post(`/admin/organisations/${orgBId}/actions`, {
    title: 'Org B Secret Action',
    dueDate: todaySql(7),
  });
  assert.equal(actionB.status, 201);
  orgBData.actionId = actionB.body.data.id;

  const meetingB = await sa.post(`/admin/organisations/${orgBId}/meetings`, {
    title: 'Org B Secret Meeting',
    startsAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
  });
  assert.equal(meetingB.status, 201);
  orgBData.meetingId = meetingB.body.data.id;

  const course = await sa.post('/admin/courses', { title: 'MP7 Compliance Course', status: 'active' });
  assert.equal(course.status, 201);
  orgBData.courseId = course.body.data.id;

  const sessionB = await sa.post(`/admin/organisations/${orgBId}/training-sessions`, {
    courseId: orgBData.courseId,
    startsAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
  });
  assert.equal(sessionB.status, 201);
  orgBData.sessionId = sessionB.body.data.id;

  const threadB = await sa.post(`/admin/organisations/${orgBId}/messages/threads`, {
    subject: 'Org B Private Thread',
    body: 'Confidential Org B message body',
  });
  assert.equal(threadB.status, 201);
  orgBData.threadId = threadB.body.data.id;

  const ticketB = await ctx.as('clientAdminB').post('/client/support/requests', {
    subject: 'Org B Support Ticket',
    body: 'Need assistance for Org B only',
    category: 'general',
  });
  assert.equal(ticketB.status, 201);
  orgBData.ticketId = ticketB.body.data.id;
});

after(async () => {
  await ctx.teardown();
});

test('mp7: cross-tenant IDOR blocked across every consulting module (Client A -> Org B = 404/empty)', async () => {
  const clientA = ctx.as('clientAdminA');

  // Projects, Deliverables, Documents, Folders, Reviews
  assert.equal((await clientA.get(`/client/projects/${ctx.projects.B1.id}`)).status, 404);
  assert.equal((await clientA.get(`/client/projects/${ctx.projects.B1.id}/updates`)).status, 404);
  assert.equal((await clientA.get(`/client/deliverables/${ctx.deliverables.B1review.id}`)).status, 404);
  assert.equal((await clientA.post(`/client/deliverables/${ctx.deliverables.B1review.id}/feedback`, { decision: 'comment', comment: 'idor' })).status, 404);
  assert.equal((await clientA.get(`/client/folders/${orgBData.folderId}`)).status, 404);
  assert.equal((await clientA.patch(`/client/folders/${orgBData.folderId}`, { name: 'hijack' })).status, 404);
  assert.equal((await clientA.get(`/client/documents/${orgBData.documentId}`)).status, 404);
  assert.equal((await clientA.download(`/client/documents/${orgBData.documentId}/download`)).status, 404);
  assert.equal((await clientA.get(`/client/documents/${orgBData.documentId}/versions`)).status, 404);
  assert.equal((await clientA.download(`/client/documents/${orgBData.documentId}/versions/${orgBData.versionId}/download`)).status, 404);
  assert.equal((await clientA.get(`/client/documents/${orgBData.documentId}/reviews`)).status, 404);
  assert.equal((await clientA.post(`/client/documents/${orgBData.documentId}/versions/${orgBData.versionId}/reviews`, { action: 'approved' })).status, 404);

  // Actions, Meetings, Training, Messages, Support
  assert.equal((await clientA.get(`/client/actions/${orgBData.actionId}`)).status, 404);
  assert.equal((await clientA.patch(`/client/actions/${orgBData.actionId}`, { status: 'completed' })).status, 404);
  assert.equal((await clientA.get(`/client/meetings/${orgBData.meetingId}`)).status, 404);
  assert.equal((await clientA.get(`/client/training/sessions/${orgBData.sessionId}`)).status, 404);
  assert.equal((await clientA.post(`/client/training/sessions/${orgBData.sessionId}/bookings`, { attendeeName: 'Eve', attendeeEmail: 'eve@a.test' })).status, 404);
  assert.equal((await clientA.get(`/client/messages/threads/${orgBData.threadId}`)).status, 404);
  assert.equal((await clientA.get(`/client/messages/threads/${orgBData.threadId}/messages`)).status, 404);
  assert.equal((await clientA.post(`/client/messages/threads/${orgBData.threadId}/messages`, { body: 'idor reply' })).status, 404);
  assert.equal((await clientA.get(`/client/support/requests/${orgBData.ticketId}`)).status, 404);
  assert.equal((await clientA.post(`/client/support/requests/${orgBData.ticketId}/replies`, { body: 'idor reply' })).status, 404);

  // Consultant assigned ONLY to Org A gets 404 on Org B records across modules
  const consA = ctx.as('consultantA');
  assert.equal((await consA.get(`/admin/organisations/${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await consA.get(`/admin/actions/${orgBData.actionId}`)).status, 404);
  assert.equal((await consA.get(`/admin/meetings/${orgBData.meetingId}`)).status, 404);
  assert.equal((await consA.get(`/admin/documents/${orgBData.documentId}`)).status, 404);
  assert.equal((await consA.get(`/admin/messages/threads/${orgBData.threadId}`)).status, 404);
  assert.equal((await consA.get(`/admin/support/requests/${orgBData.ticketId}`)).status, 404);
});

test('mp7: 9-role matrix strictly enforces permissions across settings, support, audit, reports, and admin/client separation', async () => {
  // Confirm exact 9 roles exist in authorize.js (4 staff + 5 client including client_learner)
  assert.deepEqual(Object.keys(STAFF_PERMISSIONS).sort(), ['admin', 'consultant', 'super_admin', 'trainer']);
  assert.deepEqual(Object.keys(CLIENT_PERMISSIONS).sort(), ['client_admin', 'client_director', 'client_learner', 'client_manager', 'client_training_coordinator']);

  // Settings & Audit logs (per authorize.js: super_admin & admin hold settings.read/settings.write)
  assert.equal((await ctx.as('superAdmin').get('/admin/settings')).status, 200);
  assert.equal((await ctx.as('admin').get('/admin/settings')).status, 200);
  assert.equal((await ctx.as('admin').patch('/admin/settings', { unknownKey: true })).status, 422);
  assert.equal((await ctx.as('consultantA').get('/admin/settings')).status, 403);
  assert.equal((await ctx.as('consultantA').patch('/admin/settings', { portalName: 'Nope' })).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/settings')).status, 403);
  assert.equal((await ctx.as('trainer').patch('/admin/settings', { portalName: 'Nope' })).status, 403);
  assert.equal((await ctx.as('superAdmin').get('/admin/audit-logs')).status, 200);
  assert.equal((await ctx.as('consultantA').get('/admin/audit-logs')).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/audit-logs')).status, 403);

  // Client reports must NEVER allow client-activity or organisationId spoofing
  assert.equal((await ctx.as('clientAdminA').get('/client/reports/client-activity')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get(`/client/reports/project-progress?organisationId=${ctx.orgs.B.id}`)).status, 422);
  assert.equal((await ctx.as('trainer').get('/admin/reports/client-activity')).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/reports/training-attendance')).status, 200);

  // Client training coordinator restricted strictly to training/docs/org/support/prefs
  const tc = ctx.as('trainingCoordA');
  assert.equal((await tc.get('/client/projects')).status, 403);
  assert.equal((await tc.get('/client/actions')).status, 403);
  assert.equal((await tc.get('/client/messages/threads')).status, 403);
  assert.equal((await tc.get('/client/documents')).status, 200);
  assert.equal((await tc.get('/client/training/sessions')).status, 200);
  assert.equal((await tc.get('/client/help/articles')).status, 200);
  assert.equal((await tc.get('/me/preferences')).status, 200);

  // Client cannot touch any /admin endpoint; staff cannot touch any /client endpoint
  assert.equal((await ctx.as('clientAdminA').get('/admin/dashboard')).status, 403);
  assert.equal((await ctx.as('superAdmin').get('/client/dashboard')).status, 403);
});

test('mp7: performance & reliability smoke — pagination/search across 60 docs + retention dry-run safety', async () => {
  const sa = ctx.as('superAdmin');
  const startSeed = Date.now();
  for (let i = 0; i < 60; i += 1) {
    const res = await sa.upload(`/admin/organisations/${ctx.orgs.A.id}/documents`, {
      buffer: fixtures.pdf(`mp7-perf-${i}`),
      filename: `Perf-Doc-${String(i).padStart(3, '0')}.pdf`,
      contentType: 'application/pdf',
      fields: { title: `MP7 Perf Document ${String(i).padStart(3, '0')}`, category: i % 2 === 0 ? 'policy' : 'report' },
    });
    assert.equal(res.status, 201);
  }
  const uploadElapsedMs = Date.now() - startSeed;

  const startList = Date.now();
  const page1 = await sa.get(`/admin/documents?organisationId=${ctx.orgs.A.id}&page=1&pageSize=20`);
  const listElapsedMs = Date.now() - startList;
  assert.equal(page1.status, 200);
  assert.equal(page1.body.data.length, 20);
  assert.ok(page1.body.meta.total >= 60);

  const searchRes = await sa.get(`/admin/documents?organisationId=${ctx.orgs.A.id}&search=Perf%20Document%20042`);
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.data.length, 1);

  // Retention dry-run never deletes active documents
  const dry = await runRetentionPurge({ organisationId: ctx.orgs.A.id });
  assert.equal(dry.mode, 'dry_run');
  assert.equal(dry.eligibleCount, 0);
  assert.equal(dry.purgedCount, 0);

  // Emit measured values for MP7 report
  console.log('[mp7-perf]', JSON.stringify({ docsSeeded: 60, uploadElapsedMs, listElapsedMs }));
});
