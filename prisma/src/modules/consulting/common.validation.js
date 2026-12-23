'use strict';

const { z } = require('zod');

const uuid = z.uuid();
const isoDate = z.iso.date(); // 'YYYY-MM-DD'
const trimmed = (max) => z.string().trim().min(1).max(max);
const optionalText = (max) => z.string().trim().max(max).nullable().optional();

// Emails are stored lower-case so uniqueness and login are case-insensitive.
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

const pagination = {
  page: z.coerce.number().int().min(1).max(10000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};

const idParam = (name) => z.object({ [name]: uuid }).strict();

const password = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .max(128)
  .refine((v) => /[a-zA-Z]/.test(v) && /\d/.test(v), 'Password must contain letters and numbers');

module.exports = { z, uuid, isoDate, email, trimmed, optionalText, pagination, idParam, password };
