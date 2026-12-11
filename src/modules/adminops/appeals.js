import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { otpLimiter } from '../../middleware/rateLimit.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/AppError.js';
import { normalizePhone } from '../../utils/phone.js';
import { User } from '../users/user.model.js';
import { Appeal } from './adminops.models.js';
import { unblockUser } from './adminops.service.js';

// Public: mounted at /auth/appeal. Always answers "received" so it cannot be used to find out who is blocked.
export const publicAppealRouter = Router();
publicAppealRouter.post('/', otpLimiter,
  validate(z.object({ contact: z.string().trim().min(5).max(120), message: z.string().trim().min(10).max(1000) })),
  asyncHandler(async (req, res) => {
    const c = req.body.contact;
    const phone = normalizePhone(c);
    const user = await User.findOne(c.includes('@') ? { email: c.toLowerCase() } : { phone: phone || '__none__' });
    if (user && user.status === 'blocked') {
      const open = await Appeal.exists({ userId: user._id, status: 'open' });
      if (!open) await Appeal.create({ userId: user._id, message: req.body.message });
    }
    res.json({ ok: true });
  }));

export async function listAppeals(status = 'open') {
  return Appeal.find(status === 'all' ? {} : { status }).sort('-createdAt').limit(100).populate('userId', 'name phone email role status blockReason blockedAt').lean();
}

export async function decideAppeal(admin, id, action, note) {
  const a = await Appeal.findById(id);
  if (!a) throw new AppError(404, 'Appeal not found', 'NOT_FOUND');
  if (a.status !== 'open') throw new AppError(409, 'This appeal was already decided', 'ALREADY_DECIDED');
  if (action === 'accept') await unblockUser(admin, a.userId, note);
  a.status = action === 'accept' ? 'accepted' : 'declined';
  a.decisionNote = note;
  a.decidedBy = admin._id;
  a.decidedAt = new Date();
  await a.save();
  return a;
}
