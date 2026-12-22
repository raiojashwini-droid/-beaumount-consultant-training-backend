'use strict';

// Real createApp() tests for threaded messaging: append-only messages, emoji/utf8mb4 bodies,
// unread counts, pagination, mark-read, internal-document hiding, client_manager project scoping,
// consultant assigned-org isolation, cross-tenant 404, role boundaries, and dashboard pendingModules.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');

let ctx;
let storageDir;
let prevStorageRoot;

let internalDocId;
let sharedDocId;
let orgAThread; // org-wide (projectId: null)
let projectA1Thread; // member project for managerA
let projectA2Thread; // non-member project for managerA
let internalDocThread; // linked to internal doc
let orgBThread; // org B

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-messages-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  // Upload one internal and one shared document in Org A via real D3 upload endpoint.
  const adminToken = await ctx.token('admin');
  const intRes = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('internal-notes'), { filename: 'internal.pdf', contentType: 'application/pdf' })
    .field('title', 'Internal Notes')
    .field('visibility', 'internal');
  assert.equal(intRes.status, 201);
  internalDocId = intRes.body.data.id;

  const shRes = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('shared-guide'), { filename: 'shared.pdf', contentType: 'application/pdf' })
    .field('title', 'Shared Guide')
    .field('visibility', 'shared');
  assert.equal(shRes.status, 201);
  sharedDocId = shRes.body.data.id;
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('messages: unauthenticated 401, append-only emoji thread, pagination, unread counts, and mark-read', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/messages/threads')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/messages/threads')).status, 401);

  // Validate body length cap (10,000 max) and empty/whitespace rejection.
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Too long',
    body: 'x'.repeat(10001),
  })).status, 422);
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Blank body',
    body: '   ',
  })).status, 422);

  // Consultant A creates org-wide thread in Org A with emoji and accented characters.
  const firstBody = 'Hello 👋 Safeguarding review ✅ ready — résumé attached';
  const createRes = await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Q1 Audit Prep',
    body: firstBody,
    documentId: sharedDocId,
  });
  assert.equal(createRes.status, 201);
  orgAThread = createRes.body.data;
  assert.equal(orgAThread.messages.length, 1);
  assert.equal(orgAThread.messages[0].body, firstBody);
  assert.equal(orgAThread.unreadCount, 0);

  // Client Admin A sees 1 unread message before reading.
  const clientListBefore = await ctx.as('clientAdminA').get('/client/messages/threads');
  assert.equal(clientListBefore.status, 200);
  const tBefore = clientListBefore.body.data.find((t) => t.id === orgAThread.id);
  assert.ok(tBefore);
  assert.equal(tBefore.unreadCount, 1);
  assert.equal(tBefore.messageCount, 1);

  // Mark read -> unread drops to 0.
  const readRes = await ctx.as('clientAdminA').post(`/client/messages/threads/${orgAThread.id}/read`);
  assert.equal(readRes.status, 200);
  assert.ok(readRes.body.data.lastReadAt);

  const clientListAfter = await ctx.as('clientAdminA').get('/client/messages/threads');
  assert.equal(clientListAfter.body.data.find((t) => t.id === orgAThread.id).unreadCount, 0);

  // Client replies with emoji, then consultant replies again (3 messages total).
  const reply1 = await ctx.as('clientAdminA').post(`/client/messages/threads/${orgAThread.id}/messages`, {
    body: 'Thanks! Looking at it now 🙌',
  });
  assert.equal(reply1.status, 201);
  assert.equal(reply1.body.data.body, 'Thanks! Looking at it now 🙌');

  const reply2 = await ctx.as('consultantA').post(`/admin/messages/threads/${orgAThread.id}/messages`, {
    body: 'Let me know once signed off 📝',
  });
  assert.equal(reply2.status, 201);

  // Pagination: page 1 (2 items), page 2 (1 item), oldest-first.
  const p1 = await ctx.as('clientAdminA').get(`/client/messages/threads/${orgAThread.id}/messages?page=1&pageSize=2`);
  const p2 = await ctx.as('clientAdminA').get(`/client/messages/threads/${orgAThread.id}/messages?page=2&pageSize=2`);
  assert.equal(p1.status, 200);
  assert.equal(p2.status, 200);
  assert.equal(p1.body.meta.total, 3);
  assert.equal(p1.body.data.length, 2);
  assert.equal(p2.body.data.length, 1);
  assert.equal(p1.body.data[0].body, firstBody);
  assert.equal(p2.body.data[0].body, 'Let me know once signed off 📝');

  // Append-only: no PATCH/PUT/DELETE endpoints exist on threads or messages.
  assert.equal((await ctx.as('consultantA').patch(`/admin/messages/threads/${orgAThread.id}/messages/${reply2.body.data.id}`, { body: 'Edited' })).status, 404);
  assert.equal((await ctx.as('consultantA').delete(`/admin/messages/threads/${orgAThread.id}/messages/${reply2.body.data.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').patch(`/client/messages/threads/${orgAThread.id}`, { subject: 'Renamed' })).status, 404);

  // Audit entries recorded without leaking message body text.
  const audits = await ctx.db.findMany('ct_audit_log', { action: ['message.thread_created', 'message.sent'], organisation_id: ctx.orgs.A.id });
  assert.equal(audits.length, 3);
  for (const row of audits) {
    assert.ok(!String(row.metadata || '').includes('Safeguarding'));
    assert.ok(!String(row.metadata || '').includes('signed off'));
  }

  // Dashboards no longer list 'messages' in pendingModules.
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  const clientDash = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(adminDash.body.data.pendingModules, undefined);
  assert.equal(clientDash.body.data.pendingModules, undefined);
});

test('messages: cross-tenant 404, consultant isolation, client_manager project scoping, internal doc hiding, and role boundaries', async () => {
  // Seed project A1, project A2, internal-doc thread in A, and Org B thread.
  projectA1Thread = (await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Project A1 thread',
    body: 'Visible to managerA',
    projectId: ctx.projects.A1.id,
  })).body.data;

  projectA2Thread = (await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Project A2 thread',
    body: 'Hidden from managerA',
    projectId: ctx.projects.A2.id,
  })).body.data;

  internalDocThread = (await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Internal Doc Discussion',
    body: 'Staff-only internal document thread',
    documentId: internalDocId,
  })).body.data;

  orgBThread = (await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/messages/threads`, {
    subject: 'Org B Private',
    body: 'Org B only',
  })).body.data;

  // Cross-tenant: Client B gets 404 on every Org A thread endpoint and cannot spoof organisationId.
  assert.equal((await ctx.as('clientAdminB').get(`/client/messages/threads/${orgAThread.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').get(`/client/messages/threads/${orgAThread.id}/messages`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').post(`/client/messages/threads/${orgAThread.id}/messages`, { body: 'Cross' })).status, 404);
  assert.equal((await ctx.as('clientAdminB').post(`/client/messages/threads/${orgAThread.id}/read`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').post('/client/messages/threads', {
    subject: 'Spoof', body: 'Nope', organisationId: ctx.orgs.A.id,
  })).status, 422);
  assert.equal((await ctx.as('clientAdminB').get(`/client/messages/threads?organisationId=${ctx.orgs.A.id}`)).status, 422);

  // Consultant assigned to A ONLY cannot read, list, create, reply, or mark-read Org B threads (404).
  const consultantList = await ctx.as('consultantA').get('/admin/messages/threads');
  assert.equal(consultantList.status, 200);
  assert.ok(!consultantList.body.data.some((t) => t.id === orgBThread.id));
  assert.equal((await ctx.as('consultantA').get(`/admin/messages/threads/${orgBThread.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/messages/threads/${orgBThread.id}/messages`)).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/messages/threads/${orgBThread.id}/messages`, { body: 'Nope' })).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/messages/threads/${orgBThread.id}/read`)).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.B.id}/messages/threads`, {
    subject: 'Unassigned', body: 'Nope',
  })).status, 404);

  // Internal document thread is hidden from clients (even client_admin).
  const clientAList = await ctx.as('clientAdminA').get('/client/messages/threads');
  assert.ok(!clientAList.body.data.some((t) => t.id === internalDocThread.id));
  assert.equal((await ctx.as('clientAdminA').get(`/client/messages/threads/${internalDocThread.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').post('/client/messages/threads', {
    subject: 'Try internal', body: 'Nope', documentId: internalDocId,
  })).status, 404);

  // client_manager sees ONLY project A1 thread (not A2, not org-wide, not internal doc).
  const mgrList = await ctx.as('managerA').get('/client/messages/threads');
  assert.equal(mgrList.status, 200);
  assert.deepEqual(mgrList.body.data.map((t) => t.id), [projectA1Thread.id]);
  assert.equal((await ctx.as('managerA').get(`/client/messages/threads/${orgAThread.id}`)).status, 404);
  assert.equal((await ctx.as('managerA').get(`/client/messages/threads/${projectA2Thread.id}`)).status, 404);
  // client_manager must supply projectId when creating a thread (422 if missing, 404 if non-member project).
  assert.equal((await ctx.as('managerA').post('/client/messages/threads', {
    subject: 'No project', body: 'Nope',
  })).status, 422);
  assert.equal((await ctx.as('managerA').post('/client/messages/threads', {
    subject: 'A2 project', body: 'Nope', projectId: ctx.projects.A2.id,
  })).status, 404);
  const mgrCreate = await ctx.as('managerA').post('/client/messages/threads', {
    subject: 'A1 update', body: 'Hello from managerA', projectId: ctx.projects.A1.id,
  });
  assert.equal(mgrCreate.status, 201);

  // Staff cannot use cross-org projectId/documentId on thread creation.
  assert.equal((await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'Cross project', body: 'Nope', projectId: ctx.projects.B1.id,
  })).status, 404);

  // Role boundaries: trainer and client_training_coordinator currently denied messaging (403).
  assert.equal((await ctx.as('trainer').get('/admin/messages/threads')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get('/client/messages/threads')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').post('/client/messages/threads', {
    subject: 'No', body: 'No',
  })).status, 403);

  // Cross-area isolation: client cannot hit /admin, staff cannot hit /client.
  assert.equal((await ctx.as('clientAdminA').get('/admin/messages/threads')).status, 403);
  assert.equal((await ctx.as('admin').get('/client/messages/threads')).status, 403);
});
