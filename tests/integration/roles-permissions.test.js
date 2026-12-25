'use strict';

// Roles & permissions matrix: viewing and editing are reserved for super_admin.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { nowSql } = require('../../src/core/utils');
const rbac = require('../../src/core/middleware/authorize');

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

const SETTING = { key: 'rbac.role_permissions' };
const NEWER = {
  staff: ['training.assign', 'training.compliance.read'],
  client: ['client.training.assign', 'client.training.compliance.read', 'client.training.self.read',
    'client.training.self.complete', 'client.training.certificates.self.read'],
};

async function saveAndReload(value) {
  await ctx.db.remove('ct_settings', SETTING);
  await ctx.db.insert('ct_settings', {
    ...SETTING, value_json: JSON.stringify(value), updated_by: ctx.users.superAdmin.id, updated_at: nowSql(),
  });
  await rbac.loadRolePermissionsFromDb();
}

test('an override saved before newer permissions existed gets them, and keeps what an administrator removed', async () => {
  const old = (defaults, type) => Object.fromEntries(
    Object.entries(defaults).map(([role, list]) => [role, list.filter((p) => !NEWER[type].includes(p))]),
  );
  const saved = { staff: old(rbac.DEFAULT_STAFF_PERMISSIONS, 'staff'), client: old(rbac.DEFAULT_CLIENT_PERMISSIONS, 'client') };
  saved.staff.consultant = saved.staff.consultant.filter((p) => p !== 'training.course.read');
  // Removed from every role: still a decision, because this key existed when the override was saved.
  for (const role of Object.keys(saved.client)) saved.client[role] = saved.client[role].filter((p) => p !== 'client.support.write');

  await saveAndReload(saved);
  for (const [type, defaults, current] of [
    ['staff', rbac.DEFAULT_STAFF_PERMISSIONS, rbac.STAFF_PERMISSIONS],
    ['client', rbac.DEFAULT_CLIENT_PERMISSIONS, rbac.CLIENT_PERMISSIONS],
  ]) {
    for (const role of Object.keys(defaults)) {
      const expected = defaults[role].filter((p) => p !== 'client.support.write'
        && !(role === 'consultant' && p === 'training.course.read'));
      assert.deepEqual([...current[role]].sort(), [...expected].sort(), `${type}/${role}`);
    }
  }
});

test('removing a permission through the matrix survives a restart, even one that was added later', async () => {
  assert.equal((await ctx.as('superAdmin').post('/admin/roles-permissions/reset', {})).status, 200);
  const permissions = rbac.DEFAULT_STAFF_PERMISSIONS.super_admin.filter((p) => p !== 'training.assign');
  for (const roleKey of Object.keys(rbac.DEFAULT_STAFF_PERMISSIONS)) {
    const list = roleKey === 'super_admin' ? permissions : rbac.DEFAULT_STAFF_PERMISSIONS[roleKey].filter((p) => p !== 'training.assign');
    assert.equal((await ctx.as('superAdmin').put('/admin/roles-permissions', { roleType: 'staff', roleKey, permissions: list })).status, 200);
  }
  await rbac.loadRolePermissionsFromDb();
  for (const list of Object.values(rbac.STAFF_PERMISSIONS)) assert.equal(list.includes('training.assign'), false);
});

test('a permission introduced after a tracked save reaches the roles that hold it by default', async () => {
  await ctx.as('superAdmin').post('/admin/roles-permissions/reset', {});
  const snapshot = rbac.getRolePermissionsSnapshot();
  snapshot.staff.trainer = [];
  snapshot.staff.super_admin = snapshot.staff.super_admin.filter((p) => p !== 'org.read');
  snapshot.knownPermissions.staff = snapshot.knownPermissions.staff.filter((p) => p !== 'org.read');
  await saveAndReload(snapshot);
  assert.equal(rbac.STAFF_PERMISSIONS.super_admin.includes('org.read'), true);
  assert.deepEqual(rbac.STAFF_PERMISSIONS.trainer, rbac.DEFAULT_STAFF_PERMISSIONS.trainer.filter((p) => p === 'org.read'));
});
