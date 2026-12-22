'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, idParam } = require('../common.validation');

const documentIdParam = idParam('documentId');
const documentVersionParams = z.object({ documentId: uuid, versionId: uuid }).strict();
const listQuery = z.object({ versionId: uuid.optional() }).strict();

const requestReviewBody = z
  .object({
    comment: z.string().trim().max(5000).optional(),
  })
  .strict();

const submitReviewBody = z
  .object({
    action: z.enum(C.CLIENT_DOCUMENT_REVIEW_ACTIONS),
    comment: z.string().trim().max(5000).optional(),
  })
  .strict()
  .refine((v) => v.action !== 'comment' || (v.comment && v.comment.length > 0), {
    message: 'Comment cannot be empty',
    path: ['comment'],
  })
  .refine((v) => v.action !== 'amendment_requested' || (v.comment && v.comment.length > 0), {
    message: 'A comment is required when requesting amendments',
    path: ['comment'],
  });

module.exports = {
  documentIdParam,
  documentVersionParams,
  listQuery,
  requestReviewBody,
  submitReviewBody,
};
