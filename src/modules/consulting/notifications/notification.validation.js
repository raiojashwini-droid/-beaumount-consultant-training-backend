'use strict';

const { z, pagination, idParam } = require('../common.validation');

const notificationIdParam = idParam('notificationId');

const listNotifications = z.object({
  ...pagination,
  unreadOnly: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
}).strict();

module.exports = {
  notificationIdParam,
  listNotifications,
};
