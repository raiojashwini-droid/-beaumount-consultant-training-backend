'use strict';

// Real createApp() tests for portal settings, per-user email preferences, static help articles,
// support requests & append-only replies, notifications integration, privilege boundaries, and cross-tenant 404.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
let reqA;
let reqB;

before(async () => {
  ctx = await setup();
});

after(closeDb);

test('settings & user preferences: defaults, validation, audit, privilege boundaries, and isolation', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/settings')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/me/preferences')).status, 401);

  // Clients, consultants, and trainers cannot read or change portal-wide settings (403).
  for (const role of ['consultantA', 'trainer', 'clientAdminA', 'managerA']) {
    assert.equal((await ctx.as(role).get('/admin/settings')).status, 403);
    assert.equal((await ctx.as(role).patch('/admin/settings', { portalName: 'Hacked' })).status, 403);
  }

  // Admin reads defaults.
  const defRes = await ctx.as('admin').get('/admin/settings');
  assert.equal(defRes.status, 200);
  assert.equal(defRes.body.data.portalName, 'Beaumont Consulting & Training');
  assert.equal(defRes.body.data.sessionLength.expiresInHours, 8);

  // Unknown key or unknown notification type rejected with 422.
  assert.equal((await ctx.as('admin').patch('/admin/settings', { unknownKey: true })).status, 422);
  assert.equal((await ctx.as('admin').patch('/admin/settings', {
    defaultNotificationPreferences: { fakeEvent: true },
  })).status, 422);

  // Super admin updates settings; changes persist and are audit-logged.
  const updRes = await ctx.as('superAdmin').patch('/admin/settings', {
    portalName: 'Beaumont Care Portal',
    supportEmail: 'help@beaumont-care.example',
    defaultNotificationPreferences: { 'action.assigned': true },
    documentUploadLimits: { maxFileSizeBytes: 10485760, maxFilesPerRequest: 3 },
    sessionLength: { expiresInHours: 12 },
  });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.body.data.portalName, 'Beaumont Care Portal');
  assert.equal(updRes.body.data.defaultNotificationPreferences['action.assigned'], true);
  assert.equal(updRes.body.data.documentUploadLimits.maxFilesPerRequest, 3);
  assert.equal(updRes.body.data.sessionLength.expiresInHours, 12);

  const audits = await ctx.db.findMany('ct_audit_log', { action: 'settings.updated' });
  assert.equal(audits.length, 1);

  // Every user (staff & client) can read/update strictly their own preferences.
  const prefA1 = await ctx.as('clientAdminA').get('/me/preferences');
  assert.equal(prefA1.status, 200);
  assert.equal(prefA1.body.data.notificationEmail['action.assigned'], true); // inherited default

  assert.equal((await ctx.as('clientAdminA').patch('/me/preferences', {
    notificationEmail: { bogusType: true },
  })).status, 422);

  const prefA2 = await ctx.as('clientAdminA').patch('/me/preferences', {
    notificationEmail: { 'action.assigned': false, 'message.new': true },
  });
  assert.equal(prefA2.status, 200);
  assert.equal(prefA2.body.data.notificationEmail['action.assigned'], false);
  assert.equal(prefA2.body.data.notificationEmail['message.new'], true);

  // User B is unaffected by User A's preference overrides.
  const prefB = await ctx.as('clientAdminB').get('/me/preferences');
  assert.equal(prefB.status, 200);
  assert.equal(prefB.body.data.notificationEmail['action.assigned'], true);
  assert.equal(prefB.body.data.notificationEmail['message.new'], false);

  // Trainer (staff) can also manage own preferences.
  assert.equal((await ctx.as('trainer').patch('/me/preferences', {
    notificationEmail: { 'training.materials_added': true },
  })).status, 200);
});

