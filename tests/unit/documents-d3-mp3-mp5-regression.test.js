'use strict';

/**
 * Persistent unit regression tests for Developer 3 fixes (no database required):
 *  - D3-MP3: Non-empty folder project reassignment / detachment rejected with 409 Conflict.
 *  - D3-MP5: Folder detail subfolder/document counts apply caller scope (ct_project_members + shared visibility),
 *            while internal archive/update integrity checks remain unscoped.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../../src/database/db');
const projectRepo = require('../../src/modules/consulting/projects/project.repository');
const folderRepo = require('../../src/modules/consulting/folders/folder.repository');
const folderService = require('../../src/modules/consulting/folders/folder.service');

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const PROJ_A1 = 'aaaa1111-1111-4111-8111-111111111111';
const PROJ_A2 = 'aaaa2222-2222-4222-8222-222222222222';
const FOLDER_A1 = 'ffff1111-1111-4111-8111-111111111111';

function withStubs(fn) {
  const originals = {
    transaction: db.transaction,
    findOne: db.findOne,
    first: db.first,
    count: db.count,
    insert: db.insert,
    projFindVisible: projectRepo.findVisible,
    folderFindVisible: folderRepo.findVisible,
    countChildren: folderRepo.countChildren,
    countDocuments: folderRepo.countDocuments,
    folderUpdate: folderRepo.update,
  };
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      db.transaction = originals.transaction;
      db.findOne = originals.findOne;
      db.first = originals.first;
      db.count = originals.count;
      db.insert = originals.insert;
      projectRepo.findVisible = originals.projFindVisible;
      folderRepo.findVisible = originals.folderFindVisible;
      folderRepo.countChildren = originals.countChildren;
      folderRepo.countDocuments = originals.countDocuments;
      folderRepo.update = originals.folderUpdate;
    });
}

test('D3-MP3: non-empty folder rejects project reassignment and detachment, allows empty folder', async () => {
  await withStubs(async () => {
    db.transaction = async (cb) => cb({});
    db.findOne = async (table, where) => (table === 'ct_organisations' ? { id: where.id, status: 'active' } : null);
    db.first = async () => null;
    db.insert = async () => {};
    projectRepo.findVisible = async (_scope, id) => {
      if (id === PROJ_A1) return { id: PROJ_A1, organisation_id: ORG_A };
      if (id === PROJ_A2) return { id: PROJ_A2, organisation_id: ORG_A };
      return null;
    };
    folderRepo.findVisible = async (_scope, id) => (
      id === FOLDER_A1
        ? { id: FOLDER_A1, organisation_id: ORG_A, parent_id: null, project_id: PROJ_A1, name: 'A1 Folder' }
        : null
    );
    folderRepo.countChildren = async () => 0;
    folderRepo.countDocuments = async () => 1;
    let updatedPatch = null;
    folderRepo.update = async (_trx, _id, patch) => { updatedPatch = patch; };

    const adminReq = { principal: { id: 'u1', userType: 'staff', staffRole: 'admin' }, scope: { all: true } };
    const mgrReq = {
      principal: { id: 'u2', userType: 'client', clientRole: 'client_manager', organisationId: ORG_A },
      scope: { all: false, organisationIds: [ORG_A], clientUserId: 'u2', restrictToProjectMembership: true },
    };

    await assert.rejects(
      () => folderService.update(adminReq, FOLDER_A1, { projectId: PROJ_A2 }),
      (err) => err.status === 409 && /still contains active subfolders or documents/.test(err.message),
    );
    await assert.rejects(
      () => folderService.update(adminReq, FOLDER_A1, { projectId: null }),
      (err) => err.status === 409,
    );
    await assert.rejects(
      () => folderService.update(mgrReq, FOLDER_A1, { projectId: null }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => folderService.create(adminReq, ORG_A, { name: 'Child', parentId: FOLDER_A1, projectId: PROJ_A2 }),
      (err) => err.status === 422,
    );
    await assert.rejects(
      () => folderService.create(adminReq, ORG_B, { name: 'Child', parentId: FOLDER_A1 }),
      (err) => err.status === 404,
    );

    folderRepo.countDocuments = async () => 0;
    await folderService.update(adminReq, FOLDER_A1, { projectId: PROJ_A2 });
    assert.equal(updatedPatch.project_id, PROJ_A2);
  });
});

test('D3-MP5: folder count helpers apply scope for client_manager and stay unscoped internally', async () => {
  await withStubs(async () => {
    const captured = [];
    db.first = async (q) => { captured.push(q); return { n: 0 }; };
    db.count = async (t, w) => { captured.push({ countTable: t, where: w }); return 2; };

    const mgrScope = { all: false, organisationIds: [ORG_A], clientUserId: 'u-mgr', restrictToProjectMembership: true };

    const c1 = await folderRepo.countChildren(null, FOLDER_A1, { scope: mgrScope });
    assert.equal(c1, 0);
    assert.match(captured[0].sql || captured[0].text || String(captured[0]), /ct_project_members/);

    captured.length = 0;
    const c2 = await folderRepo.countDocuments(null, FOLDER_A1, { sharedOnly: true, scope: mgrScope });
    assert.equal(c2, 0);
    const q2 = captured[0].sql || captured[0].text || String(captured[0]);
    assert.match(q2, /visibility\s*=\s*'shared'/);
    assert.match(q2, /ct_project_members/);

    captured.length = 0;
    assert.equal(await folderRepo.countChildren(null, FOLDER_A1), 2);
    assert.equal(await folderRepo.countDocuments(null, FOLDER_A1), 2);
    assert.equal(captured[0].countTable, 'ct_folders');
    assert.equal(captured[1].countTable, 'ct_documents');
  });
});
