'use strict';

const express = require('express');
const { validate } = require('../../../core/middleware/validate');
const v = require('./report.validation');
const service = require('./report.service');

// Permissions are checked per report type inside report.service.js (e.g. trainers may run only
// training-attendance / training-certificates; clients may never run client-activity).

// ---- Staff: mounted at /api/consulting/admin ----------------------------------------------------
const adminRouter = express.Router();

adminRouter.get(
  '/reports/:type',
  validate({ params: v.reportTypeParam, query: v.adminReportQuery }),
  async (req, res) => {
    await service.runReport(req, res, req.valid.params.type, req.valid.query, { isClient: false });
  },
);

// ---- Client: mounted at /api/consulting/client --------------------------------------------------
const clientRouter = express.Router();

clientRouter.get(
  '/reports/:type',
  validate({ params: v.reportTypeParam, query: v.clientReportQuery }),
  async (req, res) => {
    await service.runReport(req, res, req.valid.params.type, req.valid.query, { isClient: true });
  },
);

module.exports = { adminRouter, clientRouter };
