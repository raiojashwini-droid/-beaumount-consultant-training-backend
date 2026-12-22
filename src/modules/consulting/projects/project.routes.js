'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const { requirePermission } = require('../../../core/middleware/authorize');
const v = require('./project.validation');
const service = require('./project.service');

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get('/projects', requirePermission('project.read'), validate({ query: v.listProjects }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

adminRouter.post(
  '/organisations/:orgId/projects',
  requirePermission('project.write'),
  validate({ params: v.orgIdParam, body: v.createProject }),
  async (req, res) => {
    res.status(201).json({ data: await service.create(req, req.valid.params.orgId, req.valid.body) });
  },
);

adminRouter.get('/projects/:projectId', requirePermission('project.read'), validate({ params: v.projectIdParam }), async (req, res) => {
  res.json({ data: await service.get(req.scope, req.valid.params.projectId, { includeMembers: true }) });
});

adminRouter.patch(
  '/projects/:projectId',
  requirePermission('project.write'),
  validate({ params: v.projectIdParam, body: v.updateProject }),
  async (req, res) => {
    res.json({ data: await service.update(req, req.valid.params.projectId, req.valid.body) });
  },
);

adminRouter.put(
  '/projects/:projectId/members',
  requirePermission('project.write'),
  validate({ params: v.projectIdParam, body: v.setMembers }),
  async (req, res) => {
    res.json({ data: await service.setMembers(req, req.valid.params.projectId, req.valid.body.userIds) });
  },
);

adminRouter.post(
  '/projects/:projectId/milestones',
  requirePermission('project.write'),
  validate({ params: v.projectIdParam, body: v.createMilestone }),
  async (req, res) => {
    res.status(201).json({ data: await service.addMilestone(req, req.valid.params.projectId, req.valid.body) });
  },
);

adminRouter.patch(
  '/milestones/:milestoneId',
  requirePermission('project.write'),
  validate({ params: v.milestoneIdParam, body: v.updateMilestone }),
  async (req, res) => {
    res.json({ data: await service.updateMilestone(req, req.valid.params.milestoneId, req.valid.body) });
  },
);

adminRouter.delete(
  '/milestones/:milestoneId',
  requirePermission('project.write'),
  validate({ params: v.milestoneIdParam }),
  async (req, res) => {
    await service.deleteMilestone(req, req.valid.params.milestoneId);
    res.status(204).end();
  },
);

adminRouter.get(
  '/projects/:projectId/updates',
  requirePermission('project.read'),
  validate({ params: v.projectIdParam }),
  async (req, res) => {
    res.json({ data: await service.listUpdates(req.scope, req.valid.params.projectId) });
  },
);

adminRouter.post(
  '/projects/:projectId/updates',
  requirePermission('project.write'),
  validate({ params: v.projectIdParam, body: v.createProjectUpdate }),
  async (req, res) => {
    res.status(201).json({ data: await service.addUpdate(req, req.valid.params.projectId, req.valid.body) });
  },
);

adminRouter.get(
  '/projects/:projectId/tasks',
  requirePermission('project.read'),
  validate({ params: v.projectIdParam }),
  async (req, res) => {
    res.json({ data: await service.listTasks(req.scope, req.valid.params.projectId) });
  },
);

adminRouter.post(
  '/projects/:projectId/tasks',
  requirePermission('project.write'),
  validate({ params: v.projectIdParam, body: v.createTask }),
  async (req, res) => {
    res.status(201).json({ data: await service.addTask(req, req.valid.params.projectId, req.valid.body) });
  },
);

adminRouter.patch(
  '/tasks/:taskId',
  requirePermission('project.write'),
  validate({ params: v.taskIdParam, body: v.updateTask }),
  async (req, res) => {
    res.json({ data: await service.updateTask(req, req.valid.params.taskId, req.valid.body) });
  },
);

adminRouter.delete(
  '/tasks/:taskId',
  requirePermission('project.write'),
  validate({ params: v.taskIdParam }),
  async (req, res) => {
    await service.deleteTask(req, req.valid.params.taskId);
    res.status(204).end();
  },
);

// ---- Client: mounted at /api/consulting/client ------------------------------------------------
const clientRouter = express.Router();

clientRouter.get('/projects', requirePermission('client.projects.read'), validate({ query: v.listClientProjects }), async (req, res) => {
  res.json(await service.list(req.scope, req.valid.query));
});

clientRouter.get(
  '/projects/:projectId',
  requirePermission('client.projects.read'),
  validate({ params: v.projectIdParam }),
  async (req, res) => {
    res.json({ data: await service.get(req.scope, req.valid.params.projectId) });
  },
);

clientRouter.get(
  '/projects/:projectId/updates',
  requirePermission('client.projects.read'),
  validate({ params: v.projectIdParam }),
  async (req, res) => {
    res.json({ data: await service.listUpdates(req.scope, req.valid.params.projectId, { clientVisibleOnly: true }) });
  },
);

module.exports = { adminRouter, clientRouter };
