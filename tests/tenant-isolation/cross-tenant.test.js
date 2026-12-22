'use strict';

// Acceptance criterion: cross-tenant API access is denied.
// Every check uses a REAL record id from the other organisation, as an attacker editing a URL would.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
before(async () => { ctx = await setup(); });
after(closeDb);

test('client A lists only organisation A projects', async () => {
  const res = await ctx.as('clientAdminA').get('/client/projects');
  assert.equal(res.status, 200);
  const orgIds = new Set(res.body.data.map((p) => p.organisationId));
  assert.deepEqual([...orgIds], [ctx.orgs.A.id]);
  assert.equal(res.body.meta.total, 2);
});

test('client A cannot read organisation B project, deliverable or users by id', async () => {
  const a = ctx.as('clientAdminA');
  assert.equal((await a.get(`/client/projects/${ctx.projects.B1.id}`)).status, 404);
  assert.equal((await a.get(`/client/deliverables/${ctx.deliverables.B1review.id}`)).status, 404);
  assert.equal((await a.patch(`/client/users/${ctx.users.clientAdminB.id}`, { fullName: 'Hijacked' })).status, 404);
  assert.equal((await a.post(`/client/users/${ctx.users.clientAdminB.id}/resend-invite`)).status, 404);
});

test('client A cannot give feedback on or approve organisation B deliverable', async () => {
  const res = await ctx.as('clientAdminA').post(`/client/deliverables/${ctx.deliverables.B1review.id}/feedback`, { decision: 'approved' });
  assert.equal(res.status, 404);
  const row = await ctx.db.findOne('ct_deliverables', { id: ctx.deliverables.B1review.id });
  assert.equal(row.status, 'awaiting_client_feedback');
});

test('client cannot widen scope with an organisationId filter', async () => {
  const res = await ctx.as('clientAdminA').get(`/client/projects?organisationId=${ctx.orgs.B.id}`);
  assert.equal(res.status, 422);
});

test('client token cannot use staff endpoints, staff token cannot use client endpoints', async () => {
  assert.equal((await ctx.as('clientAdminA').get('/admin/organisations')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get(`/admin/projects/${ctx.projects.A1.id}`)).status, 403);
  assert.equal((await ctx.as('superAdmin').get('/client/projects')).status, 403);
});

test('client lists of users and deliverables never include organisation B', async () => {
  const users = await ctx.as('clientAdminA').get('/client/users');
  assert.equal(users.status, 200);
  assert.ok(!users.body.data.some((u) => u.id === ctx.users.clientAdminB.id));
  const deliverables = await ctx.as('clientAdminA').get('/client/deliverables');
  assert.ok(deliverables.body.data.every((d) => d.organisationId === ctx.orgs.A.id));
});

test('client dashboard counts only its own organisation', async () => {
  const res = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.organisation.id, ctx.orgs.A.id);
  const ids = res.body.data.deliverablesAwaitingYourReview.map((d) => d.id);
  assert.ok(!ids.includes(ctx.deliverables.B1review.id));
});

test('consultant assigned to A sees only A, and B records are 404', async () => {
  const c = ctx.as('consultantA');
  const list = await c.get('/admin/organisations');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((o) => o.id), [ctx.orgs.A.id]);

  assert.equal((await c.get(`/admin/organisations/${ctx.orgs.B.id}`)).status, 404);
  assert.equal((await c.get(`/admin/organisations/${ctx.orgs.B.id}/users`)).status, 404);
  assert.equal((await c.get(`/admin/projects/${ctx.projects.B1.id}`)).status, 404);
  assert.equal((await c.post(`/admin/organisations/${ctx.orgs.B.id}/projects`, { title: 'Sneaky' })).status, 404);
  assert.equal((await c.patch(`/admin/deliverables/${ctx.deliverables.B1review.id}`, { title: 'x' })).status, 404);
  assert.equal((await c.patch(`/admin/milestones/${ctx.milestones.B1.id}`, { title: 'x' })).status, 404);
  assert.equal((await c.delete(`/admin/milestones/${ctx.milestones.B1.id}`)).status, 404);
  assert.equal((await c.post(`/admin/projects/${ctx.projects.B1.id}/deliverables`, { title: 'x' })).status, 404);

  const projects = await c.get('/admin/projects');
  assert.ok(projects.body.data.every((p) => p.organisationId === ctx.orgs.A.id));
  const dels = await c.get(`/admin/deliverables?organisationId=${ctx.orgs.B.id}`);
  assert.equal(dels.status, 200);
  assert.equal(dels.body.data.length, 0);
});

test('client manager sees only projects they are a member of', async () => {
  const m = ctx.as('managerA');
  const list = await m.get('/client/projects');
  assert.deepEqual(list.body.data.map((p) => p.id), [ctx.projects.A1.id]);
  assert.equal((await m.get(`/client/projects/${ctx.projects.A2.id}`)).status, 404);
  assert.equal((await m.get(`/client/deliverables/${ctx.deliverables.A2review.id}`)).status, 404);
  const dels = await m.get('/client/deliverables');
  assert.ok(dels.body.data.every((d) => d.projectId === ctx.projects.A1.id));
});

test('project members must belong to the project organisation', async () => {
  const res = await ctx.as('admin').put(`/admin/projects/${ctx.projects.A1.id}/members`, { userIds: [ctx.users.clientAdminB.id] });
  assert.equal(res.status, 422);
});

test('organisation B data never appears in organisation A user invite conflicts', async () => {
  // Inviting an email that exists in B returns a generic conflict without confirming where it lives.
  const res = await ctx.as('clientAdminA').post('/client/users', {
    email: ctx.users.clientAdminB.email, fullName: 'Probe', role: 'client_manager',
  });
  assert.equal(res.status, 409);
  assert.doesNotMatch(JSON.stringify(res.body), /Org B|REF-B/);
});
