import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { TaxiTrip, TaxiPresence } from './taxi.model.js';
import { Booking } from '../bookings/booking.model.js';
import { Driver } from '../drivers/driver.model.js';
import { User } from '../users/user.model.js';
import { quote as makeQuote, getRates, priceFor, roadDistance } from './taxi.pricing.js';
import { notifyUser } from '../notifications/notifications.service.js';
import { sendSms } from '../notifications/sms.service.js';
import { toKobo, holdFunds, releaseHold, settleBookingDoc, chargeCashCommission, assertCanGoOnline } from '../wallet/wallet.service.js';
import { fileUrl } from '../uploads/storage.service.js';
import { haversine } from '../../utils/geo.js';
import { AppError } from '../../utils/AppError.js';
import { recordPing } from '../monitor/monitor.service.js';
import { LATE_CANCEL_FEE_NAIRA, CAB_STALE_MS } from '../../config/constants.js';

const SEARCH_MS = 5 * 60 * 1000; // how long a request stays open for drivers
const REOPEN_MS = 3 * 60 * 1000; // when a driver drops out, the request is offered again for this long
const RADIUS_M = Number(process.env.TAXI_RADIUS_METERS ?? 6000); // drivers this close to the pickup see the request
const MAX_TRIP_M = 150 * 1000; // sanity limit
const ARRIVE_M = 1000; // "I've arrived" only counts this close to the pickup
const ACTIVE = ['searching', 'accepted', 'arriving', 'picked_up'];

const genCode = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
const ll = (p) => ({ lat: p.location.coordinates[1], lng: p.location.coordinates[0] });
const pt = (p) => ({ type: 'Point', coordinates: [p.lng, p.lat] });
const firstName = (n) => (n ? n.split(' ')[0] : 'Driver');
const fresh = () => new Date(Date.now() - CAB_STALE_MS);

export const taxiQuote = async (pickup, dest) => {
  assertTripSane(pickup, dest);
  return makeQuote(pickup, dest);
};

function assertTripSane(pickup, dest) {
  const m = haversine(pickup, dest);
  if (m < 200) throw new AppError(400, 'Pickup and destination are too close together.', 'TRIP_TOO_SHORT');
  if (m > MAX_TRIP_M) throw new AppError(400, 'That trip is too far for a Drop.', 'TRIP_TOO_LONG');
}

/* ------------------------------------------------------------------ rider */

export async function createTrip(user, { pickup, dest, offerFare, paymentMethod = 'cash', rider }) {
  assertTripSane(pickup, dest);
  if (await TaxiTrip.exists({ passengerId: user._id, active: true })) throw new AppError(409, 'You already have a Drop in progress', 'ALREADY_BOOKED');
  if (await Booking.exists({ passengerId: user._id, active: true })) throw new AppError(409, 'You already have an active booking', 'ALREADY_BOOKED');

  // Price is worked out again here from the real rates. The app's number is only the rider's offer.
  const { meters, source } = await roadDistance(pickup, dest);
  const p = priceFor(meters, await getRates());
  const fare = offerFare == null ? p.suggested : Math.round(offerFare);
  if (fare < p.min || fare > p.max) throw new AppError(400, `Your price must be between ₦${p.min} and ₦${p.max} for this trip.`, 'FARE_OUT_OF_BAND');

  const _id = new mongoose.Types.ObjectId();
  const heldKobo = paymentMethod === 'wallet' ? toKobo(fare) : 0;
  const hold = { userId: user._id, kind: 'taxi', refId: String(_id), kobo: heldKobo };
  if (heldKobo) await holdFunds(hold);

  let trip;
  try {
    for (let i = 0; i < 5 && !trip; i++) {
      try {
        trip = await TaxiTrip.create({
          _id,
          passengerId: user._id,
          pickup: { name: pickup.name, note: pickup.note, location: pt(pickup) },
          dest: { name: dest.name, location: pt(dest) },
          ...(rider?.name || rider?.phone ? { rider } : {}),
          distanceM: meters,
          distanceSource: source,
          suggestedFare: p.suggested,
          fare,
          paymentMethod,
          heldKobo,
          code: genCode(),
          status: 'searching',
          active: true,
          expiresAt: new Date(Date.now() + SEARCH_MS),
        });
      } catch (e) {
        if (e.code === 11000 && e.keyPattern?.passengerId) throw new AppError(409, 'You already have a Drop in progress', 'ALREADY_BOOKED');
        throw e;
      }
    }
  } catch (e) {
    if (heldKobo) await releaseHold(hold);
    throw e;
  }
  offerToNearbyDrivers(trip, user).catch(() => {});
  return presentTrip(trip, 'passenger');
}

