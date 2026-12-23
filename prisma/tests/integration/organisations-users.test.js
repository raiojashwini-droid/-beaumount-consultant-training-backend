'use strict';

// Acceptance criteria: organisation CRUD works; client users can be associated with organisations.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
let orgId;
before(async () => { ctx = await setup(); });
after(closeDb);

test('create organisation (defaults to onboarding) and assign its consultant', async () => {
  const res = await ctx.as('admin').post('/admin/organisations', {
    name: 'London Care Services',
    registeredName: 'London Care Services Ltd',
    accountReference: 'LCS-100',
    contactName: 'Pat Example',
    contactEmail: 'pat@lcs.example',
    startDate: '2027-01-01',
    endDate: '2027-12-31',
    assignedConsultantId: ctx.users.consultantA.id,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.status, 'onboarding');
  assert.equal(res.body.data.assignedConsultantId, ctx.users.consultantA.id);
  orgId = res.body.data.id;

  // The lead consultant now has access to the new organisation.
  assert.equal((await ctx.as('consultantA').get(`/admin/organisations/${orgId}`)).status, 200);
});

test('validation: duplicate reference, bad dates, unknown fields', async () => {
  const dup = await ctx.as('admin').post('/admin/organisations', { name: 'Dup', accountReference: 'lcs-100' });
  assert.equal(dup.status, 409);
  const dates = await ctx.as('admin').post('/admin/organisations', { name: 'D', accountReference: 'D-1', startDate: '2027-05-01', endDate: '2027-01-01' });
  assert.equal(dates.status, 422);
  const extra = await ctx.as('admin').post('/admin/organisations', { name: 'E', accountReference: 'E-1', createdBy: 'x' });
  assert.equal(extra.status, 422);
  const patchDates = await ctx.as('admin').patch(`/admin/organisations/${orgId}`, { endDate: '2026-01-01' });
  assert.equal(patchDates.status, 422);
});

test('list, search, filter and paginate', async () => {
  const res = await ctx.as('admin').get('/admin/organisations?search=london&pageSize=10');
  assert.equal(res.status, 200);
  assert.equal(res.body.meta.total, 1);
  assert.equal(res.body.data[0].id, orgId);
  const byStatus = await ctx.as('admin').get('/admin/organisations?status=active');
  assert.equal(byStatus.body.meta.total, 2);
  const wildcard = await ctx.as('admin').get('/admin/organisations?search=%25');
  assert.equal(wildcard.body.meta.total, 0); // '%' is matched literally, not as a wildcard
});

test('update and archive (soft delete keeps the record)', async () => {
  const upd = await ctx.as('admin').patch(`/admin/organisations/${orgId}`, { status: 'active', town: 'London' });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.data.town, 'London');
  const arch = await ctx.as('admin').post(`/admin/organisations/${orgId}/archive`);
  assert.equal(arch.body.data.status, 'archived');
  assert.ok(await ctx.db.findOne('ct_organisations', { id: orgId }));
  const reopen = await ctx.as('admin').patch(`/admin/organisations/${orgId}`, { status: 'active' });
  assert.equal(reopen.body.data.status, 'active');
});

test('invite client user -> accept invite -> login -> sees own organisation', async () => {
  const inv = await ctx.as('admin').post(`/admin/organisations/${orgId}/users`, {
    email: 'New.Director@LCS.example', fullName: 'New Director', role: 'client_director',
  });
  assert.equal(inv.status, 201, JSON.stringify(inv.body));
  assert.equal(inv.body.data.user.email, 'new.director@lcs.example');
  assert.equal(inv.body.data.user.status, 'invited');
  assert.equal(inv.body.data.invite.delivery, 'console');
  const token = inv.body.data.invite.devInviteToken;
  assert.ok(token);

  const weak = await ctx.request().post('/api/consulting/auth/accept-invite').send({ token, password: 'short' });
  assert.equal(weak.status, 422);
  const ok = await ctx.request().post('/api/consulting/auth/accept-invite').send({ token, password: 'ANewPassword2027' });
  assert.equal(ok.status, 200);
  const reuse = await ctx.request().post('/api/consulting/auth/accept-invite').send({ token, password: 'ANewPassword2027' });
  assert.equal(reuse.status, 400);

  const login = await ctx.request().post('/api/consulting/auth/login').send({ email: 'new.director@lcs.example', password: 'ANewPassword2027' });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.organisation.id, orgId);
  assert.equal(login.body.user.clientRole, 'client_director');

  const tokenRow = await ctx.db.findOne('ct_user_tokens', {});
  assert.notEqual(tokenRow.token_hash, token); // only the hash is stored
});

test('client admin manages users in their own organisation', async () => {
  const a = ctx.as('clientAdminA');
  const inv = await a.post('/client/users', { email: 'coord2@test.example', fullName: 'Coord Two', role: 'client_training_coordinator' });
  assert.equal(inv.status, 201);
  const newId = inv.body.data.user.id;
  const membership = await ctx.db.findOne('ct_memberships', { user_id: newId });
  assert.equal(membership.organisation_id, ctx.orgs.A.id);

  // Cannot activate before the invite is accepted.
  assert.equal((await a.patch(`/client/users/${newId}`, { status: 'active' })).status, 409);
  const role = await a.patch(`/client/users/${newId}`, { role: 'client_manager' });
  assert.equal(role.status, 200);
  assert.equal(role.body.data.role, 'client_manager');
  const resend = await a.post(`/client/users/${newId}/resend-invite`);
  assert.equal(resend.status, 200);
});

test('staff assignments: add, list, remove; lead consultant protected', async () => {
  const add = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/staff-assignments`, { userId: ctx.users.trainer.id });
  assert.equal(add.status, 201);
  assert.ok(add.body.data.some((a) => a.userId === ctx.users.trainer.id));
  const del = await ctx.as('admin').delete(`/admin/organisations/${ctx.orgs.B.id}/staff-assignments/${ctx.users.trainer.id}`);
  assert.equal(del.status, 204);
  const lead = await ctx.as('admin').delete(`/admin/organisations/${orgId}/staff-assignments/${ctx.users.consultantA.id}`);
  assert.equal(lead.status, 409);
  const client = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/staff-assignments`, { userId: ctx.users.clientAdminA.id });
  assert.equal(client.status, 422);
});

test('administrative actions are audit-logged', async () => {
  const res = await ctx.as('superAdmin').get(`/admin/audit-logs?organisationId=${orgId}`);
  assert.equal(res.status, 200);
  const actions = res.body.data.map((r) => r.action);
  for (const a of ['organisation.created', 'organisation.status_changed', 'client_user.invited']) {
    assert.ok(actions.includes(a), `missing ${a} in ${actions}`);
  }
});
