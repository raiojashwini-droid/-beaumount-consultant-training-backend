'use strict';

/**
 * Beaumont staff accounts for the Consulting module, and staff-to-organisation assignments.
 * Staff accounts are separate from the existing platform's staff/HR records: this module never reads those.
 */

const db = require('../../../database/db');
const AppError = require('../../../core/errors/AppError');
const { audit } = require('../../../core/middleware/auditLogger');
const mail = require('../../../core/mail');
const { newId, nowSql, toDto } = require('../../../core/utils');
const { createInviteToken, inviteResponse } = require('../auth/token.service');

const { sql } = db;
const USER_COLUMNS = ['id', 'email', 'full_name', 'job_title', 'phone', 'user_type', 'staff_role', 'status', 'last_login_at', 'created_at'];
const toApi = (row) => toDto(row, USER_COLUMNS);

/** Consultants and trainers are assigned to organisations; admins already see every organisation. `trx` is optional. */
async function assertAssignableStaff(trx, userId) {
  const user = await db.findOne('ct_users', { id: userId, user_type: 'staff' }, trx);
  if (!user || user.status === 'deactivated' || !['consultant', 'trainer', 'admin', 'super_admin'].includes(user.staff_role)) {
    throw AppError.validation([{ field: 'body.userId', message: 'Must be an active Beaumont staff member' }]);
  }
  return user;
}

/** A project or deliverable consultant must be active staff: an admin, or assigned to the organisation. */
async function assertProjectConsultant(trx, organisationId, consultantId) {
  if (!consultantId) return;
  const user = await db.findOne('ct_users', { id: consultantId, user_type: 'staff', status: 'active' }, trx);
  const ok = user && (['admin', 'super_admin'].includes(user.staff_role)
    || (await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: consultantId }, trx)));
  if (!ok) {
    throw AppError.validation([{ field: 'body.consultantId', message: 'Must be active Beaumont staff assigned to this organisation' }]);
  }
}

async function ensureAssignment(trx, organisationId, userId, createdBy) {
  const exists = await db.findOne('ct_staff_assignments', { organisation_id: organisationId, user_id: userId }, trx);
  if (exists) return;
  await db.insert('ct_staff_assignments', {
    id: newId(),
    organisation_id: organisationId,
    user_id: userId,
    created_by: createdBy,
    created_at: nowSql(),
  }, trx);
}

async function listStaff() {
  const rows = await db.findMany('ct_users', { user_type: 'staff' }, null, { orderBy: sql`full_name ASC` });
  return rows.map(toApi);
}

async function createStaff(req, body) {
  if (await db.findOne('ct_users', { email: body.email })) throw AppError.conflict('A user with this email already exists');
  const id = newId();
  const now = nowSql();
  const invite = await db.transaction(async (trx) => {
    await db.insert('ct_users', {
      id,
      email: body.email,
      full_name: body.fullName,
      job_title: body.jobTitle ?? null,
      phone: body.phone ?? null,
      user_type: 'staff',
      staff_role: body.staffRole,
      status: 'invited',
      created_at: now,
      updated_at: now,
    }, trx);
    const created = await createInviteToken(trx, id);
    await audit(req, { action: 'staff.invited', entityType: 'user', entityId: id, metadata: { staffRole: body.staffRole } }, trx);
    return created;
  });
  const sent = await mail.sendInviteEmail({ to: body.email, token: invite.raw });
  const user = await db.findOne('ct_users', { id });
  return { user: toApi(user), invite: inviteResponse(invite, { delivery: sent.transport }) };
}

async function updateStaff(req, userId, body) {
  if (userId === req.principal.id) throw AppError.forbidden('You cannot change your own role or status');
  const user = await db.findOne('ct_users', { id: userId, user_type: 'staff' });
  if (!user) throw AppError.notFound();
  if (body.status === 'active' && !user.password_hash) throw AppError.conflict('This user has not accepted their invitation yet');

  const patch = { updated_at: nowSql() };
  if (body.staffRole) patch.staff_role = body.staffRole;
  if (body.status) patch.status = body.status;
  if (body.fullName) patch.full_name = body.fullName;
  if (body.jobTitle !== undefined) patch.job_title = body.jobTitle;
  if (body.phone !== undefined) patch.phone = body.phone;
  // Role or status change revokes existing sessions.
  if (body.staffRole || body.status) patch.token_version = user.token_version + 1;

  await db.transaction(async (trx) => {
    await db.update('ct_users', { id: userId }, patch, trx);
    await audit(req, {
      action: 'staff.updated',
      entityType: 'user',
      entityId: userId,
      metadata: { from: { role: user.staff_role, status: user.status }, to: { role: body.staffRole, status: body.status } },
    }, trx);
  });
  return toApi(await db.findOne('ct_users', { id: userId }));
}

async function listAssignments(organisationId) {
  const rows = await db.query(sql`
    SELECT a.id, a.user_id, u.full_name, u.email, u.staff_role, a.created_at
    FROM ct_staff_assignments a
    JOIN ct_users u ON u.id = a.user_id
    WHERE a.organisation_id = ${organisationId}
    ORDER BY u.full_name ASC`);
  return rows.map((r) => toDto(r, ['id', 'user_id', 'full_name', 'email', 'staff_role', 'created_at']));
}

async function addAssignment(req, organisationId, userId) {
  await db.transaction(async (trx) => {
    await assertAssignableStaff(trx, userId);
    await ensureAssignment(trx, organisationId, userId, req.principal.id);
    await audit(req, { action: 'staff.assigned', organisationId, entityType: 'user', entityId: userId }, trx);
  });
  return listAssignments(organisationId);
}

async function removeAssignment(req, organisationId, userId) {
  const org = await db.findOne('ct_organisations', { id: organisationId });
  if (org?.assigned_consultant_id === userId) {
    throw AppError.conflict('This is the lead consultant. Change the organisation\'s assigned consultant first.');
  }
  const removed = await db.remove('ct_staff_assignments', { organisation_id: organisationId, user_id: userId });
  if (!removed) throw AppError.notFound();
  await audit(req, { action: 'staff.unassigned', organisationId, entityType: 'user', entityId: userId });
}

module.exports = {
  assertAssignableStaff,
  assertProjectConsultant,
  ensureAssignment,
  listStaff,
  createStaff,
  updateStaff,
  listAssignments,
  addAssignment,
  removeAssignment,
};