async function offerToNearbyDrivers(trip, user) {
  const near = await TaxiPresence.find({
    online: true,
    lastSeen: { $gte: fresh() },
    location: { $near: { $geometry: trip.pickup.location, $maxDistance: RADIUS_M } },
  }).limit(20).lean();
  for (const d of near) {
    notifyUser(
      d.userId,
      'taxi:request',
      { tripId: String(trip._id) },
      { title: 'New Drop request', body: `${trip.pickup.name} to ${trip.dest.name} · ₦${trip.fare}`, url: '/', always: true },
    );
  }
}

export async function activeTripFor(user) {
  const t = await TaxiTrip.findOne({ passengerId: user._id, active: true });
  return t ? presentTrip(t, 'passenger') : null;
}

export async function listTrips(user, { skip = 0, limit = 15 } = {}) {
  const rows = await TaxiTrip.find({ passengerId: user._id }).sort('-createdAt').skip(skip).limit(limit);
  return Promise.all(rows.map((t) => presentTrip(t, 'passenger')));
}

export async function cancelByPassenger(user, id, reason) {
  const t = await TaxiTrip.findOne({ _id: id, passengerId: user._id });
  if (!t) throw new AppError(404, 'Trip not found', 'NOT_FOUND');
  if (t.status === 'picked_up') throw new AppError(409, 'The trip has started. Ask the driver to end it.', 'INVALID_STATE');
  // Free until the driver has arrived; after that a small fee (it only applies to wallet payers, like seat bookings).
  const fee = t.status === 'arriving' && t.paymentMethod === 'wallet' ? Math.min(toKobo(LATE_CANCEL_FEE_NAIRA), t.heldKobo) : 0;
  const updated = await finish(t._id, ['searching', 'accepted', 'arriving'], 'cancelled', {
    cancelledBy: 'passenger',
    cancelReason: String(reason || '').slice(0, 200) || undefined,
    cancelFeeKobo: fee,
  });
  if (!updated) throw new AppError(409, `Trip is ${t.status}`, 'INVALID_STATE');
  await settleBookingDoc('taxi', updated);
  if (updated.driverUserId) {
    notifyUser(updated.driverUserId, 'taxi:cancelled', { tripId: String(updated._id) }, { title: 'Drop cancelled', body: 'The rider cancelled this Drop.', url: '/', always: true });
  }
  return { id: String(updated._id), status: updated.status };
}

/* ----------------------------------------------------------------- driver */

export async function setPresence(driver, { online, lat, lng }) {
  if (online) {
    await assertCanGoOnline(driver.userId);
    if (lat === undefined || lng === undefined) throw new AppError(400, 'Location is needed to go online', 'LOCATION_REQUIRED');
    if (await Booking.exists({ driverId: driver._id, active: true })) throw new AppError(409, 'Finish your current booking first', 'BUSY');
  }
  const set = { online: Boolean(online), lastSeen: new Date(), userId: driver.userId, ...(lat !== undefined && lng !== undefined && { location: pt({ lat, lng }) }) };
  const p = await TaxiPresence.findOneAndUpdate({ driverId: driver._id }, { $set: set }, { upsert: true, new: true });
  return { online: p.online };
}

