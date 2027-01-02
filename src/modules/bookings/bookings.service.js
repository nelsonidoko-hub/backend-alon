import { emailUser, appLink } from "../notifications/email.notify.js";
import { tierFare, dropFare } from "../sessions/pricing.js";
import { getSeatRates, vehicleBase, finalSeatFare } from "../sessions/seatprice.js";
import { Vehicle, vehicleKind } from "../drivers/vehicle.model.js";
import crypto from "node:crypto";
import mongoose from "mongoose";
import { Booking } from "./booking.model.js";
import { User } from "../users/user.model.js";
import { DriverSession } from "../sessions/session.model.js";
import { Driver } from "../drivers/driver.model.js";
import { getRouteGeometry, getFare, getFareInfo } from "../routes/routes.service.js";
import { announceSeats, getLivePosition } from "../sessions/sessions.live.js";
import { notifyUser } from "../notifications/notifications.service.js";
import { joinUserToRoom } from "../../realtime/io.js";
import {
  toKobo,
  holdFunds,
  releaseHold,
  settleBookingDoc,
  chargeCashCommission,
} from "../wallet/wallet.service.js";
import { project, etaSeconds, haversine } from "../../utils/geo.js";
import { fileUrl } from "../uploads/storage.service.js";
import { AppError } from "../../utils/AppError.js";
import { env, riderUrl } from "../../config/env.js";
import {
  ACTIVE_BOOKING_STATUSES,
  TRIP_MAX_MS,
  BOOKING_EXPIRY_MS,
  CAB_FRESH_MS,
  LATE_CANCEL_FEE_NAIRA,
  STRIKE_LIMIT,
  PASSED_METERS,
  SHARE_AFTER_TRIP_MS,
} from "../../config/constants.js";

const genCode = () => String(crypto.randomInt(0, 10000)).padStart(4, "0");
const freshSince = () => new Date(Date.now() - CAB_FRESH_MS);

export async function releaseSeats(sessionId, seats) {
  const fits = await DriverSession.findOneAndUpdate(
    {
      _id: sessionId,
      active: true,
      $expr: { $lte: [{ $add: ["$seatsFree", seats] }, "$seatsTotal"] },
    },
    { $inc: { seatsFree: seats } },
    { new: true },
  );
  if (fits) return announceSeats(fits);
  const current = await DriverSession.findOne({
    _id: sessionId,
    active: true,
  }).select("seatsTotal");
  if (!current) return;
  const capped = await DriverSession.findOneAndUpdate(
    { _id: sessionId },
    { $set: { seatsFree: current.seatsTotal } },
    { new: true },
  );
  if (capped) announceSeats(capped);
}

async function transition(id, from, status, extra = {}) {
  return Booking.findOneAndUpdate(
    { _id: id, status: { $in: from } },
    {
      $set: {
        status,
        active: ACTIVE_BOOKING_STATUSES.includes(status),
        ...extra,
      },
    },
    { new: true },
  );
}

const firstName = (name) => (name ? name.split(" ")[0] : "Driver");

export async function presentBooking(
  input,
  { withLive = false, includeCode = true } = {},
) {
  const b = input.toObject ? input.toObject() : input;
  const g = await getRouteGeometry(b.routeId, { activeOnly: false });
  const names = new Map(g.stops.map((s) => [s.stopId, s]));
  const driver = await Driver.findById(b.driverId)
    .populate("userId", "name")
    .populate("vehicleId", "plate make model colour")
    .lean();

  const view = {
    id: String(b._id),
    status: b.status,
    kind: b.kind || "seat",
    free: Boolean(b.free),
    needsAccept: Boolean(b.needsAccept),
    acceptBy: b.acceptBy || null,
    seats: b.seats,
    fare: b.fare,
    farePerSeat: b.farePerSeat,
    paymentMethod: b.paymentMethod,
    paymentConfirmed: b.paymentConfirmed,
    route: { id: g.route.id, name: g.route.name },
    from: {
      id: String(b.fromStopId),
      name: names.get(String(b.fromStopId))?.name,
    },
    to: { id: String(b.toStopId), name: names.get(String(b.toStopId))?.name },
    driver: {
      name: firstName(driver?.userId?.name),
      ratingAvg: driver?.ratingAvg || 0,
      ratingCount: driver?.ratingCount || 0,
      photoUrl: await fileUrl(driver?.profilePhotoKey),
    },
    vehicle: driver?.vehicleId
      ? {
          plate: driver.vehicleId.plate,
          make: driver.vehicleId.make,
          model: driver.vehicleId.model,
          colour: driver.vehicleId.colour,
        }
      : null,
    requestedAt: b.requestedAt,
    confirmedAt: b.confirmedAt,
    arrivingAt: b.arrivingAt,
    pickedUpAt: b.pickedUpAt,
    completedAt: b.completedAt,
    cancelledAt: b.cancelledAt,
    cancelledBy: b.cancelledBy,
    cancelReason: b.cancelReason,
    rated: b.rated,
    atStopAt: b.atStopAt,
    driverArrivedAt: b.driverArrivedAt || null,
    // What the rider is told to build trust: the seat is theirs, and what happens to the money.
    heldNaira: b.heldKobo ? Math.round(b.heldKobo / 100) : 0,
    lateCancelFee: LATE_CANCEL_FEE_NAIRA,
    cancelFee: b.cancelFeeKobo ? Math.round(b.cancelFeeKobo / 100) : 0,
  };
  if (includeCode && b.active) view.code = b.code;

  if (withLive && b.active) {
    const session = await DriverSession.findById(b.sessionId).lean();
    const pos = session && getLivePosition(session);
    const from = names.get(String(b.fromStopId));
    if (pos && from) {
      const remaining = from.distAlong - project(g.path, pos).distAlong;
      view.cab = {
        sessionId: String(b.sessionId),
        location: { lat: pos.lat, lng: pos.lng, heading: pos.heading },
        seatsFree: session.seatsFree,
        distanceMeters: Math.max(0, Math.round(remaining)),
        etaSeconds: ["confirmed", "arriving"].includes(b.status)
          ? etaSeconds(remaining, pos.speed)
          : null,
      };
      // Once the rider is in the cab: how far and how long to the drop-off stop.
      const to = names.get(String(b.toStopId));
      if (b.status === "picked_up" && to) {
        const left = Math.max(0, to.distAlong - project(g.path, pos).distAlong);
        view.cab.toDistanceMeters = Math.round(left);
        view.cab.toEtaSeconds = etaSeconds(left, pos.speed);
      }
    }
  }
  return view;
}

