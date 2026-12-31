// Run in the backend root:  node apply-own-drop-patch.mjs
// A driver who also rides cannot see, accept or make an offer on their own Drop.
import fs from 'node:fs';
const file = 'src/modules/taxi/taxi.service.js';
if (!fs.existsSync(file)) { console.log(`MISSING  ${file} not found`); process.exit(0); }
const raw = fs.readFileSync(file, 'utf8');
const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
if (s.includes('OWN_DROP')) { console.log('SKIPPED  own Drop rule'); process.exit(0); }
const steps = [
  ['open requests list',
    "    status: 'searching',\n    expiresAt: { $gt: new Date() },\n    'pickup.location': { $near:",
    "    status: 'searching',\n    passengerId: { $ne: driver.userId }, // OWN_DROP\n    expiresAt: { $gt: new Date() },\n    'pickup.location': { $near:"],
  ['accept',
    "{ _id: id, status: 'searching', expiresAt: { $gt: new Date() } },\n      { $set: { status: 'accepted', driverId: driver._id,",
    "{ _id: id, status: 'searching', passengerId: { $ne: driver.userId }, expiresAt: { $gt: new Date() } },\n      { $set: { status: 'accepted', driverId: driver._id,"],
  ['offer',
    "  const t = await openTrip({ _id: id });\n  if (haversine({ lat: p.location.coordinates[1]",
    "  const t = await openTrip({ _id: id });\n  if (String(t.passengerId) === String(driver.userId)) throw new AppError(400, \"You can't take your own Drop\", 'OWN_DROP');\n  if (haversine({ lat: p.location.coordinates[1]"],
];
const missing = steps.filter(([, a]) => !s.includes(a)).map(([n]) => n);
if (missing.length) { console.log(`MISSING  ${missing.join(', ')} (code differs, nothing changed; send me ${file})`); process.exit(0); }
for (const [, a, b] of steps) s = s.replace(a, b);
fs.writeFileSync(file, crlf ? s.replace(/\n/g, '\r\n') : s);
console.log('PATCHED  own Drop rule (3 places)');
