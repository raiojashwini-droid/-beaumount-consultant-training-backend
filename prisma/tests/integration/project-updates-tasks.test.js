'use strict';

// Real createApp() tests for ct_project_updates (append-only) and ct_project_tasks (internal staff only).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { todaySql } = require('../../src/core/utils');

let ctx;
let hiddenUpdateA1;
let visibleUpdateA1;
let taskA1;
let updateB1;
let taskB1;

before(async () => {
  ctx = await setup();
});

after(closeDb);

test('project updates: append-only, transactional progress_percent sync, and client visibility filter', async () => {
  assert.equal((await ctx.request().get(`/api/consulting/admin/projects/${ctx.projects.A1.id}/updates`)).status, 401);
  assert.equal((await ctx.request().get(`/api/consulting/client/projects/${ctx.projects.A1.id}/updates`)).status, 401);

  // Hidden internal update without progress change (defaults visibleToClient = false).
  const hiddenRes = await ctx.as('consultantA').post(`/admin/projects/${ctx.projects.A1.id}/updates`, {
    body: 'Internal draft note before client call',
  });
  assert.equal(hiddenRes.status, 201);
  hiddenUpdateA1 = hiddenRes.body.data;
  assert.equal(hiddenUpdateA1.visibleToClient, false);
  assert.equal(hiddenUpdateA1.progressPercent, null);
  assert.match(hiddenUpdateA1.createdAt, /Z$/);

  // Progress percent must be integer 0-100.
  assert.equal((await ctx.as('consultantA').post(`/admin/projects/${ctx.projects.A1.id}/updates`, {
    body: 'Invalid pct', progressPercent: 101,
  })).status, 422);

  // Client-visible update WITH progressPercent -> must also update ct_projects.progress_percent.
  const visRes = await ctx.as('consultantA').post(`/admin/projects/${ctx.projects.A1.id}/updates`, {
    body: 'Completed initial site audit',
    progressPercent: 65,
    visibleToClient: true,
  });
  assert.equal(visRes.status, 201);
  visibleUpdateA1 = visRes.body.data;
  assert.equal(visibleUpdateA1.visibleToClient, true);
  assert.equal(visibleUpdateA1.progressPercent, 65);

  const projectAfter = await ctx.as('admin').get(`/admin/projects/${ctx.projects.A1.id}`);
  assert.equal(projectAfter.body.data.progressPercent, 65);

  // Staff sees both hidden and visible updates.
  const staffList = await ctx.as('consultantA').get(`/admin/projects/${ctx.projects.A1.id}/updates`);
  assert.equal(staffList.status, 200);
  assert.equal(staffList.body.data.length, 2);

  // Client sees ONLY visibleToClient = true updates (never hidden internal updates).
  const clientList = await ctx.as('clientAdminA').get(`/client/projects/${ctx.projects.A1.id}/updates`);
  assert.equal(clientList.status, 200);
  assert.deepEqual(clientList.body.data.map((u) => u.id), [visibleUpdateA1.id]);

  // client_manager sees visible updates on member project A1, gets 404 on non-member A2.
  assert.equal((await ctx.as('managerA').get(`/client/projects/${ctx.projects.A1.id}/updates`)).status, 200);
  assert.equal((await ctx.as('managerA').get(`/client/projects/${ctx.projects.A2.id}/updates`)).status, 404);

  // Client cannot post updates.
  assert.equal((await ctx.as('clientAdminA').post(`/client/projects/${ctx.projects.A1.id}/updates`, {
    body: 'Nope', visibleToClient: true,
  })).status, 404);

  // Create Org B update for cross-tenant test.
  updateB1 = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.B1.id}/updates`, {
    body: 'Org B update', visibleToClient: true,
  })).body.data;
  assert.ok(updateB1.id);

  // Audit recorded.
  const actions = (await ctx.db.findMany('ct_audit_log', { entity_id: ctx.projects.A1.id })).map((r) => r.action);
  assert.ok(actions.includes('project.update_posted'));
});

test('project tasks: staff-only CRUD, assignee validation, and hidden from clients', async () => {
  // Cannot assign client user to an internal staff task (422).
  assert.equal((await ctx.as('consultantA').post(`/admin/projects/${ctx.projects.A1.id}/tasks`, {
    title: 'Invalid assignee', assigneeId: ctx.users.clientAdminA.id,
  })).status, 422);

  // Create internal task assigned to consultantA.
  const createRes = await ctx.as('consultantA').post(`/admin/projects/${ctx.projects.A1.id}/tasks`, {
    title: 'Prepare internal QA checklist',
    assigneeId: ctx.users.consultantA.id,
    dueDate: todaySql(4),
  });
  assert.equal(createRes.status, 201);
  taskA1 = createRes.body.data;
  assert.equal(taskA1.status, 'open');

  // List & update status -> done.
  const listRes = await ctx.as('admin').get(`/admin/projects/${ctx.projects.A1.id}/tasks`);
  assert.equal(listRes.status, 200);
  assert.deepEqual(listRes.body.data.map((t) => t.id), [taskA1.id]);

  const doneRes = await ctx.as('consultantA').patch(`/admin/tasks/${taskA1.id}`, { status: 'done' });
  assert.equal(doneRes.status, 200);
  assert.equal(doneRes.body.data.status, 'done');

  // Clients NEVER see internal tasks (no /client tasks routes; blocked from /admin).
  assert.equal((await ctx.as('clientAdminA').get(`/client/projects/${ctx.projects.A1.id}/tasks`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').get(`/admin/projects/${ctx.projects.A1.id}/tasks`)).status, 403);
  assert.equal((await ctx.as('clientAdminA').patch(`/admin/tasks/${taskA1.id}`, { status: 'open' })).status, 403);
  assert.equal((await ctx.as('managerA').get(`/client/projects/${ctx.projects.A1.id}/tasks`)).status, 404);

  // Create Org B task, verify consultantA gets 404.
  taskB1 = (await ctx.as('admin').post(`/admin/projects/${ctx.projects.B1.id}/tasks`, {
    title: 'Org B internal task',
  })).body.data;
  assert.equal((await ctx.as('consultantA').get(`/admin/projects/${ctx.projects.B1.id}/tasks`)).status, 404);
  assert.equal((await ctx.as('consultantA').patch(`/admin/tasks/${taskB1.id}`, { status: 'done' })).status, 404);
  assert.equal((await ctx.as('consultantA').delete(`/admin/tasks/${taskB1.id}`)).status, 404);

  // trainer has no project.read / project.write (403).
  assert.equal((await ctx.as('trainer').get(`/admin/projects/${ctx.projects.A1.id}/updates`)).status, 403);
  assert.equal((await ctx.as('trainer').get(`/admin/projects/${ctx.projects.A1.id}/tasks`)).status, 403);

  // Cross-tenant 404 for client B on Org A updates.
  assert.equal((await ctx.as('clientAdminB').get(`/client/projects/${ctx.projects.A1.id}/updates`)).status, 404);
  assert.equal((await ctx.as('clientAdminA').get(`/client/projects/${ctx.projects.B1.id}/updates`)).status, 404);

  // Delete internal task works for authorized staff.
  assert.equal((await ctx.as('consultantA').delete(`/admin/tasks/${taskA1.id}`)).status, 204);
  assert.equal((await ctx.as('admin').get(`/admin/projects/${ctx.projects.A1.id}/tasks`)).body.data.length, 0);
});