const DROP_ACCEPT_MS = 30 * 1000; // how long each driver has to accept a drop, then it moves to the next one

export async function createBooking(
  user,
  { sessionId, fromStopId, toStopId, seats, paymentMethod, drop = false },
) {
  if (await Booking.exists({ passengerId: user._id, active: true })) {
    throw new AppError(
      409,
      "You already have an active booking",
      "ALREADY_BOOKED",
    );
  }

  if (paymentMethod !== "wallet" && STRIKE_LIMIT > 0) {
    const since = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const strikes = await Booking.countDocuments({
      passengerId: user._id,
      $or: [{ status: "no_show" }, { lateCancel: true }],
      updatedAt: { $gte: since },
    });
    if (strikes >= STRIKE_LIMIT) {
      throw new AppError(
        403,
        "You missed or late-cancelled several rides recently, so for now you can only book by paying from your wallet.",
        "WALLET_ONLY",
      );
    }
  }

  const session = await DriverSession.findOne({
    _id: sessionId,
    active: true,
    online: true,
    lastSeen: { $gte: freshSince() },
  });
  if (!session)
    throw new AppError(
      409,
      "This cab is no longer available",
      "CAB_UNAVAILABLE",
    );

  const driver = await Driver.findById(session.driverId).select(
    "userId status",
  );
  if (!driver || driver.status !== "approved") {
    throw new AppError(
      409,
      "This cab is no longer available",
      "CAB_UNAVAILABLE",
    );
  }
  // OWN_CAB
  if (String(driver.userId) === String(user._id)) {
    throw new AppError(400, "You can't book your own cab", 'OWN_CAB');
  }

  const g = await getRouteGeometry(session.routeId);
  const from = g.stops.find((s) => s.stopId === fromStopId);
  const to = g.stops.find((s) => s.stopId === toStopId);
  if (!from || !to || from.order >= to.order) {
    throw new AppError(
      400,
      "Stops must be on the cab's route, in travel order",
      "INVALID_STOPS",
    );
  }
  if (
    g.route.orgId &&
    !(
      user.organization?.verified &&
      String(user.organization.orgId) === g.route.orgId
    )
  ) {
    throw new AppError(
      403,
      "This route is only for staff of the organisation it belongs to.",
      "ROUTE_PRIVATE",
    );
  }
  const pos = getLivePosition(session);
  if (!pos)
    throw new AppError(
      409,
      "Cab location is not available yet",
      "CAB_UNAVAILABLE",
    );
  if (project(g.path, pos).distAlong > from.distAlong + PASSED_METERS) {
    throw new AppError(
      409,
      "This cab has already passed your stop",
      "CAB_PASSED",
    );
  }

  const free = session.mode === "carpool";
  if (free) {
    const o = user.organization;
    if (!o?.verified || String(o.orgId) !== String(session.orgId)) {
      throw new AppError(
        403,
        "This free carpool is only for verified staff of the driver's organisation.",
        "CARPOOL_NOT_ALLOWED",
      );
    }
    if (drop)
      throw new AppError(
        409,
        "A free carpool cab cannot be booked as a drop.",
        "DROP_NOT_ALLOWED",
      );
  }
  if (session.mode === "drop" && !drop)
    throw new AppError(
      409,
      "This driver only takes whole-cab drops.",
      "SEATS_NOT_ALLOWED",
    );
  const fareInfo = await getFareInfo(session.routeId, from.stopId, to.stopId);
  const vehicle = await Vehicle.findById(session.vehicleId).select("kind seatCapacity").lean();
  const rates = await getSeatRates();
  const baseFare = vehicleBase(fareInfo, vehicleKind(vehicle), rates);
  let farePerSeat = finalSeatFare(
    baseFare,
    session.seatsTotal,
    session.seatsCapacity,
    session.priceAdjust,
    rates,
  );
  let totalFare = farePerSeat * seats;
  if (free) {
    farePerSeat = 0;
    totalFare = 0;
    paymentMethod = "cash";
  }
  if (drop) {
    // Whole cab: every seat, so only while nobody else has booked and the driver allows it.
    if (session.allowDrop === false)
      throw new AppError(
        409,
        "This driver only takes shared seats.",
        "DROP_NOT_ALLOWED",
      );
    if (session.seatsFree !== session.seatsTotal)
      throw new AppError(
        409,
        "Someone has already booked a seat in this cab, so it cannot be booked as a drop.",
        "DROP_NOT_AVAILABLE",
      );
    seats = session.seatsTotal;
    totalFare = dropFare(baseFare, session.seatsTotal, session.seatsCapacity);
    farePerSeat = totalFare / seats;
  }

  const bookingId = new mongoose.Types.ObjectId();
  const heldKobo = paymentMethod === "wallet" ? toKobo(totalFare) : 0;
  const hold = {
    userId: user._id,
    driverUserId: driver.userId,
    kind: "ride",
    refId: String(bookingId),
    kobo: heldKobo,
  };
  if (heldKobo) await holdFunds(hold);

  const updated = await DriverSession.findOneAndUpdate(
    {
      _id: session._id,
      active: true,
      online: true,
      lastSeen: { $gte: freshSince() },
      seatsFree: { $gte: seats },
    },
    { $inc: { seatsFree: -seats } },
    { new: true },
  );
  if (!updated) {
    if (heldKobo) await releaseHold(hold);
    throw new AppError(409, "Not enough seats left", "NO_SEATS");
  }

  let booking;
  try {
    for (let i = 0; i < 6 && !booking; i++) {
      try {
        booking = await Booking.create({
          _id: bookingId,
          heldKobo,
          passengerId: user._id,
          driverId: session.driverId,
          driverUserId: driver.userId,
          sessionId: session._id,
          routeId: session.routeId,
          fromStopId,
          toStopId,
          kind: drop ? "drop" : "seat",
          free,
          ...(drop && {
            needsAccept: true,
            acceptBy: new Date(Date.now() + DROP_ACCEPT_MS),
          }),
          seats,
          farePerSeat,
          fare: totalFare,
          code: genCode(),
          status: "confirmed",
          active: true,
          paymentMethod,
          confirmedAt: new Date(),
        });
      } catch (e) {
        if (e.code === 11000 && e.keyPattern?.code) continue;
        throw e;
      }
    }
    if (!booking)
      throw new AppError(
        503,
        "Could not create the booking, try again",
        "TRY_AGAIN",
      );
  } catch (e) {
    await releaseSeats(session._id, seats);
    if (heldKobo) await releaseHold(hold);
    if (e.code === 11000 && e.keyPattern?.passengerId) {
      throw new AppError(
        409,
        "You already have an active booking",
        "ALREADY_BOOKED",
      );
    }
    throw e;
  }

  announceSeats(updated);
  joinUserToRoom(user._id, `session:${session._id}`);
  notifyUser(
    driver.userId,
    "booking:created",
    {
      bookingId: String(booking._id),
      seats,
      drop,
      from: from.name,
      passenger: firstName(user.name),
    },
    drop
      ? {
          title: "Drop request: accept?",
          body: `A rider wants the whole cab from ${from.name}. Accept within 30 seconds.`,
          url: "/",
          always: true,
        }
      : {
          title: free ? "New carpool rider" : "New booking",
          body: `${seats} seat(s) booked from ${from.name}.${free ? " Free carpool." : ""}`,
          url: "/",
          always: true,
        },
  );
  const view = await presentBooking(booking, { withLive: true });
  notifyUser(
    user._id,
    "booking:confirmed",
    { bookingId: String(booking._id) },
    drop
      ? {
          title: "Finding you a driver",
          body: "We are finding you a driver. You are not charged unless a driver accepts.",
          url: "/activity",
          always: true,
        }
      : {
          title: free ? "Carpool seat confirmed" : "Seat confirmed",
          body: `Your trip code is ${view.code}. ${view.from.name} to ${view.to.name}. Show the code to your driver.`,
          url: "/activity",
          always: true,
        },
  );
  emailUser(user._id, {
    subject: `Seat booked: ${view.from.name} to ${view.to.name}`,
    heading: drop ? "Your cab is booked" : "Your seat is booked",
    lines: [
      drop
        ? `The whole cab is yours on ${view.route.name}, with no other riders.`
        : `${view.seats} seat${view.seats === 1 ? "" : "s"} reserved on ${view.route.name}. Show the code below to your driver when you board.`,
      view.paymentMethod === "wallet"
        ? `₦${view.heldNaira} is held safely in your wallet and only goes to the driver when you board.`
        : "Pay the driver in cash when you board.",
    ],
    rows: [
      ["Trip code", view.code],
      ["Pick-up", view.from.name],
      ["Drop-off", view.to.name],
      ["Fare", `₦${view.fare}`],
      ["Driver", view.driver.name],
      ...(view.vehicle
        ? [
            [
              "Cab",
              `${view.vehicle.colour} ${view.vehicle.make} ${view.vehicle.model} · ${view.vehicle.plate}`,
            ],
          ]
        : []),
    ],
    button: { label: "Open my trip", url: `${appLink("passenger")}/trip` },
  });
  return view;
}