test('help & support: static articles, full ticket lifecycle, notifications, append-only replies, and cross-tenant 404', async () => {
  assert.equal((await ctx.request().get('/api/consulting/client/help/articles')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/support/requests')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/admin/support/requests')).status, 401);

  // Static help articles (no database table).
  const articles = await ctx.as('trainingCoordA').get('/client/help/articles');
  assert.equal(articles.status, 200);
  assert.ok(Array.isArray(articles.body.data) && articles.body.data.length >= 4);

  // Client A cannot spoof organisationId (422).
  assert.equal((await ctx.as('clientAdminA').post('/client/support/requests', {
    subject: 'Spoof', body: 'Nope', organisationId: ctx.orgs.B.id,
  })).status, 422);

  // Client A creates support request; consultantA notified with generic text only.
  const cRes = await ctx.as('clientAdminA').post('/client/support/requests', {
    subject: 'SECRET_SUPPORT_SUBJECT',
    body: 'SECRET_SUPPORT_BODY details',
    category: 'technical',
  });
  assert.equal(cRes.status, 201);
  reqA = cRes.body.data;
  assert.equal(reqA.status, 'open');

  const cNotifs = await ctx.as('consultantA').get('/admin/notifications?pageSize=50');
  const createdNotif = cNotifs.body.data.find((n) => n.type === 'support.request_created' && n.sourceId === reqA.id);
  assert.ok(createdNotif);
  assert.ok(!JSON.stringify(createdNotif).includes('SECRET_SUPPORT_SUBJECT'));
  assert.ok(!JSON.stringify(createdNotif).includes('SECRET_SUPPORT_BODY'));

  // Client B creates a request in Org B.
  const bRes = await ctx.as('clientAdminB').post('/client/support/requests', {
    subject: 'Org B Issue',
    body: 'Org B details',
    category: 'billing',
  });
  assert.equal(bRes.status, 201);
  reqB = bRes.body.data;

  // Staff in scope assigns & updates status; client A gets notified.
  const updRes = await ctx.as('consultantA').patch(`/admin/support/requests/${reqA.id}`, {
    status: 'in_progress',
    assignedTo: ctx.users.consultantA.id,
  });
  assert.equal(updRes.status, 200);
  assert.equal(updRes.body.data.status, 'in_progress');
  assert.equal(updRes.body.data.assignedTo, ctx.users.consultantA.id);

  // Staff replies, client replies (append-only: no PATCH/DELETE routes exist).
  const sReply = await ctx.as('consultantA').post(`/admin/support/requests/${reqA.id}/replies`, {
    body: 'Investigating this now.',
  });
  assert.equal(sReply.status, 201);
  const cReply = await ctx.as('clientAdminA').post(`/client/support/requests/${reqA.id}/replies`, {
    body: 'Thank you!',
  });
  assert.equal(cReply.status, 201);
  assert.equal((await ctx.as('consultantA').patch(`/admin/support/requests/${reqA.id}/replies/${sReply.body.data.id}`, { body: 'Edited' })).status, 404);
  assert.equal((await ctx.as('consultantA').delete(`/admin/support/requests/${reqA.id}/replies/${sReply.body.data.id}`)).status, 404);

  const detailA = await ctx.as('clientAdminA').get(`/client/support/requests/${reqA.id}`);
  assert.equal(detailA.status, 200);
  assert.equal(detailA.body.data.replies.length, 2);

  // Cross-tenant isolation: Client B gets 404 on Org A request/reply; Consultant A gets 404 on Org B.
  assert.equal((await ctx.as('clientAdminB').get(`/client/support/requests/${reqA.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').post(`/client/support/requests/${reqA.id}/replies`, { body: 'Nope' })).status, 404);
  assert.equal((await ctx.as('consultantA').get(`/admin/support/requests/${reqB.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').patch(`/admin/support/requests/${reqB.id}`, { status: 'closed' })).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/support/requests/${reqB.id}/replies`, { body: 'Nope' })).status, 404);

  // Cannot assign Org A request to unassigned staff (trainer not assigned to A -> 422).
  assert.equal((await ctx.as('admin').patch(`/admin/support/requests/${reqA.id}`, { assignedTo: ctx.users.trainer.id })).status, 422);

  // Trainer denied support endpoints (403).
  assert.equal((await ctx.as('trainer').get('/admin/support/requests')).status, 403);
});
