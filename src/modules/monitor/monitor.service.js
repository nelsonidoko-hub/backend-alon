import mongoose from 'mongoose';
import { Booking } from '../bookings/booking.model.js';
import { TaxiTrip, TaxiPresence } from '../taxi/taxi.model.js';
import { DriverSession } from '../sessions/session.model.js';
import { Driver } from '../drivers/driver.model.js';
import { Vehicle } from '../drivers/vehicle.model.js';
import { User } from '../users/user.model.js';
import { Route } from '../routes/route.model.js';
import { Stop } from '../routes/stop.model.js';
import { SosAlert } from '../sos/sos.model.js';
import { Complaint } from '../complaints/complaint.model.js';
import { Notification } from '../notifications/notification.model.js';
import { Rating } from '../ratings/rating.model.js';
import { Appeal, AdminAccessLog } from '../adminops/adminops.models.js';
import { notifyUser } from '../notifications/notifications.service.js';
import { settleBookingDoc } from '../wallet/wallet.service.js';
import { AppError } from '../../utils/AppError.js';
import { CAB_STALE_MS, STRIKE_LIMIT } from '../../config/constants.js';
import { LocationPing } from './monitor.model.js';

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const DAY = 24 * 3600 * 1000;
const fresh = () => new Date(Date.now() - CAB_STALE_MS);
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** Midnight in Lagos (UTC+1, no daylight saving), `back` days ago. */
const lagosMidnight = (back = 0) => {
  const now = new Date(Date.now() + 3600 * 1000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - back) - 3600 * 1000);
};

/* -------------------------------------------------------------- trail log */

const lastPing = new Map();
const userOfDriver = new Map(); // Driver id -> User id, so each ping does not look the driver up again
const PING_EVERY_MS = 15 * 1000;

/**
 * Called from the places that already receive a driver's GPS. Give either userId or driverId.
 * Never throws and never slows the caller.
 */
