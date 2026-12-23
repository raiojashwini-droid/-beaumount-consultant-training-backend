'use strict';

const express = require('express');
const { z, password } = require('../common.validation');
const { validate } = require('../../../core/middleware/validate');
const { authenticate } = require('../../../core/middleware/authenticate');
const { authLimiter } = require('../../../core/middleware/rateLimiter');
const service = require('./auth.service');

const router = express.Router();

const loginSchema = z.object({ email: z.email().max(254), password: z.string().min(1).max(128) }).strict();
const acceptInviteSchema = z.object({ token: z.string().min(20).max(200), password }).strict();
const forgotPasswordSchema = z.object({ email: z.email().max(254) }).strict();
const resetPasswordSchema = z.object({ token: z.string().min(20).max(200), password }).strict();
const mfaConfirmSchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Enter a 6-digit code') }).strict();
const mfaVerifySchema = z.object({ mfaToken: z.string().min(20).max(2000), code: z.string().trim().min(6).max(32) }).strict();
const mfaReauthSchema = z.object({ password: z.string().min(1).max(128), code: z.string().trim().min(6).max(32) }).strict();

router.post('/login', authLimiter, validate({ body: loginSchema }), async (req, res) => {
  const { email, password: pw } = req.valid.body;
  res.json(await service.login(req, email, pw));
});

router.post('/accept-invite', authLimiter, validate({ body: acceptInviteSchema }), async (req, res) => {
  const { token, password: pw } = req.valid.body;
  res.json(await service.acceptInvite(req, token, pw));
});

router.post('/forgot-password', authLimiter, validate({ body: forgotPasswordSchema }), async (req, res) => {
  res.json(await service.forgotPassword(req, req.valid.body.email));
});

router.post('/reset-password', authLimiter, validate({ body: resetPasswordSchema }), async (req, res) => {
  const { token, password: pw } = req.valid.body;
  await service.resetPassword(req, token, pw);
  res.json({ reset: true });
});

router.post('/mfa/setup', authenticate, async (req, res) => {
  res.json(await service.setupMfa(req));
});

router.post('/mfa/confirm', authenticate, validate({ body: mfaConfirmSchema }), async (req, res) => {
  res.json(await service.confirmMfa(req, req.valid.body.code));
});

router.post('/mfa/verify', authLimiter, validate({ body: mfaVerifySchema }), async (req, res) => {
  res.json(await service.verifyMfa(req, req.valid.body.mfaToken, req.valid.body.code));
});

router.post('/mfa/disable', authenticate, validate({ body: mfaReauthSchema }), async (req, res) => {
  res.json(await service.disableMfa(req, req.valid.body.password, req.valid.body.code));
});

router.post('/mfa/recovery-codes/regenerate', authenticate, validate({ body: mfaReauthSchema }), async (req, res) => {
  res.json(await service.regenerateRecoveryCodes(req, req.valid.body.password, req.valid.body.code));
});

router.get('/me', authenticate, async (req, res) => {
  res.json(await service.describe(req.principal));
});

router.post('/logout', authenticate, async (req, res) => {
  await service.logoutEverywhere(req);
  res.status(204).end();
});

module.exports = router;
