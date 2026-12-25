'use strict';

const { z, uuid, isoDate, pagination, idParam } = require('../common.validation');
const C = require('../../../core/constants/consulting');

const ASSIGNMENT_TYPES = Object.freeze(['mandatory', 'optional']);
const PRIORITIES = Object.freeze(['low', 'normal', 'high', 'urgent']);
// Effective statuses ("overdue" is derived from the due date) plus "open" = not completed or cancelled.
const ASSIGNMENT_STATUS_FILTERS = Object.freeze(['not_started', 'in_progress', 'overdue', 'completed', 'cancelled', 'open']);
const COMPLIANCE_LEARNER_STATUSES = Object.freeze(['compliant', 'outstanding', 'no_mandatory_training']);
const EXPIRY_STATUSES = Object.freeze(['valid', 'expiring_soon', 'expired', 'renewal_pending', 'renewed', 'revoked']);
const REMINDER_KINDS = Object.freeze(['assignment', 'certificate']);
const REMINDER_STATUSES = Object.freeze(['processing', 'sent', 'failed', 'cancelled']);
const LESSON_PROGRESS_STATUSES = Object.freeze(['in_progress', 'completed']);
const MAX_USER_IDS = 500;

const instructions = z.string().trim().max(5000);
const search = z.string().trim().min(1).max(100);

const assignmentIdParam = idParam('assignmentId');
const orgIdParam = idParam('orgId');
const learnerParam = z.object({ userId: uuid }).strict();
const courseIdParam = idParam('courseId');
const lessonProgressParams = z.object({ courseId: uuid, lessonId: uuid }).strict();

const createAssignments = z.object({
  courseId: uuid,
  userIds: z.array(uuid).min(1).max(MAX_USER_IDS).optional(),
  allEligibleMembers: z.literal(true).optional(),
  memberRoles: z.array(z.enum(C.CLIENT_ROLES)).min(1).max(C.CLIENT_ROLES.length).optional(),
  assignmentType: z.enum(ASSIGNMENT_TYPES).default('mandatory'),
  priority: z.enum(PRIORITIES).default('normal'),
  assignmentDate: isoDate.optional(),
  dueDate: isoDate.optional(),
  instructions: instructions.optional(),
}).strict()
  .refine((b) => Boolean(b.userIds) !== Boolean(b.allEligibleMembers), {
    message: 'Provide either userIds or allEligibleMembers: true (not both)',
    path: ['userIds'],
  })
  .refine((b) => !b.memberRoles || b.allEligibleMembers, {
    message: 'memberRoles can only be used with allEligibleMembers',
    path: ['memberRoles'],
  })
  .refine((b) => !b.assignmentDate || !b.dueDate || b.assignmentDate <= b.dueDate, {
    message: 'dueDate must be on or after assignmentDate',
    path: ['dueDate'],
  });

