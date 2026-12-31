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
import { Rating } from '../ratings/rating.model.js';
import { RiderRating } from '../ratings/rider-rating.model.js';
import { LedgerEntry } from '../wallet/wallet.models.js';
import { OFFER_TTL_MS, MAX_OFFERS, MAX_SCHEDULED, RELEASE_BEFORE_MS, offerFareError, liveOffers, latestByDriver, scheduleError, releaseWindow } from './taxi.offers.js';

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

export async function createTrip(user, { pickup, dest, offerFare, paymentMethod = 'cash', rider, scheduledFor }) {
  assertTripSane(pickup, dest);
  const when = scheduledFor ? new Date(scheduledFor) : null;
  if (when) {
    // Booked ahead: it does not block anything the rider does now, so only the limit on how many is checked.
    const err = scheduleError(when);
    if (err) throw new AppError(400, err, 'SCHEDULE_OUT_OF_RANGE');
    if ((await TaxiTrip.countDocuments({ passengerId: user._id, status: 'scheduled' })) >= MAX_SCHEDULED) {
      throw new AppError(409, `You can have ${MAX_SCHEDULED} booked-ahead Drops at a time.`, 'TOO_MANY_SCHEDULED');
    }
  } else {
    if (await TaxiTrip.exists({ passengerId: user._id, active: true })) throw new AppError(409, 'You already have a Drop in progress', 'ALREADY_BOOKED');
    if (await Booking.exists({ passengerId: user._id, active: true })) throw new AppError(409, 'You already have an active booking', 'ALREADY_BOOKED');
  }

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
          ...(when
            ? { status: 'scheduled', active: false, scheduledFor: when }
            : { status: 'searching', active: true, expiresAt: new Date(Date.now() + SEARCH_MS) }),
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
  if (!when) offerToNearbyDrivers(trip, user).catch(() => {});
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
      { title: 'New Drop request', body: `${trip.pickup.name} to ${trip.dest.name} · ₦${trip.fare}${trip.scheduledFor ? ` · pickup ${new Date(trip.scheduledFor).toLocaleString('en-NG', { timeZone: 'Africa/Lagos', weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : ''}`, url: '/', always: true },
    );
  }
}

export async function activeTripFor(user) {
  const t = await TaxiTrip.findOne({ passengerId: user._id, active: true });
  return t ? presentTrip(t, 'passenger') : null;
}

export async function scheduledTrips(user) {
  const rows = await TaxiTrip.find({ passengerId: user._id, status: 'scheduled' }).sort('scheduledFor').limit(10);
  return Promise.all(rows.map((t) => presentTrip(t, 'passenger')));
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
  const updated = await finish(t._id, ['scheduled', 'searching', 'accepted', 'arriving'], 'cancelled', {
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
    passengerId: { $ne: driver.userId }, // OWN_DROP
    expiresAt: { $gt: new Date() },
    'pickup.location': { $near: { $geometry: p.location, $maxDistance: RADIUS_M } },
  }).limit(15);
  const me = { lat: p.location.coordinates[1], lng: p.location.coordinates[0] };
  const out = [];
  for (const t of rows) out.push({ ...(await presentTrip(t, 'driver-offer', driver._id)), pickupDistanceM: Math.round(haversine(me, ll(t.pickup))) });
  return out;
}

async function assertDriverFree(driver) {
  const p = await TaxiPresence.findOne({ driverId: driver._id, online: true, lastSeen: { $gte: fresh() } }).lean();
  if (!p) throw new AppError(409, 'Go online for Drops first', 'OFFLINE');
  if (await TaxiTrip.exists({ driverId: driver._id, active: true })) throw new AppError(409, 'You already have a Drop in progress', 'BUSY');
  if (await Booking.exists({ driverId: driver._id, active: true })) throw new AppError(409, 'Finish your current booking first', 'BUSY');
  return p;
}

/** Tells the rider (and a passenger booked for by someone else) who is coming. Used by every way a Drop gets accepted. */
async function announceAccepted(t, driver) {
  const view = await presentTrip(t, 'passenger');
  notifyUser(t.passengerId, 'taxi:status', { tripId: String(t._id), status: 'accepted' }, { title: 'Driver on the way', body: `${view.driver?.name || 'Your driver'} accepted your Drop at ₦${t.fare}. Show your trip code at pickup.`, url: '/trip', always: true, sms: true });
  // Booked for someone else: the person riding gets the driver, the plate and the code by SMS.
  if (t.rider?.phone) {
    const d = await Driver.findById(driver._id).populate('vehicleId', 'plate colour make model').lean();
    const car = d?.vehicleId ? `${d.vehicleId.colour || ''} ${d.vehicleId.make || ''} ${d.vehicleId.model || ''} (${d.vehicleId.plate})`.replace(/\s+/g, ' ').trim() : 'a FoloRide cab';
    sendSms(t.rider.phone, `FoloRide Drop for you: ${firstName(view.driver?.name)} is coming in ${car}. Trip code ${t.code}: give it to the driver when you get in.`).catch(() => {});
  }
}

export async function acceptTrip(driver, id) {
  await assertDriverFree(driver);
  // Only one driver can win: the status flips from "searching" in one atomic step.
  let t;
  try {
    t = await TaxiTrip.findOneAndUpdate(
      { _id: id, status: 'searching', passengerId: { $ne: driver.userId }, expiresAt: { $gt: new Date() } },
      { $set: { status: 'accepted', driverId: driver._id, driverUserId: driver.userId, acceptedAt: new Date() } },
      { new: true },
    );
  } catch (e) {
    if (e.code === 11000) throw new AppError(409, 'You already have a Drop in progress', 'BUSY');
    throw e;
  }
  if (!t) throw new AppError(409, 'Another driver already took this Drop, or it expired.', 'TAKEN');
  await announceAccepted(t, driver);
  return presentTrip(t, 'driver');
}

/* ------------------------------------------------------------ haggling */

const bandFor = async (t) => priceFor(t.distanceM, await getRates());

async function openTrip(filter) {
  const t = await TaxiTrip.findOne({ ...filter, status: 'searching', expiresAt: { $gt: new Date() } });
  if (!t) throw new AppError(409, 'This Drop is no longer open.', 'TAKEN');
  return t;
}

/**
 * Accepts a Drop at an agreed price. If the price is higher than what the rider's wallet already holds, the extra is held
 * first (and given back if another driver wins the race). If it is lower, the rest is released when the trip finishes.
 */
async function assignAtFare(driver, t, fare, offerId) {
  await assertDriverFree(driver);
  const kobo = toKobo(fare);
  const held = t.heldKobo || 0;
  let extra = 0;
  let extraRef;
  if (t.paymentMethod === 'wallet' && kobo > held) {
    extra = kobo - held;
    extraRef = `${t._id}-x${crypto.randomBytes(3).toString('hex')}`;
    try {
      await holdFunds({ userId: t.passengerId, kind: 'taxi', refId: extraRef, kobo: extra });
    } catch (e) {
      if (e.statusCode === 402) throw new AppError(402, "The rider's wallet cannot cover that price. They can top up, pay cash, or agree a lower price.", 'INSUFFICIENT_FUNDS');
      throw e;
    }
  }
  const undo = () => (extra ? releaseHold({ userId: t.passengerId, driverUserId: driver.userId, kind: 'taxi', refId: extraRef, kobo: extra }).catch(() => {}) : null);
  let u;
  try {
    u = await TaxiTrip.findOneAndUpdate(
      { _id: t._id, status: 'searching', expiresAt: { $gt: new Date() }, heldKobo: held },
      { $set: { status: 'accepted', driverId: driver._id, driverUserId: driver.userId, acceptedAt: new Date(), fare, chargeKobo: kobo, heldKobo: held + extra } },
      { new: true },
    );
  } catch (e) {
    await undo();
    if (e.code === 11000) throw new AppError(409, 'You already have a Drop in progress', 'BUSY');
    throw e;
  }
  if (!u) {
    await undo();
    throw new AppError(409, 'Another driver already took this Drop, or it expired.', 'TAKEN');
  }
  if (offerId) await TaxiTrip.updateOne({ _id: u._id }, { $set: { 'offers.$[o].status': 'accepted' } }, { arrayFilters: [{ 'o._id': offerId }] });
  await announceAccepted(u, driver);
  return u;
}

/** A driver proposes a different price for an open Drop. Replaces any earlier offer from the same driver. */
export async function driverOffer(driver, id, fare) {
  const p = await assertDriverFree(driver);
  const t = await openTrip({ _id: id });
  if (String(t.passengerId) === String(driver.userId)) throw new AppError(400, "You can't take your own Drop", 'OWN_DROP');
  if (haversine({ lat: p.location.coordinates[1], lng: p.location.coordinates[0] }, ll(t.pickup)) > RADIUS_M * 1.5) {
    throw new AppError(403, 'This Drop is too far from you.', 'TOO_FAR');
  }
  const e = offerFareError(fare, await bandFor(t));
  if (e) throw new AppError(400, e, 'FARE_OUT_OF_BAND');
  if (fare === t.fare) throw new AppError(400, "That is the rider's price. Tap Accept instead.", 'SAME_PRICE');
  if ((t.offers || []).length >= MAX_OFFERS) throw new AppError(409, 'There have been too many offers on this Drop.', 'TOO_MANY_OFFERS');
  await TaxiTrip.updateOne({ _id: t._id, status: 'searching' }, { $set: { 'offers.$[o].status': 'replaced' } }, { arrayFilters: [{ 'o.driverId': driver._id, 'o.status': 'pending' }] });
  const offer = { _id: new mongoose.Types.ObjectId(), by: 'driver', driverId: driver._id, driverUserId: driver.userId, fare, status: 'pending', at: new Date() };
  const ok = await TaxiTrip.updateOne({ _id: t._id, status: 'searching' }, { $push: { offers: offer } });
  if (!ok.modifiedCount) throw new AppError(409, 'This Drop is no longer open.', 'TAKEN');
  const me = await User.findById(driver.userId).select('name').lean();
  notifyUser(t.passengerId, 'taxi:offer', { tripId: String(t._id) }, { title: 'A driver offered a price', body: `${firstName(me?.name)} can take you for ₦${fare}. Open the app to answer.`, url: '/drop/trip', always: true });
  return { id: String(offer._id), fare, expiresAt: new Date(offer.at.getTime() + OFFER_TTL_MS) };
}

async function driverOfferOnTrip(user, tripId, offerId) {
  const t = await TaxiTrip.findOne({ _id: tripId, passengerId: user._id, status: 'searching', expiresAt: { $gt: new Date() } });
  if (!t) throw new AppError(409, 'This Drop is no longer open.', 'TAKEN');
  const o = liveOffers(t.offers).find((x) => String(x._id) === String(offerId) && x.by === 'driver');
  if (!o) throw new AppError(409, 'That offer is no longer available.', 'OFFER_GONE');
  return { t, o };
}

export async function passengerAcceptOffer(user, tripId, offerId) {
  const { t, o } = await driverOfferOnTrip(user, tripId, offerId);
  const driver = await Driver.findById(o.driverId);
  if (!driver) throw new AppError(409, 'That driver is no longer available.', 'OFFER_GONE');
  const u = await assignAtFare(driver, t, o.fare, o._id);
  return presentTrip(u, 'passenger');
}

export async function passengerDeclineOffer(user, tripId, offerId) {
  const { t, o } = await driverOfferOnTrip(user, tripId, offerId);
  await TaxiTrip.updateOne({ _id: t._id }, { $set: { 'offers.$[o].status': 'declined' } }, { arrayFilters: [{ 'o._id': o._id }] });
  notifyUser(o.driverUserId, 'taxi:offer', { tripId: String(t._id) }, { title: 'Offer declined', body: `The rider did not take your ₦${o.fare} offer.`, url: '/', always: true });
  return { ok: true };
}

/** The rider answers a driver's price with a price of their own. */
export async function passengerCounter(user, tripId, offerId, fare) {
  const { t, o } = await driverOfferOnTrip(user, tripId, offerId);
  const e = offerFareError(fare, await bandFor(t));
  if (e) throw new AppError(400, e, 'FARE_OUT_OF_BAND');
  if (fare === o.fare) throw new AppError(400, "That is the driver's price. Tap Accept instead.", 'SAME_PRICE');
  if ((t.offers || []).length >= MAX_OFFERS) throw new AppError(409, 'There have been too many offers on this Drop.', 'TOO_MANY_OFFERS');
  await TaxiTrip.updateOne({ _id: t._id, status: 'searching' }, { $set: { 'offers.$[o].status': 'countered' } }, { arrayFilters: [{ 'o._id': o._id }] });
  const offer = { _id: new mongoose.Types.ObjectId(), by: 'passenger', driverId: o.driverId, driverUserId: o.driverUserId, fare, status: 'pending', at: new Date() };
  await TaxiTrip.updateOne({ _id: t._id, status: 'searching' }, { $push: { offers: offer } });
  notifyUser(o.driverUserId, 'taxi:offer', { tripId: String(t._id) }, { title: 'The rider countered', body: `They can pay ₦${fare}. Open the app to answer.`, url: '/', always: true });
  return { ok: true, fare };
}

/** A driver answers the rider's counter-price: accept it (the Drop is theirs) or decline it. */
export async function driverRespond(driver, tripId, accept) {
  const t = await openTrip({ _id: tripId });
  const mine = liveOffers(t.offers).find((x) => String(x.driverId) === String(driver._id) && x.by === 'passenger');
  if (!mine) throw new AppError(409, 'There is no price from the rider waiting for your answer.', 'OFFER_GONE');
  if (accept) return presentTrip(await assignAtFare(driver, t, mine.fare, mine._id), 'driver');
  await TaxiTrip.updateOne({ _id: t._id }, { $set: { 'offers.$[o].status': 'declined' } }, { arrayFilters: [{ 'o._id': mine._id }] });
  notifyUser(t.passengerId, 'taxi:offer', { tripId: String(t._id) }, { title: 'Counter-price declined', body: `The driver did not agree to ₦${mine.fare}.`, url: '/drop/trip', always: true });
  return { ok: true };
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

/** Called by the 30-second job: booked-ahead Drops open to drivers shortly before pickup time. */
export async function releaseScheduledTrips() {
  const due = await TaxiTrip.find({ status: 'scheduled', scheduledFor: { $lte: new Date(Date.now() + RELEASE_BEFORE_MS) } }).limit(50);
  let n = 0;
  for (const t of due) {
    const { closesAt } = releaseWindow(t.scheduledFor);
    let u = null;
    const busy = (await Booking.exists({ passengerId: t.passengerId, active: true })) || (await TaxiTrip.exists({ passengerId: t.passengerId, active: true }));
    if (!busy) {
      try {
        u = await TaxiTrip.findOneAndUpdate(
          { _id: t._id, status: 'scheduled' },
          { $set: { status: 'searching', active: true, expiresAt: new Date(closesAt), scheduledReleasedAt: new Date() } },
          { new: true },
        );
      } catch (e) {
        if (e.code !== 11000) throw e; // the rider started another Drop at the same moment
      }
    }
    if (u) {
      n += 1;
      notifyUser(u.passengerId, 'taxi:status', { tripId: String(u._id), status: 'searching' }, { title: 'Finding your driver', body: 'Your booked-ahead Drop is now open to drivers.', url: '/drop/trip', always: true });
      const user = await User.findById(u.passengerId);
      offerToNearbyDrivers(u, user).catch(() => {});
    } else if (busy) {
      const c = await finish(t._id, ['scheduled'], 'cancelled', { cancelledBy: 'system', cancelReason: 'You had another trip running at pickup time' });
      if (c) {
        await settleBookingDoc('taxi', c).catch(() => {});
        notifyUser(c.passengerId, 'taxi:status', { tripId: String(c._id), status: 'cancelled' }, { title: 'Booked-ahead Drop cancelled', body: 'You had another trip running at pickup time, so this Drop was cancelled and any held money returned.', url: '/', always: true, sms: true });
      }
    }
  }
  return n;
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
export async function presentTrip(input, viewer, forDriverId) {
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
    scheduledFor: t.scheduledFor || null,
    rated: Boolean(t.rated),
    ratingScore: t.ratingScore || null,
    riderRated: Boolean(t.riderRated),
  };
  if (t.status === 'searching' && viewer !== 'passenger-list') {
    const b = priceFor(t.distanceM, await getRates());
    v.band = { min: b.min, max: b.max };
  }
  // Haggling: the rider sees every driver's live offer; a driver sees only their own conversation with this rider.
  const live = t.status === 'searching' ? liveOffers(t.offers) : [];
  if (viewer === 'passenger' && live.length) {
    const best = latestByDriver(live);
    const ds = await Driver.find({ _id: { $in: best.map((o) => o.driverId) } }).populate('userId', 'name').populate('vehicleId', 'plate make model colour').lean();
    const byId = new Map(ds.map((d) => [String(d._id), d]));
    v.offers = best.map((o) => {
      const d = byId.get(String(o.driverId));
      return {
        id: String(o._id),
        by: o.by,
        fare: o.fare,
        expiresAt: new Date(new Date(o.at).getTime() + OFFER_TTL_MS),
        driver: { name: firstName(d?.userId?.name), ratingAvg: d?.ratingAvg || 0, ratingCount: d?.ratingCount || 0, vehicle: d?.vehicleId ? { plate: d.vehicleId.plate, make: d.vehicleId.make, model: d.vehicleId.model, colour: d.vehicleId.colour } : null },
      };
    });
  }
  if (forDriverId) {
    const mine = latestByDriver(live.filter((o) => String(o.driverId) === String(forDriverId)))[0];
    v.myOffer = mine ? { id: String(mine._id), by: mine.by, fare: mine.fare, expiresAt: new Date(new Date(mine.at).getTime() + OFFER_TTL_MS) } : null;
  }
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

/* ------------------------------------------------- ratings and receipts */

async function completedFor(filter, id) {
  const t = await TaxiTrip.findOne({ _id: id, ...filter });
  if (!t) throw new AppError(404, 'Trip not found', 'NOT_FOUND');
  if (t.status !== 'completed') throw new AppError(409, 'You can do this once the trip is completed', 'NOT_COMPLETED');
  return t;
}

/** The rider rates the driver. Counts toward the same driver rating as seat trips. */
export async function rateDriver(user, id, { score, comment }) {
  const t = await completedFor({ passengerId: user._id }, id);
  const claimed = await TaxiTrip.findOneAndUpdate({ _id: t._id, rated: { $ne: true } }, { $set: { rated: true, ratingScore: score } });
  if (!claimed) throw new AppError(409, 'You already rated this trip', 'ALREADY_RATED');
  await Rating.create({ bookingId: t._id, passengerId: user._id, driverId: t.driverId, score, comment });
  const [agg] = await Rating.aggregate([{ $match: { driverId: t.driverId } }, { $group: { _id: null, avg: { $avg: '$score' }, n: { $sum: 1 } } }]);
  await Driver.updateOne({ _id: t.driverId }, { $set: { ratingAvg: Math.round(agg.avg * 100) / 100, ratingCount: agg.n } });
  return { ok: true };
}

/** The driver rates the rider. */
export async function rateRiderForDrop(driver, id, { score, comment }) {
  const t = await completedFor({ driverId: driver._id }, id);
  const claimed = await TaxiTrip.findOneAndUpdate({ _id: t._id, riderRated: { $ne: true } }, { $set: { riderRated: true } });
  if (!claimed) throw new AppError(409, 'You already rated this rider', 'ALREADY_RATED');
  await RiderRating.create({ bookingId: t._id, passengerId: t.passengerId, driverUserId: driver.userId, score, comment });
  const [agg] = await RiderRating.aggregate([{ $match: { passengerId: t.passengerId } }, { $group: { _id: null, avg: { $avg: '$score' }, n: { $sum: 1 } } }]);
  await User.updateOne({ _id: t.passengerId }, { $set: { ratingAvg: Math.round(agg.avg * 100) / 100, ratingCount: agg.n } });
  return { ok: true };
}

/** A receipt for a finished Drop. The rider sees what they paid; the driver also sees the commission and what they earned. */
export async function taxiReceipt(userId, id, viewer) {
  const t = await completedFor(viewer === 'driver' ? { driverUserId: userId } : { passengerId: userId }, id);
  const [driver, passenger] = await Promise.all([
    Driver.findById(t.driverId).populate('userId', 'name').populate('vehicleId', 'plate make model colour').lean(),
    User.findById(t.passengerId).select('name').lean(),
  ]);
  const totalKobo = toKobo(t.fare);
  const out = {
    kind: 'drop',
    viewer,
    number: `FR-${String(t._id).slice(-8).toUpperCase()}`,
    date: t.completedAt || t.updatedAt,
    from: t.pickup.name,
    to: t.dest.name,
    distanceKm: Math.round(t.distanceM / 100) / 10,
    totalKobo,
    paymentMethod: t.paymentMethod,
    rider: t.rider?.name || firstName(passenger?.name),
    driver: firstName(driver?.userId?.name),
    vehicle: driver?.vehicleId ? `${driver.vehicleId.colour || ''} ${driver.vehicleId.make || ''} ${driver.vehicleId.model || ''}, ${driver.vehicleId.plate}`.replace(/\s+/g, ' ').trim() : null,
  };
  if (viewer === 'driver') {
    // Wallet trips: what was credited. Cash trips: the commission taken from the driver's wallet afterwards (stored under "ride").
    const refs = [`settle:taxi:${t._id}:driver`, `cashfee:ride:${t._id}:driver`];
    const rows = await LedgerEntry.find({ ref: { $in: refs } }).select('ref amount').lean();
    const by = new Map(rows.map((r) => [r.ref, r.amount]));
    if (t.paymentMethod === 'wallet') {
      const net = by.get(refs[0]);
      out.netKobo = net == null ? totalKobo : net;
      out.commissionKobo = totalKobo - out.netKobo;
    } else {
      const fee = by.get(refs[1]);
      out.commissionKobo = fee == null ? 0 : -fee;
      out.netKobo = totalKobo - out.commissionKobo;
    }
  }
  return out;
}
