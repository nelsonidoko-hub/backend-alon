// Run from the backend root:  node apply-seatprice-patch.mjs
// Safe to run twice. Handles Windows (CRLF) and Mac/Linux line endings. PATCHED / SKIPPED / MISSING.
import fs from 'node:fs';
const root = process.argv[2] || '.';
const f = (p) => `${root}/src/${p}`;
const edits = [];
const patch = (file, label, find, replace, done) => edits.push({ file, label, find, replace, done });

// ---- Fare model: optional exact bus price
patch('modules/routes/fare.model.js', 'busAmount on Fare', `    amount: { type: Number, required: true, min: 0 },\n`,
`    amount: { type: Number, required: true, min: 0 }, // the normal (car) fare\n    busAmount: { type: Number, min: 0 }, // optional exact price for buses and coaches on this pair\n`, 'busAmount');

// ---- routes.service: read both prices
patch('modules/routes/routes.service.js', 'getFareInfo', `function priceFor(g, i, j, base, perStop, opts) {`,
`export async function getFareInfo(routeId, fromStopId, toStopId) {
  const fare = await Fare.findOne({ routeId, fromStopId, toStopId }).lean();
  if (!fare) throw new AppError(404, 'No fare set for these stops', 'FARE_NOT_FOUND');
  return { amount: fare.amount, busAmount: fare.busAmount ?? null };
}

function priceFor(g, i, j, base, perStop, opts) {`, 'export async function getFareInfo');

// ---- routes.schema: admin can send busAmount
patch('modules/routes/routes.schema.js', 'fareSchema busAmount', `  amount: z.number().int().min(0).max(100000),\n});\nexport const fareUpdateSchema = z.object({ amount: z.number().int().min(0).max(100000) });`,
`  amount: z.number().int().min(0).max(100000),\n  busAmount: z.number().int().min(0).max(100000).nullable().optional(),\n});\nexport const fareUpdateSchema = z.object({ amount: z.number().int().min(0).max(100000), busAmount: z.number().int().min(0).max(100000).nullable().optional() });`, 'busAmount: z.number()');

// ---- routes.controller: save busAmount
patch('modules/routes/routes.controller.js', 'upsert fare with busAmount',
`  const { routeId, fromStopId, toStopId, amount } = req.body;`, `  const { routeId, fromStopId, toStopId, amount, busAmount } = req.body;`, 'const { routeId, fromStopId, toStopId, amount, busAmount }');
patch('modules/routes/routes.controller.js', 'upsert fare update op',
`    { $set: { amount } },\n    { upsert: true, new: true }`,
`    busAmount == null ? { $set: { amount }, $unset: { busAmount: '' } } : { $set: { amount, busAmount } },\n    { upsert: true, new: true }`, "$unset: { busAmount: '' } } : { $set: { amount, busAmount } }");
patch('modules/routes/routes.controller.js', 'update fare with busAmount',
`  const fare = await Fare.findByIdAndUpdate(req.params.id, { $set: { amount: req.body.amount } }, { new: true });`,
`  const { amount, busAmount } = req.body;
  const upd = busAmount == null ? { $set: { amount }, $unset: { busAmount: '' } } : { $set: { amount, busAmount } };
  const fare = await Fare.findByIdAndUpdate(req.params.id, upd, { new: true });`, 'const upd = busAmount == null');

