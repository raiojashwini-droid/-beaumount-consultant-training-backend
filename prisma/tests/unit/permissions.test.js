'use strict';

process.env.NODE_ENV = 'test';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { STAFF_PERMISSIONS, CLIENT_PERMISSIONS, permissionsFor, orgScope } = require('../../src/core/middleware/authorize');
const C = require('../../src/core/constants/consulting');

test('every role in the constants has a permission set, and none extra', () => {
  assert.deepEqual(Object.keys(STAFF_PERMISSIONS).sort(), [...C.STAFF_ROLES].sort());
  assert.deepEqual(Object.keys(CLIENT_PERMISSIONS).sort(), [...C.CLIENT_ROLES].sort());
});

test('client roles hold only client.* permissions; staff roles hold none', () => {
  for (const perms of Object.values(CLIENT_PERMISSIONS)) assert.ok(perms.every((p) => p.startsWith('client.')));
  for (const perms of Object.values(STAFF_PERMISSIONS)) assert.ok(perms.every((p) => !p.startsWith('client.')));
});

test('unknown or malformed principals get no permissions', () => {
  assert.deepEqual(permissionsFor(null), []);
  assert.deepEqual(permissionsFor({ userType: 'staff', staffRole: 'owner' }), []);
  assert.deepEqual(permissionsFor({ userType: 'client', clientRole: 'super_admin' }), []);
  assert.deepEqual(permissionsFor({ userType: 'other' }), []);
});

test('empty scope matches nothing rather than everything', () => {
  const fragment = orgScope({ all: false, organisationIds: [] });
  assert.equal(fragment.sql, '1 = 0');
  assert.deepEqual(fragment.values, []);
});

test('organisation scope binds ids as parameters; full scope matches everything', () => {
  const fragment = orgScope({ all: false, organisationIds: ['org-1', "org'2"] }, 'p.organisation_id');
  assert.equal(fragment.sql, '`p`.`organisation_id` IN (?,?)');
  assert.deepEqual(fragment.values, ['org-1', "org'2"]);
  assert.equal(orgScope({ all: true }).sql, '1 = 1');
});
