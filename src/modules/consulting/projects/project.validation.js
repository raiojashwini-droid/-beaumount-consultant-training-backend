'use strict';

const C = require('../../../core/constants/consulting');
const { z, uuid, isoDate, trimmed, optionalText, pagination, idParam } = require('../common.validation');

const fields = {
  title: trimmed(200),
  description: optionalText(10000),
  scope: optionalText(10000),
  agreedServices: optionalText(5000),
  consultantId: uuid.nullable().optional(),
  status: z.enum(C.PROJECT_STATUSES).optional(),
  progressPercent: z.number().int().min(0).max(100).optional(),
  startDate: isoDate.nullable().optional(),
  expectedCompletionDate: isoDate.nullable().optional(),
  completedDate: isoDate.nullable().optional(),
};

const createProject = z.object(fields).strict();
const updateProject = z
  .object({ ...fields, title: fields.title.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const listProjects = z
  .object({
    ...pagination,
    organisationId: uuid.optional(),
    status: z.enum(C.PROJECT_STATUSES).optional(),
    search: z.string().trim().min(1).max(100).optional(),
  })
  .strict();

const milestone = {
  title: trimmed(200),
  description: optionalText(5000),
  dueDate: isoDate.nullable().optional(),
  completedDate: isoDate.nullable().optional(),
  sortOrder: z.number().int().min(0).max(10000).optional(),
};
const createMilestone = z.object(milestone).strict();
const updateMilestone = z
  .object({ ...milestone, title: milestone.title.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

const setMembers = z.object({ userIds: z.array(uuid).max(200) }).strict();

const createProjectUpdate = z
  .object({
    body: trimmed(10000),
    progressPercent: z.number().int().min(0).max(100).nullable().optional(),
    visibleToClient: z.boolean().optional(),
  })
  .strict();

const taskFields = {
  title: trimmed(200),
  assigneeId: uuid.nullable().optional(),
  dueDate: isoDate.nullable().optional(),
  status: z.enum(C.PROJECT_TASK_STATUSES).optional(),
};
const createTask = z.object(taskFields).strict();
const updateTask = z
  .object({ ...taskFields, title: taskFields.title.optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'At least one field is required');

module.exports = {
  orgIdParam: idParam('orgId'),
  projectIdParam: idParam('projectId'),
  milestoneIdParam: idParam('milestoneId'),
  taskIdParam: idParam('taskId'),
  createProject,
  updateProject,
  listProjects,
  listClientProjects: z.object({
    ...pagination,
    status: z.enum(C.PROJECT_STATUSES).optional(),
    search: z.string().trim().min(1).max(100).optional(),
  }).strict(),
  createMilestone,
  updateMilestone,
  setMembers,
  createProjectUpdate,
  createTask,
  updateTask,
};
