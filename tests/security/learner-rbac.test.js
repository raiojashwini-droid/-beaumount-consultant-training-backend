'use strict';

// D1-MP2: client_learner RBAC, least-privilege boundaries, in-org learner privacy isolation,
// cross-tenant 404, privilege escalation defense, invite onboarding, and deactivation revocation.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setup, closeDb, PASSWORD } = require('../helpers/setup');
const { newId, nowSql, todaySql } = require('../../src/core/utils');

let ctx;
let learnerA1;
let learnerA2;
let learnerB1;
let courseId;
let session1Id;
let session2Id;
let sessionBId;
let bookingA1Id;
let bookingA2Session1Id;
let bookingGuestId;
let bookingA2Session2Id;

before(async () => {
  ctx = await setup();

  const t = nowSql();
  const hash = ctx.users.managerA.password_hash;

  async function addLearner(key, orgKey) {
    const user = {
      id: newId(),
      email: `${key.toLowerCase()}@test.example`,
      full_name: key,
      password_hash: hash,
      user_type: 'client',
      staff_role: null,
      status: 'active',
      created_at: t,
      updated_at: t,
    };
    await ctx.db.insert('ct_users', user);
    await ctx.db.insert('ct_memberships', {
      id: newId(),
      organisation_id: ctx.orgs[orgKey].id,
      user_id: user.id,
      role: 'client_learner',
      created_at: t,
      updated_at: t,
    });
    ctx.users[key] = user;
    return user;
  }

  learnerA1 = await addLearner('learnerA1', 'A');
  learnerA2 = await addLearner('learnerA2', 'A');
  learnerB1 = await addLearner('learnerB1', 'B');

  const cRes = await ctx.as('admin').post('/admin/courses', {
    title: 'Mandatory Fire Safety',
    category: 'compliance',
    durationMinutes: 60,
  });
  assert.equal(cRes.status, 201);
  courseId = cRes.body.data.id;

  const day1 = todaySql(7);
  const day2 = todaySql(14);
  const s1 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId,
    startsAt: `${day1}T09:00:00Z`,
    capacity: 10,
  });
  const s2 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId,
    startsAt: `${day2}T09:00:00Z`,
    capacity: 10,
  });
  const sB = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/training-sessions`, {
    courseId,
    startsAt: `${day1}T11:00:00Z`,
    capacity: 10,
  });
  assert.equal(s1.status, 201);
  assert.equal(s2.status, 201);
  assert.equal(sB.status, 201);
  session1Id = s1.body.data.id;
  session2Id = s2.body.data.id;
  sessionBId = sB.body.data.id;

  // Book learnerA1, learnerA2, and an external guest into session1; learnerA2 into session2; learnerB1 into sessionB.
  const b1 = await ctx.as('trainingCoordA').post(`/client/training/sessions/${session1Id}/bookings`, { userId: learnerA1.id });
  const b2 = await ctx.as('trainingCoordA').post(`/client/training/sessions/${session1Id}/bookings`, { userId: learnerA2.id });
  const bg = await ctx.as('trainingCoordA').post(`/client/training/sessions/${session1Id}/bookings`, {
    attendeeName: 'Private Guest',
    attendeeEmail: 'private.guest@example.test',
  });
  const b2s2 = await ctx.as('trainingCoordA').post(`/client/training/sessions/${session2Id}/bookings`, { userId: learnerA2.id });
  const bB = await ctx.as('clientAdminB').post(`/client/training/sessions/${sessionBId}/bookings`, { userId: learnerB1.id });
  assert.equal(b1.status, 201);
  assert.equal(b2.status, 201);
  assert.equal(bg.status, 201);
  assert.equal(b2s2.status, 201);
  assert.equal(bB.status, 201);

  bookingA1Id = b1.body.data.id;
  bookingA2Session1Id = b2.body.data.id;
  bookingGuestId = bg.body.data.id;
  bookingA2Session2Id = b2s2.body.data.id;

  // Record attendance and issue certificates for all three org A bookings and learnerB1.
  for (const id of [bookingA1Id, bookingA2Session1Id, bookingGuestId, bookingA2Session2Id, bB.body.data.id]) {
    assert.equal((await ctx.as('admin').put(`/admin/training-bookings/${id}/attendance`, { attended: true })).status, 200);
    assert.equal((await ctx.as('admin').post(`/admin/training-bookings/${id}/certificate`, {})).status, 201);
  }
});

after(closeDb);

test('client_learner can be invited via existing admin and client invite flows and authenticates normally', async () => {
  const adminInv = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/users`, {
    email: 'invited.learner@test.example',
    fullName: 'Invited Learner',
    role: 'client_learner',
  });
  assert.equal(adminInv.status, 201, JSON.stringify(adminInv.body));
  assert.equal(adminInv.body.data.user.role, 'client_learner');
  assert.ok(adminInv.body.data.invite.devInviteToken);

  const accept = await ctx.request().post('/api/consulting/auth/accept-invite').send({
    token: adminInv.body.data.invite.devInviteToken,
    password: 'LearnerPassword2027',
  });
  assert.equal(accept.status, 200);

  const login = await ctx.request().post('/api/consulting/auth/login').send({
    email: 'invited.learner@test.example',
    password: 'LearnerPassword2027',
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.user.clientRole, 'client_learner');
  assert.equal(login.body.user.organisation.id, ctx.orgs.A.id);
  assert.ok(login.body.user.permissions.includes('client.training.self.read'));
  assert.ok(login.body.user.permissions.includes('client.training.self.complete'));
  assert.ok(login.body.user.permissions.includes('client.training.certificates.self.read'));
  assert.ok(!login.body.user.permissions.includes('client.projects.read'));
  assert.ok(!login.body.user.permissions.includes('client.documents.read'));
  assert.ok(!login.body.user.permissions.includes('client.training.book'));
  assert.ok(!login.body.user.permissions.includes('client.training.assign'));

  const clientInv = await ctx.as('clientAdminA').post('/client/users', {
    email: 'client.invited.learner@test.example',
    fullName: 'Client Invited Learner',
    role: 'client_learner',
  });
  assert.equal(clientInv.status, 201);
  assert.equal(clientInv.body.data.user.role, 'client_learner');
});

