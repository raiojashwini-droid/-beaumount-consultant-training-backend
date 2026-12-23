'use strict';

// Real createApp() tests for training catalogue, sessions, materials (via D3 documents service),
// bookings, attendance, unique sequential certificates, trainer isolation, cross-tenant 404, and dashboard counts.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup, closeDb } = require('../helpers/setup');
const { fixtures } = require('../helpers/documents.helper');
const { todaySql, newId, nowSql } = require('../../src/core/utils');

let ctx;
let storageDir;
let prevStorageRoot;

let courseId;
let trainerASession;
let otherTrainerSession;
let orgBSession;
let otherTrainerUser;
let booking1;
let booking2;

before(async () => {
  storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-training-'));
  prevStorageRoot = process.env.STORAGE_ROOT;
  process.env.STORAGE_ROOT = storageDir;

  ctx = await setup();

  // Assign existing trainer to Org A.
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });

  // Add a second trainer also assigned to Org A (to verify trainer isolation within the same org!).
  const t = nowSql();
  otherTrainerUser = {
    id: newId(), email: 'trainer2@test.example', full_name: 'Trainer Two',
    password_hash: ctx.users.trainer.password_hash, user_type: 'staff', staff_role: 'trainer',
    status: 'active', created_at: t, updated_at: t,
  };
  await ctx.db.insert('ct_users', otherTrainerUser);
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: otherTrainerUser.id, created_at: t,
  });
});

