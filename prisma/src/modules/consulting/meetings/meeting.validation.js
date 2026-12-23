'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, isoDate, trimmed, optionalText, pagination, idParam } = require('../common.validation');
const actionValidation = require('../actions/action.validation');

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const isoDateTime = z
  .string()
  .trim()
  .refine(
    (v) => ISO_DATETIME_RE.test(v) && !Number.isNaN(Date.parse(v)),
    'Must be an ISO 8601 datetime with timezone (e.g. Z or +05:30)',
  );

const locationOrLink = z.preprocess(
  (v) => (v === '' ? null : v),
  z.string().trim().max(500)
    .refine((v) => !/^(?:javascript|data|vbscript):/i.test(v), 'Unsafe link scheme is not allowed')
    .nullable()
    .optional(),
);

const attendees = z
  .array(
    z.object({
      userId: uuid,
      attended: z.boolean().optional(),
    }).strict(),
  )
  .max(100);

const createMeeting = z
  .object({
    projectId: uuid.nullable().optional(),
    title: trimmed(200),
    startsAt: isoDateTime,
    endsAt: isoDateTime.nullable().optional(),
    locationOrLink,
    agendaDocumentId: uuid.nullable().optional(),
    minutes: optionalText(20000),
    decisions: optionalText(20000),
    followUpDate: isoDate.nullable().optional(),
    status: z.enum(C.MEETING_STATUSES).optional(),
    attendees: attendees.optional(),
  })
  .strict();

const updateMeeting = z
  .object({
    projectId: uuid.nullable().optional(),
    title: trimmed(200).optional(),
    startsAt: isoDateTime.optional(),
    endsAt: isoDateTime.nullable().optional(),
    locationOrLink,
    agendaDocumentId: uuid.nullable().optional(),
    minutes: optionalText(20000),
    decisions: optionalText(20000),
    followUpDate: isoDate.nullable().optional(),
    status: z.enum(C.MEETING_STATUSES).optional(),
    attendees: attendees.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listFilters = {
  ...pagination,
  projectId: uuid.optional(),
  status: z.enum(C.MEETING_STATUSES).optional(),
  upcoming: z.enum(['true', 'false']).transform((s) => s === 'true').optional(),
};

module.exports = {
  orgIdParam: idParam('orgId'),
  meetingIdParam: idParam('meetingId'),
  createMeeting,
  updateMeeting,
  createMeetingAction: actionValidation.createAction,
  listAdmin: z.object({ ...listFilters, organisationId: uuid.optional() }).strict(),
  listClient: z.object(listFilters).strict(),
};