export function recordPing({ kind, userId, driverId, refId, lat, lng, speed }) {
  try {
    if (!refId || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    const key = `${kind}:${refId}`;
    const now = Date.now();
    if (now - (lastPing.get(key) || 0) < PING_EVERY_MS) return;
    lastPing.set(key, now);
    if (lastPing.size > 5000) for (const [k, t] of lastPing) if (now - t > 10 * 60 * 1000) lastPing.delete(k);
    (async () => {
      let uid = userId;
      if (!uid && driverId) {
        uid = userOfDriver.get(String(driverId));
        if (!uid) {
          const d = await Driver.findById(driverId).select('userId').lean();
          uid = d?.userId;
          if (uid) userOfDriver.set(String(driverId), uid);
        }
      }
      if (!uid) return;
      await LocationPing.create({ kind, userId: uid, refId, lat, lng, speed: Number.isFinite(speed) ? speed : undefined });
    })().catch(() => {});
  } catch { /* tracking must never break a trip */ }
}

/* ---------------------------------------------------------------- people */

const person = (u) => (u ? { id: String(u._id), name: u.name || null, phone: u.phone || null, role: u.role || null, status: u.status || 'active' } : null);

async function peopleMap(ids) {
  const list = [...new Set(ids.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const users = await User.find({ _id: { $in: list } }).select('name phone role status').lean();
  return new Map(users.map((u) => [String(u._id), person(u)]));
}

async function driverUserMap(driverIds) {
  const list = [...new Set(driverIds.filter(Boolean).map(String))];
  if (!list.length) return new Map();
  const ds = await Driver.find({ _id: { $in: list } }).select('userId').lean();
  return new Map(ds.map((d) => [String(d._id), String(d.userId)]));
}

/* -------------------------------------------------------------- overview */

export async function overview() {
  const today = lagosMidnight(0);
  const week = lagosMidnight(6);
  const [
    cabsOnline, dropDrivers, activeSeat, activeDrops, searchingDrops,
    bookingsToday, dropsToday, completedSeat, completedDrop, cancelSeat, cancelDrop, noShows, expiredDrops,
    sosOpen, complaintsOpen, pendingDrivers, lockedDrivers, warningsToday, newRiders, newDrivers, appeals,
    perDayBookings, perDayDrops,
  ] = await Promise.all([
    DriverSession.countDocuments({ active: true, online: true, lastSeen: { $gte: fresh() } }),
    TaxiPresence.countDocuments({ online: true, lastSeen: { $gte: fresh() } }),
    Booking.countDocuments({ active: true }),
    TaxiTrip.countDocuments({ active: true }),
    TaxiTrip.countDocuments({ status: 'searching', expiresAt: { $gt: new Date() } }),
    Booking.countDocuments({ requestedAt: { $gte: today } }),
    TaxiTrip.countDocuments({ createdAt: { $gte: today } }),
    Booking.aggregate([{ $match: { status: 'completed', completedAt: { $gte: today } } }, { $group: { _id: null, n: { $sum: 1 }, money: { $sum: { $cond: ['$free', 0, '$fare'] } } } }]),
    TaxiTrip.aggregate([{ $match: { status: 'completed', completedAt: { $gte: today } } }, { $group: { _id: null, n: { $sum: 1 }, money: { $sum: '$fare' } } }]),
    Booking.aggregate([{ $match: { status: 'cancelled', cancelledAt: { $gte: today } } }, { $group: { _id: '$cancelledBy', n: { $sum: 1 } } }]),
    TaxiTrip.aggregate([{ $match: { status: 'cancelled', cancelledAt: { $gte: today } } }, { $group: { _id: '$cancelledBy', n: { $sum: 1 } } }]),
    Booking.countDocuments({ status: 'no_show', cancelledAt: { $gte: today } }),
    TaxiTrip.countDocuments({ status: 'expired', cancelledAt: { $gte: today } }),
    SosAlert.countDocuments({ status: 'open' }),
    Complaint.countDocuments({ status: 'open' }),
    Driver.countDocuments({ status: 'pending' }),
    Driver.countDocuments({ cancelLockedUntil: { $gt: new Date() } }),
    Notification.countDocuments({ type: 'driver:warning', createdAt: { $gte: today } }),
    User.countDocuments({ role: 'passenger', createdAt: { $gte: today } }),
    User.countDocuments({ role: 'driver', createdAt: { $gte: today } }),
    Appeal.countDocuments({ status: 'open' }),
    Booking.aggregate([{ $match: { requestedAt: { $gte: week } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$requestedAt', timezone: '+01:00' } }, booked: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $in: ['$status', ['cancelled', 'no_show']] }, 1, 0] } } } }]),
    TaxiTrip.aggregate([{ $match: { createdAt: { $gte: week } } }, { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: '+01:00' } }, booked: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $in: ['$status', ['cancelled', 'expired']] }, 1, 0] } } } }]),
  ]);

  const by = (rows, who) => rows.find((r) => r._id === who)?.n || 0;
  const days = [];
  for (let i = 6; i >= 0; i -= 1) {
    const d = new Date(lagosMidnight(i).getTime() + 3600 * 1000).toISOString().slice(0, 10);
    const a = perDayBookings.find((r) => r._id === d);
    const b = perDayDrops.find((r) => r._id === d);
    days.push({ date: d, seats: a?.booked || 0, drops: b?.booked || 0, completed: (a?.completed || 0) + (b?.completed || 0), cancelled: (a?.cancelled || 0) + (b?.cancelled || 0) });
  }

  return {
    now: { cabsOnline, dropDrivers, activeSeat, activeDrops, searchingDrops },
    today: {
      bookings: bookingsToday, drops: dropsToday,
      completed: (completedSeat[0]?.n || 0) + (completedDrop[0]?.n || 0),
      fares: (completedSeat[0]?.money || 0) + (completedDrop[0]?.money || 0),
      cancelledByRiders: by(cancelSeat, 'passenger') + by(cancelDrop, 'passenger'),
      cancelledByDrivers: by(cancelSeat, 'driver') + by(cancelDrop, 'driver'),
      noShows, unansweredDrops: expiredDrops, warningsSent: warningsToday, newRiders, newDrivers,
    },
    attention: [
      { key: 'sos', label: 'Open SOS alerts', count: sosOpen, level: 'bad', go: 'safety' },
      { key: 'complaints', label: 'Open complaints', count: complaintsOpen, level: 'warn', go: 'safety' },
      { key: 'pending', label: 'Drivers waiting for approval', count: pendingDrivers, level: 'warn', go: 'drivers' },
      { key: 'locked', label: 'Drivers locked for too many cancellations', count: lockedDrivers, level: 'warn', go: 'watch' },
      { key: 'appeals', label: 'Blocked people asking for their account back', count: appeals, level: 'info', go: 'appeals' },
    ].filter((a) => a.count > 0),
    days,
  };
}

/* ------------------------------------------------------------------ live */

