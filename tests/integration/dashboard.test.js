'use strict';

// Real createApp() tests for the complete admin dashboard (including documents awaiting review,
// last 20 safe audit entries, no pendingModules), consultant isolation, and client search /
// workspace summary endpoints.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');
const { newId, nowSql, todaySql } = require('../../src/core/utils');

let ctx;
let storageDir;
let prevStorageRoot;

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-dashboard-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();
  const t = nowSql();

  // Make one onboarding org (C) so clients.onboarding is verified.
  await ctx.db.insert('ct_organisations', {
    id: newId(), name: 'Org C Onboarding', account_reference: 'REF-C', status: 'onboarding', created_at: t, updated_at: t,
  });

  // Upload 1 shared doc in A (request review -> awaitingReview = 1), 1 approved doc in A (0), 1 in B (review requested -> 1).
  const adminToken = await ctx.token('admin');
  const upA1 = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('a1'), { filename: 'a1.pdf', contentType: 'application/pdf' })
    .field('title', 'Doc A1')
    .field('projectId', ctx.projects.A1.id)
    .field('visibility', 'shared');
  assert.equal(upA1.status, 201);
  assert.equal((await ctx.as('admin').post(`/admin/documents/${upA1.body.data.id}/versions/${upA1.body.data.currentVersionId}/request-review`, {})).status, 201);

  const upA2 = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.A.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('a2'), { filename: 'a2.pdf', contentType: 'application/pdf' })
    .field('title', 'Doc A2')
    .field('visibility', 'shared');
  assert.equal(upA2.status, 201);
  assert.equal((await ctx.as('admin').post(`/admin/documents/${upA2.body.data.id}/versions/${upA2.body.data.currentVersionId}/request-review`, {})).status, 201);
  assert.equal((await ctx.as('clientAdminA').post(`/client/documents/${upA2.body.data.id}/versions/${upA2.body.data.currentVersionId}/reviews`, { action: 'approved' })).status, 201);

  const upB1 = await ctx.request()
    .post(`/api/consulting/admin/organisations/${ctx.orgs.B.id}/documents`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('b1'), { filename: 'b1.pdf', contentType: 'application/pdf' })
    .field('title', 'Doc B1')
    .field('visibility', 'shared');
  assert.equal(upB1.status, 201);
  assert.equal((await ctx.as('admin').post(`/admin/documents/${upB1.body.data.id}/versions/${upB1.body.data.currentVersionId}/request-review`, {})).status, 201);

  // Seed actions, meetings, training, and 25 audit rows (to assert cap at 20).
  await ctx.db.insert('ct_actions', [
    { id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id, title: 'Act A', status: 'open', due_date: todaySql(-1), created_at: t, updated_at: t },
    { id: newId(), organisation_id: ctx.orgs.B.id, project_id: ctx.projects.B1.id, title: 'Act B', status: 'in_progress', due_date: todaySql(5), created_at: t, updated_at: t },
  ]);
  await ctx.db.insert('ct_meetings', [
    { id: newId(), organisation_id: ctx.orgs.A.id, project_id: ctx.projects.A1.id, title: 'Mtg A', starts_at: `${todaySql(2)} 10:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
    { id: newId(), organisation_id: ctx.orgs.B.id, project_id: ctx.projects.B1.id, title: 'Mtg B', starts_at: `${todaySql(3)} 10:00:00.000`, status: 'scheduled', created_at: t, updated_at: t },
  ]);
  const courseId = newId();
  const sessA = newId();
  const bA = newId();
  await ctx.db.insert('ct_courses', { id: courseId, title: 'Course 1', status: 'active', created_at: t, updated_at: t });
  await ctx.db.insert('ct_training_sessions', { id: sessA, organisation_id: ctx.orgs.A.id, course_id: courseId, starts_at: `${todaySql(4)} 09:00:00.000`, status: 'scheduled', created_at: t, updated_at: t });
  await ctx.db.insert('ct_training_bookings', { id: bA, organisation_id: ctx.orgs.A.id, session_id: sessA, user_id: ctx.users.managerA.id, status: 'booked', created_at: t, updated_at: t });
  await ctx.db.insert('ct_attendance', { id: newId(), organisation_id: ctx.orgs.A.id, booking_id: bA, attended: true, recorded_at: t });
  await ctx.db.insert('ct_certificates', { id: newId(), organisation_id: ctx.orgs.A.id, booking_id: bA, certificate_number: 'BC-2026-09999', issued_at: t });

  const extraAudits = [];
  for (let i = 0; i < 25; i += 1) {
    extraAudits.push({
      id: newId(),
      actor_user_id: ctx.users.admin.id,
      organisation_id: i % 2 === 0 ? ctx.orgs.A.id : ctx.orgs.B.id,
      action: `test.event_${i}`,
      entity_type: 'project',
      entity_id: i % 2 === 0 ? ctx.projects.A1.id : ctx.projects.B1.id,
      metadata: JSON.stringify({ secret: 'SHOULD_NOT_APPEAR' }),
      created_at: t,
    });
  }
  await ctx.db.insert('ct_audit_log', extraAudits);
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('dashboard: complete admin figures, no pendingModules, last 20 safe audit rows, and consultant scoping', async () => {
  const adminRes = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(adminRes.status, 200);
  const d = adminRes.body.data;
  assert.equal(d.pendingModules, undefined);
  assert.equal(d.clients.total, 3);
  assert.equal(d.clients.active, 2);
  assert.equal(d.clients.onboarding, 1);
  assert.equal(d.projects.active, 3);
  assert.equal(d.projects.nearingCompletion, 3);
  assert.equal(d.deliverables.overdue, 1);
  assert.deepEqual(d.documents, { awaitingReview: 2 }); // Doc A1 + Doc B1 (Doc A2 already approved)
  assert.deepEqual(d.actions, { outstanding: 2, overdue: 1 });
  assert.deepEqual(d.meetings, { upcoming: 2 });
  assert.deepEqual(d.training, { bookings: 1, attended: 1, certificatesIssued: 1 });
  assert.equal(d.recentActivity.length, 20);
  assert.ok(!JSON.stringify(d.recentActivity).includes('SHOULD_NOT_APPEAR'));
  assert.equal(d.recentActivity[0].metadata, undefined);

  // Consultant assigned to Org A ONLY excludes Org B & Org C from every metric.
  const cRes = await ctx.as('consultantA').get('/admin/dashboard');
  assert.equal(cRes.status, 200);
  const cd = cRes.body.data;
  assert.equal(cd.pendingModules, undefined);
  assert.equal(cd.clients.total, 1);
  assert.equal(cd.clients.active, 1);
  assert.equal(cd.clients.onboarding, 0);
  assert.equal(cd.projects.active, 2);
  assert.equal(cd.deliverables.overdue, 1);
  assert.deepEqual(cd.documents, { awaitingReview: 1 }); // Doc A1 only
  assert.deepEqual(cd.actions, { outstanding: 1, overdue: 1 });
  assert.deepEqual(cd.meetings, { upcoming: 1 });
  assert.deepEqual(cd.training, { bookings: 1, attended: 1, certificatesIssued: 1 });
  assert.ok(cd.recentActivity.every((r) => r.organisationId === ctx.orgs.A.id));
});

test('dashboard: client search and workspace summary endpoints enforce scope', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/clients/search')).status, 401);

  const searchRes = await ctx.as('admin').get('/admin/clients/search?q=REF-A');
  assert.equal(searchRes.status, 200);
  assert.equal(searchRes.body.meta.total, 1);
  const summary = searchRes.body.data[0];
  assert.equal(summary.organisation.id, ctx.orgs.A.id);
  assert.equal(summary.projects.total, 2);
  assert.equal(summary.documents.awaitingReview, 1);
  assert.equal(summary.documents.total, 2);
  assert.deepEqual(summary.actions, { outstanding: 1, overdue: 1 });
  assert.deepEqual(summary.meetings, { upcoming: 1 });
  assert.deepEqual(summary.training, { bookings: 1, attended: 1, certificatesIssued: 1 });
  assert.equal(summary.recentActivity.length, 10);

  // Consultant search excludes unassigned Org B; direct workspace-summary on Org B returns 404.
  const cSearch = await ctx.as('consultantA').get('/admin/clients/search?q=Org');
  assert.equal(cSearch.status, 200);
  assert.deepEqual(cSearch.body.data.map((s) => s.organisation.id), [ctx.orgs.A.id]);
  assert.equal((await ctx.as('consultantA').get(`/admin/organisations/${ctx.orgs.B.id}/workspace-summary`)).status, 404);
  assert.equal((await ctx.as('admin').get(`/admin/organisations/${ctx.orgs.B.id}/workspace-summary`)).status, 200);
  assert.equal((await ctx.as('clientAdminA').get('/admin/clients/search')).status, 403);
});

test('dashboard: sections the role cannot read are null, never counted (trainer, training coordinator)', async () => {
  // Assign the trainer to Org A so scope alone would expose Org A's project figures.
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });

  const tRes = await ctx.as('trainer').get('/admin/dashboard');
  assert.equal(tRes.status, 200);
  const td = tRes.body.data;
  assert.equal(td.projects, null);
  assert.equal(td.deliverables, null);
  assert.equal(td.actions, null);
  assert.equal(td.meetings, null);
  assert.equal(td.clients.total, 1); // org.read: assigned Org A only
  assert.ok(td.documents && typeof td.documents.awaitingReview === 'number'); // document.read
  assert.ok(td.training && typeof td.training.bookings === 'number'); // training.session.read

  const tSummary = await ctx.as('trainer').get(`/admin/organisations/${ctx.orgs.A.id}/workspace-summary`);
  assert.equal(tSummary.status, 200);
  assert.equal(tSummary.body.data.projects, null);
  assert.equal(tSummary.body.data.deliverables, null);
  assert.equal(tSummary.body.data.actions, null);
  assert.equal(tSummary.body.data.meetings, null);

  // client_training_coordinator: no project/deliverable/action/meeting titles or counts.
  const cRes = await ctx.as('trainingCoordA').get('/client/dashboard');
  assert.equal(cRes.status, 200);
  const cd = cRes.body.data;
  assert.equal(cd.activeProjects, null);
  assert.equal(cd.deliverablesAwaitingYourReview, null);
  assert.equal(cd.upcomingDeadlines, null);
  assert.equal(cd.actions, null);
  assert.equal(cd.meetings, null);
  assert.ok(cd.documents && typeof cd.documents.awaitingReview === 'number');
  assert.ok(cd.training && typeof cd.training.bookings === 'number');

  // client_admin keeps every section.
  const aRes = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.ok(Array.isArray(aRes.body.data.activeProjects));
  assert.ok(aRes.body.data.actions && aRes.body.data.meetings);
});