export async function getActiveBooking(user) {
  const booking = await Booking.findOne({
    passengerId: user._id,
    active: true,
  });
  return booking ? presentBooking(booking, { withLive: true }) : null;
}

export async function listHistory(user, { skip, limit }) {
  const rows = await Booking.find({ passengerId: user._id })
    .sort("-requestedAt")
    .skip(skip)
    .limit(limit)
    .lean();
  return Promise.all(
    rows.map((b) => presentBooking(b, { includeCode: false })),
  );
}

export async function cancelByPassenger(user, bookingId, reason) {
  const owned = await Booking.findOne({
    _id: bookingId,
    passengerId: user._id,
  });
  if (!owned) throw new AppError(404, "Booking not found", "NOT_FOUND");
  // Free while the cab is still on its way. Once it is "arriving" the driver is waiting, so a small fee applies (and it counts as a strike).
  const late = owned.status === "arriving";
  const feeKobo =
    late && owned.heldKobo
      ? Math.min(owned.heldKobo, toKobo(LATE_CANCEL_FEE_NAIRA))
      : 0;
  const updated = await transition(
    bookingId,
    ["confirmed", "arriving"],
    "cancelled",
    {
      cancelledBy: "passenger",
      cancelReason: reason,
      cancelledAt: new Date(),
      lateCancel: late,
      cancelFeeKobo: feeKobo,
    },
  );
  if (!updated)
    throw new AppError(
      409,
      `A ${owned.status} booking cannot be cancelled`,
      "NOT_CANCELLABLE",
    );
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated);
  notifyUser(
    updated.driverUserId,
    "booking:status",
    { bookingId: String(updated._id), status: "cancelled" },
    {
      title: "Booking cancelled",
      body: late
        ? "A passenger cancelled as you arrived."
        : "A passenger cancelled their booking.",
    },
  );
  emailUser(updated.passengerId, {
    subject: "Your FoloRide booking was cancelled",
    heading: "Booking cancelled",
    lines: [
      "Your seat was released.",
      feeKobo
        ? `A cancellation fee of ₦${Math.round(feeKobo / 100)} was taken from your held fare because the cab was already arriving. The rest was returned to your wallet.`
        : updated.heldKobo
          ? "The money held for this ride went back to your wallet."
          : "You have not been charged.",
    ],
  });
  return presentBooking(updated, { includeCode: false });
}