export async function live() {
  const [sessions, presence, drops, waiting] = await Promise.all([
    DriverSession.find({ active: true, online: true, 'lastLocation.coordinates.1': { $exists: true } }).lean(),
    TaxiPresence.find({ online: true }).lean(),
    TaxiTrip.find({ active: true }).lean(),
    Booking.find({ active: true, status: { $in: ['confirmed', 'arriving'] } }).select('passengerId fromStopId status seats sessionId').lean(),
  ]);
  const dUser = await driverUserMap([...sessions.map((s) => s.driverId), ...presence.map((p) => p.driverId)]);
  const people = await peopleMap([
    ...dUser.values(), ...presence.map((p) => p.userId), ...drops.flatMap((d) => [d.passengerId, d.driverUserId]), ...waiting.map((w) => w.passengerId),
  ]);
  const [vehicles, routes, stops] = await Promise.all([
    Vehicle.find({ _id: { $in: sessions.map((s) => s.vehicleId) } }).select('plate make model colour kind').lean(),
    Route.find({ _id: { $in: sessions.map((s) => s.routeId) } }).select('name').lean(),
    Stop.find({ _id: { $in: waiting.map((w) => w.fromStopId) } }).select('name location').lean(),
  ]);
  const vMap = new Map(vehicles.map((v) => [String(v._id), v]));
  const rMap = new Map(routes.map((r) => [String(r._id), r.name]));
  const sMap = new Map(stops.map((s) => [String(s._id), s]));
  const busyDrivers = new Set(drops.filter((d) => d.driverId).map((d) => String(d.driverId)));
  const age = (d) => (d ? Math.max(0, Math.round((Date.now() - new Date(d).getTime()) / 1000)) : null);

  return {
    at: new Date(),
    cabs: sessions.map((s) => {
      const v = vMap.get(String(s.vehicleId));
      const a = age(s.lastSeen);
      return {
        id: String(s._id), mode: s.mode, lat: s.lastLocation.coordinates[1], lng: s.lastLocation.coordinates[0],
        plate: v?.plate || '', vehicle: v ? `${v.colour} ${v.make} ${v.model}` : '', driver: people.get(dUser.get(String(s.driverId))) || null,
        route: rMap.get(String(s.routeId)) || '', seatsFree: s.seatsFree, seatsTotal: s.seatsTotal, speedKmh: s.lastSpeed != null ? Math.round(s.lastSpeed * 3.6) : null,
        ageSeconds: a, stale: a != null && a * 1000 > CAB_STALE_MS,
      };
    }),
    dropDrivers: presence.filter((p) => p.location?.coordinates?.length === 2).map((p) => {
      const a = age(p.lastSeen);
      return { id: String(p.driverId), lat: p.location.coordinates[1], lng: p.location.coordinates[0], driver: people.get(String(p.userId)) || null, busy: busyDrivers.has(String(p.driverId)), ageSeconds: a, stale: a != null && a * 1000 > CAB_STALE_MS };
    }),
    drops: drops.map((d) => ({
      id: String(d._id), status: d.status, fare: d.fare, ageMinutes: Math.round((Date.now() - new Date(d.createdAt).getTime()) / 60000),
      pickup: { name: d.pickup.name, note: d.pickup.note, lat: d.pickup.location.coordinates[1], lng: d.pickup.location.coordinates[0] },
      dest: { name: d.dest.name, lat: d.dest.location.coordinates[1], lng: d.dest.location.coordinates[0] },
      rider: people.get(String(d.passengerId)) || null, driver: people.get(String(d.driverUserId)) || null,
    })),
    waiting: waiting.map((w) => {
      const s = sMap.get(String(w.fromStopId));
      return s?.location ? { id: String(w._id), lat: s.location.coordinates[1], lng: s.location.coordinates[0], stop: s.name, seats: w.seats, status: w.status, rider: people.get(String(w.passengerId)) || null } : null;
    }).filter(Boolean),
  };
}

/* -------------------------------------------------------------- activity */

const cancelWho = { passenger: 'the rider', driver: 'the driver', admin: 'an admin', system: 'the system' };

/**
 * Builds the event list. `since` is a Date. `userId` limits it to one person.
 * Every event: { id, at, type, level (good|info|warn|bad), title, detail, people[], link }
 */
