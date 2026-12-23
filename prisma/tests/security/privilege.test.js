'use strict';

// Acceptance criterion: roles are enforced; no privilege escalation.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
before(async () => { ctx = await setup(); });
after(closeDb);

test('client admin cannot grant a staff role or smuggle extra fields', async () => {
  const a = ctx.as('clientAdminA');
  assert.equal((await a.post('/client/users', { email: 'x1@test.example', fullName: 'X', role: 'super_admin' })).status, 422);
  assert.equal((await a.post('/client/users', {
    email: 'x2@test.example', fullName: 'X', role: 'client_manager', organisationId: ctx.orgs.B.id,
  })).status, 422);
  assert.equal((await a.patch(`/client/users/${ctx.users.managerA.id}`, { userType: 'staff' })).status, 422);
});

test('users cannot change their own role or status', async () => {
  const res = await ctx.as('clientAdminA').patch(`/client/users/${ctx.users.clientAdminA.id}`, { role: 'client_manager' });
  assert.equal(res.status, 403);
  const staff = await ctx.as('superAdmin').patch(`/admin/staff/${ctx.users.superAdmin.id}`, { status: 'deactivated' });
  assert.equal(staff.status, 403);
});

test('only super admin manages staff accounts', async () => {
  const body = { email: 'newstaff@test.example', fullName: 'New Staff', staffRole: 'super_admin' };
  assert.equal((await ctx.as('admin').post('/admin/staff', body)).status, 403);
  assert.equal((await ctx.as('consultantA').post('/admin/staff', body)).status, 403);
  assert.equal((await ctx.as('admin').patch(`/admin/staff/${ctx.users.consultantA.id}`, { staffRole: 'super_admin' })).status, 403);
  const ok = await ctx.as('superAdmin').post('/admin/staff', { ...body, staffRole: 'consultant' });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.data.user.status, 'invited');
});

test('staff role boundaries', async () => {
  assert.equal((await ctx.as('consultantA').post('/admin/organisations', { name: 'X', accountReference: 'X-1' })).status, 403);
  assert.equal((await ctx.as('consultantA').patch(`/admin/organisations/${ctx.orgs.A.id}`, { name: 'Renamed' })).status, 403);
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/users`, {
    email: 'c@test.example', fullName: 'C', role: 'client_admin',
  })).status, 403);
  assert.equal((await ctx.as('consultantA').get('/admin/audit-logs')).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/projects')).status, 403);
  assert.equal((await ctx.as('trainer').get('/admin/deliverables')).status, 403);
});

test('client role boundaries', async () => {
  assert.equal((await ctx.as('directorA').get('/client/users')).status, 200);
  assert.equal((await ctx.as('directorA').post('/client/users', { email: 'd@test.example', fullName: 'D', role: 'client_manager' })).status, 403);
  assert.equal((await ctx.as('managerA').get('/client/users')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get('/client/projects')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get('/client/organisation')).status, 200);
});

test('client manager can comment but not approve', async () => {
  const id = ctx.deliverables.A1review.id;
  const approve = await ctx.as('managerA').post(`/client/deliverables/${id}/feedback`, { decision: 'approved' });
  assert.equal(approve.status, 403);
  const comment = await ctx.as('managerA').post(`/client/deliverables/${id}/feedback`, { decision: 'comment', comment: 'Looks good so far' });
  assert.equal(comment.status, 201);
});

test('staff cannot mark a deliverable approved on the client\'s behalf', async () => {
  const res = await ctx.as('admin').patch(`/admin/deliverables/${ctx.deliverables.A1overdue.id}`, { status: 'approved' });
  assert.equal(res.status, 422);
});

test('client organisation view hides internal fields', async () => {
  const res = await ctx.as('clientAdminA').get('/client/organisation');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.contractInfo, undefined);
  assert.equal(res.body.data.assignedConsultantId, undefined);
});

test('consultant must be assigned to the organisation to be set as project consultant', async () => {
  const res = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/projects`, {
    title: 'B project', consultantId: ctx.users.consultantA.id,
  });
  assert.equal(res.status, 422);
});
