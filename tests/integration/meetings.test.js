'use strict';

// Real createApp() tests for ct_meetings, ct_meeting_attendees, and ct_actions.meeting_id:
// UTC datetime conversion, minutes/decisions, actions from meetings, dashboard counts,
// cross-tenant isolation, and client read-only enforcement.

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

let sharedAgendaA;
let internalAgendaA;
let sharedAgendaB;

let meetingA1Upcoming;
let meetingAOrgWide;
let meetingA2Other;
let meetingB1;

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
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-meetings-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  sharedAgendaA = (await uploadDoc('consultantA', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'agenda-a.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('agenda-a'),
    fields: { title: 'Meeting Agenda A', visibility: 'shared', projectId: ctx.projects.A1.id },
  })).body.data;

  internalAgendaA = (await uploadDoc('admin', `/admin/organisations/${ctx.orgs.A.id}/documents`, {
    filename: 'internal-brief.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('internal-a'),
    fields: { title: 'Internal Brief', visibility: 'internal' },
  })).body.data;

  sharedAgendaB = (await uploadDoc('admin', `/admin/organisations/${ctx.orgs.B.id}/documents`, {
    filename: 'agenda-b.pdf', contentType: 'application/pdf', buffer: fixtures.pdf('agenda-b'),
    fields: { title: 'Meeting Agenda B', visibility: 'shared' },
  })).body.data;
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('meetings: unauthenticated 401, UTC conversion, minutes, cancel, and create action from meeting', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/meetings')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/meetings')).status, 401);

  const futureDay = todaySql(5);
  const pastDay = todaySql(-5);

  // Schedule with +05:30 offset -> must convert and store as UTC Z.
  const createA1 = await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    projectId: ctx.projects.A1.id,
    title: 'Q1 Governance Sync',
    startsAt: `${futureDay}T15:30:00+05:30`,
    endsAt: `${futureDay}T16:30:00+05:30`,
    locationOrLink: 'https://meet.example.test/q1-sync',
    agendaDocumentId: sharedAgendaA.id,
    attendees: [
      { userId: ctx.users.consultantA.id, attended: true },
      { userId: ctx.users.managerA.id, attended: false },
    ],
  });
  assert.equal(createA1.status, 201);
  meetingA1Upcoming = createA1.body.data;
  assert.equal(meetingA1Upcoming.startsAt, `${futureDay}T10:00:00.000Z`);
  assert.equal(meetingA1Upcoming.endsAt, `${futureDay}T11:00:00.000Z`);
  assert.equal(meetingA1Upcoming.status, 'scheduled');
  assert.equal(meetingA1Upcoming.attendees.length, 2);
  assert.equal(meetingA1Upcoming.agendaDocument.id, sharedAgendaA.id);

  // Reject end before start and unsafe link schemes.
  assert.equal((await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    title: 'Bad range', startsAt: `${futureDay}T12:00:00Z`, endsAt: `${futureDay}T11:00:00Z`,
  })).status, 422);
  assert.equal((await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    title: 'Bad link', startsAt: `${futureDay}T12:00:00Z`, locationOrLink: 'javascript:alert(1)',
  })).status, 422);

  // Org-wide meeting in Org A with internal agenda doc (must NOT leak to clients).
  const createOrgWide = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    title: 'Executive Review',
    startsAt: `${futureDay}T14:00:00Z`,
    agendaDocumentId: internalAgendaA.id,
  });
  assert.equal(createOrgWide.status, 201);
  meetingAOrgWide = createOrgWide.body.data;

  // Past meeting in A2 -> record minutes/decisions and mark held.
  const createA2 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    projectId: ctx.projects.A2.id,
    title: 'Kickoff Call',
    startsAt: `${pastDay}T09:00:00Z`,
  });
  assert.equal(createA2.status, 201);
  meetingA2Other = createA2.body.data;

  const held = await ctx.as('admin').patch(`/admin/meetings/${meetingA2Other.id}`, {
    status: 'held',
    minutes: 'Reviewed initial scope.',
    decisions: 'Agreed phase 1 milestones.',
    followUpDate: todaySql(10),
  });
  assert.equal(held.status, 200);
  assert.equal(held.body.data.status, 'held');
  assert.equal(held.body.data.minutes, 'Reviewed initial scope.');
  assert.equal(held.body.data.decisions, 'Agreed phase 1 milestones.');

  // Cannot cancel a meeting already marked held (409).
  assert.equal((await ctx.as('admin').post(`/admin/meetings/${meetingA2Other.id}/cancel`)).status, 409);

  // Create Org B upcoming meeting.
  const createB1 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/meetings`, {
    projectId: ctx.projects.B1.id,
    title: 'Org B Strategy Call',
    startsAt: `${futureDay}T09:00:00Z`,
  });
  assert.equal(createB1.status, 201);
  meetingB1 = createB1.body.data;

  // Create an action from meetingA1Upcoming (reuses actions service, links ct_actions.meeting_id).
  const actionRes = await ctx.as('consultantA').post(`/admin/meetings/${meetingA1Upcoming.id}/actions`, {
    title: 'Circulate finalised policy PDF',
    responsibleUserId: ctx.users.managerA.id,
    dueDate: todaySql(7),
  });
  assert.equal(actionRes.status, 201);
  assert.equal(actionRes.body.data.meetingId, meetingA1Upcoming.id);
  assert.equal(actionRes.body.data.projectId, ctx.projects.A1.id);

  const detail = await ctx.as('consultantA').get(`/admin/meetings/${meetingA1Upcoming.id}`);
  assert.equal(detail.body.data.actions.length, 1);
  assert.equal(detail.body.data.actions[0].id, actionRes.body.data.id);

  // Cancel org-wide meeting in Org A -> no longer counted as upcoming.
  const cancelRes = await ctx.as('admin').post(`/admin/meetings/${meetingAOrgWide.id}/cancel`);
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.body.data.status, 'cancelled');

  // Cannot add attendees from Org B to Org A meeting (422).
  assert.equal((await ctx.as('admin').patch(`/admin/meetings/${meetingA1Upcoming.id}`, {
    attendees: [{ userId: ctx.users.clientAdminB.id, attended: false }],
  })).status, 422);

  // Audit entries exist.
  const auditActions = (await ctx.db.findMany('ct_audit_log', { entity_id: meetingA2Other.id })).map((r) => r.action);
  assert.ok(auditActions.includes('meeting.scheduled'));
  assert.ok(auditActions.includes('meeting.minutes_recorded'));
});

test('meetings: client read-only access, internal agenda hidden, manager scoping, and dashboard counts', async () => {
  // client_admin sees all 3 Org A meetings, and internal agenda doc is hidden on Executive Review.
  const listA = await ctx.as('clientAdminA').get('/client/meetings');
  assert.equal(listA.status, 200);
  assert.equal(listA.body.meta.total, 3);

  const execDetail = await ctx.as('clientAdminA').get(`/client/meetings/${meetingAOrgWide.id}`);
  assert.equal(execDetail.status, 200);
  assert.equal(execDetail.body.data.agendaDocument, null);
  assert.equal(execDetail.body.data.agendaDocumentId, null);

  // client_manager sees ONLY meetings on member project A1 (excludes org-wide and A2).
  const mgrList = await ctx.as('managerA').get('/client/meetings');
  assert.equal(mgrList.status, 200);
  assert.deepEqual(mgrList.body.data.map((m) => m.id), [meetingA1Upcoming.id]);
  assert.equal((await ctx.as('managerA').get(`/client/meetings/${meetingAOrgWide.id}`)).status, 404);
  assert.equal((await ctx.as('managerA').get(`/client/meetings/${meetingA2Other.id}`)).status, 404);

  // Clients cannot schedule, edit minutes, or cancel meetings.
  assert.equal((await ctx.as('clientAdminA').post('/client/meetings', { title: 'No' })).status, 404);
  assert.equal((await ctx.as('clientAdminA').patch(`/client/meetings/${meetingA1Upcoming.id}`, { minutes: 'Tampered' })).status, 404);
  assert.equal((await ctx.as('clientAdminA').post(`/client/meetings/${meetingA1Upcoming.id}/cancel`)).status, 404);

  // Dashboards remove 'meetings' from pendingModules and show real upcoming counts.
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(adminDash.body.data.pendingModules, undefined);
  assert.deepEqual(adminDash.body.data.meetings, { upcoming: 2 }); // meetingA1Upcoming + meetingB1

  const consultantDash = await ctx.as('consultantA').get('/admin/dashboard');
  assert.deepEqual(consultantDash.body.data.meetings, { upcoming: 1 }); // A1 only (AOrgWide cancelled)

  const clientDashA = await ctx.as('clientAdminA').get('/client/dashboard');
  assert.equal(clientDashA.body.data.pendingModules, undefined);
  assert.deepEqual(clientDashA.body.data.meetings, { upcoming: 1 });

  const mgrDashA = await ctx.as('managerA').get('/client/dashboard');
  assert.deepEqual(mgrDashA.body.data.meetings, { upcoming: 1 });
});

test('meetings: cross-tenant isolation and role boundaries', async () => {
  const b = ctx.as('clientAdminB');
  assert.equal((await b.get(`/client/meetings/${meetingA1Upcoming.id}`)).status, 404);
  assert.deepEqual((await b.get('/client/meetings')).body.data.map((m) => m.id), [meetingB1.id]);
  assert.equal((await b.get(`/client/meetings?organisationId=${ctx.orgs.A.id}`)).status, 422);

  // Unassigned consultant gets 404 on Org B meetings.
  assert.equal((await ctx.as('consultantA').get(`/admin/meetings/${meetingB1.id}`)).status, 404);
  assert.equal((await ctx.as('consultantA').post(`/admin/organisations/${ctx.orgs.B.id}/meetings`, {
    title: 'Nope', startsAt: `${todaySql(3)}T10:00:00Z`,
  })).status, 404);

  // Cannot attach Org B agenda document to Org A meeting (404).
  assert.equal((await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/meetings`, {
    title: 'Cross-tenant agenda', startsAt: `${todaySql(3)}T10:00:00Z`, agendaDocumentId: sharedAgendaB.id,
  })).status, 404);

  // trainer and client_training_coordinator have no meeting access (403).
  assert.equal((await ctx.as('trainer').get('/admin/meetings')).status, 403);
  assert.equal((await ctx.as('trainingCoordA').get('/client/meetings')).status, 403);
  assert.equal((await ctx.as('admin').get('/client/meetings')).status, 403);
  assert.equal((await ctx.as('clientAdminA').get('/admin/meetings')).status, 403);
});