async function buildEvents({ since, userId = null, limit = 200 }) {
  const uid = userId ? oid(userId) : null;
  const driverDoc = uid ? await Driver.findOne({ userId: uid }).select('_id').lean() : null;
  const bookingMatch = { updatedAt: { $gte: since }, ...(uid ? { $or: [{ passengerId: uid }, ...(driverDoc ? [{ driverId: driverDoc._id }] : [])] } : {}) };
  const taxiMatch = { updatedAt: { $gte: since }, ...(uid ? { $or: [{ passengerId: uid }, { driverUserId: uid }] } : {}) };
  const sessionMatch = { $or: [{ startedAt: { $gte: since } }, { endedAt: { $gte: since } }], ...(driverDoc ? { driverId: driverDoc._id } : uid ? { _id: null } : {}) };

  const [bookings, taxis, sessions, sos, complaints, warnings, signups] = await Promise.all([
    Booking.find(bookingMatch).sort('-updatedAt').limit(400).lean(),
    TaxiTrip.find(taxiMatch).sort('-updatedAt').limit(300).lean(),
    DriverSession.find(sessionMatch).sort('-startedAt').limit(200).lean(),
    SosAlert.find({ createdAt: { $gte: since }, ...(uid ? { userId: uid } : {}) }).limit(100).lean(),
    Complaint.find({ createdAt: { $gte: since }, ...(uid ? { $or: [{ userId: uid }, { aboutUserId: uid }] } : {}) }).limit(100).lean(),
    Notification.find({ type: { $in: ['driver:warning', 'admin:notice'] }, createdAt: { $gte: since }, ...(uid ? { userId: uid } : {}) }).limit(150).lean(),
    uid ? [] : User.find({ createdAt: { $gte: since }, role: { $in: ['passenger', 'driver'] } }).select('name phone role createdAt').limit(100).lean(),
  ]);

  const dUser = await driverUserMap([...bookings.map((b) => b.driverId), ...sessions.map((s) => s.driverId)]);
  const people = await peopleMap([
    ...bookings.flatMap((b) => [b.passengerId, b.driverUserId]), ...taxis.flatMap((t) => [t.passengerId, t.driverUserId]),
    ...dUser.values(), ...sos.map((s) => s.userId), ...complaints.flatMap((c) => [c.userId, c.aboutUserId]), ...warnings.map((w) => w.userId),
  ]);
  const [routes, stops, vehicles] = await Promise.all([
    Route.find({ _id: { $in: [...bookings.map((b) => b.routeId), ...sessions.map((s) => s.routeId)] } }).select('name').lean(),
    Stop.find({ _id: { $in: bookings.flatMap((b) => [b.fromStopId, b.toStopId]) } }).select('name').lean(),
    Vehicle.find({ _id: { $in: sessions.map((s) => s.vehicleId) } }).select('plate').lean(),
  ]);
  const rName = new Map(routes.map((r) => [String(r._id), r.name]));
  const sName = new Map(stops.map((s) => [String(s._id), s.name]));
  const plate = new Map(vehicles.map((v) => [String(v._id), v.plate]));
  const P = (id) => people.get(String(id)) || null;
  const ppl = (...ids) => ids.map(P).filter(Boolean);
  const out = [];
  const add = (e) => { if (e.at && new Date(e.at) >= since) out.push({ ...e, at: new Date(e.at) }); };

  for (const b of bookings) {
    const drv = b.driverUserId;
    const trip = `${sName.get(String(b.fromStopId)) || '?'} to ${sName.get(String(b.toStopId)) || '?'}`;
    const link = { kind: 'booking', id: String(b._id) };
    const what = b.kind === 'drop' ? 'whole cab' : `${b.seats} seat${b.seats === 1 ? '' : 's'}`;
    add({ id: `b${b._id}r`, at: b.requestedAt, type: 'trip', level: 'info', title: `Booked ${what}`, detail: `${trip}${b.free ? ' (free carpool)' : ` · ₦${b.fare}`}`, people: ppl(b.passengerId, drv), link });
    add({ id: `b${b._id}p`, at: b.pickedUpAt, type: 'trip', level: 'info', title: 'Rider picked up', detail: trip, people: ppl(b.passengerId, drv), link });
    add({ id: `b${b._id}c`, at: b.completedAt, type: 'trip', level: 'good', title: b.autoCompleted ? 'Trip closed by the system (ran too long)' : 'Trip completed', detail: `${trip} · ₦${b.fare}`, people: ppl(b.passengerId, drv), link });
    if (b.status === 'no_show') {
      add({ id: `b${b._id}n`, at: b.cancelledAt, type: 'cancel', level: b.noShowDisputed ? 'bad' : 'warn', title: b.noShowDisputed ? 'Driver marked a no-show, but the rider had tapped "I\'m at the stop"' : 'Driver marked the rider as a no-show', detail: trip, people: ppl(b.passengerId, drv), link });
    } else if (b.status === 'cancelled') {
      const late = b.lateCancel;
      add({
        id: `b${b._id}x`, at: b.cancelledAt, type: 'cancel', level: late || b.cancelledBy === 'driver' ? 'warn' : 'info',
        title: `Cancelled by ${cancelWho[b.cancelledBy] || 'someone'}${late ? ' after the cab was arriving (late cancel)' : ''}`,
        detail: `${trip}${b.cancelReason ? ` · "${b.cancelReason}"` : ''}${b.cancelFeeKobo ? ` · fee ₦${Math.round(b.cancelFeeKobo / 100)}` : ''}`, people: ppl(b.passengerId, drv), link,
      });
    } else if (b.status === 'expired') {
      add({ id: `b${b._id}e`, at: b.updatedAt, type: 'cancel', level: 'info', title: 'Booking expired (nobody accepted)', detail: trip, people: ppl(b.passengerId, drv), link });
    }
  }

  for (const t of taxis) {
    const link = { kind: 'drop', id: String(t._id) };
    const route = `${t.pickup.name} to ${t.dest.name}`;
    add({ id: `t${t._id}r`, at: t.createdAt, type: 'trip', level: 'info', title: 'Drop requested', detail: `${route} · ₦${t.fare}`, people: ppl(t.passengerId), link });
    add({ id: `t${t._id}a`, at: t.acceptedAt, type: 'trip', level: 'info', title: 'Driver accepted the Drop', detail: route, people: ppl(t.passengerId, t.driverUserId), link });
    add({ id: `t${t._id}p`, at: t.pickedUpAt, type: 'trip', level: 'info', title: 'Drop started (rider picked up)', detail: route, people: ppl(t.passengerId, t.driverUserId), link });
    add({ id: `t${t._id}c`, at: t.completedAt, type: 'trip', level: 'good', title: 'Drop completed', detail: `${route} · ₦${t.fare}`, people: ppl(t.passengerId, t.driverUserId), link });
    if (t.status === 'cancelled') add({ id: `t${t._id}x`, at: t.cancelledAt, type: 'cancel', level: t.cancelledBy === 'driver' ? 'warn' : 'info', title: `Drop cancelled by ${cancelWho[t.cancelledBy] || 'someone'}`, detail: `${route}${t.cancelReason ? ` · "${t.cancelReason}"` : ''}`, people: ppl(t.passengerId, t.driverUserId), link });
    if (t.status === 'expired') add({ id: `t${t._id}e`, at: t.cancelledAt || t.updatedAt, type: 'cancel', level: 'warn', title: 'Drop got no driver', detail: route, people: ppl(t.passengerId), link });
  }

  for (const s of sessions) {
    const du = dUser.get(String(s.driverId));
    const kind = s.mode === 'carpool' ? 'carpool' : s.mode === 'drop' ? 'Drop only' : 'shared seats';
    add({ id: `s${s._id}a`, at: s.startedAt, type: 'people', level: 'info', title: `Driver went online (${kind})`, detail: `${rName.get(String(s.routeId)) || ''} · ${plate.get(String(s.vehicleId)) || ''}`, people: ppl(du), link: null });
    add({ id: `s${s._id}z`, at: s.endedAt, type: 'people', level: 'info', title: 'Driver went offline', detail: `${rName.get(String(s.routeId)) || ''} · ${plate.get(String(s.vehicleId)) || ''}`, people: ppl(du), link: null });
  }
  for (const a of sos) add({ id: `sos${a._id}`, at: a.createdAt, type: 'safety', level: 'bad', title: 'SOS pressed', detail: a.note || (a.status === 'open' ? 'Still open' : 'Handled'), people: ppl(a.userId), link: null });
  for (const c of complaints) add({ id: `c${c._id}`, at: c.createdAt, type: 'safety', level: 'warn', title: `Complaint: ${c.type.replace(/_/g, ' ')}`, detail: c.message.slice(0, 160), people: ppl(c.userId, c.aboutUserId), link: null });
  for (const w of warnings) add({ id: `w${w._id}`, at: w.createdAt, type: 'warning', level: 'warn', title: w.type === 'admin:notice' ? 'Staff message sent' : 'Cancellation warning sent', detail: w.body || w.title, people: ppl(w.userId), link: null });
  for (const u of signups) add({ id: `u${u._id}`, at: u.createdAt, type: 'people', level: 'info', title: `New ${u.role === 'driver' ? 'driver' : 'rider'} signed up`, detail: '', people: [person(u)], link: null });

  return out.sort((a, b) => b.at - a.at).slice(0, limit);
}

