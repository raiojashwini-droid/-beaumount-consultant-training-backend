'use strict';

const { z, uuid, isoDate, pagination, idParam } = require('../common.validation');

const CERTIFICATE_STATUSES = ['active', 'expiring_soon', 'expired', 'revoked', 'superseded'];

const certificateIdParam = idParam('certificateId');
const courseIdParam = idParam('courseId');
const verificationCodeParam = z.object({
  code: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/, 'Invalid verification code'),
}).strict();

const complianceQuery = z.object({
  organisationId: uuid.optional(),
  courseId: uuid.optional(),
  userId: uuid.optional(),
  status: z.enum(CERTIFICATE_STATUSES).optional(),
  expiryFrom: isoDate.optional(),
  expiryTo: isoDate.optional(),
  ...pagination,
}).strict().refine(
  (q) => !(q.expiryFrom && q.expiryTo) || q.expiryFrom <= q.expiryTo,
  'expiryFrom must not be after expiryTo',
);

const complianceSummaryQuery = z.object({
  organisationId: uuid.optional(),
  courseId: uuid.optional(),
}).strict();

const revokeBody = z.object({
  reason: z.string().trim().min(3).max(500),
}).strict();

module.exports = {
  CERTIFICATE_STATUSES,
  certificateIdParam,
  courseIdParam,
  verificationCodeParam,
  complianceQuery,
  complianceSummaryQuery,
  revokeBody,
};
