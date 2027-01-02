// Run from the backend root: node apply-drop-dispatch-patch.mjs
// Drop (whole cab) now works like a taxi request:
//  - each driver has 30 seconds (was 2 minutes);
//  - if a driver declines, or does not answer, the request moves to the next nearest driver by itself, and the rider is never asked anything;
//  - a driver is only asked if the price the rider was quoted covers that cab's own whole-cab price, so nobody is underpaid and the rider never pays more;
//  - when nobody is left (or 5 drivers have been asked), the booking is cancelled, the money held goes back, and the rider is told to try again.
// Safe to run twice: each edit says PATCHED, SKIPPED (already there) or MISSING (could not find the place, tell me).
import fs from 'node:fs';

const results = [];
function edit(file, mark, steps) {
  if (!fs.existsSync(file)) { results.push(['MISSING', file, 'file not found (run this from the backend root)']); return; }
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  let s = raw.replace(/\r\n/g, '\n');
  let changed = false;
  for (const [label, old, neu, done] of steps) {
    if (s.includes(done || neu)) { results.push(['SKIPPED', file, label]); continue; }
    if (!s.includes(old)) { results.push(['MISSING', file, label]); continue; }
    s = s.replace(old, () => neu);
    changed = true;
    results.push(['PATCHED', file, label]);
  }
  if (changed) fs.writeFileSync(file, crlf ? s.replace(/\n/g, '\r\n') : s);
}

// 1) Booking remembers which cabs were already asked
edit('src/modules/bookings/booking.model.js', 'tried', [[
  'triedSessions field',
  '    acceptBy: Date,\n',
  "    acceptBy: Date,\n    triedSessions: [{ type: mongoose.Schema.Types.ObjectId, ref: 'DriverSession' }], // cabs already asked about this drop (it moves on when one declines)\n",
  'triedSessions:',
]]);

// 2) The dispatch itself
const PASS_ON = `/**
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
    joinUserToRoom(b.passengerId, \`session:\${s._id}\`);
    notifyUser(b.driverUserId, "booking:status", { bookingId: String(b._id), status: "cancelled" });
    const rider = await User.findById(b.passengerId).select("name").lean();
    notifyUser(
      drv.userId,
      "booking:created",
      { bookingId: String(b._id), seats: s.seatsTotal, drop: true, from: from.name, passenger: firstName(rider?.name) },
      {
        title: "Drop request: accept?",
        body: \`A rider wants the whole cab from \${from.name}. Accept within 30 seconds.\`,
        url: "/",
        always: true,
      },
    );
    return moved;
  }
  return null;
}

`;

edit('src/modules/bookings/bookings.service.js', 'dispatch', [
  ['import User', 'import { Booking } from "./booking.model.js";\n', 'import { Booking } from "./booking.model.js";\nimport { User } from "../users/user.model.js";\n', 'import { User } from "../users/user.model.js";'],
  ['30 second window', 'const DROP_ACCEPT_MS = 2 * 60 * 1000; // how long a driver has to accept a drop', 'const DROP_ACCEPT_MS = 30 * 1000; // how long each driver has to accept a drop, then it moves to the next one', '// how long each driver has to accept a drop, then'],
  ['driver message', 'Accept within 2 minutes.', 'Accept within 30 seconds.'],
  ['rider message', `          title: "Waiting for the driver",
          body: "Your drop request was sent. The driver has 2 minutes to accept. You are not charged unless they accept.",`,
   `          title: "Finding you a driver",
          body: "We are finding you a driver. You are not charged unless a driver accepts.",`],
  ['passDropOn function', 'async function rejectDrop(bookingId, by, reason, driver) {\n', PASS_ON + 'async function rejectDrop(bookingId, by, reason, driver) {\n  const handedOn = await passDropOn(bookingId).catch(() => null);\n  if (handedOn) return handedOn;\n', 'async function passDropOn(bookingId)'],
  ['final message', `      title: by === "system" ? "Drop request expired" : "Drop declined",
      body: \`\${by === "system" ? "The driver did not answer in time." : "The driver could not take your drop."} You have not been charged. Please book another cab.\`,`,
   `      title: "No driver accepted",
      body: "No driver could take your request right now. You have not been charged. Please try again.",`],
  ['decliner reply', `  if (!updated) throw invalidState(b);
  return { id: String(updated._id), status: updated.status };
}

/** Called by the 30-second job`, `  if (!updated) throw invalidState(b);
  return { id: String(updated._id), status: "cancelled" }; // for this driver it is gone, even if it moved on to someone else
}

/** Called by the 30-second job`, 'status: "cancelled" }; // for this driver it is gone'],
]);

// 3) Check the timers every 5 seconds, not every 30
edit('src/jobs/index.js', 'timer', [[
  'drop timer every 5s',
  "  logger.info('Background jobs started');",
  `  // drop-dispatch: each driver only has 30 seconds, so check often (the main job runs every 30s, which is too slow for this)
  let dropBusy = false;
  setInterval(async () => {
    if (dropBusy) return;
    dropBusy = true;
    try { await expireUnacceptedDrops(); } catch { /* the main job reports problems */ } finally { dropBusy = false; }
  }, 5000);

  logger.info('Background jobs started');`,
  '// drop-dispatch:',
]]);

for (const [state, file, label] of results) console.log(state.padEnd(8), file, '-', label);
if (results.some((r) => r[0] === 'MISSING')) { console.log('\nSome edits could not be placed. Send me the lines above marked MISSING.'); process.exitCode = 1; }
else console.log('\nDone. Commit and push so Render deploys.');