export async function activity({ hours = 24, type = 'all', limit = 150 }) {
  const h = Math.min(Math.max(num(hours, 24), 1), 24 * 14);
  const events = await buildEvents({ since: new Date(Date.now() - h * 3600 * 1000), limit: 600 });
  const filtered = type === 'all' ? events : events.filter((e) => e.type === type);
  return { events: filtered.slice(0, Math.min(num(limit, 150), 400)), hours: h };
}

/* -------------------------------------------------------------- watchlist */

const R = (level, text) => ({ level, text });
const LEVEL_POINTS = { bad: 3, warn: 1.5, info: 0.5 };
const levelOf = (score) => (score >= 6 ? 'high' : score >= 3 ? 'medium' : 'low');

async function gather(days) {
  const since = new Date(Date.now() - days * DAY);
  const since24 = new Date(Date.now() - DAY);
  const group = (model, match, key, extra = {}) => model.aggregate([{ $match: match }, { $group: { _id: key, n: { $sum: 1 }, ...extra } }]);
  const [riderB, rider24, driverB, driver24, taxiRider, taxiDriver, aboutC, sosC, warnN, locked, lowRated] = await Promise.all([
    Booking.aggregate([{ $match: { requestedAt: { $gte: since } } }, { $group: { _id: '$passengerId', total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, cancels: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'cancelled'] }, { $eq: ['$cancelledBy', 'passenger'] }] }, 1, 0] } }, late: { $sum: { $cond: ['$lateCancel', 1, 0] } }, noShows: { $sum: { $cond: [{ $eq: ['$status', 'no_show'] }, 1, 0] } } } }]),
    Booking.aggregate([{ $match: { status: 'cancelled', cancelledBy: 'passenger', cancelledAt: { $gte: since24 } } }, { $group: { _id: '$passengerId', n: { $sum: 1 } } }]),
    Booking.aggregate([{ $match: { requestedAt: { $gte: since }, driverId: { $exists: true } } }, { $group: { _id: '$driverId', total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, cancels: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'cancelled'] }, { $eq: ['$cancelledBy', 'driver'] }] }, 1, 0] } }, noShows: { $sum: { $cond: [{ $eq: ['$status', 'no_show'] }, 1, 0] } }, disputed: { $sum: { $cond: ['$noShowDisputed', 1, 0] } } } }]),
    Booking.aggregate([{ $match: { status: 'cancelled', cancelledBy: 'driver', cancelledAt: { $gte: since24 } } }, { $group: { _id: '$driverId', n: { $sum: 1 } } }]),
    TaxiTrip.aggregate([{ $match: { createdAt: { $gte: since } } }, { $group: { _id: '$passengerId', total: { $sum: 1 }, cancels: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'cancelled'] }, { $eq: ['$cancelledBy', 'passenger'] }] }, 1, 0] } }, noDriver: { $sum: { $cond: [{ $eq: ['$status', 'expired'] }, 1, 0] } } } }]),
    TaxiTrip.aggregate([{ $match: { createdAt: { $gte: since }, driverUserId: { $exists: true } } }, { $group: { _id: '$driverUserId', total: { $sum: 1 }, cancels: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'cancelled'] }, { $eq: ['$cancelledBy', 'driver'] }] }, 1, 0] } } } }]),
    group(Complaint, { createdAt: { $gte: since }, aboutUserId: { $exists: true } }, '$aboutUserId'),
    group(SosAlert, { createdAt: { $gte: since } }, '$userId'),
    group(Notification, { type: 'driver:warning', createdAt: { $gte: since } }, '$userId'),
    Driver.find({ cancelLockedUntil: { $gt: new Date() } }).select('userId cancelLockedUntil').lean(),
    Driver.find({ ratingCount: { $gte: 5 }, ratingAvg: { $lt: 3.5, $gt: 0 } }).select('userId ratingAvg ratingCount').lean(),
  ]);
  return { riderB, rider24, driverB, driver24, taxiRider, taxiDriver, aboutC, sosC, warnN, locked, lowRated };
}

