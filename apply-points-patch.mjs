// Run from the backend folder (the one with package.json):  node apply-points-patch.mjs
// Makes small, exact edits to 4 existing files. If a spot can't be found, it changes nothing in that file and says so.
import fs from 'node:fs';

const edits = [
  {
    file: 'src/modules/commute/commute.schema.js',
    changes: [
      [/(export const searchQuery = z\.object\(\{[\s\S]*?)\n  lat,\n  lng,\n\}\);/, '$1\n  lat: lat.optional(),\n  lng: lng.optional(),\n  pointId: objectId.optional(),\n});'],
      [/(export const bookSchema = z\.object\(\{\n  tripId: objectId,)\n  lat,\n  lng,/, '$1\n  lat: lat.optional(),\n  lng: lng.optional(),\n  pointId: objectId.optional(),'],
    ],
  },
  {
    file: 'src/modules/commute/commute.service.js',
    changes: [
      [/(import \{ CommuteSchedule, CommuteTrip, CommuteBooking \} from '\.\/commute\.models\.js';)/, "$1\nimport { resolvePin } from './points.js';"],
      [/export async function searchTrips\(user, \{ direction, date, lat, lng \}\) \{\n  const org = await requireOrg\(user\);/, "export async function searchTrips(user, { direction, date, lat, lng, pointId }) {\n  const org = await requireOrg(user);\n  ({ lat, lng } = await resolvePin(org._id, { lat, lng, pointId }));"],
      [/export async function bookTrip\(user, \{ tripId, lat, lng, label, paymentMethod = 'cash' \}\) \{\n  const org = await requireOrg\(user\);/, "export async function bookTrip(user, { tripId, lat, lng, pointId, label, paymentMethod = 'cash' }) {\n  const org = await requireOrg(user);\n  const pin = await resolvePin(org._id, { lat, lng, pointId });\n  lat = pin.lat;\n  lng = pin.lng;\n  if (pin.label) label = pin.label;"],
    ],
  },
  {
    file: 'src/modules/commute/commute.routes.js',
    changes: [
      [/(import \* as s from '\.\/commute\.service\.js';)/, "$1\nimport { listPoints, adminPointsRouter } from './points.js';"],
      [/(const params = validate\(idParams, 'params'\);)/, "$1\n\n// Fixed meeting points for the rider's organisation, nearest first when lat and lng are given\nrouter.get('/points', rider, asyncHandler(async (req, res) => {\n  const la = Number(req.query.lat);\n  const ln = Number(req.query.lng);\n  res.json({ points: await listPoints(req.user, { lat: Number.isFinite(la) ? la : undefined, lng: Number.isFinite(ln) ? ln : undefined }) });\n}));"],
      [/(export const adminCommuteRouter = Router\(\);)/, "$1\nadminCommuteRouter.use('/points', adminPointsRouter);"],
    ],
  },
  {
    file: 'src/jobs/index.js',
    changes: [
      [/(\} from '\.\.\/modules\/commute\/commute\.service\.js';)/, "$1\nimport { sendEveningReminders } from '../modules/commute/points.js';"],
      [/(\n\s*)await sendCommuteReminders\(\);/, '$1await sendCommuteReminders();$1await sendEveningReminders();'],
    ],
  },
];

let problems = 0;
for (const { file, changes } of edits) {
  if (!fs.existsSync(file)) { console.log(`MISSING  ${file}`); problems++; continue; }
  let text = fs.readFileSync(file, 'utf8');
  if (text.includes('pointId') || text.includes('resolvePin') || text.includes('adminPointsRouter') || text.includes('sendEveningReminders')) { console.log(`SKIPPED  ${file} (already patched)`); continue; }
  let next = text;
  let ok = true;
  for (const [re, to] of changes) {
    if (!re.test(next)) { ok = false; console.log(`NOT FOUND in ${file}: ${re.source.slice(0, 70)}...`); break; }
    next = next.replace(re, to);
  }
  if (ok) { fs.writeFileSync(file + '.bak', text); fs.writeFileSync(file, next); console.log(`PATCHED  ${file} (backup: ${file}.bak)`); }
  else problems++;
}
console.log(problems ? '\nSome files were not changed. Send me those files and I will fix the patch.' : '\nDone. Restart the backend.');
