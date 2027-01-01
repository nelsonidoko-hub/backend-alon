// Run from the backend root: node apply-driver-docs-patch.mjs
// 1) The Driver record never had fields for the uploaded documents, so every photo was thrown away on save. Adds them.
// 2) Documents become optional for a grace period (DRIVER_DOCS_GRACE_DAYS, default 14 days from approval). After that a driver cannot go online until they are in.
// 3) New PUT /driver/documents so a pending or approved driver can upload them later. /driver/status now reports what is missing.
// 4) Logs a line when a notification could not be pushed to any phone, so "landed in messages but no push" can be traced.
import fs from 'node:fs';

const DOCS_JS = `// Driver documents: optional for a grace period, then required before going online.
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';

// Drivers approved before documents could be saved get their grace period counted from this day, not from when they were approved.
const ROLLOUT = new Date('__ROLLOUT__');

export const REQUIRED_DOCS = [
  ['licencePhotoKey', "Driver's licence"],
  ['idPhotoKey', 'ID card'],
  ['vehiclePapersKey', 'Vehicle papers'],
];

export function docsInfo(driver) {
  const graceDays = env.DRIVER_DOCS_GRACE_DAYS;
  const missing = REQUIRED_DOCS.filter(([k]) => !driver[k]).map(([field, label]) => ({ field, label }));
  const base = new Date(driver.approvedAt || driver.createdAt || Date.now());
  const start = base > ROLLOUT ? base : ROLLOUT;
  const deadline = new Date(start.getTime() + graceDays * 24 * 60 * 60 * 1000);
  const overdue = missing.length > 0 && Date.now() > deadline.getTime();
  const daysLeft = Math.max(0, Math.ceil((deadline.getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
  return {
    graceDays,
    deadline,
    daysLeft,
    overdue,
    missing,
    have: {
      profilePhotoKey: Boolean(driver.profilePhotoKey),
      licencePhotoKey: Boolean(driver.licencePhotoKey),
      idPhotoKey: Boolean(driver.idPhotoKey),
      vehiclePapersKey: Boolean(driver.vehiclePapersKey),
    },
  };
}

export function assertDocsCurrent(driver) {
  if (docsInfo(driver).overdue) {
    throw new AppError(403, 'Please upload your documents to keep driving. Open Me, then Documents.', 'DOCS_REQUIRED');
  }
}
`;

const SCHEMA_ADD = `
// DOCS_SCHEMA: documents can be added any time after applying. Each key must live under this driver's own folder.
export const documentsSchema = z.object({
  profilePhotoKey: url,
  licencePhotoKey: url,
  idPhotoKey: url,
  vehiclePapersKey: url,
});
`;

const SERVICE_ADD = `
// DOCS_SERVICE: a pending or approved driver adds or replaces documents later.
export async function saveDriverDocuments(user, data) {
  const driver = await Driver.findOne({ userId: user._id });
  if (!driver) throw new AppError(404, 'Apply to drive first', 'NOT_APPLIED');
  const prefixes = {
    profilePhotoKey: \`profiles/\${user._id}/\`,
    licencePhotoKey: \`docs/\${user._id}/\`,
    idPhotoKey: \`docs/\${user._id}/\`,
    vehiclePapersKey: \`docs/\${user._id}/\`,
  };
  const set = {};
  for (const [field, prefix] of Object.entries(prefixes)) {
    const v = data[field];
    if (!v) continue;
    if (!v.startsWith(prefix)) throw new AppError(400, \`Invalid file for \${field}\`, 'INVALID_FILE');
    set[field] = v;
  }
  if (!Object.keys(set).length) throw new AppError(400, 'Choose a file to upload', 'NO_FILE');
  Object.assign(driver, set);
  await driver.save();
  return { docs: docsInfo(driver) };
}
`;