export async function watchlist({ days = 7 } = {}) {
  const d = Math.min(Math.max(num(days, 7), 1), 60);
  const g = await gather(d);
  const strikeLimit = STRIKE_LIMIT;
  const dUser = await driverUserMap([...g.driverB.map((r) => r._id), ...g.driver24.map((r) => r._id)]);
  const rows = new Map(); // userId -> { role, reasons[], stats }
  const get = (id, role) => {
    const k = String(id);
    if (!rows.has(k)) rows.set(k, { id: k, role, reasons: [], stats: {} });
    return rows.get(k);
  };
  const m = (rowsArr, key = '_id') => new Map(rowsArr.map((r) => [String(r[key]), r]));
  const complaintsAbout = m(g.aboutC);
  const sosBy = m(g.sosC);
  const warnBy = m(g.warnN);
  const taxiRiderM = m(g.taxiRider);

  // ---- riders
  const r24 = m(g.rider24);
  for (const r of g.riderB) {
    const x = get(r._id, 'rider');
    x.stats = { bookings: r.total, completed: r.completed, cancelled: r.cancels, lateCancels: r.late, noShows: r.noShows };
    const n24 = r24.get(String(r._id))?.n || 0;
    if (n24 >= 3) x.reasons.push(R(n24 >= 4 ? 'bad' : 'warn', `Cancelled ${n24} bookings in the last 24 hours`));
    if (r.late >= 1) x.reasons.push(R(r.late >= 3 ? 'bad' : 'warn', `Cancelled late (after the cab was arriving) ${r.late} time${r.late === 1 ? '' : 's'}`));
    if (r.noShows >= 2) x.reasons.push(R(r.noShows >= 3 ? 'bad' : 'warn', `Was not at the stop ${r.noShows} times`));
    if (r.total >= 4 && r.cancels / r.total >= 0.6) x.reasons.push(R('warn', `Cancels ${Math.round((r.cancels / r.total) * 100)}% of the bookings they make`));
    if (strikeLimit > 0 && r.late + r.noShows >= strikeLimit) x.reasons.push(R('info', 'Can only pay from the wallet (too many missed or late-cancelled rides)'));
  }
  for (const t of g.taxiRider) {
    const x = get(t._id, 'rider');
    x.stats = { ...x.stats, drops: t.total, dropsCancelled: t.cancels };
    if (t.cancels >= 2) x.reasons.push(R(t.cancels >= 4 ? 'bad' : 'warn', `Cancelled ${t.cancels} Drops`));
  }

  // ---- drivers (seat trips are keyed by Driver id, Drops by user id)
  const d24 = m(g.driver24);
  for (const r of g.driverB) {
    const uid = dUser.get(String(r._id));
    if (!uid) continue;
    const x = get(uid, 'driver');
    x.stats = { bookings: r.total, completed: r.completed, cancelled: r.cancels, noShowsMarked: r.noShows, disputedNoShows: r.disputed };
    const n24 = d24.get(String(r._id))?.n || 0;
    if (n24 >= 3) x.reasons.push(R(n24 >= 5 ? 'bad' : 'warn', `Cancelled ${n24} bookings in the last 24 hours`));
    if (r.cancels >= 4 && n24 < 3) x.reasons.push(R('warn', `Cancelled ${r.cancels} bookings in ${d} days`));
    if (r.disputed >= 1) x.reasons.push(R('bad', `Marked ${r.disputed} rider${r.disputed === 1 ? '' : 's'} as no-show although they had tapped "I'm at the stop"`));
    if (r.noShows >= 3) x.reasons.push(R('warn', `Marked ${r.noShows} riders as no-show`));
  }
  for (const t of g.taxiDriver) {
    const x = get(t._id, 'driver');
    x.stats = { ...x.stats, drops: t.total, dropsCancelled: t.cancels };
    if (t.cancels >= 2) x.reasons.push(R(t.cancels >= 4 ? 'bad' : 'warn', `Cancelled ${t.cancels} Drops after accepting`));
  }
  for (const l of g.locked) get(l.userId, 'driver').reasons.push(R('bad', `Locked from going online until ${new Date(l.cancelLockedUntil).toLocaleString('en-GB', { timeZone: 'Africa/Lagos' })}`));
  for (const l of g.lowRated) get(l.userId, 'driver').reasons.push(R('warn', `Low rating: ${l.ratingAvg.toFixed(1)} from ${l.ratingCount} rides`));

  // ---- both
  for (const [uid, x] of rows) {
    const c = complaintsAbout.get(uid)?.n || 0;
    if (c) x.reasons.push(R(c >= 2 ? 'bad' : 'warn', `${c} complaint${c === 1 ? '' : 's'} against them`));
    const s = sosBy.get(uid)?.n || 0;
    if (s >= 2) x.reasons.push(R('warn', `Pressed SOS ${s} times`));
    const w = warnBy.get(uid)?.n || 0;
    if (w) x.reasons.push(R('warn', `Got ${w} cancellation warning${w === 1 ? '' : 's'}`));
  }
  // people with complaints, warnings or SOS but no trips in the window
  for (const [uid, c] of complaintsAbout) if (!rows.has(uid)) get(uid, null).reasons.push(R(c.n >= 2 ? 'bad' : 'warn', `${c.n} complaint${c.n === 1 ? '' : 's'} against them`));
  for (const [uid, w] of warnBy) if (!rows.has(uid)) get(uid, 'driver').reasons.push(R('warn', `Got ${w.n} cancellation warning${w.n === 1 ? '' : 's'}`));
  void taxiRiderM;

  const list = [...rows.values()].filter((x) => x.reasons.length);
  const people = await peopleMap(list.map((x) => x.id));
  const out = list.map((x) => {
    const score = x.reasons.reduce((n, r) => n + LEVEL_POINTS[r.level], 0);
    const p = people.get(x.id);
    return { user: p || { id: x.id, name: null, phone: null, role: x.role }, role: x.role || p?.role || null, score, level: levelOf(score), reasons: x.reasons.sort((a, b) => LEVEL_POINTS[b.level] - LEVEL_POINTS[a.level]), stats: x.stats };
  }).filter((x) => x.user.status !== 'deleted').sort((a, b) => b.score - a.score);
  return { days: d, riders: out.filter((x) => x.role === 'rider' || x.role === 'passenger'), drivers: out.filter((x) => x.role === 'driver'), others: out.filter((x) => !['rider', 'passenger', 'driver'].includes(x.role)) };
}

