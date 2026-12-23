'use strict';

// Real createApp() tests for in-app notifications, all 7 trigger points, privacy (no confidential
// content in titles/emails), optional email per type, user isolation, mark one/all read,
// dashboard pendingModules, and idempotent daily deadline reminders.

const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');
const mail = require('../../src/core/mail');
const { todaySql, newId, nowSql } = require('../../src/core/utils');
const { runDeadlineNotifications } = require('../../src/scripts/notify-deadlines');

let ctx;
let storageDir;
let prevStorageRoot;
let prevEmailTypes;

let sharedDocId;
let internalDocId;
let sharedDocV2Id;
let sessionId;

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-notifications-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  prevEmailTypes = process.env.NOTIFICATION_EMAIL_TYPES;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });
});

afterEach(() => {
  mail.clearOutbox();
  if (prevEmailTypes === undefined) delete process.env.NOTIFICATION_EMAIL_TYPES;
  else process.env.NOTIFICATION_EMAIL_TYPES = prevEmailTypes;
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('notifications: unauthenticated 401 and all 7 trigger points with privacy, email toggle, and user isolation', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/notifications')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/notifications')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/notifications/unread-count')).status, 401);

  mail.clearOutbox();
  // Enable email ONLY for action.assigned and document.review_requested.
  process.env.NOTIFICATION_EMAIL_TYPES = 'action.assigned,document.review_requested';

  const adminToken = await ctx.token('admin');

  // Seed one shared doc (on member project A1) and one internal doc in Org A.
  const shUpload = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('v1-shared'), { filename: 'secret-strategy.pdf', contentType: 'application/pdf' })
    .field('title', 'CONFIDENTIAL_DOC_TITLE_XYZ')
    .field('projectId', ctx.projects.A1.id)
    .field('visibility', 'shared');
  assert.equal(shUpload.status, 201);
  sharedDocId = shUpload.body.data.id;

  const intUpload = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('v1-internal'), { filename: 'internal-audit.pdf', contentType: 'application/pdf' })
    .field('title', 'INTERNAL_SECRET_TITLE_999')
    .field('visibility', 'internal');
  assert.equal(intUpload.status, 201);
  internalDocId = intUpload.body.data.id;

  // 1. Trigger: new document version (shared -> clients on A1; internal -> staff only, never clients!)
  const v2Shared = await ctx.request()
    .post(`/api/consulting/admin/documents/${sharedDocId}/versions`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('v2-shared'), { filename: 'secret-strategy-v2.pdf', contentType: 'application/pdf' });
  assert.equal(v2Shared.status, 201);
  sharedDocV2Id = v2Shared.body.data.currentVersionId;

  const v2Internal = await ctx.request()
    .post(`/api/consulting/admin/documents/${internalDocId}/versions`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('v2-internal'), { filename: 'internal-audit-v2.pdf', contentType: 'application/pdf' });
  assert.equal(v2Internal.status, 201);

  // 2. Trigger: deliverable submitted for review (A2review -> clientAdminA & directorA, NOT managerA!)
  const delSubmit = await ctx.as('admin').patch(`/admin/deliverables/${ctx.deliverables.A1overdue.id}`, {
    status: 'submitted_for_review',
  });
  assert.equal(delSubmit.status, 200);
  // Also create deliverable on non-member project A2 and submit for review.
  const delA2 = await ctx.as('admin').post(`/admin/projects/${ctx.projects.A2.id}/deliverables`, {
    title: 'SECRET_DELIVERABLE_A2',
    status: 'draft',
    dueDate: todaySql(10),
  });
  assert.equal(delA2.status, 201);
  assert.equal((await ctx.as('admin').patch(`/admin/deliverables/${delA2.body.data.id}`, {
    status: 'submitted_for_review',
  })).status, 200);

  // 3. Trigger: review requested (email enabled!)
  const revReq = await ctx.as('admin').post(`/admin/documents/${sharedDocId}/versions/${sharedDocV2Id}/request-review`, {
    comment: 'CONFIDENTIAL_REVIEW_COMMENT',
  });
  assert.equal(revReq.status, 201);

  // 4. Trigger: new message (staff -> client; internal doc thread -> staff only, never clients!)
  const msgShared = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'PRIVATE_SUBJECT',
    body: 'CONFIDENTIAL_MESSAGE_BODY_ABC',
    projectId: ctx.projects.A1.id,
  });
  assert.equal(msgShared.status, 201);
  const msgInternal = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/messages/threads`, {
    subject: 'INTERNAL_THREAD',
    body: 'INTERNAL_BODY_XYZ',
    documentId: internalDocId,
  });
  assert.equal(msgInternal.status, 201);

  // 5. Trigger: action assigned (email enabled!)
  const actRes = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, {
    title: 'SECRET_ACTION_TITLE',
    responsibleUserId: ctx.users.managerA.id,
    dueDate: todaySql(2),
  });
  assert.equal(actRes.status, 201);

  // 6. Trigger: meeting scheduled
  const mtgRes = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    title: 'SECRET_MEETING_TITLE',
    startsAt: `${todaySql(5)}T10:00:00Z`,
    attendees: [{ userId: ctx.users.clientAdminA.id }],
  });
  assert.equal(mtgRes.status, 201);

  // 7. Trigger: training materials added
  const courseRes = await ctx.as('admin').post('/admin/courses', { title: 'Fire Safety' });
  const sessRes = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId: courseRes.body.data.id,
    trainerId: ctx.users.trainer.id,
    startsAt: `${todaySql(7)}T09:00:00Z`,
  });
  assert.equal(sessRes.status, 201);
  sessionId = sessRes.body.data.id;
  assert.equal((await ctx.as('admin').post(`/admin/training-sessions/${sessionId}/materials`, {
    documentId: sharedDocId,
  })).status, 201);

  // Check clientAdminA received expected types (NO internal doc version, NO internal doc message).
  const adminANotifs = await ctx.as('clientAdminA').get('/client/notifications?pageSize=50');
  assert.equal(adminANotifs.status, 200);
  const adminATypes = adminANotifs.body.data.map((n) => n.type);
  for (const t of [
    'document.version_uploaded',
    'deliverable.submitted_for_review',
    'document.review_requested',
    'message.new',
    'meeting.scheduled',
  ]) {
    assert.ok(adminATypes.includes(t), `Expected clientAdminA to receive ${t}, got ${adminATypes}`);
  }
  assert.equal(adminANotifs.body.data.filter((n) => n.type === 'document.version_uploaded').length, 1);
  assert.equal(adminANotifs.body.data.filter((n) => n.type === 'message.new').length, 1);

  // Privacy check: NO confidential titles, filenames, message bodies, or org names in notification text!
  const serialized = JSON.stringify(adminANotifs.body.data);
  for (const leak of [
    'CONFIDENTIAL_DOC_TITLE_XYZ', 'INTERNAL_SECRET_TITLE_999', 'secret-strategy',
    'CONFIDENTIAL_REVIEW_COMMENT', 'CONFIDENTIAL_MESSAGE_BODY_ABC', 'SECRET_DELIVERABLE_A2',
    'SECRET_ACTION_TITLE', 'SECRET_MEETING_TITLE', 'Org A',
  ]) {
    assert.ok(!serialized.includes(leak), `Leaked confidential string in notification: ${leak}`);
  }

  // Check managerA got A1 notifications + assigned action, NOT A2 deliverable!
  const mgrNotifs = await ctx.as('managerA').get('/client/notifications?pageSize=50');
  const mgrDeliverableSources = mgrNotifs.body.data
    .filter((n) => n.type === 'deliverable.submitted_for_review')
    .map((n) => n.sourceId);
  assert.ok(mgrDeliverableSources.includes(ctx.deliverables.A1overdue.id));
  assert.ok(!mgrDeliverableSources.includes(delA2.body.data.id));
  assert.ok(mgrNotifs.body.data.some((n) => n.type === 'action.assigned'));

  // Check consultantA got internal document version & internal message, NOT actor admin.
  const consultantNotifs = await ctx.as('consultantA').get('/admin/notifications?pageSize=50');
  assert.ok(consultantNotifs.body.data.some((n) => n.type === 'document.version_uploaded' && n.sourceId === v2Internal.body.data.currentVersionId));
  assert.ok(consultantNotifs.body.data.some((n) => n.type === 'message.new' && n.linkPath === `/messages/${msgInternal.body.data.id}`));

  // Check trainingCoordA & trainer received training.materials_added.
  const coordNotifs = await ctx.as('trainingCoordA').get('/client/notifications?pageSize=50');
  assert.ok(coordNotifs.body.data.some((n) => n.type === 'training.materials_added' && n.sourceId === sessionId));
  const trainerNotifs = await ctx.as('trainer').get('/admin/notifications?pageSize=50');
  assert.ok(trainerNotifs.body.data.some((n) => n.type === 'training.materials_added' && n.sourceId === sessionId));

  // Optional email check: only action.assigned and document.review_requested sent emails, with NO confidential data!
  const outbox = mail.getOutbox();
  assert.ok(outbox.length >= 2);
  assert.ok(outbox.some((m) => m.to === ctx.users.managerA.email && m.text.includes('An action has been assigned to you')));
  assert.ok(outbox.some((m) => m.to === ctx.users.clientAdminA.email && m.text.includes('A document review has been requested')));
  assert.ok(!outbox.some((m) => m.text.includes('A meeting has been scheduled'))); // meeting.scheduled not enabled
  assert.ok(!outbox.some((m) => m.text.includes('CONFIDENTIAL_') || m.text.includes('SECRET_')));

  // Cross-user & cross-tenant isolation: clientAdminB sees 0 notifications and gets 404 marking A's read.
  const clientBList = await ctx.as('clientAdminB').get('/client/notifications');
  assert.equal(clientBList.status, 200);
  assert.equal(clientBList.body.data.length, 0);
  const firstAId = adminANotifs.body.data[0].id;
  assert.equal((await ctx.as('clientAdminB').post(`/client/notifications/${firstAId}/read`)).status, 404);
  assert.equal((await ctx.as('managerA').post(`/client/notifications/${firstAId}/read`)).status, 404);

  // Unread count, mark one read, unreadOnly filter, mark all read.
  const unreadBefore = await ctx.as('clientAdminA').get('/client/notifications/unread-count');
  assert.equal(unreadBefore.status, 200);
  assert.equal(unreadBefore.body.data.count, adminANotifs.body.meta.total);

  const oneRead = await ctx.as('clientAdminA').post(`/client/notifications/${firstAId}/read`);
  assert.equal(oneRead.status, 200);
  assert.ok(oneRead.body.data.readAt);

  const unreadMid = await ctx.as('clientAdminA').get('/client/notifications/unread-count');
  assert.equal(unreadMid.body.data.count, unreadBefore.body.data.count - 1);

  const unreadFiltered = await ctx.as('clientAdminA').get('/client/notifications?unreadOnly=true');
  assert.equal(unreadFiltered.body.meta.total, unreadMid.body.data.count);

  const allRead = await ctx.as('clientAdminA').post('/client/notifications/read-all');
  assert.equal(allRead.status, 200);
  assert.equal((await ctx.as('clientAdminA').get('/client/notifications/unread-count')).body.data.count, 0);

  // Dashboards no longer list 'notifications' in pendingModules.
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  const clientDash = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(adminDash.body.data.pendingModules, undefined);
  assert.equal(clientDash.body.data.pendingModules, undefined);
});

test('notifications: daily deadline script is idempotent and targets only items due within 3 days', async () => {
  // Add a deliverable due in 2 days (should alert) and one due in 10 days (should NOT alert).
  const dueSoonDel = {
    id: newId(),
    organisation_id: ctx.orgs.A.id,
    project_id: ctx.projects.A1.id,
    title: 'Due Soon Deliverable',
    status: 'in_progress',
    due_date: todaySql(2),
    created_at: nowSql(),
    updated_at: nowSql(),
  };
  const dueLaterDel = {
    id: newId(),
    organisation_id: ctx.orgs.A.id,
    project_id: ctx.projects.A1.id,
    title: 'Due Later Deliverable',
    status: 'in_progress',
    due_date: todaySql(10),
    created_at: nowSql(),
    updated_at: nowSql(),
  };
  await ctx.db.insert('ct_deliverables', [dueSoonDel, dueLaterDel]);

  const run1 = await runDeadlineNotifications(null, { daysAhead: 3, today: todaySql() });
  assert.ok(run1.created > 0);
  assert.equal(run1.skippedDuplicates, 0);

  const countAfterRun1 = { n: await ctx.db.count('ct_notifications', ctx.db.sql`dedupe_date IS NOT NULL`) };
  const run2 = await runDeadlineNotifications(null, { daysAhead: 3, today: todaySql() });
  assert.equal(run2.created, 0);
  assert.equal(run2.skippedDuplicates, Number(countAfterRun1.n));

  const countAfterRun2 = { n: await ctx.db.count('ct_notifications', ctx.db.sql`dedupe_date IS NOT NULL`) };
  assert.equal(Number(countAfterRun2.n), Number(countAfterRun1.n));

  const soonRows = await ctx.db.findMany('ct_notifications', { type: 'deadline.deliverable_due', source_id: dueSoonDel.id });
  const laterRows = await ctx.db.findMany('ct_notifications', { type: 'deadline.deliverable_due', source_id: dueLaterDel.id });
  assert.ok(soonRows.length > 0);
  assert.equal(laterRows.length, 0);
});