/** The rider taps "I'm at the stop": the driver sees it, so they know the seat is really being used. */
export async function markAtStop(user, bookingId) {
  const b = await Booking.findOneAndUpdate(
    {
      _id: bookingId,
      passengerId: user._id,
      status: { $in: ["confirmed", "arriving"] },
      atStopAt: null,
    },
    { $set: { atStopAt: new Date() } },
    { new: true },
  );
  if (!b) {
    const own = await Booking.findOne({
      _id: bookingId,
      passengerId: user._id,
    });
    if (!own) throw new AppError(404, "Booking not found", "NOT_FOUND");
    return presentBooking(own, { withLive: true });
  }
  notifyUser(
    b.driverUserId,
    "booking:status",
    { bookingId: String(b._id), status: b.status, atStop: true },
    {
      title: "Rider is at the stop",
      body: "Your passenger is waiting at the pick-up stop.",
    },
  );
  return presentBooking(b, { withLive: true });
}

async function driverBooking(driver, bookingId) {
  const b = await Booking.findOne({ _id: bookingId, driverId: driver._id });
  if (!b) throw new AppError(404, "Booking not found", "NOT_FOUND");
  return b;
}

const invalidState = (b) =>
  new AppError(409, `Booking is ${b.status}`, "INVALID_STATE");

export async function pickup(driver, bookingId, code) {
  const b = await driverBooking(driver, bookingId);
  if (b.needsAccept)
    throw new AppError(409, "Accept this drop request first.", "ACCEPT_FIRST");
  if (b.code !== code) throw new AppError(400, "Wrong trip code", "WRONG_CODE");
  const updated = await transition(
    bookingId,
    ["confirmed", "arriving"],
    "picked_up",
    { pickedUpAt: new Date() },
  );
  if (!updated) throw invalidState(b);
  notifyUser(
    updated.passengerId,
    "booking:status",
    { bookingId: String(updated._id), status: "picked_up" },
    {
      title: "Trip started",
      body: "You are on your way. Enjoy the ride.",
      url: "/activity",
      always: true,
    },
  );
  return { id: String(updated._id), status: updated.status };
}

