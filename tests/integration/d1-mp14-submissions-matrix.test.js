'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mp14-'));
process.env.STORAGE_ROOT = storageDir;

const { newId, nowSql, todaySql } = require('../../src/core/utils');
const { setup, closeDb } = require('../helpers/setup');

let ctx;
let learnerA;
let assignmentA;
let assignmentB;
const courses = {};
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

async function addLearner(key, orgId) {
  const t = nowSql();
  const row = {
    id: newId(), email: `${key.toLowerCase()}-mp14@test.example`, full_name: key,
    password_hash: ctx.users.clientAdminA.password_hash, user_type: 'client', staff_role: null,
    status: 'active', created_at: t, updated_at: t,
  };
  await ctx.db.insert('ct_users', row);
  await ctx.db.insert('ct_memberships', {
    id: newId(), organisation_id: orgId, user_id: row.id, role: 'client_learner', created_at: t, updated_at: t,
  });
  ctx.users[key] = row;
  return row;
}

async function assign(orgKey, courseId, userId, assignmentType = 'mandatory') {
  const res = await ctx.as('admin').post(`/admin/organisations/${ctx.orgs[orgKey].id}/training-assignments`, {
    courseId, userIds: [userId], assignmentType,
  });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body.data.created[0].id;
}

async function submit(userKey, assignmentId, { buffer = PDF, filename = 'work.pdf', note } = {}) {
  let req = ctx.request()
    .post(`/api/consulting/client/training/my-assignments/${assignmentId}/submissions`)
    .set('Authorization', `Bearer ${await ctx.token(userKey)}`);
  if (note) req = req.field('note', note);
  return req.attach('file', buffer, { filename, contentType: 'application/pdf' });
}

const mine = (id) => `/client/training/my-assignments/${id}/submissions`;
const storedFiles = () => fs.readdirSync(storageDir, { recursive: true }).filter((f) => String(f).endsWith('.pdf')).length;

before(async () => {
  ctx = await setup();
  learnerA = await addLearner('learnerA', ctx.orgs.A.id);
  await addLearner('learnerA2', ctx.orgs.A.id);
  await addLearner('learnerB', ctx.orgs.B.id);
  await ctx.db.insert('ct_staff_assignments', {
    id: newId(), organisation_id: ctx.orgs.A.id, user_id: ctx.users.trainer.id, created_at: nowSql(),
  });
  for (const title of ['=Alpha course', 'Beta course']) {
    const res = await ctx.as('admin').post('/admin/courses', { title, status: 'active' });
    assert.equal(res.status, 201);
    courses[title.includes('Alpha') ? 'alpha' : 'beta'] = res.body.data.id;
  }
  assignmentA = await assign('A', courses.alpha, learnerA.id);
  assignmentB = await assign('B', courses.alpha, ctx.users.learnerB.id);
});

after(async () => {
  await closeDb();
  fs.rmSync(storageDir, { recursive: true, force: true });
});