const updateAssignment = z.object({
  assignmentType: z.enum(ASSIGNMENT_TYPES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  assignmentDate: isoDate.optional(),
  dueDate: isoDate.nullable().optional(),
  instructions: instructions.nullable().optional(),
}).strict().refine((b) => Object.keys(b).length > 0, { message: 'Provide at least one field to update' });

const cancelAssignment = z.object({
  reason: z.string().trim().min(3).max(500),
}).strict();

const ASSIGNMENT_SORTS = Object.freeze(['due_date', 'assigned_at', 'learner', 'course', 'priority']);

const assignmentFilters = {
  courseId: uuid.optional(),
  userId: uuid.optional(),
  status: z.enum(ASSIGNMENT_STATUS_FILTERS).optional(),
  assignmentType: z.enum(ASSIGNMENT_TYPES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  dueFrom: isoDate.optional(),
  dueTo: isoDate.optional(),
  assignedFrom: isoDate.optional(),
  assignedTo: isoDate.optional(),
  search: search.optional(),
  sort: z.enum(ASSIGNMENT_SORTS).default('due_date'),
  order: z.enum(['asc', 'desc']).default('asc'),
  ...pagination,
};

const rangeChecks = (schema) => schema
  .refine((q) => !q.dueFrom || !q.dueTo || q.dueFrom <= q.dueTo, { message: 'dueFrom must not be after dueTo', path: ['dueTo'] })
  .refine((q) => !q.assignedFrom || !q.assignedTo || q.assignedFrom <= q.assignedTo, { message: 'assignedFrom must not be after assignedTo', path: ['assignedTo'] });

const adminListAssignments = rangeChecks(z.object({ organisationId: uuid.optional(), ...assignmentFilters }).strict());
const clientListAssignments = rangeChecks(z.object({ ...assignmentFilters }).strict());
const myAssignments = rangeChecks(z.object({
  courseId: uuid.optional(),
  status: z.enum(ASSIGNMENT_STATUS_FILTERS).optional(),
  assignmentType: z.enum(ASSIGNMENT_TYPES).optional(),
  dueFrom: isoDate.optional(),
  dueTo: isoDate.optional(),
  sort: z.enum(['due_date', 'assigned_at', 'course', 'priority']).default('due_date'),
  order: z.enum(['asc', 'desc']).default('asc'),
  ...pagination,
}).strict());

const historyQuery = z.object({ ...pagination, pageSize: z.coerce.number().int().min(1).max(100).default(50) }).strict();

const overviewFilters = { courseId: uuid.optional() };
const adminOverview = z.object({ organisationId: uuid.optional(), ...overviewFilters }).strict();
const clientOverview = z.object({ ...overviewFilters }).strict();

const learnerFilters = {
  courseId: uuid.optional(),
  status: z.enum(COMPLIANCE_LEARNER_STATUSES).optional(),
  search: search.optional(),
  ...pagination,
};
const adminLearners = z.object({ organisationId: uuid.optional(), ...learnerFilters }).strict();
const clientLearners = z.object({ ...learnerFilters }).strict();

const MATRIX_FORMATS = Object.freeze(['json', 'csv', 'xlsx', 'pdf']);
const matrixFilters = {
  courseId: uuid.optional(),
  search: search.optional(),
  format: z.enum(MATRIX_FORMATS).default('json'),
  ...pagination,
};
const adminMatrix = z.object({ organisationId: uuid, ...matrixFilters }).strict();
const clientMatrix = z.object({ ...matrixFilters }).strict();

const courseFilters = { courseId: uuid.optional(), ...pagination };
const adminCourses = z.object({ organisationId: uuid.optional(), ...courseFilters }).strict();
const clientCourses = z.object({ ...courseFilters }).strict();

const certificateExpiryFilters = {
  courseId: uuid.optional(),
  userId: uuid.optional(),
  expiryStatus: z.enum(EXPIRY_STATUSES).optional(),
  expiresFrom: isoDate.optional(),
  expiresTo: isoDate.optional(),
  currentOnly: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  ...pagination,
};
const expiryRange = (schema) => schema.refine((q) => !q.expiresFrom || !q.expiresTo || q.expiresFrom <= q.expiresTo, {
  message: 'expiresFrom must not be after expiresTo', path: ['expiresTo'],
});
const adminCertificateExpiry = expiryRange(z.object({ organisationId: uuid.optional(), ...certificateExpiryFilters }).strict());
const clientCertificateExpiry = expiryRange(z.object({ ...certificateExpiryFilters }).strict());

const reminderFilters = {
  kind: z.enum(REMINDER_KINDS).optional(),
  status: z.enum(REMINDER_STATUSES).optional(),
  assignmentId: uuid.optional(),
  certificateId: uuid.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  ...pagination,
};
const reminderRange = (schema) => schema.refine((q) => !q.from || !q.to || q.from <= q.to, {
  message: 'from must not be after to', path: ['to'],
});
const adminReminders = reminderRange(z.object({ organisationId: uuid.optional(), ...reminderFilters }).strict());
const clientReminders = reminderRange(z.object({ ...reminderFilters }).strict());

const lessonProgressBody = z.object({
  status: z.enum(LESSON_PROGRESS_STATUSES),
}).strict();

module.exports = {
  ASSIGNMENT_TYPES,
  PRIORITIES,
  ASSIGNMENT_STATUS_FILTERS,
  EXPIRY_STATUSES,
  MAX_USER_IDS,
  assignmentIdParam,
  orgIdParam,
  learnerParam,
  courseIdParam,
  lessonProgressParams,
  createAssignments,
  updateAssignment,
  cancelAssignment,
  adminListAssignments,
  clientListAssignments,
  myAssignments,
  historyQuery,
  adminOverview,
  clientOverview,
  adminLearners,
  clientLearners,
  adminMatrix,
  clientMatrix,
  adminCourses,
  clientCourses,
  adminCertificateExpiry,
  clientCertificateExpiry,
  adminReminders,
  clientReminders,
  lessonProgressBody,
};