export async function complete(driver, bookingId, paymentConfirmed) {
  const b = await driverBooking(driver, bookingId);
  const updated = await transition(bookingId, ["picked_up"], "completed", {
    completedAt: new Date(),
    paymentConfirmed: paymentConfirmed || b.paymentMethod === "wallet",
  });
  if (!updated) throw invalidState(b);
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated);
  await chargeCashCommission(updated);
  await Driver.updateOne({ _id: driver._id }, { $inc: { totalTrips: 1 } });
  presentBooking(updated, { includeCode: false })
    .then((v) =>
      emailUser(updated.passengerId, {
        subject: `Trip receipt: ${v.from.name} to ${v.to.name}`,
        heading: "Thanks for riding with FoloRide",
        lines: ["Here is your receipt. You can rate your driver in the app."],
        rows: [
          ["Route", v.route.name],
          ["From", v.from.name],
          ["To", v.to.name],
          ["Seats", String(v.seats)],
          [
            "Paid",
            `₦${v.fare} (${v.paymentMethod === "wallet" ? "wallet" : "cash"})`,
          ],
          ["Driver", v.driver.name],
          ...(v.vehicle ? [["Cab", v.vehicle.plate]] : []),
        ],
        button: {
          label: "Rate my driver",
          url: `${appLink("passenger")}/activity`,
        },
      }),
    )
    .catch(() => {});
  notifyUser(
    updated.passengerId,
    "booking:status",
    { bookingId: String(updated._id), status: "completed" },
    {
      title: "Trip complete",
      body: "How was your ride? Rate your driver.",
      url: "/activity",
      always: true,
    },
  );
  return { id: String(updated._id), status: updated.status };
}

/** How far the driver is from this booking's pick-up stop, in metres (null when we cannot see them). */
async function distanceToPickup(b) {
  const session = await DriverSession.findById(b.sessionId);
  const pos = session && getLivePosition(session);
  if (!pos) return null;
  const g = await getRouteGeometry(b.routeId, { activeOnly: false });
  const stop = g.stops.find((s) => s.stopId === String(b.fromStopId));
  if (!stop) return null;
  return Math.round(
    haversine(pos, { lat: stop.location.lat, lng: stop.location.lng }),
  );
}

/** When the driver may mark a no-show: a few minutes after arriving, longer if the rider said they were at the stop. */
export const noShowAllowedAt = (b) => {
  if (!b.driverArrivedAt) return null;
  const wait = env.NOSHOW_WAIT_MINUTES * 60 * 1000 * (b.atStopAt ? 2 : 1);
  return new Date(new Date(b.driverArrivedAt).getTime() + wait);
};

/** "I've arrived": only works close to the stop. It tells the rider to come now and starts the no-show wait. */
export async function markDriverArrived(driver, bookingId) {
  const b = await driverBooking(driver, bookingId);
  if (!["confirmed", "arriving"].includes(b.status)) throw invalidState(b);
  const dist = await distanceToPickup(b);
  if (dist == null)
    throw new AppError(
      409,
      "We cannot see your location. Turn on GPS and try again.",
      "NO_GPS",
    );
  if (dist > env.NOSHOW_RADIUS_METERS) {
    throw new AppError(
      409,
      `You are ${dist} m from the pick-up stop. Get within ${env.NOSHOW_RADIUS_METERS} m, then tap again.`,
      "NOT_AT_STOP",
    );
  }
  if (!b.driverArrivedAt) {
    const updated = await Booking.findOneAndUpdate(
      { _id: b._id, driverArrivedAt: null },
      { $set: { driverArrivedAt: new Date() } },
      { new: true },
    );
    if (updated) {
      notifyUser(
        updated.passengerId,
        "booking:status",
        {
          bookingId: String(updated._id),
          status: updated.status,
          driverArrived: true,
        },
        {
          title: "Your driver has arrived",
          body: "Your cab is at the stop. Please come now.",
          sms: true,
          url: "/activity",
          always: true,
        },
      );
      return {
        arrivedAt: updated.driverArrivedAt,
        noShowAllowedAt: noShowAllowedAt(updated),
      };
    }
  }
  const cur = await Booking.findById(b._id);
  return {
    arrivedAt: cur.driverArrivedAt,
    noShowAllowedAt: noShowAllowedAt(cur),
  };
}

export async function noShow(driver, bookingId) {
  const b = await driverBooking(driver, bookingId);
  // A no-show costs the rider a strike, so the driver has to prove they were at the stop and waited.
  if (!["confirmed", "arriving"].includes(b.status)) throw invalidState(b);
  if (!b.driverArrivedAt)
    throw new AppError(
      409,
      'Tap "I\'ve arrived" when you are at the stop. You can mark a no-show after waiting.',
      "NOT_ARRIVED",
    );
  const allowedAt = noShowAllowedAt(b);
  if (Date.now() < allowedAt.getTime()) {
    const left = Math.ceil((allowedAt.getTime() - Date.now()) / 60000);
    throw new AppError(
      409,
      `Please wait about ${left} more minute${left === 1 ? "" : "s"} for ${b.atStopAt ? "a rider who says they are at the stop" : "the rider"}.`,
      "WAIT_LONGER",
    );
  }
  const dist = await distanceToPickup(b);
  if (dist == null || dist > env.NOSHOW_RADIUS_METERS * 2) {
    throw new AppError(
      409,
      "You have to be at the pick-up stop to mark a no-show.",
      "NOT_AT_STOP",
    );
  }
  const updated = await transition(
    bookingId,
    ["confirmed", "arriving"],
    "no_show",
    {
      cancelledBy: "driver",
      cancelledAt: new Date(),
      noShowDisputed: Boolean(b.atStopAt),
    },
  );
  if (!updated) throw invalidState(b);
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated);
  notifyUser(
    updated.passengerId,
    "booking:status",
    { bookingId: String(updated._id), status: "no_show" },
    {
      title: "Missed your cab",
      body: "The driver marked you as a no-show.",
      sms: true,
      email: true,
    },
  );
  return { id: String(updated._id), status: updated.status };
}

