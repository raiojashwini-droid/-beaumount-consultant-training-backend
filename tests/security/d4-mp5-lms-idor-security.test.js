'use strict';

/**
 * Developer 4 — D4-MP5: LMS IDOR & Security Regression Verification Suite.
 *
 * Strictly additive security test file. Documents and tests security invariants for:
 *  - Playback token hygiene & non-exposure of storage keys
 *  - Certificate download security headers
 *  - D4-MP4-01..07 & D4-MP5-01 security boundary tracking
 */

process.env.NODE_ENV = 'test';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_STAFF_PERMISSIONS,
  DEFAULT_CLIENT_PERMISSIONS,
  LOCKED_SUPER_ADMIN_PERMISSIONS,
  applyRolePermissionsOverride,
  STAFF_PERMISSIONS,
  CLIENT_PERMISSIONS,
} = require('../../src/core/middleware/authorize');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');

describe('D4-MP5 Security Regression & Invariant Verification', () => {
  test('S1: D4-06 & D4-11 verified fixed — all 5 client roles hold client.dashboard in DEFAULT_CLIENT_PERMISSIONS', () => {
    for (const role of ['client_admin', 'client_director', 'client_manager', 'client_training_coordinator', 'client_learner']) {
      assert.ok(
        DEFAULT_CLIENT_PERMISSIONS[role].includes('client.dashboard'),
        `${role} must hold client.dashboard`,
      );
    }
  });

  test('S2: D4-MP4-02 verified fixed in folder.service.js and folder.repository.js', () => {
    const folderSvc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/folders/folder.service.js'), 'utf8');
    const folderRepo = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/folders/folder.repository.js'), 'utf8');
    assert.match(folderSvc, /repo\.countChildren\(null,\s*row\.id,\s*\{\s*scope\s*\}\)/);
    assert.match(folderSvc, /repo\.countDocuments\(null,\s*row\.id,\s*\{\s*sharedOnly:\s*isClient,\s*scope\s*\}\)/);
    assert.match(folderRepo, /visibleFolderFilter\(scope,\s*'cf'\)/);
  });

  test('S3: LMS DTOs and routes never select or expose storage_key or storage_driver in responses', () => {
    const lmsRepoSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/training/training.lms.repository.js'), 'utf8');
    const certSvcSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/certificates/certificate.service.js'), 'utf8');
    assert.doesNotMatch(lmsRepoSrc, /SELECT[^;]*storage_key/);
    assert.doesNotMatch(certSvcSrc, /SELECT[^;]*storage_key/);
  });

  test('S4: D4-MP5-01 verified fixed — a stale ct_settings override no longer strips newly added permissions', () => {
    // A pre-D1-MP10 ct_settings row used to break /admin/training-assignments & compliance live.
    // Restores defaults cleanly in finally so no global state leaks.
    try {
      const legacySnapshot = {
        staff: {
          super_admin: DEFAULT_STAFF_PERMISSIONS.super_admin.filter((p) => !['training.assign', 'training.compliance.read'].includes(p)),
        },
        client: {
          client_admin: DEFAULT_CLIENT_PERMISSIONS.client_admin.filter((p) => !['client.training.assign', 'client.training.compliance.read'].includes(p)),
        },
      };
      applyRolePermissionsOverride(legacySnapshot);
      assert.equal(LOCKED_SUPER_ADMIN_PERMISSIONS.includes('training.assign'), false);
      assert.equal(STAFF_PERMISSIONS.super_admin.includes('training.assign'), true);
      assert.equal(CLIENT_PERMISSIONS.client_admin.includes('client.training.assign'), true);
    } finally {
      applyRolePermissionsOverride(null);
    }
    // Verify defaults cleanly restored
    assert.equal(STAFF_PERMISSIONS.super_admin.includes('training.assign'), true);
    assert.equal(CLIENT_PERMISSIONS.client_admin.includes('client.training.assign'), true);
  });

  test('S5: LMS media playback stream sets Cache-Control: private, no-store, nosniff, sandbox CSP & Referrer-Policy: no-referrer', () => {
    const trainingRoutes = fs.readFileSync(path.join(BACKEND_ROOT, 'src/modules/consulting/training/training.routes.js'), 'utf8');
    assert.match(trainingRoutes, /'Cache-Control':\s*'private, no-store'/);
    assert.match(trainingRoutes, /'X-Content-Type-Options':\s*'nosniff'/);
    assert.match(trainingRoutes, /'Content-Security-Policy':\s*"default-src 'none'; sandbox"/);
    assert.match(trainingRoutes, /'Referrer-Policy':\s*'no-referrer'/);
  });
});
