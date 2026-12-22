'use strict';

// Roles & permissions matrix: viewing and editing are reserved for super_admin.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');

let ctx;

before(async () => {
  ctx = await setup();
});

after(async () => {
  await ctx.as('superAdmin').post('/admin/roles-permissions/reset', {});
  await closeDb();
});

test('roles-permissions: only super_admin can view, edit or reset the matrix', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/roles-permissions')).status, 401);

  for (const key of ['admin', 'consultantA', 'trainer']) {
    assert.equal((await ctx.as(key).get('/admin/roles-permissions')).status, 403, `${key} must not view`);
    assert.equal(
      (await ctx.as(key).put('/admin/roles-permissions', { roleType: 'staff', roleKey: 'trainer', permissions: [] })).status,
      403,
      `${key} must not edit`,
    );
    assert.equal((await ctx.as(key).post('/admin/roles-permissions/reset', {})).status, 403, `${key} must not reset`);
  }
  assert.equal((await ctx.as('clientAdminA').get('/admin/roles-permissions')).status, 403);

  const view = await ctx.as('superAdmin').get('/admin/roles-permissions');
  assert.equal(view.status, 200);
  assert.equal(view.body.data.canEdit, true);
  assert.equal(view.body.data.staffRoles.length, 4);
});