/** The driver accepts a drop request. The rider is told and the booking carries on as normal. */
export async function acceptDrop(driver, bookingId) {
  const b = await driverBooking(driver, bookingId);
  const updated = await Booking.findOneAndUpdate(
    {
      _id: bookingId,
      needsAccept: true,
      status: { $in: ["confirmed", "arriving"] },
      active: true,
    },
    { $set: { needsAccept: false, confirmedAt: new Date() } },
    { new: true },
  );
  if (!updated)
    throw new AppError(
      409,
      b.needsAccept === false ? "Already accepted" : `Booking is ${b.status}`,
      "INVALID_STATE",
    );
  notifyUser(
    updated.passengerId,
    "booking:status",
    { bookingId: String(updated._id), status: updated.status, accepted: true },
    {
      title: "Drop accepted",
      body: "Your driver accepted. The whole cab is yours. Show your trip code at pick-up.",
      url: "/activity",
      always: true,
    },
  );
  return {
    id: String(updated._id),
    status: updated.status,
    needsAccept: false,
  };
}

/** The driver declines a drop request (or nobody answered in time): no charge, the money held goes back, the seats open again. */
/**
 * A drop request was declined (or not answered in time): hand it to the next nearest cab on the same route instead of cancelling.
 * The quoted fare stays the same. A cab is only asked when that fare covers its own whole-cab price.
 * Returns the booking when it was handed on (or something else already changed it), null when there is nobody left to ask.
 */
async function passDropOn(bookingId) {
  const b = await Booking.findOne({
    _id: bookingId,
    kind: "drop",
    needsAccept: true,
    active: true,
    status: { $in: ["confirmed", "arriving"] },
  });
  if (!b) return null;
  const tried = [String(b.sessionId), ...(b.triedSessions || []).map(String)];
  if (tried.length >= 5) return null; // the current cab and four before it: stop asking

  const g = await getRouteGeometry(b.routeId);
  const from = g.stops.find((s) => s.stopId === String(b.fromStopId));
  const to = g.stops.find((s) => s.stopId === String(b.toStopId));
  if (!from || !to) return null;
  const fareInfo = await getFareInfo(b.routeId, from.stopId, to.stopId);
  const rates = await getSeatRates();

  const sessions = await DriverSession.find({
    routeId: b.routeId,
    active: true,
    online: true,
    lastSeen: { $gte: freshSince() },
    _id: { $nin: tried },
    mode: { $ne: "carpool" },
    allowDrop: { $ne: false },
    $expr: { $eq: ["$seatsFree", "$seatsTotal"] },
  }).limit(40);

  const ranked = [];
  for (const s of sessions) {
    const drv = await Driver.findById(s.driverId).select("userId status");
    if (!drv || drv.status !== "approved") continue;
    if (String(drv.userId) === String(b.passengerId)) continue;
    const pos = getLivePosition(s);
    if (!pos) continue;
    const along = project(g.path, pos).distAlong;
    if (along > from.distAlong + PASSED_METERS) continue; // already passed the pick-up
    const vehicle = await Vehicle.findById(s.vehicleId).select("kind seatCapacity").lean();
    const own = dropFare(vehicleBase(fareInfo, vehicleKind(vehicle), rates), s.seatsTotal, s.seatsCapacity);
    if (own == null || own > b.fare) continue; // the quoted price does not cover this cab
    const behind = from.distAlong - along;
    ranked.push({ s, drv, key: behind >= 0 ? behind : 1e6 - behind });
  }
  ranked.sort((x, y) => x.key - y.key);

  for (const { s, drv } of ranked) {
    const claimed = await DriverSession.findOneAndUpdate(
      {
        _id: s._id,
        active: true,
        online: true,
        lastSeen: { $gte: freshSince() },
        $expr: { $eq: ["$seatsFree", "$seatsTotal"] },
      },
      { $inc: { seatsFree: -s.seatsTotal } },
      { new: true },
    );
    if (!claimed) continue;
    const moved = await Booking.findOneAndUpdate(
      {
        _id: b._id,
        sessionId: b.sessionId, // only one of the declining driver, the timer and a cancel can win
        needsAccept: true,
        active: true,
        status: { $in: ["confirmed", "arriving"] },
      },
      {
        $set: {
          sessionId: s._id,
          driverId: s.driverId,
          driverUserId: drv.userId,
          seats: s.seatsTotal,
          farePerSeat: b.fare / s.seatsTotal,
          acceptBy: new Date(Date.now() + DROP_ACCEPT_MS),
        },
        $addToSet: { triedSessions: b.sessionId },
      },
      { new: true },
    );
    if (!moved) {
      await releaseSeats(s._id, s.seatsTotal); // someone else handled it first
      return b;
    }
    await releaseSeats(b.sessionId, b.seats);
    announceSeats(claimed);
    joinUserToRoom(b.passengerId, `session:${s._id}`);
    notifyUser(b.driverUserId, "booking:status", { bookingId: String(b._id), status: "cancelled" });
    const rider = await User.findById(b.passengerId).select("name").lean();
    notifyUser(
      drv.userId,
      "booking:created",
      { bookingId: String(b._id), seats: s.seatsTotal, drop: true, from: from.name, passenger: firstName(rider?.name) },
      {
        title: "Drop request: accept?",
        body: `A rider wants the whole cab from ${from.name}. Accept within 30 seconds.`,
        url: "/",
        always: true,
      },
    );
    return moved;
  }
  return null;
}