after(async () => {
  await closeDb();
  if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
  else process.env.STORAGE_ROOT = prevStorageRoot;
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('training: full lifecycle (courses, sessions, D3 material upload, bookings, attendance, unique certificates, dashboard)', async () => {
  assert.equal((await ctx.request().get('/api/consulting/admin/courses')).status, 401);
  assert.equal((await ctx.request().get('/api/consulting/client/training/sessions')).status, 401);

  // Admin creates global course; trainer cannot manage courses (403).
  assert.equal((await ctx.as('trainer').post('/admin/courses', { title: 'Nope' })).status, 403);
  const cRes = await ctx.as('admin').post('/admin/courses', {
    title: 'Safeguarding Level 2',
    description: 'Core safeguarding refresher',
    learningObjectives: 'Recognise and escalate risks',
    category: 'compliance',
    durationMinutes: 120,
  });
  assert.equal(cRes.status, 201);
  courseId = cRes.body.data.id;

  const futureDay = todaySql(10);
  // Admin creates session in Org A assigned to ctx.users.trainer.
  const s1 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId,
    trainerId: ctx.users.trainer.id,
    startsAt: `${futureDay}T09:00:00Z`,
    location: 'Room 1 / Teams',
    capacity: 2,
  });
  assert.equal(s1.status, 201);
  trainerASession = s1.body.data;

  // Admin creates second session in Org A assigned to otherTrainerUser.
  const s2 = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId,
    trainerId: otherTrainerUser.id,
    startsAt: `${futureDay}T13:00:00Z`,
  });
  assert.equal(s2.status, 201);
  otherTrainerSession = s2.body.data;

  // Admin creates session in Org B.
  const sB = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs.B.id}/training-sessions`, {
    courseId,
    startsAt: `${futureDay}T11:00:00Z`,
  });
  assert.equal(sB.status, 201);
  orgBSession = sB.body.data;

  // Admin uploads a material through Developer 3's documents service (no duplicate upload path).
  const adminToken = await ctx.token('admin');
  const matRes = await ctx.request()
    .post(`/api/consulting/admin/training-sessions/${trainerASession.id}/materials/upload`)
    .set('Authorization', `Bearer ${adminToken}`)
    .attach('file', fixtures.pdf('handbook'), { filename: 'handbook.pdf', contentType: 'application/pdf' })
    .field('title', 'Course Handbook');
  assert.equal(matRes.status, 201);
  assert.equal(matRes.body.data.category, 'training');
  assert.equal(matRes.body.data.storageKey, undefined);

  // client_training_coordinator books an org user AND an external attendee by name/email.
  const b1 = await ctx.as('trainingCoordA').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    userId: ctx.users.managerA.id,
  });
  assert.equal(b1.status, 201);
  booking1 = b1.body.data;

  const b2 = await ctx.as('trainingCoordA').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    attendeeName: 'Jamie Guest',
    attendeeEmail: 'jamie.guest@example.test',
  });
  assert.equal(b2.status, 201);
  booking2 = b2.body.data;

  // Capacity check (2/2 full -> 409).
  assert.equal((await ctx.as('trainingCoordA').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    attendeeName: 'Overflow', attendeeEmail: 'overflow@example.test',
  })).status, 409);

  // Cannot issue certificate before attendance is recorded (409).
  assert.equal((await ctx.as('trainer').post(`/admin/training-bookings/${booking1.id}/certificate`, {})).status, 409);

  // Assigned trainer records attendance and issues sequential unique certificate numbers.
  const att1 = await ctx.as('trainer').put(`/admin/training-bookings/${booking1.id}/attendance`, { attended: true });
  assert.equal(att1.status, 200);
  assert.equal(att1.body.data.attended, true);

  const att2 = await ctx.as('trainer').put(`/admin/training-bookings/${booking2.id}/attendance`, { attended: true });
  assert.equal(att2.status, 200);

  const cert1 = await ctx.as('trainer').post(`/admin/training-bookings/${booking1.id}/certificate`, {});
  const cert2 = await ctx.as('trainer').post(`/admin/training-bookings/${booking2.id}/certificate`, {});
  assert.equal(cert1.status, 201);
  assert.equal(cert2.status, 201);
  assert.match(cert1.body.data.certificateNumber, /^BC-\d{4}-00001$/);
  assert.match(cert2.body.data.certificateNumber, /^BC-\d{4}-00002$/);
  assert.notEqual(cert1.body.data.certificateNumber, cert2.body.data.certificateNumber);

  // Duplicate certificate for same booking fails (409).
  assert.equal((await ctx.as('trainer').post(`/admin/training-bookings/${booking1.id}/certificate`, {})).status, 409);

  // Coordinator views own org certificates and attendance.
  const clientCerts = await ctx.as('trainingCoordA').get('/client/training/certificates');
  assert.equal(clientCerts.status, 200);
  assert.equal(clientCerts.body.data.length, 2);

  // Dashboards omit 'training' from pendingModules and show accurate counts.
  const adminDash = await ctx.as('admin').get('/admin/dashboard');
  assert.equal(adminDash.body.data.pendingModules, undefined);
  assert.deepEqual(adminDash.body.data.training, { bookings: 2, attended: 2, certificatesIssued: 2 });

  const trainerDash = await ctx.as('trainer').get('/admin/dashboard');
  assert.deepEqual(trainerDash.body.data.training, { bookings: 2, attended: 2, certificatesIssued: 2 });

  const clientDashA = await ctx.as('trainingCoordA').get('/client/dashboard');
  assert.equal(clientDashA.body.data.pendingModules, undefined);
  assert.deepEqual(clientDashA.body.data.training, { bookings: 2, attended: 2, certificatesIssued: 2 });

  const clientDashB = await ctx.as('clientAdminB').get('/client/dashboard');
  assert.deepEqual(clientDashB.body.data.training, { bookings: 0, attended: 0, certificatesIssued: 0 });
});

test('training: trainer limited strictly to assigned sessions and cross-tenant 404 enforced', async () => {
  // Trainer sees ONLY their own session (not otherTrainerSession in same org, not orgBSession).
  const trainerList = await ctx.as('trainer').get('/admin/training-sessions');
  assert.equal(trainerList.status, 200);
  assert.deepEqual(trainerList.body.data.map((s) => s.id), [trainerASession.id]);
  assert.equal((await ctx.as('trainer').get(`/admin/training-sessions/${otherTrainerSession.id}`)).status, 404);
  assert.equal((await ctx.as('trainer').patch(`/admin/training-sessions/${otherTrainerSession.id}`, { location: 'Hijacked' })).status, 404);
  assert.equal((await ctx.as('trainer').get(`/admin/training-sessions/${orgBSession.id}`)).status, 404);

  // Trainer cannot reassign own session to another trainer (403) or create sessions (403).
  assert.equal((await ctx.as('trainer').patch(`/admin/training-sessions/${trainerASession.id}`, { trainerId: otherTrainerUser.id })).status, 403);
  assert.equal((await ctx.as('trainer').post(`/admin/organisations/${ctx.orgs.A.id}/training-sessions`, {
    courseId, startsAt: `${todaySql(12)}T10:00:00Z`,
  })).status, 403);

  // Cross-tenant isolation: client B gets 404 on Org A sessions/bookings and sees 0 Org A certificates.
  assert.equal((await ctx.as('clientAdminB').get(`/client/training/sessions/${trainerASession.id}`)).status, 404);
  assert.equal((await ctx.as('clientAdminB').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    attendeeName: 'Cross Tenant', attendeeEmail: 'x@b.test',
  })).status, 404);
  assert.equal((await ctx.as('clientAdminB').get('/client/training/certificates')).body.data.length, 0);

  // client_training_coordinator cannot book Org B user into Org A session (422) or spoof organisationId (422).
  assert.equal((await ctx.as('trainingCoordA').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    userId: ctx.users.clientAdminB.id,
  })).status, 422);
  assert.equal((await ctx.as('trainingCoordA').get(`/client/training/sessions?organisationId=${ctx.orgs.B.id}`)).status, 422);

  // client_manager can read training but cannot book (403).
  assert.equal((await ctx.as('managerA').get('/client/training/sessions')).status, 200);
  assert.equal((await ctx.as('managerA').post(`/client/training/sessions/${trainerASession.id}/bookings`, {
    attendeeName: 'Nope', attendeeEmail: 'no@a.test',
  })).status, 403);
});
