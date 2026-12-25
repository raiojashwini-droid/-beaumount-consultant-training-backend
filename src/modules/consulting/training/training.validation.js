'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, email, trimmed, optionalText, pagination, idParam } = require('../common.validation');
const lmsV = require('./training.lms.validation');

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const isoDateTime = z
  .string()
  .trim()
  .refine(
    (v) => ISO_DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v)),
    'Must be an ISO 8601 datetime with timezone (e.g. Z or +05:30)',
  );

const createCourse = z
  .object({
    code: lmsV.courseCodeSchema.nullable().optional(),
    title: trimmed(200),
    description: optionalText(10000),
    learningObjectives: optionalText(10000),
    category: optionalText(100),
    categoryId: uuid.nullable().optional(),
    courseType: z.enum(lmsV.COURSE_TYPES).optional(),
    isMandatory: z.boolean().optional(),
    difficultyLevel: z.enum(lmsV.COURSE_DIFFICULTIES).nullable().optional(),
    prerequisiteCourseId: uuid.nullable().optional(),
    durationMinutes: z.number().int().min(1).max(10000).nullable().optional(),
    certificateValidityMonths: z.number().int().min(1).max(600).nullable().optional(),
    status: z.enum(C.COURSE_STATUSES).optional(),
  })
  .strict();

const updateCourse = z
  .object({
    code: lmsV.courseCodeSchema.nullable().optional(),
    title: trimmed(200).optional(),
    description: optionalText(10000),
    learningObjectives: optionalText(10000),
    category: optionalText(100),
    categoryId: uuid.nullable().optional(),
    courseType: z.enum(lmsV.COURSE_TYPES).optional(),
    isMandatory: z.boolean().optional(),
    difficultyLevel: z.enum(lmsV.COURSE_DIFFICULTIES).nullable().optional(),
    prerequisiteCourseId: uuid.nullable().optional(),
    durationMinutes: z.number().int().min(1).max(10000).nullable().optional(),
    certificateValidityMonths: z.number().int().min(1).max(600).nullable().optional(),
    status: z.enum(C.COURSE_STATUSES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listCourses = z
  .object({
    ...pagination,
    status: z.enum(C.COURSE_STATUSES).optional(),
    category: z.string().trim().max(100).optional(),
    categoryId: uuid.optional(),
    courseType: z.enum(lmsV.COURSE_TYPES).optional(),
    isMandatory: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
    difficultyLevel: z.enum(lmsV.COURSE_DIFFICULTIES).optional(),
    search: z.string().trim().max(100).optional(),
  })
  .strict();

const createSession = z
  .object({
    courseId: uuid,
    trainerId: uuid.nullable().optional(),
    startsAt: isoDateTime,
    endsAt: isoDateTime.nullable().optional(),
    location: optionalText(500),
    capacity: z.number().int().min(1).max(1000).nullable().optional(),
    status: z.enum(C.TRAINING_SESSION_STATUSES).optional(),
  })
  .strict();

const updateSession = z
  .object({
    trainerId: uuid.nullable().optional(),
    startsAt: isoDateTime.optional(),
    endsAt: isoDateTime.nullable().optional(),
    location: optionalText(500),
    capacity: z.number().int().min(1).max(1000).nullable().optional(),
    status: z.enum(C.TRAINING_SESSION_STATUSES).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listSessionsAdmin = z
  .object({
    ...pagination,
    organisationId: uuid.optional(),
    courseId: uuid.optional(),
    status: z.enum(C.TRAINING_SESSION_STATUSES).optional(),
  })
  .strict();

const listSessionsClient = z
  .object({
    ...pagination,
    courseId: uuid.optional(),
    status: z.enum(C.TRAINING_SESSION_STATUSES).optional(),
  })
  .strict();

const listCertificatesClient = z.object({}).strict();

const linkMaterial = z.object({ documentId: uuid }).strict();

const uploadMaterialFields = z
  .object({
    title: z.preprocess((v) => (v === '' ? undefined : v), trimmed(200).optional()),
    description: z.preprocess((v) => (v === '' ? null : v), z.string().trim().max(2000).nullable().optional()),
    visibility: z.enum(['internal', 'shared']).optional(),
  })
  .strict();

const createBooking = z
  .object({
    userId: uuid.optional(),
    attendeeName: trimmed(150).optional(),
    attendeeEmail: email.optional(),
  })
  .strict()
  .refine(
    (v) => Boolean(v.userId) !== Boolean(v.attendeeName && v.attendeeEmail),
    'Provide either userId OR both attendeeName and attendeeEmail',
  );

const recordAttendance = z.object({ attended: z.boolean() }).strict();

const issueCertificate = z.object({ documentId: uuid.nullable().optional() }).strict();

module.exports = {
  orgIdParam: idParam('orgId'),
  courseIdParam: idParam('courseId'),
  sessionIdParam: idParam('sessionId'),
  bookingIdParam: idParam('bookingId'),
  createCourse,
  updateCourse,
  listCourses,
  createSession,
  updateSession,
  listSessionsAdmin,
  listSessionsClient,
  listCertificatesClient,
  linkMaterial,
  uploadMaterialFields,
  createBooking,
  recordAttendance,
  issueCertificate,
};