async function rejectDrop(bookingId, by, reason, driver) {
  const handedOn = await passDropOn(bookingId).catch(() => null);
  if (handedOn) return handedOn;
  const updated = await transition(
    bookingId,
    ["confirmed", "arriving"],
    "cancelled",
    {
      cancelledBy: by,
      cancelReason: reason,
      cancelledAt: new Date(),
      cancelFeeKobo: 0,
      needsAccept: false,
    },
  );
  if (!updated) return null;
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated);
  notifyUser(
    updated.passengerId,
    "booking:status",
    { bookingId: String(updated._id), status: "cancelled", cancelledBy: by },
    {
      title: "No driver accepted",
      body: "No driver could take your request right now. You have not been charged. Please try again.",
      url: "/activity",
      always: true,
      sms: true,
    },
  );
  return updated;
}

export async function declineDrop(driver, bookingId) {
  const b = await driverBooking(driver, bookingId);
  if (!b.needsAccept) throw invalidState(b);
  const updated = await rejectDrop(
    bookingId,
    "driver",
    "The driver declined the drop request",
    driver,
  );
  if (!updated) throw invalidState(b);
  return { id: String(updated._id), status: "cancelled" }; // for this driver it is gone, even if it moved on to someone else
}

/** Called by the 30-second job: drop requests nobody accepted in time are cancelled and refunded. */
export async function expireUnacceptedDrops() {
  const stale = await Booking.find({
    needsAccept: true,
    active: true,
    acceptBy: { $lt: new Date() },
  })
    .limit(50)
    .lean();
  for (const b of stale)
    await rejectDrop(
      b._id,
      "system",
      "The driver did not accept in time",
    ).catch(() => {});
  return stale.length;
}

const DRIVER_CANCEL_REASONS = {
  cant_reach: "I can't reach the stop",
  vehicle_problem: "Vehicle problem",
  rider_asked: "The rider asked me to cancel",
  other: "Other reason",
};

/** The driver declines or cancels a booking before pickup. The rider pays nothing, gets everything back and is told to rebook. */
export async function cancelByDriver(driver, bookingId, reasonCode = "other") {
  const b = await driverBooking(driver, bookingId);
  const reason =
    DRIVER_CANCEL_REASONS[reasonCode] || DRIVER_CANCEL_REASONS.other;
  const updated = await transition(
    bookingId,
    ["confirmed", "arriving"],
    "cancelled",
    {
      cancelledBy: "driver",
      cancelReason: reason,
      cancelledAt: new Date(),
      lateCancel: false,
      cancelFeeKobo: 0, // never charge the rider for the driver's cancellation
    },
  );
  if (!updated) throw invalidState(b);
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated); // returns everything held to the rider's wallet
  await Driver.updateOne({ _id: driver._id }, { $inc: { cancelledTrips: 1 } });
  const recent = await Booking.countDocuments({
    driverId: driver._id,
    status: "cancelled",
    cancelledBy: "driver",
    cancelledAt: { $gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
  });
  let warning = null;
  if (recent >= env.DRIVER_CANCEL_LOCK) {
    const until = new Date(
      Date.now() + env.DRIVER_CANCEL_LOCK_HOURS * 60 * 60 * 1000,
    );
    await Driver.updateOne(
      { _id: driver._id },
      { $set: { cancelLockedUntil: until } },
    );
    warning = `You cancelled ${recent} bookings today. You cannot go online again for ${env.DRIVER_CANCEL_LOCK_HOURS} hours after this shift.`;
  } else if (recent >= env.DRIVER_CANCEL_WARN) {
    warning = `You have cancelled ${recent} bookings in 24 hours. At ${env.DRIVER_CANCEL_LOCK} you will be locked from going online for ${env.DRIVER_CANCEL_LOCK_HOURS} hours.`;
  }
  if (warning)
    notifyUser(
      driver.userId,
      "driver:warning",
      { recent },
      {
        title: "Too many cancellations",
        body: warning,
        sms: recent >= env.DRIVER_CANCEL_LOCK,
      },
    );
  notifyUser(
    updated.passengerId,
    "booking:status",
    {
      bookingId: String(updated._id),
      status: "cancelled",
      cancelledBy: "driver",
    },
    {
      title: "Your driver cancelled",
      body: "Sorry about that. You have not been charged. Open the app to find another cab.",
      sms: true,
      email: true,
      url: "/activity",
      always: true,
    },
  );
  emailUser(updated.passengerId, {
    subject: "Your driver cancelled your FoloRide booking",
    heading: "Your driver cancelled",
    lines: [
      "We are sorry. You have not been charged" +
        (updated.heldKobo
          ? ", and the money held for this ride went back to your wallet."
          : "."),
      "Open the app to find another cab on your route.",
    ],
  });
  return {
    id: String(updated._id),
    status: updated.status,
    recentCancels: recent,
    warning,
  };
}

