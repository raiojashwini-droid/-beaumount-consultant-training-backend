'use strict';

const { z, email, trimmed } = require('../common.validation');
const C = require('../../../core/constants/consulting');

// Build a strict boolean map allowing any subset of known NOTIFICATION_TYPES (unknown keys rejected).
const notificationBooleanShape = Object.fromEntries(
  C.NOTIFICATION_TYPES.map((type) => [type, z.boolean().optional()]),
);

const notificationPreferencesPatch = z.object(notificationBooleanShape).strict();

const updateSettings = z.object({
  portalName: trimmed(150).optional(),
  supportEmail: email.optional(),
  defaultNotificationPreferences: notificationPreferencesPatch.optional(),
  documentUploadLimits: z.object({
    maxFileSizeBytes: z.number().int().min(1024).max(104857600),
    maxFilesPerRequest: z.number().int().min(1).max(20),
  }).strict().optional(),
  sessionLength: z.object({
    expiresInHours: z.number().int().min(1).max(720),
  }).strict().optional(),
}).strict();

const updateUserPreferences = z.object({
  notificationEmail: notificationPreferencesPatch,
}).strict();

module.exports = {
  updateSettings,
  updateUserPreferences,
};
