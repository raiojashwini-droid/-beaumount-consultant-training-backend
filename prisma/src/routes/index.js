'use strict';

const express = require('express');
const consulting = require('../modules/consulting');

const router = express.Router();

router.get('/health', (req, res) => res.json({ status: 'ok' }));

// Consulting & Training module. Existing platform routes (care, admin, family portal) are mounted
// by the platform itself and are not part of this codebase yet.
router.use('/consulting', consulting);

module.exports = router;