// ---- session: the driver's chip
patch('modules/sessions/session.model.js', 'priceAdjust on session', `    allowDrop: { type: Boolean, default: true },`,
`    priceAdjust: { type: Number, default: 0 }, // naira off (-) or on (+) every seat, chosen by the driver when going online\n    allowDrop: { type: Boolean, default: true },`, 'priceAdjust');
patch('modules/sessions/session.schema.js', 'priceAdjust in start schema', `  allowDrop: z.boolean().optional(), // accept whole-cab bookings (default yes)`,
`  allowDrop: z.boolean().optional(), // accept whole-cab bookings (default yes)\n  priceAdjust: z.number().int().refine((v) => [-200, -100, 0, 100, 200].includes(v), 'Choose one of the price options').optional(),`, 'priceAdjust: z.number()');
patch('modules/sessions/sessions.service.js', 'startSession accepts priceAdjust', `export async function startSession(driver, { routeId, lat, lng, seats, allowDrop, mode = 'ride' }) {`,
`export async function startSession(driver, { routeId, lat, lng, seats, allowDrop, mode = 'ride', priceAdjust = 0 }) {`, 'mode = \'ride\', priceAdjust = 0');
patch('modules/sessions/sessions.service.js', 'store priceAdjust', `    mode,\n    ...(orgId && { orgId }),`,
`    mode,\n    priceAdjust: mode === 'ride' ? priceAdjust : 0,\n    ...(orgId && { orgId }),`, 'priceAdjust: mode ===');

// ---- cab list: price per vehicle type and driver chip
patch('modules/sessions/sessions.service.js', 'import seatprice', `import { seatTier, tierFare, dropFare } from './pricing.js';`,
`import { seatTier, tierFare, dropFare } from './pricing.js';\nimport { getSeatRates, vehicleBase, finalSeatFare } from './seatprice.js';`, "from './seatprice.js'");
patch('modules/sessions/sessions.service.js', 'import getFareInfo', `import { getRouteGeometry, getFare } from '../routes/routes.service.js';`,
`import { getRouteGeometry, getFare, getFareInfo } from '../routes/routes.service.js';`, 'getFareInfo }');
patch('modules/sessions/sessions.service.js', 'read both prices', `    fare = await getFare(routeId, stop.stopId, toStop.stopId).catch(() => null);\n  }\n`,
`    fare = await getFare(routeId, stop.stopId, toStop.stopId).catch(() => null);\n    fareInfo = await getFareInfo(routeId, stop.stopId, toStop.stopId).catch(() => null);\n  }\n  const rates = await getSeatRates();\n`, 'fareInfo = await getFareInfo');
patch('modules/sessions/sessions.service.js', 'declare fareInfo', `  let fare = null;\n  if (toStopId) {`, `  let fare = null;\n  let fareInfo = null;\n  if (toStopId) {`, 'let fareInfo = null;');
patch('modules/sessions/sessions.service.js', 'per-cab price', `      baseFare: fare,
      fare: s.mode === 'carpool' ? 0 : tierFare(fare, s.seatsTotal, s.seatsCapacity),`,
`      baseFare: vbase(s),
      standardFare: s.mode === 'carpool' ? 0 : tierFare(vbase(s), s.seatsTotal, s.seatsCapacity),
      priceAdjust: s.priceAdjust || 0,
      fare: s.mode === 'carpool' ? 0 : finalSeatFare(vbase(s), s.seatsTotal, s.seatsCapacity, s.priceAdjust, rates),`, 'baseFare: vbase(s)');
patch('modules/sessions/sessions.service.js', 'drop price per vehicle', `fare != null ? { fare: dropFare(fare, s.seatsTotal, s.seatsCapacity), seats: s.seatsTotal } : null,`,
`vbase(s) != null ? { fare: dropFare(vbase(s), s.seatsTotal, s.seatsCapacity), seats: s.seatsTotal } : null,`, 'dropFare(vbase(s)');
patch('modules/sessions/sessions.service.js', 'define vbase', `  const cabs = [];\n  let passed = 0;`,
`  const cabs = [];\n  const vbase = (s) => (fareInfo ? vehicleBase(fareInfo, vehicleKind(s.vehicleId), rates) : fare);\n  let passed = 0;`, 'const vbase = (s)');