/* ----------------------------------------------------------- user trace */

export async function userTrace(userId, adminUser, { days = 30 } = {}) {
  const u = await User.findById(userId).select('-passwordHash').lean();
  if (!u) throw new AppError(404, 'Person not found', 'NOT_FOUND');
  AdminAccessLog.create({ adminId: adminUser._id, adminName: adminUser.name || adminUser.phone, action: 'view_user', targetUserId: u._id, detail: 'trace' }).catch(() => {});
  const d = Math.min(Math.max(num(days, 30), 1), 180);
  const since = new Date(Date.now() - d * DAY);
  const driver = await Driver.findOne({ userId: u._id }).lean();
  const [events, wl, trail, lastSession, presence] = await Promise.all([
    buildEvents({ since, userId: u._id, limit: 300 }),
    watchlist({ days: Math.min(d, 60) }),
    driver ? LocationPing.find({ userId: u._id }).sort('-at').limit(300).lean() : [],
    driver ? DriverSession.findOne({ driverId: driver._id }).sort('-startedAt').lean() : null,
    driver ? TaxiPresence.findOne({ driverId: driver._id }).lean() : null,
  ]);
  const flag = [...wl.riders, ...wl.drivers, ...wl.others].find((x) => x.user.id === String(u._id));
  const counts = events.reduce((acc, e) => { acc[e.type] = (acc[e.type] || 0) + 1; return acc; }, {});
  const lastSeen = [lastSession?.lastSeen, presence?.lastSeen].filter(Boolean).sort((a, b) => new Date(b) - new Date(a))[0] || null;
  const loc = presence?.online && presence.location?.coordinates ? { lat: presence.location.coordinates[1], lng: presence.location.coordinates[0], at: presence.lastSeen }
    : lastSession?.lastLocation?.coordinates?.length ? { lat: lastSession.lastLocation.coordinates[1], lng: lastSession.lastLocation.coordinates[0], at: lastSession.lastSeen } : null;
  return {
    user: { ...person(u), email: u.email || null, joinedAt: u.createdAt, blockReason: u.blockReason || null, blockedAt: u.blockedAt || null, organization: u.organization?.name || null },
    driver: driver ? { id: String(driver._id), status: driver.status, rating: driver.ratingAvg, ratings: driver.ratingCount, trips: driver.totalTrips, cancelledTrips: driver.cancelledTrips || 0, lockedUntil: driver.cancelLockedUntil || null } : null,
    risk: flag ? { level: flag.level, score: flag.score, reasons: flag.reasons, stats: flag.stats } : { level: 'none', score: 0, reasons: [], stats: {} },
    counts, events, lastSeen, lastLocation: loc,
    trail: trail.reverse().map((p) => ({ lat: p.lat, lng: p.lng, at: p.at, speedKmh: p.speed != null ? Math.round(p.speed * 3.6) : null, kind: p.kind })),
    days: d,
  };
}

/* ----------------------------------------------------------- trip trace */