export async function ping(driver, { lat, lng }) {
  const p = await TaxiPresence.findOneAndUpdate(
    { driverId: driver._id, online: true },
    { $set: { location: pt({ lat, lng }), lastSeen: new Date() } },
    { new: true },
  );
  if (!p) throw new AppError(409, 'You are offline for Drops', 'OFFLINE');
  recordPing({ kind: 'taxi', userId: driver.userId, refId: driver._id, lat, lng }); // trail for the admin monitor
  return { ok: true };
}

export async function presenceFor(driver) {
  const p = await TaxiPresence.findOne({ driverId: driver._id }).lean();
  const active = await TaxiTrip.findOne({ driverId: driver._id, active: true });
  return { online: Boolean(p?.online && p.lastSeen > fresh()), trip: active ? await presentTrip(active, 'driver') : null };
}

/** Open requests near this driver, nearest pickup first. */
export async function openRequests(driver) {
  const p = await TaxiPresence.findOne({ driverId: driver._id, online: true, lastSeen: { $gte: fresh() } }).lean();
  if (!p) return [];
  if (await TaxiTrip.exists({ driverId: driver._id, active: true })) return [];
  const rows = await TaxiTrip.find({
    status: 'searching',
    expiresAt: { $gt: new Date() },
    'pickup.location': { $near: { $geometry: p.location, $maxDistance: RADIUS_M } },
  }).limit(15);
  const me = { lat: p.location.coordinates[1], lng: p.location.coordinates[0] };
  const out = [];
  for (const t of rows) out.push({ ...(await presentTrip(t, 'driver-offer')), pickupDistanceM: Math.round(haversine(me, ll(t.pickup))) });
  return out;
}

export async function acceptTrip(driver, id) {
  const p = await TaxiPresence.findOne({ driverId: driver._id, online: true, lastSeen: { $gte: fresh() } }).lean();
  if (!p) throw new AppError(409, 'Go online for Drops first', 'OFFLINE');
  if (await TaxiTrip.exists({ driverId: driver._id, active: true })) throw new AppError(409, 'You already have a Drop in progress', 'BUSY');
  if (await Booking.exists({ driverId: driver._id, active: true })) throw new AppError(409, 'Finish your current booking first', 'BUSY');
  // Only one driver can win: the status flips from "searching" in one atomic step.
  let t;
  try {
    t = await TaxiTrip.findOneAndUpdate(
      { _id: id, status: 'searching', expiresAt: { $gt: new Date() } },
      { $set: { status: 'accepted', driverId: driver._id, driverUserId: driver.userId, acceptedAt: new Date() } },
      { new: true },
    );
  } catch (e) {
    if (e.code === 11000) throw new AppError(409, 'You already have a Drop in progress', 'BUSY');
    throw e;
  }
  if (!t) throw new AppError(409, 'Another driver already took this Drop, or it expired.', 'TAKEN');
  const view = await presentTrip(t, 'passenger');
  notifyUser(t.passengerId, 'taxi:status', { tripId: String(t._id), status: 'accepted' }, { title: 'Driver on the way', body: `${view.driver?.name || 'Your driver'} accepted your Drop. Show your trip code at pickup.`, url: '/trip', always: true, sms: true });
  // Booked for someone else: the person riding gets the driver, the plate and the code by SMS.
  if (t.rider?.phone) {
    const d = await Driver.findById(driver._id).populate('vehicleId', 'plate colour make model').lean();
    const car = d?.vehicleId ? `${d.vehicleId.colour || ''} ${d.vehicleId.make || ''} ${d.vehicleId.model || ''} (${d.vehicleId.plate})`.replace(/\s+/g, ' ').trim() : 'a FoloRide cab';
    sendSms(t.rider.phone, `FoloRide Drop for you: ${firstName(view.driver?.name)} is coming in ${car}. Trip code ${t.code}: give it to the driver when you get in.`).catch(() => {});
  }
  return presentTrip(t, 'driver');
}

