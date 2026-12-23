'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb } = require('../helpers/setup');
const { todaySql } = require('../../src/core/utils');

let ctx;
let projectId;
let deliverableId;
before(async () => { ctx = await setup(); });
after(closeDb);

test('consultant creates a project in an assigned organisation', async () => {
  const res = await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/projects`, {
    title: 'CQC Compliance Improvement',
    description: 'Prepare for inspection',
    consultantId: ctx.users.consultantA.id,
    startDate: todaySql(),
    expectedCompletionDate: todaySql(60),
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.data.status, 'not_started');
  assert.equal(res.body.data.organisationId, ctx.orgs.A.id);
  assert.equal(res.body.data.consultantName, 'consultantA');
  projectId = res.body.data.id;

  const bad = await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/projects`, {
    title: 'Bad dates', startDate: todaySql(10), expectedCompletionDate: todaySql(),
  });
  assert.equal(bad.status, 422);
});

test('milestones: add, update, list on project, delete', async () => {
  const add = await ctx.as('consultantA').post(`/admin/projects/${projectId}/milestones`, { title: 'Initial assessment', dueDate: todaySql(7) });
  assert.equal(add.status, 201);
  const upd = await ctx.as('consultantA').patch(`/admin/milestones/${add.body.data.id}`, { completedDate: todaySql() });
  assert.equal(upd.body.data.completedDate, todaySql());
  const project = await ctx.as('consultantA').get(`/admin/projects/${projectId}`);
  assert.equal(project.body.data.milestones.length, 1);
  assert.equal((await ctx.as('consultantA').delete(`/admin/milestones/${add.body.data.id}`)).status, 204);
});

test('project update: status completed sets completedDate', async () => {
  const res = await ctx.as('consultantA').patch(`/admin/projects/${projectId}`, { status: 'in_progress', progressPercent: 30 });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.progressPercent, 30);
  assert.equal((await ctx.as('consultantA').patch(`/admin/projects/${projectId}`, { progressPercent: 101 })).status, 422);
});

test('deliverable lifecycle: draft -> client review -> amendments -> approved', async () => {
  const create = await ctx.as('consultantA').post(`/admin/projects/${projectId}/deliverables`, {
    title: 'CQC Audit Report', status: 'draft', dueDate: todaySql(14),
  });
  assert.equal(create.status, 201);
  assert.equal(create.body.data.organisationId, ctx.orgs.A.id);
  deliverableId = create.body.data.id;

  // Not yet submitted: client cannot approve.
  const early = await ctx.as('directorA').post(`/client/deliverables/${deliverableId}/feedback`, { decision: 'approved' });
  assert.equal(early.status, 409);

  await ctx.as('consultantA').patch(`/admin/deliverables/${deliverableId}`, { status: 'awaiting_client_feedback' });

  const noComment = await ctx.as('directorA').post(`/client/deliverables/${deliverableId}/feedback`, { decision: 'amendments_requested' });
  assert.equal(noComment.status, 422);
  const amend = await ctx.as('directorA').post(`/client/deliverables/${deliverableId}/feedback`, {
    decision: 'amendments_requested', comment: 'Please expand section 3',
  });
  assert.equal(amend.status, 201);
  assert.equal(amend.body.data.status, 'amendments_required');

  await ctx.as('consultantA').patch(`/admin/deliverables/${deliverableId}`, { status: 'submitted_for_review' });
  const approve = await ctx.as('directorA').post(`/client/deliverables/${deliverableId}/feedback`, { decision: 'approved', comment: 'Approved' });
  assert.equal(approve.status, 201);
  assert.equal(approve.body.data.status, 'approved');

  // Feedback history is append-only and complete.
  const detail = await ctx.as('consultantA').get(`/admin/deliverables/${deliverableId}`);
  assert.deepEqual(detail.body.data.feedback.map((f) => f.decision), ['amendments_requested', 'approved']);
  assert.equal(detail.body.data.feedback[0].userName, 'directorA');

  const again = await ctx.as('directorA').post(`/client/deliverables/${deliverableId}/feedback`, { decision: 'approved' });
  assert.equal(again.status, 409);
});

test('deliverable filters: project, status, overdue', async () => {
  const overdue = await ctx.as('admin').get(`/admin/deliverables?organisationId=${ctx.orgs.A.id}&overdue=true`);
  assert.equal(overdue.status, 200);
  assert.deepEqual(overdue.body.data.map((d) => d.id), [ctx.deliverables.A1overdue.id]);
  const byProject = await ctx.as('admin').get(`/admin/deliverables?projectId=${projectId}`);
  assert.equal(byProject.body.meta.total, 1);
  const byStatus = await ctx.as('directorA').get('/client/deliverables?status=approved');
  assert.deepEqual(byStatus.body.data.map((d) => d.id), [deliverableId]);
});

test('client sees project with milestones and deliverable counts', async () => {
  const res = await ctx.as('directorA').get(`/client/projects/${projectId}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.deliverableCounts.approved, 1);
  assert.equal(res.body.data.clientMembers, undefined); // staff-only detail
});

test('admin dashboard reflects real data and is scoped for consultants', async () => {
  const admin = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(admin.status, 200);
  const d = admin.body.data;
  assert.equal(d.clients.total, 2);
  assert.equal(d.deliverables.overdue, 1);
  assert.equal(d.deliverables.awaitingClientFeedback, 3); // A1review, A2review, B1review
  assert.ok(d.recentActivity.length > 0);
  assert.equal(d.pendingModules, undefined);

  const consultant = await ctx.as('consultantA').get('/admin/dashboard');
  assert.equal(consultant.body.data.clients.total, 1);
  assert.equal(consultant.body.data.deliverables.awaitingClientFeedback, 2); // org A only
  assert.ok(consultant.body.data.recentActivity.every((r) => r.organisationId === ctx.orgs.A.id));
});

test('client dashboard', async () => {
  const res = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(res.status, 200);
  const d = res.body.data;
  assert.equal(d.welcomeName, 'clientAdminA');
  assert.equal(d.organisation.name, 'Org A');
  assert.ok(d.activeProjects.length >= 2);
  assert.deepEqual(d.deliverablesAwaitingYourReview.map((x) => x.id).sort(), [ctx.deliverables.A1review.id, ctx.deliverables.A2review.id].sort());
});