// ---- booking: same price the rider saw
patch('modules/bookings/bookings.service.js', 'imports for price', `import { tierFare, dropFare } from "../sessions/pricing.js";`,
`import { tierFare, dropFare } from "../sessions/pricing.js";\nimport { getSeatRates, vehicleBase, finalSeatFare } from "../sessions/seatprice.js";\nimport { Vehicle, vehicleKind } from "../drivers/vehicle.model.js";`, 'getSeatRates, vehicleBase');
patch('modules/bookings/bookings.service.js', 'import getFareInfo', `import { getRouteGeometry, getFare } from "../routes/routes.service.js";`,
`import { getRouteGeometry, getFare, getFareInfo } from "../routes/routes.service.js";`, 'getFareInfo }');
patch('modules/bookings/bookings.service.js', 'price per vehicle in booking', `  const baseFare = await getFare(session.routeId, from.stopId, to.stopId);
  let farePerSeat = tierFare(
    baseFare,
    session.seatsTotal,
    session.seatsCapacity,
  );`,
`  const fareInfo = await getFareInfo(session.routeId, from.stopId, to.stopId);
  const vehicle = await Vehicle.findById(session.vehicleId).select("kind seatCapacity").lean();
  const rates = await getSeatRates();
  const baseFare = vehicleBase(fareInfo, vehicleKind(vehicle), rates);
  let farePerSeat = finalSeatFare(
    baseFare,
    session.seatsTotal,
    session.seatsCapacity,
    session.priceAdjust,
    rates,
  );`, 'const fareInfo = await getFareInfo');

// ---- admin Settings
patch('modules/adminops/settings.js', 'seat price settings', `  commuteCommissionPercent: {`,
`  vehicleFactorMinivan: { label: 'Seat price: minivan (% of car fare)', min: 30, max: 150, help: 'A minivan charges this share of the normal fare per seat.' },
  vehicleFactorBus: { label: 'Seat price: bus (% of car fare)', min: 30, max: 150, help: 'A bus charges this share of the normal fare, unless you typed an exact bus price for that stop pair.' },
  vehicleFactorCoach: { label: 'Seat price: coach (% of car fare)', min: 30, max: 150, help: 'Same, for coaches.' },
  seatFloorPercent: { label: 'Seat price: lowest a driver may go (%)', min: 30, max: 100, help: 'A driver\\'s -N100 / -N200 choice never takes a seat below this share of the standard price.' },
  seatCeilPercent: { label: 'Seat price: highest a driver may go (%)', min: 100, max: 300, help: 'A driver\\'s +N100 / +N200 choice never goes above this share of the standard price.' },
  commuteCommissionPercent: {`, 'vehicleFactorBus:');
patch('modules/adminops/adminops.routes.js', 'show seat price defaults', `const fallback = { ...TAXI_DEFAULTS,`, `const fallback = { ...SEAT_PRICE_DEFAULTS, ...TAXI_DEFAULTS,`, '...SEAT_PRICE_DEFAULTS');
patch('modules/adminops/adminops.routes.js', 'import SEAT_PRICE_DEFAULTS', `import { TAXI_DEFAULTS } from '../taxi/taxi.defaults.js';`,
`import { TAXI_DEFAULTS } from '../taxi/taxi.defaults.js';\nimport { SEAT_PRICE_DEFAULTS } from '../sessions/seatprice.js';`, 'SEAT_PRICE_DEFAULTS }');

let bad = 0;
for (const e of edits) {
  const file = f(e.file);
  if (!fs.existsSync(file)) { console.log(`MISSING FILE ${e.file} :: ${e.label}`); bad++; continue; }
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const s = raw.replace(/\r\n/g, '\n');
  if (s.includes(e.done)) { console.log(`SKIPPED  ${e.file} :: ${e.label}`); continue; }
  if (!s.includes(e.find)) { console.log(`MISSING  ${e.file} :: ${e.label}  (do this one by hand / send me the file)`); bad++; continue; }
  let out = s.replace(e.find, () => e.replace);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  fs.writeFileSync(file, out);
  console.log(`PATCHED  ${e.file} :: ${e.label}`);
}
console.log(bad ? `\n${bad} edit(s) need doing by hand.` : '\nAll done.');
