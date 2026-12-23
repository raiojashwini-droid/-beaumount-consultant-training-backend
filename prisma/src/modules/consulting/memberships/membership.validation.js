'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, email, trimmed, optionalText } = require('../common.validation');

const inviteUser = z
  .object({
    email,
    fullName: trimmed(150),
    jobTitle: optionalText(150),
    phone: optionalText(50),
    // Only client roles exist here: staff roles can never be granted through these endpoints.
    role: z.enum(C.CLIENT_ROLES),
  })
  .strict();

const updateUser = z
  .object({
    fullName: trimmed(150).optional(),
    jobTitle: optionalText(150),
    phone: optionalText(50),
    role: z.enum(C.CLIENT_ROLES).optional(),
    status: z.enum(['active', 'deactivated']).optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

module.exports = {
  inviteUser,
  updateUser,
  adminOrgParam: z.object({ orgId: uuid }).strict(),
  adminOrgUserParams: z.object({ orgId: uuid, userId: uuid }).strict(),
  clientUserParam: z.object({ userId: uuid }).strict(),
};
