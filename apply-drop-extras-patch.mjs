// Run in the backend root (the folder with package.json):  node apply-drop-extras-patch.mjs
// Safe to run twice. Works with Windows (CRLF) line endings.
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
let missing = 0;

function edit(file, label, fn) {
  const p = path.join(root, file);
  if (!fs.existsSync(p)) { console.log(`MISSING  ${label}  (no file ${file})`); missing++; return; }
  const raw = fs.readFileSync(p, 'utf8');
  const crlf = raw.includes('\r\n');
  const out = fn(raw.replace(/\r\n/g, '\n'));
  if (out === 'skip') { console.log(`SKIPPED  ${label}`); return; }
  if (out === null) { console.log(`MISSING  ${label}  (anchor not found in ${file})`); missing++; return; }
  fs.writeFileSync(p, crlf ? out.replace(/\n/g, '\r\n') : out);
  console.log(`PATCHED  ${label}`);
}
const swap = (s, a, b) => (s.includes(a) ? s.replace(a, b) : null);

// ---- SOS during a Drop
edit('src/modules/sos/sos.model.js', 'SOS: taxiTripId field', (s) => {
  if (s.includes('taxiTripId')) return 'skip';
  return swap(s, "    commuteBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'CommuteBooking' },\n", "    commuteBookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'CommuteBooking' },\n    taxiTripId: { type: mongoose.Schema.Types.ObjectId, ref: 'TaxiTrip' },\n");
});

edit('src/modules/sos/sos.routes.js', 'SOS: accept taxiTripId', (s) => {
  if (s.includes('taxiTripId')) return 'skip';
  return swap(s, "  commuteBookingId: objectId.optional(),\n", "  commuteBookingId: objectId.optional(),\n  taxiTripId: objectId.optional(),\n");
});

edit('src/modules/sos/sos.service.js', 'SOS: use the Drop in the alert', (s) => {
  if (s.includes('taxiTrip')) return 'skip';
  let o = s;
  const steps = [
    ["import { CommuteBooking } from '../commute/commute.models.js';\n", "import { CommuteBooking } from '../commute/commute.models.js';\nimport { TaxiTrip } from '../taxi/taxi.model.js';\nimport { Driver } from '../drivers/driver.model.js';\n"],
    ['export async function createSos(user, { bookingId, commuteBookingId, lat, lng, note }) {', 'export async function createSos(user, { bookingId, commuteBookingId, taxiTripId, lat, lng, note }) {'],
    ["  const hasLocation = lat !== undefined && lng !== undefined;\n", "  let taxiTrip = null;\n  if (taxiTripId) {\n    taxiTrip = await TaxiTrip.findOne({ _id: taxiTripId, $or: [{ passengerId: user._id }, { driverUserId: user._id }] });\n  }\n  const hasLocation = lat !== undefined && lng !== undefined;\n"],
    ["    commuteBookingId: commuteBooking?._id,\n", "    commuteBookingId: commuteBooking?._id,\n    taxiTripId: taxiTrip?._id,\n"],
    ["  let contactNotified = false;\n", `  // A Drop has no share page, so the text says where it is going and which car.
  if (taxiTrip) {
    let car = '';
    if (taxiTrip.driverId) {
      const d = await Driver.findById(taxiTrip.driverId).populate('vehicleId', 'plate colour make model').lean();
      if (d?.vehicleId) car = \` Car: \${[d.vehicleId.colour, d.vehicleId.make, d.vehicleId.model].filter(Boolean).join(' ')} \${d.vehicleId.plate}.\`;
    }
    tripLink = \` Drop from \${taxiTrip.pickup.name} to \${taxiTrip.dest.name}.\${car}\`;
  }

  let contactNotified = false;
`],
    ["    commuteBookingId: commuteBooking ? String(commuteBooking._id) : null,\n", "    commuteBookingId: commuteBooking ? String(commuteBooking._id) : null,\n    taxiTripId: taxiTrip ? String(taxiTrip._id) : null,\n"],
  ];
  for (const [a, b] of steps) { o = swap(o, a, b); if (o === null) return null; }
  return o;
});

// ---- A haggled price: charge the agreed fare, give back any extra that was held
edit('src/modules/wallet/wallet.service.js', 'Wallet: charge the agreed Drop price', (s) => {
  if (s.includes('doc.chargeKobo')) return 'skip';
  return swap(s, "    doc.status === 'completed'\n      ? doc.heldKobo\n", "    doc.status === 'completed'\n      ? Math.min(doc.heldKobo, doc.chargeKobo ?? doc.heldKobo)\n");
});

// ---- Booked-ahead Drops open to drivers by the 30-second job
edit('src/jobs/index.js', 'Jobs: open booked-ahead Drops', (s) => {
  if (s.includes('releaseScheduledTrips')) return 'skip';
  let o = swap(s, 'import { expireTaxiTrips, autoCompleteStaleTaxiTrips }', 'import { expireTaxiTrips, autoCompleteStaleTaxiTrips, releaseScheduledTrips }');
  if (o === null) return null;
  return swap(o, '      await expireTaxiTrips();\n', '      await expireTaxiTrips();\n      await releaseScheduledTrips();\n');
});

console.log(missing ? `\n${missing} edit(s) MISSING. Send me the file named above.` : '\nDone.');
