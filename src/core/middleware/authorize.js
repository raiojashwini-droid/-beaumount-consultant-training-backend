'use strict';

/**
 * Role-based permissions and tenant scope for the Consulting module.
 * Mirrors docs/consulting-portal/ROLE_PERMISSIONS.md - change both together.
 *
 * Two independent checks happen on every request:
 *  1. requirePermission(): may this ROLE do this kind of thing at all?
 *  2. req.scope (built by attachScope): WHICH organisations' records may this USER touch?
 *     Repositories apply the scope to every query, so a guessed or tampered ID from another
 *     organisation returns 404, never data.
 */

const db = require('../../database/db');
const AppError = require('../errors/AppError');

const STAFF_PERMISSIONS = {
  super_admin: [
    'dashboard.admin', 'org.read', 'org.create', 'org.update', 'org.archive', 'org.users.manage',
    'org.staff.assign', 'staff.read', 'staff.manage', 'project.read', 'project.write',
    'deliverable.read', 'deliverable.write', 'document.read', 'document.write',
    'action.read', 'action.write', 'meeting.read', 'meeting.write',
    'training.course.read', 'training.course.manage', 'training.session.read', 'training.session.create',
    'training.session.manage', 'training.attendance.manage', 'training.certificate.issue',
    'training.assign', 'training.compliance.read',
    'message.read', 'message.write',
    'notification.read',
    'report.read', 'report.training.read', 'report.activity.read',
    'settings.read', 'settings.write', 'preferences.manage',
    'support.read', 'support.write',
    'audit.read',
  ],
  admin: [
    'dashboard.admin', 'org.read', 'org.create', 'org.update', 'org.archive', 'org.users.manage',
    'org.staff.assign', 'staff.read', 'project.read', 'project.write',
    'deliverable.read', 'deliverable.write', 'document.read', 'document.write',
    'action.read', 'action.write', 'meeting.read', 'meeting.write',
    'training.course.read', 'training.course.manage', 'training.session.read', 'training.session.create',
    'training.session.manage', 'training.attendance.manage', 'training.certificate.issue',
    'training.assign', 'training.compliance.read',
    'message.read', 'message.write',
    'notification.read',
    'report.read', 'report.training.read',
    'settings.read', 'settings.write', 'preferences.manage',
    'support.read', 'support.write',
    'audit.read',
  ],
  consultant: [
    'dashboard.admin', 'org.read', 'project.read', 'project.write',
    'deliverable.read', 'deliverable.write', 'document.read', 'document.write',
    'action.read', 'action.write', 'meeting.read', 'meeting.write',
    'training.course.read', 'training.session.read', 'training.compliance.read',
    'message.read', 'message.write',
    'notification.read',
    'report.read', 'report.training.read', 'report.activity.read',
    'preferences.manage', 'support.read', 'support.write',
  ],
  trainer: [
    'dashboard.admin', 'org.read', 'document.read',
    'training.course.read', 'training.session.read', 'training.session.manage',
    'training.attendance.manage', 'training.certificate.issue',
    'training.assign', 'training.compliance.read',
    'notification.read',
    'report.training.read',
    'preferences.manage',
  ],
};

const CLIENT_PERMISSIONS = {
  client_admin: [
    'client.dashboard', 'client.org.read', 'client.users.read', 'client.users.manage',
    'client.projects.read', 'client.deliverables.read', 'client.deliverables.feedback', 'client.deliverables.approve',
    'client.documents.read', 'client.documents.upload', 'client.documents.review', 'client.documents.approve',
    'client.actions.read', 'client.actions.update', 'client.meetings.read',
    'client.training.read', 'client.training.book',
    'client.training.assign', 'client.training.compliance.read',
    'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
    'client.messages.read', 'client.messages.write',
    'client.notifications.read',
    'client.reports.read', 'client.reports.training.read',
    'client.preferences.manage', 'client.support.read', 'client.support.write',
  ],
  client_director: [
    'client.dashboard', 'client.org.read', 'client.users.read',
    'client.projects.read', 'client.deliverables.read', 'client.deliverables.feedback', 'client.deliverables.approve',
    'client.documents.read', 'client.documents.upload', 'client.documents.review', 'client.documents.approve',
    'client.actions.read', 'client.actions.update', 'client.meetings.read',
    'client.training.read', 'client.training.book',
    'client.training.assign', 'client.training.compliance.read',
    'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
    'client.messages.read', 'client.messages.write',
    'client.notifications.read',
    'client.reports.read', 'client.reports.training.read',
    'client.preferences.manage', 'client.support.read', 'client.support.write',
  ],
  client_manager: [
    'client.dashboard', 'client.org.read',
    'client.projects.read', 'client.deliverables.read', 'client.deliverables.feedback',
    'client.documents.read', 'client.documents.upload', 'client.documents.review',
    'client.actions.read', 'client.actions.update', 'client.meetings.read',
    'client.training.read', 'client.training.compliance.read',
    'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
    'client.messages.read', 'client.messages.write',
    'client.notifications.read',
    'client.reports.read',
    'client.preferences.manage', 'client.support.read', 'client.support.write',
  ],
  client_training_coordinator: [
    'client.dashboard', 'client.org.read', 'client.documents.read',
    'client.training.read', 'client.training.book',
    'client.training.assign', 'client.training.compliance.read',
    'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
    'client.notifications.read',
    'client.reports.training.read',
    'client.preferences.manage', 'client.support.read', 'client.support.write',
  ],
  client_learner: [
    'client.dashboard', 'client.org.read',
    'client.training.read',
    'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
    'client.notifications.read',
    'client.preferences.manage', 'client.support.read', 'client.support.write',
  ],
};

