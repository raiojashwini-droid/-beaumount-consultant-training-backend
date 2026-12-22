'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, isoDate, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const fields = {
  name: trimmed(200),
  registeredName: optionalText(200),
  accountReference: z.string().trim().min(1).max(50).regex(/^[A-Za-z0-9._-]+$/, 'Letters, numbers, dot, dash and underscore only'),
  addressLine1: optionalText(200),
  addressLine2: optionalText(200),
  town: optionalText(100),
  postcode: optionalText(20),
  contactName: optionalText(150),
  contactEmail: z.email().max(254).nullable().optional(),
  contactPhone: optionalText(50),
  contractInfo: optionalText(5000),
  servicesPurchased: optionalText(5000),
  startDate: isoDate.nullable().optional(),
  endDate: isoDate.nullable().optional(),
  assignedConsultantId: uuid.nullable().optional(),
  logoDocumentId: uuid.nullable().optional(),
  status: z.enum(C.ORGANISATION_STATUSES).optional(),
};

const datesInOrder = (v) => !v.startDate || !v.endDate || v.startDate <= v.endDate;
const datesMessage = { message: 'endDate must be on or after startDate', path: ['endDate'] };

const createFields = { ...fields };
delete createFields.logoDocumentId;
const createOrganisation = z.object(createFields).strict().refine(datesInOrder, datesMessage);

const updateOrganisation = z
  .object(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])))
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required')
  .refine(datesInOrder, datesMessage);

const setLogo = z.object({
  logoDocumentId: uuid.nullable(),
}).strict();

const listOrganisations = z
  .object({
    ...pagination,
    status: z.enum(C.ORGANISATION_STATUSES).optional(),
    search: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

module.exports = {
  orgIdParam: idParam('orgId'),
  createOrganisation,
  updateOrganisation,
  setLogo,
  listOrganisations,
};