async function mine(driver, id) {
  const t = await TaxiTrip.findOne({ _id: id, driverId: driver._id });
  if (!t) throw new AppError(404, 'Trip not found', 'NOT_FOUND');
  return t;
}

export async function markArrived(driver, id) {
  const t = await mine(driver, id);
  const p = await TaxiPresence.findOne({ driverId: driver._id }).lean();
  if (p?.location && p.lastSeen > fresh() && haversine({ lat: p.location.coordinates[1], lng: p.location.coordinates[0] }, ll(t.pickup)) > ARRIVE_M) {
    throw new AppError(409, 'You are not near the pickup yet.', 'NOT_NEAR');
  }
  const u = await TaxiTrip.findOneAndUpdate({ _id: t._id, status: 'accepted' }, { $set: { status: 'arriving', driverArrivedAt: new Date() } }, { new: true });
  if (!u) throw new AppError(409, `Trip is ${t.status}`, 'INVALID_STATE');
  notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'arriving' }, { title: 'Your driver has arrived', body: 'Show your trip code to start the Drop.', url: '/trip', always: true, sms: true });
  return presentTrip(u, 'driver');
}

export async function startTrip(driver, id, code) {
  const t = await mine(driver, id);
  if (t.code !== code) throw new AppError(400, 'Wrong trip code', 'WRONG_CODE');
  const u = await TaxiTrip.findOneAndUpdate({ _id: t._id, status: { $in: ['accepted', 'arriving'] } }, { $set: { status: 'picked_up', pickedUpAt: new Date() } }, { new: true });
  if (!u) throw new AppError(409, `Trip is ${t.status}`, 'INVALID_STATE');
  notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'picked_up' }, { title: 'Trip started', body: 'You are on your way.', url: '/trip', always: true });
  return presentTrip(u, 'driver');
}

export async function completeTrip(driver, id) {
  const t = await mine(driver, id);
  const u = await finish(t._id, ['picked_up'], 'completed', { paymentConfirmed: true });
  if (!u) throw new AppError(409, `Trip is ${t.status}`, 'INVALID_STATE');
  await settleBookingDoc('taxi', u);
  await chargeCashCommission(u);
  await Driver.updateOne({ _id: driver._id }, { $inc: { totalTrips: 1 } });
  notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'completed' }, { title: 'Trip complete', body: 'Thanks for riding with FoloRide.', url: '/activity', always: true });
  return presentTrip(u, 'driver');
}

/** A driver who cannot do the Drop hands it back: the request is offered to other drivers again. */
export async function driverCancel(driver, id) {
  const t = await mine(driver, id);
  const left = t.expiresAt && t.expiresAt > new Date() ? t.expiresAt : new Date(Date.now() + REOPEN_MS);
  const u = await TaxiTrip.findOneAndUpdate(
    { _id: t._id, status: { $in: ['accepted', 'arriving'] } },
    { $set: { status: 'searching', expiresAt: new Date(Math.max(left.getTime(), Date.now() + REOPEN_MS)) }, $unset: { driverId: '', driverUserId: '', acceptedAt: '', driverArrivedAt: '' } },
    { new: true },
  );
  if (!u) throw new AppError(409, `Trip is ${t.status}`, 'INVALID_STATE');
  notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'searching' }, { title: 'Looking for another driver', body: 'Your driver could not make it. We are finding you another one.', url: '/trip', always: true });
  const user = await User.findById(u.passengerId);
  offerToNearbyDrivers(u, user).catch(() => {});
  return { id: String(u._id), status: u.status };
}

/* ------------------------------------------------------------------- jobs */