const ROLE_PERMISSIONS_SETTING_KEY = 'rbac.role_permissions';
const LOCKED_SUPER_ADMIN_PERMISSIONS = ['dashboard.admin', 'staff.read', 'staff.manage', 'settings.read', 'settings.write'];

const DEFAULT_STAFF_PERMISSIONS = Object.freeze(
  Object.fromEntries(Object.entries(STAFF_PERMISSIONS).map(([role, list]) => [role, Object.freeze([...list])])),
);
const DEFAULT_CLIENT_PERMISSIONS = Object.freeze(
  Object.fromEntries(Object.entries(CLIENT_PERMISSIONS).map(([role, list]) => [role, Object.freeze([...list])])),
);

const ALL_STAFF_PERMISSION_KEYS = new Set(Object.values(DEFAULT_STAFF_PERMISSIONS).flat());
const ALL_CLIENT_PERMISSION_KEYS = new Set(Object.values(DEFAULT_CLIENT_PERMISSIONS).flat());

/**
 * Keys that did not exist (or were withdrawn for a while) before saved overrides recorded `knownPermissions`.
 * Used only to repair overrides saved without that record. Do not extend: newer keys are tracked automatically.
 */
const UNTRACKED_LATER_PERMISSIONS = Object.freeze([
  'training.assign', 'training.compliance.read',
  'client.dashboard',
  'client.training.assign', 'client.training.compliance.read',
  'client.training.self.read', 'client.training.self.complete', 'client.training.certificates.self.read',
]);

/**
 * Keys the saved override could not have decided on, because they were added after it was saved.
 * Roles get their default for these; every other difference from the defaults is the administrator's choice.
 */
function permissionsAddedSince(override, roleType, allKeys) {
  const known = override?.knownPermissions?.[roleType];
  if (Array.isArray(known)) return new Set([...allKeys].filter((p) => !known.includes(p)));
  const saved = new Set(Object.values(override?.[roleType] || {}).flat());
  return new Set(UNTRACKED_LATER_PERMISSIONS.filter((p) => allKeys.has(p) && !saved.has(p)));
}

function sanitizePermissionList(roleType, roleKey, list) {
  const allowed = roleType === 'staff' ? ALL_STAFF_PERMISSION_KEYS : ALL_CLIENT_PERMISSION_KEYS;
  const set = new Set((Array.isArray(list) ? list : []).filter((p) => allowed.has(p)));
  if (roleType === 'staff' && roleKey === 'super_admin') {
    for (const locked of LOCKED_SUPER_ADMIN_PERMISSIONS) set.add(locked);
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b));
}

function applyRolePermissionsOverride(override) {
  const newStaffKeys = permissionsAddedSince(override, 'staff', ALL_STAFF_PERMISSION_KEYS);
  const newClientKeys = permissionsAddedSince(override, 'client', ALL_CLIENT_PERMISSION_KEYS);
  for (const [role, defaults] of Object.entries(DEFAULT_STAFF_PERMISSIONS)) {
    const next = override?.staff && Array.isArray(override.staff[role])
      ? sanitizePermissionList('staff', role, [...override.staff[role], ...defaults.filter((p) => newStaffKeys.has(p))])
      : [...defaults];
    STAFF_PERMISSIONS[role] = next;
  }
  for (const [role, defaults] of Object.entries(DEFAULT_CLIENT_PERMISSIONS)) {
    const next = override?.client && Array.isArray(override.client[role])
      ? sanitizePermissionList('client', role, [...override.client[role], ...defaults.filter((p) => newClientKeys.has(p))])
      : [...defaults];
    CLIENT_PERMISSIONS[role] = next;
  }
}

