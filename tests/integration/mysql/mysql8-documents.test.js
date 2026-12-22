'use strict';

/**
 * Guarded MySQL 8.x integration test suite (Developer 3 — D3-MP4).
 *
 * SAFETY:
 *  - Skips automatically unless MYSQL_TEST_URL is explicitly provided.
 *  - Refuses to execute against MariaDB or any non-8.x MySQL server.
 *  - Refuses to execute against any database whose name does not indicate a dedicated test DB
 *    (must contain "test" or "tmp").
 *  - Uses isolated UUID test records and a temporary STORAGE_ROOT, and deletes only its own
 *    created rows in teardown (never drops/truncates shared tables).
 *
 * Usage (once a clean, migrated MySQL 8.x test database is available):
 *   MYSQL_TEST_URL="mysql://<user>:<pass>@127.0.0.1:3306/beaumont_test" \
 *     node --test tests/integration/mysql/mysql8-documents.test.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');
const request = require('supertest');

const MYSQL_TEST_URL = process.env.MYSQL_TEST_URL || '';
const SKIP_REASON = MYSQL_TEST_URL
  ? false
  : 'MYSQL_TEST_URL is not configured (set it to an approved, migrated MySQL 8.x test database)';

const EXPECTED_TABLES = [
  'ct_folders',
  'ct_documents',
  'ct_document_versions',
  'ct_document_reviews',
  'ct_actions',
  'ct_action_documents',
  'ct_meetings',
  'ct_meeting_attendees',
  'ct_project_updates',
  'ct_project_tasks',
  'ct_mfa_recovery_codes',
  'ct_courses',
  'ct_training_sessions',
  'ct_session_materials',
  'ct_training_bookings',
  'ct_attendance',
  'ct_certificates',
  'ct_message_threads',
  'ct_messages',
  'ct_message_reads',
  'ct_notifications',
];

function parseTestDbUrl(rawUrl) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'mysql:') {
    throw new Error('MYSQL_TEST_URL must use mysql:// protocol');
  }
  const database = url.pathname.replace(/^\//, '');
  if (!database || !/(test|tmp)/i.test(database)) {
    throw new Error(`Refusing to run MySQL 8 tests against non-test database name: "${database}"`);
  }
  return {
    host: url.hostname,
    port: Number(url.port || 3306),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database,
  };
}

let db;
let app;
let storageDir;
let prevStorageRoot;
let prevEnv;
const created = {
  orgIds: [],
  userIds: [],
  projectIds: [],
  deliverableIds: [],
  folderIds: [],
  documentIds: [],
};

const PASSWORD = 'MysqlTestPassword123';
const tokens = {};
const ids = {};

function pdf(label) {
  return Buffer.from(`%PDF-1.4\n(${label})\n%%EOF\n`, 'utf8');
}

function nowSql() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

async function login(email) {
  if (!tokens[email]) {
    const res = await request(app).post('/api/consulting/auth/login').send({ email, password: PASSWORD });
    assert.equal(res.status, 200, `Login failed for ${email}: ${res.status}`);
    tokens[email] = res.body.token;
  }
  return tokens[email];
}

function as(email) {
  const req = async (method, route) => request(app)[method](`/api/consulting${route}`).set('Authorization', `Bearer ${await login(email)}`);
  return {
    get: async (route) => req('get', route),
    post: async (route, body) => (body === undefined ? req('post', route) : (await req('post', route)).send(body)),
    patch: async (route, body) => (await req('patch', route)).send(body),
    delete: async (route) => req('delete', route),
    upload: async (route, { buffer, filename, contentType = 'application/pdf', fields = {} }) => {
      const r = await req('post', route);
      for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined && v !== null) r.field(k, String(v));
      }
      if (buffer !== undefined) r.attach('file', buffer, { filename, contentType });
      return r;
    },
    download: async (route) => (await req('get', route)).buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    }),
  };
}

if (!SKIP_REASON) {
  before(async () => {
    const cfg = parseTestDbUrl(MYSQL_TEST_URL);
    prevEnv = {
      DB_HOST: process.env.DB_HOST,
      DB_PORT: process.env.DB_PORT,
      DB_USER: process.env.DB_USER,
      DB_PASSWORD: process.env.DB_PASSWORD,
      DB_NAME: process.env.DB_NAME,
      NODE_ENV: process.env.NODE_ENV,
      JWT_SECRET: process.env.JWT_SECRET,
    };
    prevStorageRoot = process.env.STORAGE_ROOT;
    storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaumont-mysql8-test-'));

    process.env.DB_HOST = cfg.host;
    process.env.DB_PORT = String(cfg.port);
    process.env.DB_USER = cfg.user;
    process.env.DB_PASSWORD = cfg.password;
    process.env.DB_NAME = cfg.database;
    process.env.NODE_ENV = 'test';
    process.env.STORAGE_ROOT = storageDir;
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'mysql8-test-secret-01234567890123456789';
    // The backend's single Prisma client connects here (its own guard also requires a name ending in _test).
    process.env.TEST_DATABASE_URL = MYSQL_TEST_URL;
    db = require('../../../src/database/db');

    const versionRow = await db.first(db.sql`SELECT VERSION() AS version, DATABASE() AS db`);
    const version = String(versionRow?.version || '');
    if (/mariadb/i.test(version) || !/^8\./.test(version)) {
      throw new Error(`Refusing to run: expected MySQL 8.x, got "${version}"`);
    }

    // Point backend singleton db module at the approved test DB.
    const { createApp } = require('../../../src/app');
    app = createApp();

    const crypto = require('node:crypto');
    const hash = await bcrypt.hash(PASSWORD, 4);
    const t = nowSql();
    const runTag = crypto.randomUUID().slice(0, 8);

    ids.orgA = crypto.randomUUID();
    ids.orgB = crypto.randomUUID();
    ids.adminEmail = `mysql-admin-${runTag}@test.example`;
    ids.clientAEmail = `mysql-client-a-${runTag}@test.example`;
    ids.clientBEmail = `mysql-client-b-${runTag}@test.example`;
    ids.adminId = crypto.randomUUID();
    ids.clientAId = crypto.randomUUID();
    ids.clientBId = crypto.randomUUID();
    ids.projectA = crypto.randomUUID();
    ids.deliverableA = crypto.randomUUID();

    await db.insert('ct_organisations', [
      { id: ids.orgA, name: `MySQL Test Org A ${runTag}`, account_reference: `MT-A-${runTag}`, status: 'active', created_at: t, updated_at: t },
      { id: ids.orgB, name: `MySQL Test Org B ${runTag}`, account_reference: `MT-B-${runTag}`, status: 'active', created_at: t, updated_at: t },
    ]);
    created.orgIds.push(ids.orgA, ids.orgB);

    await db.insert('ct_users', [
      { id: ids.adminId, email: ids.adminEmail, full_name: 'MySQL Admin', password_hash: hash, user_type: 'staff', staff_role: 'admin', status: 'active', created_at: t, updated_at: t },
      { id: ids.clientAId, email: ids.clientAEmail, full_name: 'MySQL Client A', password_hash: hash, user_type: 'client', staff_role: null, status: 'active', created_at: t, updated_at: t },
      { id: ids.clientBId, email: ids.clientBEmail, full_name: 'MySQL Client B', password_hash: hash, user_type: 'client', staff_role: null, status: 'active', created_at: t, updated_at: t },
    ]);
    created.userIds.push(ids.adminId, ids.clientAId, ids.clientBId);

    await db.insert('ct_memberships', [
      { id: crypto.randomUUID(), organisation_id: ids.orgA, user_id: ids.clientAId, role: 'client_admin', created_at: t, updated_at: t },
      { id: crypto.randomUUID(), organisation_id: ids.orgB, user_id: ids.clientBId, role: 'client_admin', created_at: t, updated_at: t },
    ]);

    await db.insert('ct_projects', {
      id: ids.projectA, organisation_id: ids.orgA, title: `MySQL Project A ${runTag}`, status: 'in_progress', progress_percent: 25, created_at: t, updated_at: t,
    });
    created.projectIds.push(ids.projectA);

    await db.insert('ct_deliverables', {
      id: ids.deliverableA, organisation_id: ids.orgA, project_id: ids.projectA, title: `MySQL Deliverable A ${runTag}`, status: 'awaiting_client_feedback', created_at: t, updated_at: t,
    });
    created.deliverableIds.push(ids.deliverableA);
  });

  after(async () => {
    try {
      if (db && created.orgIds.length) {
        await db.remove('ct_notifications', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_document_reviews', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_deliverable_feedback', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_document_versions', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_documents', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_folders', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_deliverables', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_projects', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_memberships', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_audit_log', { organisation_id: created.orgIds }).catch(() => {});
        await db.remove('ct_audit_log', { actor_user_id: created.userIds }).catch(() => {});
        await db.remove('ct_organisations', { id: created.orgIds }).catch(() => {});
        await db.remove('ct_users', { id: created.userIds }).catch(() => {});
      }
      const { closeDb } = require('../../../src/config/database');
      await closeDb().catch(() => {});
    } finally {
      if (storageDir) fs.rmSync(storageDir, { recursive: true, force: true });
      if (prevStorageRoot === undefined) delete process.env.STORAGE_ROOT;
      else process.env.STORAGE_ROOT = prevStorageRoot;
      if (prevEnv) {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    }
  });
}

test('mysql8: all expected tables exist with PKs, FKs, UNIQUE constraints and InnoDB utf8mb4', { skip: SKIP_REASON }, async () => {
  const tbls = await db.query(db.raw("SELECT TABLE_NAME, ENGINE, TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()"));
  const byName = new Map(tbls.map((t) => [t.TABLE_NAME, t]));
  for (const name of EXPECTED_TABLES) {
    assert.ok(byName.has(name), `Missing table ${name}`);
    assert.equal(byName.get(name).ENGINE, 'InnoDB');
    assert.match(String(byName.get(name).TABLE_COLLATION), /^utf8mb4_/);
  }
  const pks = await db.query(db.raw("SELECT TABLE_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'PRIMARY KEY'"));
  const pkSet = new Set(pks.map((r) => r.TABLE_NAME));
  for (const name of ['ct_folders', 'ct_documents', 'ct_document_versions']) {
    assert.ok(pkSet.has(name), `Missing PRIMARY KEY on ${name}`);
  }
  const fks = await db.query(db.raw("SELECT TABLE_NAME, CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND CONSTRAINT_TYPE = 'FOREIGN KEY' AND TABLE_NAME IN ('ct_folders','ct_documents','ct_document_versions')"));
  assert.ok(fks.length >= 13, `Expected >=13 foreign keys across document tables, found ${fks.length}`);
  const uqs = await db.query(db.raw("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'ct_document_versions' AND NON_UNIQUE = 0"));
  const uqNames = new Set(uqs.map((r) => r.INDEX_NAME));
  assert.ok(uqNames.has('ct_document_versions_storage_key_key'));
  assert.ok(uqNames.has('ct_document_versions_document_id_version_number_key'));
});

test('mysql8: folders, utf8mb4 names, LIKE ESCAPE !, upload, BIGINT size, DATETIME(3), versioning & concurrency', { skip: SKIP_REASON }, async () => {
  const admin = as(ids.adminEmail);
  const f1 = await admin.post(`/admin/organisations/${ids.orgA}/folders`, { name: 'Policies 100%_! 📁' });
  assert.equal(f1.status, 201);
  const search = await admin.get(`/admin/organisations/${ids.orgA}/folders?search=${encodeURIComponent('100%_!')}`);
  assert.equal(search.status, 200);
  assert.ok(search.body.data.some((f) => f.id === f1.body.data.id));

  const payload = pdf('mysql8-v1');
  const up = await admin.upload(`/admin/organisations/${ids.orgA}/documents`, {
    buffer: payload,
    filename: 'Policy_100%.pdf',
    fields: { folderId: f1.body.data.id, projectId: ids.projectA, deliverableId: ids.deliverableA, visibility: 'shared' },
  });
  assert.equal(up.status, 201);
  assert.equal(up.body.data.sizeBytes, payload.length);
  assert.equal(up.body.data.storageKey, undefined);
  assert.match(up.body.data.createdAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);

  const docId = up.body.data.id;
  const [v2a, v2b] = await Promise.all([
    admin.upload(`/admin/documents/${docId}/versions`, { buffer: pdf('mysql8-race-a'), filename: 'v2a.pdf' }),
    admin.upload(`/admin/documents/${docId}/versions`, { buffer: pdf('mysql8-race-b'), filename: 'v2b.pdf' }),
  ]);
  assert.ok([v2a.status, v2b.status].every((s) => s === 201 || s === 409));
  assert.ok([v2a.status, v2b.status].includes(201));

  // Cross-tenant isolation on MySQL 8.
  const clientB = as(ids.clientBEmail);
  assert.equal((await clientB.get(`/client/documents/${docId}`)).status, 404);
  assert.equal((await clientB.download(`/client/documents/${docId}/download`)).status, 404);
  assert.equal((await clientB.get(`/client/folders/${f1.body.data.id}`)).status, 404);
});