/** Called by the 30-second job: requests nobody accepted in time are closed and any held money goes back. */
export async function expireTaxiTrips() {
  const stale = await TaxiTrip.find({ status: 'searching', expiresAt: { $lt: new Date() } }).limit(50);
  for (const t of stale) {
    const u = await finish(t._id, ['searching'], 'expired', { cancelledBy: 'system', cancelReason: 'No driver accepted in time' });
    if (!u) continue;
    await settleBookingDoc('taxi', u).catch(() => {});
    notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'expired' }, { title: 'No driver found', body: 'No driver accepted your Drop this time. You have not been charged. Try again, or raise your price a little.', url: '/', always: true, sms: true });
  }
  return stale.length;
}

/** A trip left "started" for too long is closed so it cannot block the rider or driver forever. */
export async function autoCompleteStaleTaxiTrips(maxMs) {
  const stale = await TaxiTrip.find({ status: 'picked_up', pickedUpAt: { $lt: new Date(Date.now() - maxMs) } }).limit(50);
  for (const t of stale) {
    const u = await finish(t._id, ['picked_up'], 'completed', { paymentConfirmed: true });
    if (!u) continue;
    await settleBookingDoc('taxi', u).catch(() => {});
    await chargeCashCommission(u).catch(() => {});
  }
  return stale.length;
}

/* ---------------------------------------------------------------- helpers */

async function finish(id, from, status, extra = {}) {
  const now = new Date();
  return TaxiTrip.findOneAndUpdate(
    { _id: id, status: { $in: from } },
    { $set: { status, active: ACTIVE.includes(status), ...(status === 'completed' && { completedAt: now }), ...(['cancelled', 'expired'].includes(status) && { cancelledAt: now }), ...extra } },
    { new: true },
  );
}

/**
 * How a trip looks to the app.
 *  passenger: sees the code and the driver (once accepted)
 *  driver: never sees the code; sees pickup note and rider contact
 *  driver-offer: what a driver sees before accepting (no rider contact, destination name only)
 */
export async function presentTrip(input, viewer) {
  const t = input.toObject ? input.toObject() : input;
  const v = {
    id: String(t._id),
    status: t.status,
    active: t.active,
    pickup: { name: t.pickup.name, ...ll(t.pickup), note: t.pickup.note || null },
    dest: { name: t.dest.name, ...ll(t.dest) },
    distanceM: t.distanceM,
    fare: t.fare,
    suggestedFare: t.suggestedFare,
    paymentMethod: t.paymentMethod,
    expiresAt: t.expiresAt || null,
    requestedAt: t.createdAt,
    completedAt: t.completedAt || null,
    cancelledBy: t.cancelledBy || null,
  };
  if (viewer === 'passenger') v.code = ['searching', 'accepted', 'arriving'].includes(t.status) ? t.code : null;
  if (viewer === 'passenger' || viewer === 'driver') v.rider = t.rider?.name || t.rider?.phone ? { name: t.rider.name || null, phone: t.rider.phone || null } : null;
  if (viewer === 'driver') {
    const u = await User.findById(t.passengerId).select('name phone').lean();
    v.passenger = { name: firstName(u?.name), phone: t.rider?.phone ? undefined : u?.phone || null };
  }
  if (viewer === 'passenger' && t.driverId) {
    const d = await Driver.findById(t.driverId).populate('userId', 'name').populate('vehicleId', 'plate make model colour').lean();
    const p = await TaxiPresence.findOne({ driverId: t.driverId }).lean();
    v.driver = {
      name: firstName(d?.userId?.name),
      ratingAvg: d?.ratingAvg || 0,
      ratingCount: d?.ratingCount || 0,
      photoUrl: await fileUrl(d?.profilePhotoKey).catch(() => null),
      vehicle: d?.vehicleId ? { plate: d.vehicleId.plate, make: d.vehicleId.make, model: d.vehicleId.model, colour: d.vehicleId.colour } : null,
      location: p?.location?.coordinates ? { lat: p.location.coordinates[1], lng: p.location.coordinates[0] } : null,
    };
  }
  return v;
}