test('client_learner enforces least-privilege boundaries across consulting, admin, and training management APIs', async () => {
  const l = ctx.as('learnerA1');

  // Permitted self/read endpoints
  assert.equal((await l.get('/client/organisation')).status, 200);
  assert.equal((await l.get('/client/training/courses')).status, 200);
  assert.equal((await l.get('/client/notifications')).status, 200);
  assert.equal((await l.get('/me/preferences')).status, 200);
  assert.equal((await l.get('/client/support/requests')).status, 200);

  // Dashboard hides unauthorized consulting sections (returns null)
  const dash = await l.get('/client/dashboard');
  assert.equal(dash.status, 200);
  assert.equal(dash.body.data.activeProjects, null);
  assert.equal(dash.body.data.deliverablesAwaitingYourReview, null);
  assert.equal(dash.body.data.documents, null);
  assert.equal(dash.body.data.actions, null);
  assert.equal(dash.body.data.meetings, null);
  assert.deepEqual(dash.body.data.training, { bookings: 1, attended: 1, certificatesIssued: 1 });

  // Blocked consulting, reporting, booking, user management, and admin endpoints
  for (const path of [
    '/admin/organisations',
    '/admin/courses',
    '/admin/roles-permissions',
    '/admin/audit-logs',
    '/client/users',
    '/client/projects',
    '/client/deliverables',
    '/client/documents',
    '/client/actions',
    '/client/meetings',
    '/client/messages/threads',
    '/client/reports/project-progress',
    '/client/reports/training-attendance',
    '/client/reports/training-certificates',
  ]) {
    assert.equal((await l.get(path)).status, 403, `learner must get 403 on GET ${path}`);
  }
  assert.equal((await l.post(`/client/training/sessions/${session1Id}/bookings`, {
    attendeeName: 'Self Book',
    attendeeEmail: 'self@test.example',
  })).status, 403);
  assert.equal((await l.patch(`/client/users/${learnerA1.id}`, { role: 'client_admin' })).status, 403);
});

test('in-org learner privacy and cross-tenant isolation on sessions, bookings, and certificates', async () => {
  const l1 = ctx.as('learnerA1');

  // learnerA1 sees ONLY session1 (not session2 in same org, not sessionB in Org B).
  const list = await l1.get('/client/training/sessions');
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.data.map((s) => s.id), [session1Id]);
  assert.equal((await l1.get(`/client/training/sessions/${session2Id}`)).status, 404);
  assert.equal((await l1.get(`/client/training/sessions/${sessionBId}`)).status, 404);

  // Within session1, learnerA1 sees ONLY their own booking (never learnerA2 or Private Guest).
  const detail = await l1.get(`/client/training/sessions/${session1Id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.bookings.length, 1);
  assert.equal(detail.body.data.bookings[0].id, bookingA1Id);
  const rawDetail = JSON.stringify(detail.body);
  assert.ok(!rawDetail.includes('private.guest@example.test'));
  assert.ok(!rawDetail.includes('learnera2@test.example'));

  // learnerA1 sees ONLY their own certificate (1), while trainingCoordA still sees all Org A certificates (4).
  const l1Certs = await l1.get('/client/training/certificates');
  assert.equal(l1Certs.status, 200);
  assert.equal(l1Certs.body.data.length, 1);
  assert.equal(l1Certs.body.data[0].bookingId, bookingA1Id);

  const coordCerts = await ctx.as('trainingCoordA').get('/client/training/certificates');
  assert.equal(coordCerts.status, 200);
  assert.equal(coordCerts.body.data.length, 4);

  // Spoofing organisationId is rejected with 422.
  assert.equal((await l1.get(`/client/training/sessions?organisationId=${ctx.orgs.B.id}`)).status, 422);
});

test('roles-permissions matrix includes all 5 client roles including client_learner', async () => {
  const res = await ctx.as('superAdmin').get('/admin/roles-permissions');
  assert.equal(res.status, 200);
  const keys = res.body.data.clientRoles.map((r) => r.key);
  assert.equal(keys.length, 5);
  assert.ok(keys.includes('client_learner'));
});

test('deactivating client_learner revokes existing JWT immediately', async () => {
  const token = (await ctx.request().post('/api/consulting/auth/login').send({
    email: learnerA1.email,
    password: PASSWORD,
  })).body.token;
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${token}`)).status, 200);
  assert.equal((await ctx.as('clientAdminA').patch(`/client/users/${learnerA1.id}`, { status: 'deactivated' })).status, 200);
  assert.equal((await ctx.request().get('/api/consulting/auth/me').set('Authorization', `Bearer ${token}`)).status, 401);
});