export async function adminCancel(admin, bookingId, reason) {
  const updated = await transition(
    bookingId,
    ACTIVE_BOOKING_STATUSES,
    "cancelled",
    {
      cancelledBy: "admin",
      cancelReason: reason || "Cancelled by FoloRide support",
      cancelledAt: new Date(),
    },
  );
  if (!updated)
    throw new AppError(409, "Booking is not active", "INVALID_STATE");
  await releaseSeats(updated.sessionId, updated.seats);
  await settleBookingDoc("ride", updated);
  const payload = { bookingId: String(updated._id), status: "cancelled" };
  const opts = {
    title: "Booking cancelled",
    body: "Your booking was cancelled by FoloRide support.",
    sms: true,
    email: true,
  };
  notifyUser(updated.passengerId, "booking:status", payload, opts);
  notifyUser(updated.driverUserId, "booking:status", payload, {
    title: opts.title,
    body: opts.body,
  });
  return { id: String(updated._id), status: updated.status };
}

export async function expireStaleBookings() {
  const cutoff = new Date(Date.now() - BOOKING_EXPIRY_MS);
  const stale = await Booking.find({
    status: { $in: ["confirmed", "arriving"] },
    confirmedAt: { $lt: cutoff },
  })
    .select("_id")
    .limit(200)
    .lean();
  let count = 0;
  for (const { _id } of stale) {
    const updated = await transition(
      _id,
      ["confirmed", "arriving"],
      "expired",
      {
        cancelledBy: "system",
        cancelReason: "Booking timed out",
        cancelledAt: new Date(),
      },
    );
    if (!updated) continue;
    count++;
    await releaseSeats(updated.sessionId, updated.seats);
    await settleBookingDoc("ride", updated);
    notifyUser(
      updated.passengerId,
      "booking:status",
      { bookingId: String(updated._id), status: "expired" },
      {
        title: "Booking expired",
        body: "Your FoloRide booking expired because the pick-up did not happen.",
        email: true,
      },
    );
  }
  return count;
}

/** A trip nobody finished (driver forgot, app closed, test trip) is closed after TRIP_MAX_HOURS so the rider is not stuck on it. */
export async function autoCompleteStaleTrips() {
  const cutoff = new Date(Date.now() - TRIP_MAX_MS);
  const stale = await Booking.find({
    status: "picked_up",
    pickedUpAt: { $lt: cutoff },
  })
    .select("_id")
    .limit(100)
    .lean();
  let count = 0;
  for (const { _id } of stale) {
    const updated = await transition(_id, ["picked_up"], "completed", {
      completedAt: new Date(),
      autoCompleted: true,
      paymentConfirmed: true,
    });
    if (!updated) continue;
    count++;
    await releaseSeats(updated.sessionId, updated.seats);
    await settleBookingDoc("ride", updated);
    await chargeCashCommission(updated);
    await Driver.updateOne(
      { _id: updated.driverId },
      { $inc: { totalTrips: 1 } },
    );
    notifyUser(
      updated.passengerId,
      "booking:status",
      { bookingId: String(updated._id), status: "completed" },
      {
        title: "Trip closed",
        body: "Your trip was closed automatically because it ran longer than expected. You can rate your driver.",
      },
    );
  }
  return count;
}

export async function ensureShareToken(booking) {
  if (!booking.shareToken) {
    booking.shareToken = crypto.randomBytes(24).toString("hex");
    await booking.save();
  }
  return booking.shareToken;
}

export async function createShareLink(user, bookingId) {
  const booking = await Booking.findOne({
    _id: bookingId,
    passengerId: user._id,
  });
  if (!booking) throw new AppError(404, "Booking not found", "NOT_FOUND");
  const token = await ensureShareToken(booking);
  return { token, url: `${riderUrl}/share/${token}` };
}

export async function getSharedTrip(token) {
  const b = await Booking.findOne({ shareToken: token })
    .populate("passengerId", "name")
    .lean();
  if (!b) throw new AppError(404, "Trip link not found", "NOT_FOUND");
  if (!b.active) {
    const ended = b.completedAt || b.cancelledAt || b.updatedAt;
    if (Date.now() - new Date(ended).getTime() > SHARE_AFTER_TRIP_MS) {
      throw new AppError(410, "This trip link has expired", "LINK_EXPIRED");
    }
  }
  const view = await presentBooking(b, { withLive: true, includeCode: false });
  return {
    status: view.status,
    sharedBy: firstName(b.passengerId?.name),
    route: view.route,
    from: view.from,
    to: view.to,
    driver: { name: view.driver.name },
    vehicle: view.vehicle,
    cab: view.cab
      ? { location: view.cab.location, etaSeconds: view.cab.etaSeconds }
      : null,
  };
}