test('learner submits work once; it stays private and the trainer is notified', async () => {
  const empty = await ctx.as('learnerA').get(mine(assignmentA));
  assert.deepEqual(empty.body.data, { items: [], submitBlockedReason: null, canSubmit: true });

  const bad = await submit('learnerA', assignmentA, { buffer: Buffer.from('MZ-not-a-pdf'), filename: 'work.exe' });
  assert.equal(bad.status, 422);

  const res = await submit('learnerA', assignmentA, { note: 'First try' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const item = res.body.data.items[0];
  assert.equal(item.submissionNumber, 1);
  assert.equal(item.status, 'submitted');
  assert.equal(item.note, 'First try');
  assert.equal(item.isLate, false);
  assert.equal(res.body.data.canSubmit, false);
  assert.doesNotMatch(JSON.stringify(res.body), /storage|sha256/i);

  const again = await submit('learnerA', assignmentA);
  assert.equal(again.status, 409);
  assert.equal(storedFiles(), 1);

  const docs = await ctx.as('clientAdminA').get('/client/documents');
  assert.equal(docs.body.data.length, 0);
  const note = await ctx.db.findOne('ct_notifications', { user_id: ctx.users.trainer.id, type: 'training.submission_received' });
  assert.equal(note.source_id, item.id);
});

test('other learners, other organisations and unassigned staff cannot reach a submission', async () => {
  const id = (await ctx.as('learnerA').get(mine(assignmentA))).body.data.items[0].id;
  for (const key of ['learnerA2', 'learnerB', 'clientAdminA']) {
    assert.equal((await ctx.as(key).get(mine(assignmentA))).status, 404, key);
    assert.equal((await submit(key, assignmentA)).status, 404, key);
    assert.equal((await ctx.as(key).get(`/client/training/my-submissions/${id}/download`)).status, 404, key);
  }
  assert.equal((await ctx.as('learnerA').get(`/client/training/assignments/${assignmentA}/submissions`)).status, 403);
  assert.equal((await ctx.as('managerA').get(`/client/training/assignments/${assignmentA}/submissions`)).status, 403);
  assert.equal((await ctx.as('clientAdminB').get(`/client/training/assignments/${assignmentA}/submissions`)).status, 404);
  const own = await ctx.as('clientAdminA').get(`/client/training/assignments/${assignmentA}/submissions`);
  assert.equal(own.status, 200);
  assert.equal(own.body.data.items.length, 1);

  const b = await submit('learnerB', assignmentB);
  assert.equal(b.status, 201);
  const bId = b.body.data.items[0].id;
  assert.equal((await ctx.as('trainer').get(`/admin/training-submissions/${bId}/download`)).status, 404);
  assert.equal((await ctx.as('trainer').post(`/admin/training-submissions/${bId}/review`, { decision: 'approved' })).status, 404);
  assert.equal((await ctx.as('trainer').get(`/admin/training-assignments/${assignmentB}/submissions`)).status, 404);
  const queue = await ctx.as('trainer').get('/admin/training-submissions?status=submitted');
  assert.deepEqual(queue.body.data.map((s) => s.id), [id]);
});

test('review: changes requested then resubmission then approval; decisions are final', async () => {
  const first = (await ctx.as('trainer').get(`/admin/training-assignments/${assignmentA}/submissions`)).body.data.items[0];
  const file = await ctx.as('trainer').get(`/admin/training-submissions/${first.id}/download`);
  assert.equal(file.status, 200);
  assert.match(file.headers['content-disposition'], /attachment/);
  assert.deepEqual(Buffer.from(file.body), PDF);

  const url = `/admin/training-submissions/${first.id}/review`;
  assert.equal((await ctx.as('consultantA').post(url, { decision: 'approved' })).status, 403);
  assert.equal((await ctx.as('trainer').post(url, { decision: 'changes_requested' })).status, 422);
  const changes = await ctx.as('trainer').post(url, { decision: 'changes_requested', feedback: 'Add section 2' });
  assert.equal(changes.status, 200, JSON.stringify(changes.body));
  assert.equal((await ctx.as('trainer').post(url, { decision: 'approved' })).status, 409);

  const seen = (await ctx.as('learnerA').get(mine(assignmentA))).body.data;
  assert.equal(seen.items[0].feedback, 'Add section 2');
  assert.equal(seen.canSubmit, true);

  // Two simultaneous uploads: only one is stored.
  const results = await Promise.all([submit('learnerA', assignmentA), submit('learnerA', assignmentA)]);
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  assert.equal(storedFiles(), 3); // two for learner A, one for learner B

  const second = (await ctx.as('learnerA').get(mine(assignmentA))).body.data.items[0];
  assert.equal(second.submissionNumber, 2);
  assert.equal((await ctx.as('trainer').post(`/admin/training-submissions/${second.id}/review`, { decision: 'approved' })).status, 200);
  assert.equal((await submit('learnerA', assignmentA)).status, 409);
  const notes = await ctx.db.findMany('ct_notifications', { user_id: learnerA.id, type: 'training.submission_reviewed' });
  assert.equal(notes.length, 2);
});

test('late flag, cancelled assignments, and REQUIRE_CLEAN_SCAN', async () => {
  const id = await assign('A', courses.beta, ctx.users.learnerA2.id, 'optional');
  await ctx.db.update('ct_training_assignments', { id }, { due_date: todaySql(-1), assignment_date: todaySql(-5) });
  const late = await submit('learnerA2', id);
  assert.equal(late.body.data.items[0].isLate, true);

  process.env.REQUIRE_CLEAN_SCAN = 'true';
  try {
    const blocked = await ctx.as('learnerA2').get(`/client/training/my-submissions/${late.body.data.items[0].id}/download`);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.error.code, 'SCAN_REQUIRED');
  } finally {
    delete process.env.REQUIRE_CLEAN_SCAN;
  }

  const cancelled = await assign('A', courses.beta, learnerA.id);
  await ctx.as('admin').post(`/admin/training-assignments/${cancelled}/cancel`, { reason: 'Not needed' });
  assert.equal((await submit('learnerA', cancelled)).status, 409);
});

test('matrix: learners x courses with states, tenant isolation and pagination', async () => {
  const base = '/admin/training-compliance/matrix';
  assert.equal((await ctx.as('admin').get(base)).status, 422);
  const res = await ctx.as('admin').get(`${base}?organisationId=${ctx.orgs.A.id}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.courses.map((c) => c.id), [courses.alpha, courses.beta]);
  const row = (name) => res.body.data.rows.find((r) => r.learner.fullName === name);
  // The cancelled Beta assignment is not a cell.
  assert.deepEqual(row('learnerA').cells.map((c) => [c.courseId, c.state]), [[courses.alpha, 'not_started']]);
  assert.deepEqual(row('learnerA2').cells.map((c) => [c.courseId, c.state, c.assignmentType]), [[courses.beta, 'overdue', 'optional']]);
  assert.equal(row('learnerB'), undefined);

  // Optional work is in the matrix but still not in the mandatory compliance totals.
  const overview = await ctx.as('admin').get(`/admin/training-compliance/overview?organisationId=${ctx.orgs.A.id}`);
  assert.equal(overview.body.data.mandatory.applicable, 1);

  const one = await ctx.as('admin').get(`${base}?organisationId=${ctx.orgs.A.id}&courseId=${courses.beta}&search=learnerA2&pageSize=1`);
  assert.equal(one.body.data.courses.length, 1);
  assert.equal(one.body.meta.total, 1);

  assert.equal((await ctx.as('trainer').get(`${base}?organisationId=${ctx.orgs.B.id}`)).status, 404);
  const client = '/client/training/compliance/matrix';
  const own = await ctx.as('clientAdminB').get(client);
  assert.deepEqual(own.body.data.rows.filter((r) => r.cells.length).map((r) => r.learner.fullName), ['learnerB']);
  assert.equal((await ctx.as('clientAdminB').get(`${client}?organisationId=${ctx.orgs.A.id}`)).status, 422);
  assert.equal((await ctx.as('managerA').get(client)).status, 403);
  assert.equal((await ctx.as('learnerA').get(client)).status, 403);
});

test('matrix exports: CSV is injection-safe, XLSX and PDF download, wide PDFs are refused', async () => {
  const url = `/admin/training-compliance/matrix?organisationId=${ctx.orgs.A.id}`;
  const csv = await ctx.as('admin').get(`${url}&format=csv`);
  assert.equal(csv.status, 200);
  assert.match(csv.text.split('\r\n')[0], /^Learner,Email,'=Alpha course,Beta course$/);
  assert.match(csv.text, /learnerA2,[^,]+,Not assigned,Overdue \(due /);
  assert.equal((await ctx.as('admin').get(`${url}&format=xlsx`)).status, 200);
  assert.equal((await ctx.as('admin').get(`${url}&format=pdf`)).status, 200);

  for (let i = 0; i < 9; i += 1) {
    const c = await ctx.as('admin').post('/admin/courses', { title: `Extra ${i}`, status: 'active' });
    await assign('A', c.body.data.id, learnerA.id);
  }
  assert.equal((await ctx.as('admin').get(`${url}&format=pdf`)).status, 422);
  assert.equal((await ctx.as('admin').get(`${url}&format=csv`)).status, 200);
});
