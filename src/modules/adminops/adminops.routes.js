import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { idParams, objectId } from '../../utils/schemas.js';
import { requireStaff, staffRoleOf, STAFF_ROLES } from './staff.js';
import { SETTING_DEFS, getSetting, setSetting } from './settings.js';
import { TAXI_DEFAULTS } from '../taxi/taxi.defaults.js';
import { SEAT_PRICE_DEFAULTS } from '../sessions/seatprice.js';
import { env } from '../../config/env.js';
import * as s from './adminops.service.js';
import { listAppeals, decideAppeal } from './appeals.js';

const reason = z.string().trim().min(3).max(200);
// Mounted at /admin/ops, inside the admin router (so the admin login check and the change audit already apply).
export const adminOpsRouter = Router();

adminOpsRouter.get('/me', asyncHandler(async (req, res) => { res.json({ staffRole: staffRoleOf(req.user) }); }));

adminOpsRouter.get('/search', requireStaff('support', 'safety'), validate(z.object({ q: z.string().trim().max(60) }), 'query'),
  asyncHandler(async (req, res) => { res.json(await s.search(req.user, req.query.q)); }));
adminOpsRouter.get('/users/:id', requireStaff('support', 'safety', 'finance'), validate(idParams, 'params'),
  asyncHandler(async (req, res) => { res.json(await s.userProfile(req.user, req.params.id)); }));
adminOpsRouter.post('/users/:id/block', requireStaff('support', 'safety'), validate(idParams, 'params'), validate(z.object({ reason })),
  asyncHandler(async (req, res) => { res.json({ user: await s.blockUser(req.user, req.params.id, req.body.reason) }); }));
adminOpsRouter.post('/users/:id/unblock', requireStaff('support', 'safety'), validate(idParams, 'params'), validate(z.object({ note: z.string().trim().max(200).optional() })),
  asyncHandler(async (req, res) => { res.json({ user: await s.unblockUser(req.user, req.params.id, req.body.note) }); }));
adminOpsRouter.post('/users/:id/staff-role', requireStaff(), validate(idParams, 'params'), validate(z.object({ staffRole: z.enum(STAFF_ROLES) })),
  asyncHandler(async (req, res) => { res.json({ user: await s.setStaffRole(req.user, req.params.id, req.body.staffRole) }); }));
adminOpsRouter.post('/export-log', requireStaff('support'), validate(z.object({ count: z.number().int().min(0).max(1000000), detail: z.string().max(100).optional() })),
  asyncHandler(async (req, res) => { await s.logExport(req.user, req.body.count, req.body.detail); res.status(204).end(); }));
adminOpsRouter.get('/access-log', requireStaff(), validate(z.object({ page: z.coerce.number().int().min(1).optional() }), 'query'),
  asyncHandler(async (req, res) => { res.json(await s.accessLog(req.query.page || 1)); }));

adminOpsRouter.post('/refund', requireStaff('finance'), validate(z.object({ bookingId: objectId, reason })),
  asyncHandler(async (req, res) => { res.json(await s.refundBooking(req.user, req.body.bookingId, req.body.reason)); }));

adminOpsRouter.get('/insights', asyncHandler(async (_req, res) => { res.json(await s.insights()); }));

adminOpsRouter.get('/settings', requireStaff('finance'), asyncHandler(async (_req, res) => {
  const fallback = { ...SEAT_PRICE_DEFAULTS, ...TAXI_DEFAULTS, commissionPercent: env.COMMISSION_PERCENT, commuteCommissionPercent: env.COMMUTE_COMMISSION_PERCENT };
  const out = [];
  for (const [key, def] of Object.entries(SETTING_DEFS)) out.push({ key, ...def, value: await getSetting(key, fallback[key]) });
  res.json({ settings: out });
}));
adminOpsRouter.put('/settings/:key', requireStaff(), validate(z.object({ value: z.coerce.number() })),
  asyncHandler(async (req, res) => {
    try { res.json({ value: await setSetting(req.params.key, req.body.value, req.user._id) }); }
    catch (e) { res.status(400).json({ error: { code: 'INVALID_SETTING', message: e.message } }); }
  }));

adminOpsRouter.post('/admins', requireStaff(), validate(z.object({ email: z.string().trim().toLowerCase().email().max(120), name: z.string().trim().min(2).max(80), staffRole: z.enum(STAFF_ROLES) })),
  asyncHandler(async (req, res) => { res.status(201).json({ user: await s.inviteAdmin(req.user, req.body) }); }));

adminOpsRouter.post('/drivers/:id/licence-expiry', requireStaff('support', 'safety'), validate(idParams, 'params'), validate(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() })),
  asyncHandler(async (req, res) => { res.json({ driver: await s.setLicenceExpiry(req.params.id, req.body.date) }); }));

adminOpsRouter.get('/appeals', requireStaff('support', 'safety'), validate(z.object({ status: z.enum(['open', 'accepted', 'declined', 'all']).optional() }), 'query'),
  asyncHandler(async (req, res) => { res.json({ appeals: await listAppeals(req.query.status) }); }));
adminOpsRouter.post('/appeals/:id', requireStaff('support', 'safety'), validate(idParams, 'params'), validate(z.object({ action: z.enum(['accept', 'decline']), note: z.string().trim().min(2).max(300) })),
  asyncHandler(async (req, res) => { res.json({ appeal: await decideAppeal(req.user, req.params.id, req.body.action, req.body.note) }); }));
