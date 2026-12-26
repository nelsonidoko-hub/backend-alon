// Run from the backend root:  node apply-monitor-patch.mjs
// Safe to run twice. Handles Windows (CRLF) and Mac/Linux line endings. Prints PATCHED / SKIPPED / MISSING for each edit.
import fs from 'node:fs';
const root = process.argv[2] || '.';
const f = (p) => `${root}/src/${p}`;
const edits = [];
const patch = (file, label, find, replace, done) => edits.push({ file, label, find, replace, done });

// 1. Mount the monitor routes under /admin/monitor
patch('modules/admin/admin.routes.js', 'import monitor router', `import { adminOpsRouter } from '../adminops/adminops.routes.js';`,
`import { adminOpsRouter } from '../adminops/adminops.routes.js';\nimport { adminMonitorRouter } from '../monitor/monitor.routes.js';`, 'adminMonitorRouter }');
patch('modules/admin/admin.routes.js', 'mount /admin/monitor', `router.use('/ops', adminOpsRouter);`,
`router.use('/ops', adminOpsRouter);\nrouter.use('/monitor', adminMonitorRouter);`, "router.use('/monitor'");

// 2. Remember where shared-seat drivers have been
patch('modules/sessions/sessions.live.js', 'import recordPing', `import { AppError } from '../../utils/AppError.js';`,
`import { AppError } from '../../utils/AppError.js';\nimport { recordPing } from '../monitor/monitor.service.js';`, 'recordPing }');
patch('modules/sessions/sessions.live.js', 'record seat trail', `    entry.seatsFree = session.seatsFree;\n`,
`    entry.seatsFree = session.seatsFree;\n    recordPing({ kind: 'seat', driverId, refId: id, lat, lng, speed }); // trail for the admin monitor\n`, "recordPing({ kind: 'seat'");

// 3. Remember where Drop drivers have been
patch('modules/taxi/taxi.service.js', 'import recordPing', `import { AppError } from '../../utils/AppError.js';`,
`import { AppError } from '../../utils/AppError.js';\nimport { recordPing } from '../monitor/monitor.service.js';`, 'recordPing }');
patch('modules/taxi/taxi.service.js', 'record drop trail', `  if (!p) throw new AppError(409, 'You are offline for Drops', 'OFFLINE');\n  return { ok: true };`,
`  if (!p) throw new AppError(409, 'You are offline for Drops', 'OFFLINE');\n  recordPing({ kind: 'taxi', userId: driver.userId, refId: driver._id, lat, lng }); // trail for the admin monitor\n  return { ok: true };`, "recordPing({ kind: 'taxi'");

// 4. The driver record had no place to keep the cancellation lock or the cancel count, so Mongoose silently dropped them.
//    Without these two fields a driver who cancels too many bookings was never locked from going online.
patch('modules/drivers/driver.model.js', 'cancelLockedUntil and cancelledTrips on Driver', `    licenceExpiry: Date,\n`,
`    licenceExpiry: Date,\n    // Set when a driver cancels too many bookings in a day. They cannot go online until then.\n    cancelLockedUntil: Date,\n    cancelledTrips: { type: Number, default: 0 },\n`, 'cancelLockedUntil: Date');

let bad = 0;
for (const e of edits) {
  const file = f(e.file);
  if (!fs.existsSync(file)) { console.log(`MISSING FILE ${e.file} :: ${e.label}`); bad++; continue; }
  const raw = fs.readFileSync(file, 'utf8');
  const crlf = raw.includes('\r\n');
  const s = raw.replace(/\r\n/g, '\n');
  if (s.includes(e.done)) { console.log(`SKIPPED  ${e.file} :: ${e.label}`); continue; }
  if (!s.includes(e.find)) { console.log(`MISSING  ${e.file} :: ${e.label}  (send me this file and I will return it finished)`); bad++; continue; }
  let out = s.replace(e.find, () => e.replace);
  if (crlf) out = out.replace(/\n/g, '\r\n');
  fs.writeFileSync(file, out);
  console.log(`PATCHED  ${e.file} :: ${e.label}`);
}
console.log(bad ? `\n${bad} edit(s) could not be applied.` : '\nDone.');
