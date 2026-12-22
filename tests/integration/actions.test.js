'use strict';

// Real createApp() tests for ct_actions and ct_action_documents:
// integration lifecycle, filters, dashboard counts, cross-tenant isolation, and privilege checks.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');
const { todaySql } = require('../../src/core/utils');

let ctx;
let storageDir;
let prevStorageRoot;

let sharedDocA;
let internalDocA;
let sharedDocB;

let actionA1Overdue;
let actionAOrgWide;
let actionA2OtherProject;
let actionB1;

async function uploadDoc(asKey, routePath, { filename, contentType, buffer, fields = {} }) {
  const token = await ctx.token(asKey);
  const req = ctx.request()
    .post(`/api/consulting${routePath}`)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', buffer, { filename, contentType });
  for (const [k, val] of Object.entries(fields)) req.field(k, String(val));
  return req;
}

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-actions-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  sharedDocA = (await uploadDoc('consultantA', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'action-evidence.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('a-shared'),
    fields: { title: 'Action Evidence', visibility: 'shared', projectId: ctx.projects.A1.id },
  })).body.data;

  internalDocA = (await uploadDoc('admin', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'internal-check.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('a-internal'),
    fields: { title: 'Internal Check', visibility: 'internal' },
  })).body.data;

  sharedDocB = (await uploadDoc('admin', `/admin/organisations/${ctx.orgs.B.id}/documents`, {
    filename: 'org-b-evidence.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('b-shared'),
    fields: { title: 'Org B Evidence', visibility: 'shared' },
  })).body.data;
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('actions: unauthenticated returns 401 and staff CRUD/filters/cancel/audit work', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/actions')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/actions')).status, 401);

  // Create overdue action in Org A / Project A1 with linked docs (deduplicated).
  const createA1 = await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, {
    projectId: ctx.projects.A1.id,
    title: 'Update safeguarding training log',
    description: 'Attach updated records',
    responsibleUserId: ctx.users.managerA.id,
    dueDate: todaySql(-3),
    documentIds: [sharedDocA.id, sharedDocA.id, internalDocA.id],
  });
  assert.equal(createA1.status, 201);
  actionA1Overdue = createA1.body.data;
  assert.equal(actionA1Overdue.status, 'open');
  assert.equal(actionA1Overdue.completedAt, null);
  assert.equal(actionA1Overdue.documents.length, 2); // staff sees both shared + internal

  // Create org-wide action (project_id null) in Org A.
  const createOrgWide = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, {
    title: 'Annual governance review',
    responsibleUserId: ctx.users.clientAdminA.id,
    dueDate: todaySql(14),
  });
  assert.equal(createOrgWide.status, 201);
  actionAOrgWide = createOrgWide.body.data;

  // Create action in Org A / Project A2 (managerA is NOT a member of A2).
  const createA2 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, {
    projectId: ctx.projects.A2.id,
    title: 'Project A2 audit item',
    dueDate: todaySql(7),
  });
  assert.equal(createA2.status, 201);
  actionA2OtherProject = createA2.body.data;

  // Create action in Org B.
  const createB1 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/actions`, {
    projectId: ctx.projects.B1.id,
    title: 'Org B action item',
    dueDate: todaySql(5),
  });
  assert.equal(createB1.status, 201);
  actionB1 = createB1.body.data;

  // Filters: organisation, project, status, overdue.
  const overdueList = await ctx.as('admin').get(`/admin/actions?organisationId=${ctx.orgs.A.id}&overdue=true`);
  assert.equal(overdueList.status, 200);
  assert.deepEqual(overdueList.body.data.map((a) => a.id), [actionA1Overdue.id]);

  const byProject = await ctx.as('admin').get(`/admin/actions?projectId=${ctx.projects.A2.id}`);
  assert.deepEqual(byProject.body.data.map((a) => a.id), [actionA2OtherProject.id]);

  const bySearch = await ctx.as('consultantA').get('/admin/actions?search=safeguarding');
  assert.deepEqual(bySearch.body.data.map((a) => a.id), [actionA1Overdue.id]);

  // Edit & reassign action.
  const edited = await ctx.as('admin').patch(`/admin/actions/${actionAOrgWide.id}`, {
    responsibleUserId: ctx.users.directorA.id,
    status: 'in_progress',
  });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.data.responsibleUserId, ctx.users.directorA.id);
  assert.equal(edited.body.data.status, 'in_progress');

  // Cannot assign user from Org B to Org A action (422).
  assert.equal((await ctx.as('admin').patch(`/admin/actions/${actionAOrgWide.id}`, {
    responsibleUserId: ctx.users.clientAdminB.id,
  })).status, 422);

  // Cancel action in Org A / A2.
  const cancelled = await ctx.as('admin').post(`/admin/actions/${actionA2OtherProject.id}/cancel`);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.data.status, 'cancelled');

  // Audit entries recorded.
  const actions = (await ctx.db.findMany('ct_audit_log', { entity_id: actionA1Overdue.id })).map((r) => r.action);
  assert.ok(actions.includes('action.created'));
});

test('actions: client update rules, manager project scoping, and dashboard counts', async () => {
  // client_admin sees all 3 Org A actions, and NEVER sees linked internal documents.
  const adminList = await ctx.as('clientAdminA').get('/client/actions');
  assert.equal(adminList.status, 200);
  assert.equal(adminList.body.meta.total, 3);
  const detail = await ctx.as('clientAdminA').get(`/client/actions/${actionA1Overdue.id}`);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.data.documents.map((d) => d.id), [sharedDocA.id]);

  // client_manager sees ONLY actions on member project A1 (excludes org-wide and A2).
  const mgrList = await ctx.as('managerA').get('/client/actions');
  assert.equal(mgrList.status, 200);
  assert.deepEqual(mgrList.body.data.map((a) => a.id), [actionA1Overdue.id]);
  assert.equal((await ctx.as('managerA').get(`/client/actions/${actionAOrgWide.id}`)).status, 404);
  assert.equal((await ctx.as('managerA').get(`/client/actions/${actionA2OtherProject.id}`)).status, 404);

  // Cancelled action cannot be updated by client (409).
  assert.equal((await ctx.as('clientAdminA').patch(`/client/actions/${actionA2OtherProject.id}`, { status: 'completed' })).status, 409);

  // Client cannot modify restricted fields or set cancelled (422).
  assert.equal((await ctx.as('managerA').patch(`/client/actions/${actionA1Overdue.id}`, { status: 'cancelled' })).status, 422);
  assert.equal((await ctx.as('managerA').patch(`/client/actions/${actionA1Overdue.id}`, { title: 'Tampered' })).status, 422);
  assert.equal((await ctx.as('managerA').patch(`/client/actions/${actionA1Overdue.id}`, { organisationId: ctx.orgs.B.id })).status, 422);

  // Dashboards expose real outstanding & overdue counts and omit 'actions' from pendingModules.
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(adminDash.status, 200);
  assert.equal(adminDash.body.data.pendingModules, undefined);
  assert.deepEqual(adminDash.body.data.actions, { outstanding: 3, overdue: 1 }); // A1 overdue, A org-wide, B1

  const consultantDash = await ctx.as('consultantA').get('/admin/dashboard');
  assert.deepEqual(consultantDash.body.data.actions, { outstanding: 2, overdue: 1 }); // Org A only

  const clientDashA = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(clientDashA.body.data.pendingModules, undefined);
  assert.deepEqual(clientDashA.body.data.actions, { outstanding: 2, overdue: 1 });

  const mgrDashA = await ctx.as('managerA').get('/client/dashboard');
  assert.deepEqual(mgrDashA.body.data.actions, { outstanding: 1, overdue: 1 });

  // Client manager completes A1 action -> completedAt is set, overdue drops to 0.
  const done = await ctx.as('managerA').patch(`/client/actions/${actionA1Overdue.id}`, {
    status: 'completed',
    completionNotes: 'All training certificates uploaded',
  });
  assert.equal(done.status, 200);
  assert.equal(done.body.data.status, 'completed');
  assert.equal(done.body.data.completionNotes, 'All training certificates uploaded');
  assert.match(done.body.data.completedAt, /Z$/);

  const afterDash = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.deepEqual(afterDash.body.data.actions, { outstanding: 1, overdue: 0 });
});

test('actions: cross-tenant isolation and role boundaries', async () => {
  // Client B cannot read or update Org A actions (404).
  const b = ctx.as('clientAdminB');
  assert.equal((await b.get(`/client/actions/${actionA1Overdue.id}`)).status, 404);
  assert.equal((await b.patch(`/client/actions/${actionAOrgWide.id}`, { status: 'completed' })).status, 404);
  const bList = await b.get('/client/actions');
  assert.deepEqual(bList.body.data.map((a) => a.id), [actionB1.id]);

  // Client cannot pass organisationId filter.
  assert.equal((await b.get(`/client/actions?organisationId=${ctx.orgs.A.id}`)).status, 422);

  // Unassigned consultant gets 404 on Org B actions.
  assert.equal((await ctx.as('consultantA').get(`/admin/actions/${actionB1.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.B.id}/actions`, { title: 'Nope' })).status, 404);

  // Cannot link Org B document to Org A action (404).
  assert.equal((await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, {
    title: 'Cross-tenant doc link',
    documentIds: [sharedDocB.id],
  })).status, 404);

  // trainer and client_training_coordinator have no action access (403).
  assert.equal((await ctx.as('trainer').get('/admin/actions')).status, 403);
  assert.equal((await ctx.as('trainer').post(`/admin/organisations/${ctx.orgs.A.id}/actions`, { title: 'No' })).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get('/client/actions')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').patch(`/client/actions/${actionAOrgWide.id}`, { status: 'completed' })).status, 403);

  // Staff token blocked on /client/actions and client token blocked on /admin/actions.
  assert.equal((await ctx.as('admin').get('/client/actions')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get('/admin/actions')).status, 403);
});
