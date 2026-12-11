import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { otpLimiter } from '../../middleware/rateLimit.js';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import * as s from './adminauth.service.js';

const email = z.string().trim().toLowerCase().email().max(120);
const password = z.string().min(1).max(200);

// Mounted at /auth/admin (inside auth.routes.js, so the paths are /api/v1/auth/admin/...).
const router = Router();
router.post('/login', otpLimiter, validate(z.object({ email, password })), asyncHandler(async (req, res) => { res.json(await s.login(req.body.email, req.body.password)); }));
router.post('/forgot', otpLimiter, validate(z.object({ email })), asyncHandler(async (req, res) => { await s.forgot(req.body.email); res.json({ ok: true }); }));
router.post('/reset', otpLimiter, validate(z.object({ email, code: z.string().regex(/^\d{6}$/), newPassword: z.string().min(10).max(200) })),
  asyncHandler(async (req, res) => { res.json(await s.reset(req.body.email, req.body.code, req.body.newPassword)); }));
router.post('/change-password', authenticate, requireRole('admin'), validate(z.object({ current: password, next: z.string().min(10).max(200) })),
  asyncHandler(async (req, res) => { res.json(await s.changePassword(req.user._id, req.body.current, req.body.next)); }));

export default router;