const edits = [
  ['src/modules/drivers/driver.model.js', 'DOC_KEYS',
    "    cancelledTrips: { type: Number, default: 0 },\n  },",
    "    cancelledTrips: { type: Number, default: 0 },\n    // DOC_KEYS: where the uploaded documents are kept (private storage keys)\n    profilePhotoKey: String,\n    licencePhotoKey: String,\n    idPhotoKey: String,\n    vehiclePapersKey: String,\n  },"],
  ['src/config/env.js', 'DOCS_GRACE',
    "  DRIVER_TRIAL_DAYS:",
    "  DRIVER_DOCS_GRACE_DAYS: z.coerce.number().int().min(0).max(365).default(14), // DOCS_GRACE: days a driver can go online before documents are required\n  DRIVER_TRIAL_DAYS:"],
  ['src/modules/drivers/driver.service.js', 'DOCS_IMPORT',
    "import { fileUrl } from '../uploads/storage.service.js';",
    "import { fileUrl } from '../uploads/storage.service.js';\nimport { docsInfo } from './docs.js'; // DOCS_IMPORT"],
  ['src/modules/drivers/driver.service.js', 'DOCS_STATUS',
    "  const o = driver.toObject();\n",
    "  const o = driver.toObject();\n  o.docs = docsInfo(driver); // DOCS_STATUS\n  for (const k of ['licencePhotoKey', 'idPhotoKey', 'vehiclePapersKey', 'profilePhotoKey']) delete o[k];\n"],
  ['src/modules/drivers/driver.routes.js', 'DOCS_SCHEMA_IMPORT',
    "import { applySchema, rejectSchema, driverListQuerySchema } from './driver.schema.js';",
    "import { applySchema, rejectSchema, driverListQuerySchema, documentsSchema } from './driver.schema.js'; // DOCS_SCHEMA_IMPORT"],
  ['src/modules/drivers/driver.routes.js', 'DOCS_PUT_ROUTE',
    "router.get('/status', c.status);",
    "router.get('/status', c.status);\nrouter.put('/documents', validate(documentsSchema), c.documents); // DOCS_PUT_ROUTE"],
  ['src/modules/sessions/sessions.service.js', 'DOCS_GATE_CALL',
    "  await assertCanGoOnline(driver.userId);\n",
    "  await assertCanGoOnline(driver.userId);\n  assertDocsCurrent(driver); // DOCS_GATE_CALL\n"],
  ['src/modules/sessions/sessions.service.js', 'DOCS_GATE_IMP',
    "import { env } from '../../config/env.js';",
    "import { env } from '../../config/env.js';\nimport { assertDocsCurrent } from '../drivers/docs.js'; // DOCS_GATE_IMP"],
  ['src/modules/notifications/notifications.service.js', 'PUSH_LOG',
    "    // >>> FEATURE: WHATSAPP (start).",
    "    if (!pushed && title) logger.info({ userId: String(userId), event, webPhones: user.pushSubscriptions?.length || 0, appPhones: user.fcmTokens?.length || 0, pushOff: user.notificationPrefs?.push === false }, 'push: not delivered to any phone'); // PUSH_LOG\n    // >>> FEATURE: WHATSAPP (start)."],
];
const appends = [
  ['src/modules/drivers/driver.schema.js', 'DOCS_SCHEMA', SCHEMA_ADD],
  ['src/modules/drivers/driver.service.js', 'DOCS_SERVICE', SERVICE_ADD],
  ['src/modules/drivers/driver.controller.js', 'DOCS_CTL', "\n// DOCS_CTL\nexport const documents = asyncHandler(async (req, res) => {\n  res.json(await service.saveDriverDocuments(req.user, req.body));\n});\n"],
];

function change(file, mark, fn) {
  if (!fs.existsSync(file)) return 'MISSING';
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const t = raw.replace(/\r\n/g, '\n');
  if (t.includes(mark)) return 'SKIPPED';
  const out = fn(t);
  if (out === null) return 'MISSING';
  fs.writeFileSync(file, crlf ? out.replace(/\n/g, '\r\n') : out);
  return 'PATCHED';
}

// new file
const docsPath = 'src/modules/drivers/docs.js';
if (fs.existsSync(docsPath)) console.log('SKIPPED', docsPath);
else if (!fs.existsSync('src/modules/drivers')) console.log('MISSING', docsPath);
else { fs.writeFileSync(docsPath, DOCS_JS.replace('__ROLLOUT__', new Date().toISOString())); console.log('PATCHED', docsPath); }

for (const [file, mark, from, to] of edits) {
  console.log(change(file, mark, (t) => (t.includes(from) ? t.replace(from, to) : null)), file, mark);
}
for (const [file, mark, add] of appends) {
  console.log(change(file, mark, (t) => t.replace(/\s*$/, '\n') + add), file, mark);
}
