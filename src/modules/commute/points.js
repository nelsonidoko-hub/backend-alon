import mongoose from 'mongoose';
import { z } from 'zod';
import { Router } from 'express';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { AppError } from '../../utils/AppError.js';
import { haversine } from '../../utils/geo.js';
import { startOfDayLagos } from '../../utils/time.js';
import { objectId, lat, lng, idParams } from '../../utils/schemas.js';
import { notifyUser } from '../notifications/notifications.service.js';
import { CommuteTrip, CommuteBooking } from './commute.models.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- Meeting points ----------
// A fixed place where staff are picked up or dropped, set by FoloRide for each organisation.
const pointSchema = new mongoose.Schema(
  {
    orgId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
pointSchema.index({ orgId: 1, name: 1 }, { unique: true });
export const CommutePoint = mongoose.model('CommutePoint', pointSchema);

// Which overdue reminders were already sent, so nobody gets the same reminder twice.
const logSchema = new mongoose.Schema({ key: { type: String, required: true, unique: true }, createdAt: { type: Date, default: Date.now, expires: 3 * DAY_MS / 1000 } });
const ReminderLog = mongoose.model('CommuteReminderLog', logSchema);

const orgIdOf = (user) => {
  const o = user.organization;
  if (!o?.orgId || !o.verified) throw new AppError(403, 'Join your organisation first', 'ORG_REQUIRED');
  return o.orgId;
};

export async function listPoints(user, { lat: la, lng: ln } = {}) {
  const orgId = orgIdOf(user);
  const rows = await CommutePoint.find({ orgId, active: true }).lean();
  const hasPos = Number.isFinite(la) && Number.isFinite(ln);
  const out = rows.map((p) => ({
    id: String(p._id),
    name: p.name,
    lat: p.lat,
    lng: p.lng,
    ...(hasPos && { distanceMeters: Math.round(haversine({ lat: la, lng: ln }, p)) }),
  }));
  return out.sort((a, b) => (hasPos ? a.distanceMeters - b.distanceMeters : a.name.localeCompare(b.name)));
}

// Used by searchTrips and bookTrip. If the organisation has meeting points, the rider must choose one.
// If it has none, the free pin keeps working as before.
export async function resolvePin(orgId, { lat: la, lng: ln, pointId }) {
  if (pointId) {
    const p = await CommutePoint.findOne({ _id: pointId, orgId, active: true }).lean();
    if (!p) throw new AppError(404, 'That meeting point is not available', 'POINT_NOT_FOUND');
    return { lat: p.lat, lng: p.lng, label: p.name };
  }
  if (await CommutePoint.exists({ orgId, active: true })) {
    throw new AppError(400, 'Choose a meeting point', 'POINT_REQUIRED');
  }
  if (!Number.isFinite(la) || !Number.isFinite(ln)) throw new AppError(400, 'Choose your pick-up place on the map', 'PIN_REQUIRED');
  return { lat: la, lng: ln, label: undefined };
}

// ---------- Rider side ----------
// The rider app asks for the meeting points of the rider's own organisation, nearest first when it sends lat and lng.
// Mounted by itself at /commute/points (see apply-points-patch.mjs), so it does not depend on how commute.routes.js is written.
export const riderPointsRouter = Router();
riderPointsRouter.get('/', authenticate, requireRole('passenger', 'driver'), asyncHandler(async (req, res) => {
  const la = Number(req.query.lat);
  const ln = Number(req.query.lng);
  res.json({ points: await listPoints(req.user, { lat: Number.isFinite(la) ? la : undefined, lng: Number.isFinite(ln) ? ln : undefined }) });
}));

// ---------- Admin ----------
const pointBody = z.object({ orgId: objectId, name: z.string().trim().min(2).max(80), lat, lng });
const pointPatch = z.object({ name: z.string().trim().min(2).max(80).optional(), lat: lat.optional(), lng: lng.optional(), active: z.boolean().optional() });

export const adminPointsRouter = Router();
adminPointsRouter.get('/', validate(z.object({ orgId: objectId }), 'query'), asyncHandler(async (req, res) => {
  res.json({ points: await CommutePoint.find({ orgId: req.query.orgId }).sort('name').lean() });
}));
adminPointsRouter.post('/', validate(pointBody), asyncHandler(async (req, res) => {
  try { res.status(201).json({ point: await CommutePoint.create(req.body) }); }
  catch (e) { if (e.code === 11000) throw new AppError(409, 'This organisation already has a point with that name', 'DUPLICATE'); throw e; }
}));
adminPointsRouter.patch('/:id', validate(idParams, 'params'), validate(pointPatch), asyncHandler(async (req, res) => {
  const p = await CommutePoint.findByIdAndUpdate(req.params.id, { $set: req.body }, { new: true });
  if (!p) throw new AppError(404, 'Point not found', 'NOT_FOUND');
  res.json({ point: p });
}));
adminPointsRouter.delete('/:id', validate(idParams, 'params'), asyncHandler(async (req, res) => {
  const p = await CommutePoint.findByIdAndDelete(req.params.id);
  if (!p) throw new AppError(404, 'Point not found', 'NOT_FOUND');
  res.json({ ok: true });
}));

// ---------- Evening-before reminders ----------
const lagosHour = () => new Date(Date.now() + 60 * 60 * 1000).getUTCHours();
const timeLagos = (d) => new Date(d).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false });
const claim = (key) => ReminderLog.create({ key }).then(() => true, (e) => (e.code === 11000 ? false : Promise.reject(e)));

// Between 19:00 and 21:59 Lagos time, remind riders and drivers about tomorrow's carpool. Safe to call every 30 seconds.
export async function sendEveningReminders() {
  const h = lagosHour();
  if (h < 19 || h >= 22) return 0;
  const from = new Date(startOfDayLagos().getTime() + DAY_MS);
  const trips = await CommuteTrip.find({ status: 'scheduled', departAt: { $gte: from, $lt: new Date(from.getTime() + DAY_MS) } })
    .select('_id departAt driverUserId direction').limit(300).lean();
  let sent = 0;
  for (const t of trips) {
    const bookings = await CommuteBooking.find({ tripId: t._id, status: 'confirmed', active: true }).select('_id passengerId pin pinKind').lean();
    if (!bookings.length) continue;
    const at = timeLagos(t.departAt);
    const dirText = t.direction === 'to_work' ? 'to work' : 'from work';
    for (const b of bookings) {
      if (!(await claim(`eve:b:${b._id}`))) continue;
      const where = b.pin?.label && !/^(Pick me up here|Drop me here)$/.test(b.pin.label) ? ` Meet at ${b.pin.label}.` : '';
      notifyUser(b.passengerId, 'commute:reminder', { tripId: String(t._id) },
        { title: 'Your carpool is tomorrow', body: `Tomorrow ${at}, ${dirText}.${where} Be there a few minutes early.` });
      sent += 1;
    }
    if (await claim(`eve:t:${t._id}`)) {
      notifyUser(t.driverUserId, 'commute:reminder', { tripId: String(t._id) },
        { title: 'Carpool tomorrow', body: `You have ${bookings.length} rider${bookings.length > 1 ? 's' : ''} for tomorrow at ${at} (${dirText}).` });
      sent += 1;
    }
  }
  return sent;
}
