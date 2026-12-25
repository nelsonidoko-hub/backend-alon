// Run from the backend folder (the one with package.json):   node apply-points-patch.mjs
// Before running, copy src/modules/commute/points.js from this zip into your backend (same path).
//
// It makes small, exact edits to 5 files. For each file it either changes it fully or leaves it alone and says why.
// Running it twice is safe: a file that already has its edit is skipped.
//   MOUNT files (these two fix "Route not found: GET /api/v1/admin/commute/points"):
//     src/modules/admin/admin.routes.js   adds the admin points routes
//     src/routes.js                       adds the rider points route
//   FEATURE files (let staff search and book using a meeting point, and send evening reminders):
//     src/modules/commute/commute.schema.js, commute.service.js, src/jobs/index.js
import fs from 'node:fs';

const edits = [
  {
    file: 'src/modules/admin/admin.routes.js',
    mount: true,
    marker: 'adminPointsRouter',
    changes: [
      [/(import \{[^}]*adminCommuteRouter[^}]*\} from '[^']*commute\.routes\.js';)/, "$1\nimport { adminPointsRouter } from '../commute/points.js';"],
      [/(\n[ \t]*)(router\.use\('\/commute', adminCommuteRouter\);)/, "$1router.use('/commute/points', adminPointsRouter);$1$2"],
    ],
  },
  {
    file: 'src/routes.js',
    mount: true,
    marker: 'riderPointsRouter',
    changes: [
      [/(import commuteRoutes from '[^']*commute\.routes\.js';)/, "$1\nimport { riderPointsRouter } from './modules/commute/points.js';"],
      [/(\n[ \t]*)(router\.use\('\/commute', commuteRoutes\);)/, "$1router.use('/commute/points', riderPointsRouter);$1$2"],
    ],
  },
  {
    file: 'src/modules/commute/commute.schema.js',
    marker: 'pointId',
    changes: [
      [/(export const searchQuery = z\.object\(\{[\s\S]*?)\n  lat,\n  lng,\n\}\);/, '$1\n  lat: lat.optional(),\n  lng: lng.optional(),\n  pointId: objectId.optional(),\n});'],
      [/(export const bookSchema = z\.object\(\{\n  tripId: objectId,)\n  lat,\n  lng,/, '$1\n  lat: lat.optional(),\n  lng: lng.optional(),\n  pointId: objectId.optional(),'],
    ],
  },
  {
    file: 'src/modules/commute/commute.service.js',
    marker: 'resolvePin',
    changes: [
      [/(import \{ CommuteSchedule, CommuteTrip, CommuteBooking \} from '\.\/commute\.models\.js';)/, "$1\nimport { resolvePin } from './points.js';"],
      [/export async function searchTrips\(user, \{ direction, date, lat, lng \}\) \{\n  const org = await requireOrg\(user\);/, "export async function searchTrips(user, { direction, date, lat, lng, pointId }) {\n  const org = await requireOrg(user);\n  ({ lat, lng } = await resolvePin(org._id, { lat, lng, pointId }));"],
      [/export async function bookTrip\(user, \{ tripId, lat, lng, label, paymentMethod = 'cash' \}\) \{\n  const org = await requireOrg\(user\);/, "export async function bookTrip(user, { tripId, lat, lng, pointId, label, paymentMethod = 'cash' }) {\n  const org = await requireOrg(user);\n  const pin = await resolvePin(org._id, { lat, lng, pointId });\n  lat = pin.lat;\n  lng = pin.lng;\n  if (pin.label) label = pin.label;"],
    ],
  },
  {
    file: 'src/jobs/index.js',
    marker: 'sendEveningReminders',
    changes: [
      [/(\} from '\.\.\/modules\/commute\/commute\.service\.js';)/, "$1\nimport { sendEveningReminders } from '../modules/commute/points.js';"],
      [/(\n\s*)await sendCommuteReminders\(\);/, '$1await sendCommuteReminders();$1await sendEveningReminders();'],
    ],
  },
];

if (!fs.existsSync('src/modules/commute/points.js')) {
  console.log('STOP: src/modules/commute/points.js is missing. Copy it from the zip first, then run this again.');
  process.exit(1);
}

const result = {};
for (const { file, marker, changes, mount } of edits) {
  if (!fs.existsSync(file)) { console.log(`MISSING   ${file}`); result[file] = 'missing'; continue; }
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(marker)) { console.log(`SKIPPED   ${file} (already has this edit)`); result[file] = 'ok'; continue; }
  let next = text;
  let ok = true;
  for (const [re, to] of changes) {
    if (!re.test(next)) { ok = false; console.log(`NOT FOUND in ${file}: ${re.source.slice(0, 80)}...`); break; }
    next = next.replace(re, to);
  }
  if (ok) { fs.writeFileSync(`${file}.bak`, text); fs.writeFileSync(file, next); console.log(`PATCHED   ${file} (backup: ${file}.bak)`); result[file] = 'ok'; }
  else result[file] = mount ? 'mount-failed' : 'feature-failed';
}

const bad = Object.entries(result).filter(([, v]) => v !== 'ok');
console.log('');
if (!bad.length) console.log('All done. Restart the backend.');
else {
  console.log('These files were NOT changed:');
  for (const [f, v] of bad) console.log(`  ${f} (${v})`);
  if (bad.some(([, v]) => v === 'mount-failed' || v === 'missing')) {
    console.log('\nThe "Route not found" error stays until the mount files are changed. Add these lines by hand, see README step 3.');
  }
  console.log('Send me any file listed above and I will fix the patch for it.');
}
