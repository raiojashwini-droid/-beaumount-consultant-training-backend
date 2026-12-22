'use strict';

// Test harness: MySQL test database (name must end in _test, schema from the Prisma migrations, applied by
// `npm test` before the run). Each test file empties every ct_* table and seeds fresh data, then uses the
// real app and real middleware. Two organisations (A and B) and one user per role.

process.env.NODE_ENV = 'test';

const request = require('supertest');
const bcrypt = require('bcryptjs');
const { createApp } = require('../../src/app');
const { closeDb, assertSafeTestDatabase, onQuery } = require('../../src/config/database');
const db = require('../../src/database/db');
const { newId, nowSql, todaySql } = require('../../src/core/utils');

const PASSWORD = 'TestPassword123';

/** Delete every row from every ct_* table. Refuses unless the connected database name ends in _test. */
async function resetTestDatabase() {
  const current = await db.first(db.sql`SELECT DATABASE() AS db_name`);
  // Hard safety guard: never delete data unless the connected database explicitly ends in _test.
  assertSafeTestDatabase(current?.db_name);

  const tables = await db.query(db.sql`
    SELECT TABLE_NAME AS name FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME LIKE 'ct!_%' ESCAPE '!'`);
  if (!tables.length) {
    throw new Error('The test database has no ct_* tables. Run `npm test` (it applies the Prisma migrations first).');
  }
  // One transaction = one connection, so FOREIGN_KEY_CHECKS applies to every DELETE below.
  await db.transaction(async (tx) => {
    await db.execute(db.sql`SET FOREIGN_KEY_CHECKS = 0`, tx);
    try {
      for (const { name } of tables) {
        if (/^ct_[a-z0-9_]+$/i.test(name)) await db.execute(db.sql`DELETE FROM ${db.id(name)}`, tx);
      }
    } finally {
      await db.execute(db.sql`SET FOREIGN_KEY_CHECKS = 1`, tx);
    }
  });
}

async function setup() {
  await resetTestDatabase();
  const app = createApp();
  const hash = await bcrypt.hash(PASSWORD, 4);
  const t = nowSql();

  const users = {};
  async function addUser(key, userType, staffRole = null, status = 'active') {
    const row = {
      id: newId(), email: `${key.toLowerCase()}@test.example`, full_name: key, password_hash: hash,
      user_type: userType, staff_role: staffRole, status, created_at: t, updated_at: t,
    };
    await db.insert('ct_users', row);
    users[key] = row;
    return row;
  }

  await addUser('superAdmin', 'staff', 'super_admin');
  await addUser('admin', 'staff', 'admin');
  await addUser('consultantA', 'staff', 'consultant'); // assigned to org A only
  await addUser('trainer', 'staff', 'trainer');

  const orgs = {};
  for (const key of ['A', 'B']) {
    orgs[key] = { id: newId(), name: `Org ${key}`, account_reference: `REF-${key}`, status: 'active', created_at: t, updated_at: t };
    await db.insert('ct_organisations', orgs[key]);
  }
  await db.insert('ct_staff_assignments', { id: newId(), organisation_id: orgs.A.id, user_id: users.consultantA.id, created_at: t });

  async function addClient(key, orgKey, role) {
    const u = await addUser(key, 'client');
    await db.insert('ct_memberships', { id: newId(), organisation_id: orgs[orgKey].id, user_id: u.id, role, created_at: t, updated_at: t });
    return u;
  }
  await addClient('clientAdminA', 'A', 'client_admin');
  await addClient('directorA', 'A', 'client_director');
  await addClient('managerA', 'A', 'client_manager');
  await addClient('trainingCoordA', 'A', 'client_training_coordinator');
  await addClient('clientAdminB', 'B', 'client_admin');

  const projects = {};
  const deliverables = {};
  async function addProject(key, orgKey) {
    projects[key] = {
      id: newId(), organisation_id: orgs[orgKey].id, title: `Project ${key}`, status: 'in_progress', progress_percent: 10,
      expected_completion_date: todaySql(10), created_at: t, updated_at: t,
    };
    await db.insert('ct_projects', projects[key]);
  }
  await addProject('A1', 'A'); // managerA is a member
  await addProject('A2', 'A'); // managerA is NOT a member
  await addProject('B1', 'B');
  await db.insert('ct_project_members', { id: newId(), organisation_id: orgs.A.id, project_id: projects.A1.id, user_id: users.managerA.id, created_at: t });

  async function addDeliverable(key, projectKey, status, dueOffset) {
    const p = projects[projectKey];
    deliverables[key] = {
      id: newId(), organisation_id: p.organisation_id, project_id: p.id, title: `Deliverable ${key}`, status,
      due_date: todaySql(dueOffset), created_at: t, updated_at: t,
    };
    await db.insert('ct_deliverables', deliverables[key]);
  }
  await addDeliverable('A1review', 'A1', 'awaiting_client_feedback', 5);
  await addDeliverable('A1overdue', 'A1', 'in_progress', -2);
  await addDeliverable('A2review', 'A2', 'awaiting_client_feedback', 5);
  await addDeliverable('B1review', 'B1', 'awaiting_client_feedback', 5);

  const milestones = { B1: { id: newId(), organisation_id: orgs.B.id, project_id: projects.B1.id, title: 'B milestone', sort_order: 0, created_at: t, updated_at: t } };
  await db.insert('ct_milestones', milestones.B1);

  const tokens = {};
  async function token(key) {
    if (!tokens[key]) {
      const res = await request(app).post('/api/consulting/auth/login').send({ email: users[key].email, password: PASSWORD });
      if (res.status !== 200) throw new Error(`login failed for ${key}: ${res.status} ${JSON.stringify(res.body)}`);
      tokens[key] = res.body.token;
    }
    return tokens[key];
  }

  /** await as('clientAdminA').post('/client/users', body) -> response, sent with that user's bearer token. */
  function as(key) {
    const wrap = (method) => async (path, body) => {
      const req = request(app)[method](`/api/consulting${path}`).set('Authorization', `Bearer ${await token(key)}`);
      return body === undefined ? req : req.send(body);
    };
    return { get: wrap('get'), post: wrap('post'), patch: wrap('patch'), put: wrap('put'), delete: wrap('delete') };
  }

  // `db` is the data-access module (src/database/db.js): db.findOne('ct_users', { id }), db.insert(...), etc.
  return { app, db, onQuery, users, orgs, projects, deliverables, milestones, as, token, PASSWORD, request: () => request(app) };
}

module.exports = { setup, closeDb, PASSWORD };