function getRolePermissionsSnapshot() {
  return {
    staff: Object.fromEntries(Object.entries(STAFF_PERMISSIONS).map(([role, list]) => [role, [...list]])),
    client: Object.fromEntries(Object.entries(CLIENT_PERMISSIONS).map(([role, list]) => [role, [...list]])),
    // Lets a later release tell "added since this was saved" from "removed by an administrator".
    knownPermissions: { staff: [...ALL_STAFF_PERMISSION_KEYS], client: [...ALL_CLIENT_PERMISSION_KEYS] },
  };
}

async function loadRolePermissionsFromDb() {
  try {
    const row = await db.findOne('ct_settings', { key: ROLE_PERMISSIONS_SETTING_KEY });
    if (!row?.value_json) {
      applyRolePermissionsOverride(null);
      return;
    }
    const parsed = JSON.parse(row.value_json);
    applyRolePermissionsOverride(parsed);
  } catch (err) {
    console.warn('[rbac] failed to load role permission overrides; using defaults:', err.message);
    applyRolePermissionsOverride(null);
  }
}

function permissionsFor(principal) {
  if (!principal) return [];
  if (principal.userType === 'staff') return STAFF_PERMISSIONS[principal.staffRole] || [];
  if (principal.userType === 'client') return CLIENT_PERMISSIONS[principal.clientRole] || [];
  return [];
}

function hasPermission(principal, permission) {
  return permissionsFor(principal).includes(permission);
}

/** Route guard: the principal must hold ALL listed permissions. */
function requirePermission(...permissions) {
  return (req, res, next) => {
    if (!req.principal) return next(AppError.unauthenticated());
    const granted = permissionsFor(req.principal);
    if (!permissions.every((p) => granted.includes(p))) return next(AppError.forbidden());
    return next();
  };
}

/** Route guard: only staff may use /api/consulting/admin; only clients may use /api/consulting/client. */
function requireUserType(userType) {
  return (req, res, next) => {
    if (!req.principal) return next(AppError.unauthenticated());
    if (req.principal.userType !== userType) return next(AppError.forbidden());
    return next();
  };
}

/**
 * Scope shape:
 *   { all: true }                                  - super_admin, admin: every organisation
 *   { all: false, organisationIds: [...] }         - consultant/trainer: assigned organisations only
 *   { all: false, organisationIds: [own],          - client users: their own organisation only
 *     clientUserId, restrictToProjectMembership,     client_manager additionally limited to their projects;
 *     restrictToSelfTraining }                       client_learner additionally limited to own training records
 */
async function buildScope(principal) {
  if (principal.userType === 'staff') {
    if (principal.staffRole === 'super_admin' || principal.staffRole === 'admin') return { all: true };
    const rows = await db.findMany('ct_staff_assignments', { user_id: principal.id }, null, { columns: ['organisation_id'] });
    return { all: false, organisationIds: rows.map((r) => r.organisation_id) };
  }
  return {
    all: false,
    organisationIds: [principal.organisationId],
    clientUserId: principal.id,
    restrictToProjectMembership: principal.clientRole === 'client_manager',
    restrictToSelfTraining: principal.clientRole === 'client_learner',
  };
}

async function attachScope(req, res, next) {
  req.scope = await buildScope(req.principal);
  next();
}

function scopeIncludes(scope, organisationId) {
  return scope.all || scope.organisationIds.includes(organisationId);
}

/** Throws 404 (not 403) so another organisation's existence is never confirmed. */
function assertOrgInScope(scope, organisationId) {
  if (!organisationId || !scopeIncludes(scope, organisationId)) throw AppError.notFound();
}

/**
 * SQL condition limiting a query to the organisations in scope (column defaults to organisation_id).
 * Admin scope -> no restriction; an empty scope matches nothing, never everything.
 */
function orgScope(scope, column = 'organisation_id') {
  if (scope.all) return db.sql`1 = 1`;
  return db.inList(column, scope.organisationIds);
}

module.exports = {
  STAFF_PERMISSIONS,
  CLIENT_PERMISSIONS,
  DEFAULT_STAFF_PERMISSIONS,
  DEFAULT_CLIENT_PERMISSIONS,
  ROLE_PERMISSIONS_SETTING_KEY,
  LOCKED_SUPER_ADMIN_PERMISSIONS,
  sanitizePermissionList,
  applyRolePermissionsOverride,
  getRolePermissionsSnapshot,
  loadRolePermissionsFromDb,
  permissionsFor,
  hasPermission,
  requirePermission,
  requireUserType,
  buildScope,
  attachScope,
  scopeIncludes,
  assertOrgInScope,
  orgScope,
};