export async function tripTrace(kind, id) {
  if (kind === 'drop') {
    const t = await TaxiTrip.findById(id).lean();
    if (!t) throw new AppError(404, 'Trip not found', 'NOT_FOUND');
    const people = await peopleMap([t.passengerId, t.driverUserId]);
    const from = t.acceptedAt || t.createdAt;
    const to = t.completedAt || t.cancelledAt || new Date();
    const trail = t.driverUserId ? await LocationPing.find({ userId: t.driverUserId, at: { $gte: from, $lte: to } }).sort('at').limit(1000).lean() : [];
    return {
      kind, id: String(t._id), status: t.status, fare: t.fare, suggestedFare: t.suggestedFare, payment: t.paymentMethod, km: Math.round(t.distanceM / 100) / 10,
      pickup: { name: t.pickup.name, note: t.pickup.note, lat: t.pickup.location.coordinates[1], lng: t.pickup.location.coordinates[0] },
      dest: { name: t.dest.name, lat: t.dest.location.coordinates[1], lng: t.dest.location.coordinates[0] },
      rider: people.get(String(t.passengerId)) || null, driver: people.get(String(t.driverUserId)) || null, bookedFor: t.rider?.name ? t.rider : null,
      cancelledBy: t.cancelledBy || null, cancelReason: t.cancelReason || null,
      times: { requested: t.createdAt, accepted: t.acceptedAt, arrived: t.driverArrivedAt, started: t.pickedUpAt, completed: t.completedAt, cancelled: t.cancelledAt },
      trail: trail.map((p) => ({ lat: p.lat, lng: p.lng, at: p.at })),
    };
  }
  const b = await Booking.findById(id).lean();
  if (!b) throw new AppError(404, 'Booking not found', 'NOT_FOUND');
  const [people, from, to, route] = await Promise.all([
    peopleMap([b.passengerId, b.driverUserId]),
    Stop.findById(b.fromStopId).select('name location').lean(),
    Stop.findById(b.toStopId).select('name location').lean(),
    Route.findById(b.routeId).select('name').lean(),
  ]);
  const end = b.completedAt || b.cancelledAt || new Date();
  const trail = await LocationPing.find({ refId: b.sessionId, at: { $gte: b.confirmedAt || b.requestedAt, $lte: end } }).sort('at').limit(1000).lean();
  const stop = (s) => (s ? { name: s.name, lat: s.location.coordinates[1], lng: s.location.coordinates[0] } : null);
  return {
    kind: 'booking', id: String(b._id), status: b.status, fare: b.fare, payment: b.paymentMethod, seats: b.seats, route: route?.name || '', free: b.free,
    pickup: stop(from), dest: stop(to), rider: people.get(String(b.passengerId)) || null, driver: people.get(String(b.driverUserId)) || null,
    cancelledBy: b.cancelledBy || null, cancelReason: b.cancelReason || null, lateCancel: b.lateCancel, noShowDisputed: b.noShowDisputed,
    times: { requested: b.requestedAt, confirmed: b.confirmedAt, arriving: b.arrivingAt, riderAtStop: b.atStopAt, driverArrived: b.driverArrivedAt, started: b.pickedUpAt, completed: b.completedAt, cancelled: b.cancelledAt },
    trail: trail.map((p) => ({ lat: p.lat, lng: p.lng, at: p.at })),
  };
}

/* ----------------------------------------------------------------- drops */

export async function listDrops({ status = '', page = 1, limit = 25 }) {
  const filter = status === 'active' ? { active: true } : status ? { status } : {};
  const skip = (Math.max(num(page, 1), 1) - 1) * Math.min(num(limit, 25), 100);
  const [rows, total] = await Promise.all([
    TaxiTrip.find(filter).sort('-createdAt').skip(skip).limit(Math.min(num(limit, 25), 100)).lean(),
    TaxiTrip.countDocuments(filter),
  ]);
  const people = await peopleMap(rows.flatMap((t) => [t.passengerId, t.driverUserId]));
  return {
    total,
    drops: rows.map((t) => ({
      id: String(t._id), status: t.status, active: t.active, fare: t.fare, payment: t.paymentMethod, km: Math.round(t.distanceM / 100) / 10, createdAt: t.createdAt,
      pickup: t.pickup.name, dest: t.dest.name, rider: people.get(String(t.passengerId)) || null, driver: people.get(String(t.driverUserId)) || null, cancelledBy: t.cancelledBy || null, cancelReason: t.cancelReason || null,
    })),
  };
}

export async function cancelDrop(id, reason, adminUser) {
  const t = await TaxiTrip.findOne({ _id: id });
  if (!t) throw new AppError(404, 'Trip not found', 'NOT_FOUND');
  const updated = await TaxiTrip.findOneAndUpdate(
    { _id: id, status: { $in: ['searching', 'accepted', 'arriving', 'picked_up'] } },
    { $set: { status: 'cancelled', active: false, cancelledAt: new Date(), cancelledBy: 'admin', cancelReason: reason || 'Cancelled by FoloRide staff', cancelFeeKobo: 0 } },
    { new: true },
  );
  if (!updated) throw new AppError(409, `This Drop is already ${t.status}.`, 'INVALID_STATE');
  await settleBookingDoc('taxi', updated);
  const body = reason ? `FoloRide staff cancelled this Drop: ${reason}` : 'FoloRide staff cancelled this Drop.';
  notifyUser(updated.passengerId, 'taxi:cancelled', { tripId: String(updated._id) }, { title: 'Drop cancelled', body, url: '/', always: true });
  if (updated.driverUserId) notifyUser(updated.driverUserId, 'taxi:cancelled', { tripId: String(updated._id) }, { title: 'Drop cancelled', body, url: '/', always: true });
  void adminUser;
  return { id: String(updated._id), status: updated.status };
}

/** A plain message from staff to one person, for example a warning. It shows in their inbox and as a notification. */
export async function sendNotice(userId, message) {
  const u = await User.findById(userId).select('name').lean();
  if (!u) throw new AppError(404, 'Person not found', 'NOT_FOUND');
  notifyUser(u._id, 'admin:notice', {}, { title: 'Message from FoloRide', body: message, url: '/notifications', always: true, sms: true });
  return { sent: true };
}
