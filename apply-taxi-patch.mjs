// Run from the backend root:  node apply-taxi-patch.mjs            (add --fix-wallet-commission to also apply the optional fix described in README)
// Safe to run twice. PATCHED = done, SKIPPED = already there, MISSING = your file differs: do that one by hand.
import fs from 'node:fs';
const fixWallet = process.argv.includes('--fix-wallet-commission');
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const root = args[0] || '.';
const f = (p) => `${root}/src/${p}`;
const edits = [];
const patch = (file, label, find, replace, done) => edits.push({ file, label, find, replace, done });

patch('routes.js', 'import taxi rider router', `import { organizationRouter } from './modules/organizations/organization.routes.js';`,
`import { organizationRouter } from './modules/organizations/organization.routes.js';\nimport { taxiRiderRouter } from './modules/taxi/taxi.routes.js';`, 'taxiRiderRouter');
patch('routes.js', 'mount /taxi', `router.use('/bookings', passengerRouter);`, `router.use('/bookings', passengerRouter);\nrouter.use('/taxi', taxiRiderRouter);`, "router.use('/taxi'");

patch('modules/drivers/driver.routes.js', 'import taxi driver router', `import * as c from './driver.controller.js';`,
`import * as c from './driver.controller.js';\nimport { taxiDriverRouter } from '../taxi/taxi.routes.js';`, 'taxiDriverRouter');
patch('modules/drivers/driver.routes.js', 'mount /driver/taxi', `router.use('/bookings', driverBookingRouter);`, `router.use('/bookings', driverBookingRouter);\nrouter.use('/taxi', taxiDriverRouter);`, "router.use('/taxi'");

patch('jobs/index.js', 'import taxi jobs', `import { reconcileSettlements, reconcileCashCommissions } from '../modules/wallet/wallet.service.js';`,
`import { reconcileSettlements, reconcileCashCommissions } from '../modules/wallet/wallet.service.js';\nimport { expireTaxiTrips, autoCompleteStaleTaxiTrips } from '../modules/taxi/taxi.service.js';\nimport { TRIP_MAX_MS } from '../config/constants.js';`, 'expireTaxiTrips');
patch('jobs/index.js', 'run taxi jobs', `      await expireUnacceptedDrops();`, `      await expireUnacceptedDrops();\n      await expireTaxiTrips();\n      await autoCompleteStaleTaxiTrips(TRIP_MAX_MS);`, 'await expireTaxiTrips();');

patch('modules/wallet/wallet.service.js', 'import TaxiTrip', `import { CommuteBooking } from '../commute/commute.models.js';`,
`import { CommuteBooking } from '../commute/commute.models.js';\nimport { TaxiTrip } from '../taxi/taxi.model.js';`, 'TaxiTrip');
patch('modules/wallet/wallet.service.js', 'settle taxi trips (model)', `await (kind === 'ride' ? Booking : CommuteBooking).updateOne(`,
`await (kind === 'taxi' ? TaxiTrip : kind === 'ride' ? Booking : CommuteBooking).updateOne(`, "kind === 'taxi' ? TaxiTrip");
patch('modules/wallet/wallet.service.js', 'reconcile taxi trips', `  for (const b of commutes) await settleBookingDoc('commute', b);\n  return rides.length + commutes.length;`,
`  for (const b of commutes) await settleBookingDoc('commute', b);\n  const taxis = await TaxiTrip.find({ ...base, status: { $in: ['completed', 'cancelled', 'expired'] } }).limit(50);\n  for (const b of taxis) await settleBookingDoc('taxi', b);\n  return rides.length + commutes.length + taxis.length;`, "settleBookingDoc('taxi', b)");
patch('modules/wallet/wallet.service.js', 'retry unpaid taxi cash commission', `  for (const b of rows) await chargeCashCommission(b);\n  return rows.length;`,
`  for (const b of rows) await chargeCashCommission(b);\n  const taxis = await TaxiTrip.find({ status: 'completed', paymentMethod: { $ne: 'wallet' }, completedAt: { $gte: since } }).limit(200);\n  for (const b of taxis) await chargeCashCommission(b);\n  return rows.length + taxis.length;`, 'const taxis = await TaxiTrip.find({ status: \'completed\', paymentMethod');
if (fixWallet) patch('modules/wallet/wallet.service.js', 'FIX: wallet trips take commission (see README)', `commissionPercent: await commissionFor(kind, doc.driverUserId),`, `commissionPercent: await adminCommissionFor(kind, doc.driverUserId),`, 'await adminCommissionFor(kind, doc.driverUserId)');

patch('modules/adminops/settings.js', 'treat taxi like ride for commission', `  if (kind !== 'ride') return getSetting('commuteCommissionPercent', env.COMMUTE_COMMISSION_PERCENT);`,
`  if (kind !== 'ride' && kind !== 'taxi') return getSetting('commuteCommissionPercent', env.COMMUTE_COMMISSION_PERCENT);`, "kind !== 'taxi'");
patch('modules/adminops/settings.js', 'admin settings for Drop prices', `  commuteCommissionPercent: {`,
`  dropBaseFare: { label: 'Drop: starting fare (N)', min: 0, max: 100000, help: 'Charged before distance. Used for free-destination Drops.' },
  dropPerKm: { label: 'Drop: price per km (N)', min: 0, max: 5000, help: 'Added for every kilometre of the trip.' },
  dropMinFare: { label: 'Drop: minimum fare (N)', min: 0, max: 100000, help: 'A Drop is never suggested for less than this.' },
  dropBandLowPercent: { label: 'Drop: lowest price allowed (% of suggested)', min: 30, max: 100, help: 'Riders and drivers cannot agree below this share of the suggested fare.' },
  dropBandHighPercent: { label: 'Drop: highest price allowed (% of suggested)', min: 100, max: 400, help: 'Nobody can agree above this share of the suggested fare.' },
  commuteCommissionPercent: {`, 'dropBaseFare:');
patch('modules/adminops/adminops.routes.js', 'show Drop defaults in admin settings', `  const fallback = { commissionPercent: env.COMMISSION_PERCENT, commuteCommissionPercent: env.COMMUTE_COMMISSION_PERCENT };`,
`  const fallback = { ...TAXI_DEFAULTS, commissionPercent: env.COMMISSION_PERCENT, commuteCommissionPercent: env.COMMUTE_COMMISSION_PERCENT };`, '...TAXI_DEFAULTS');
patch('modules/adminops/adminops.routes.js', 'import TAXI_DEFAULTS', `import { SETTING_DEFS, getSetting, setSetting } from './settings.js';`,
`import { SETTING_DEFS, getSetting, setSetting } from './settings.js';\nimport { TAXI_DEFAULTS } from '../taxi/taxi.defaults.js';`, 'TAXI_DEFAULTS }');

let bad = 0;
for (const e of edits) {
  const file = f(e.file);
  if (!fs.existsSync(file)) { console.log(`MISSING FILE ${e.file} :: ${e.label}`); bad++; continue; }
  const s = fs.readFileSync(file, 'utf8');
  if (s.includes(e.done)) { console.log(`SKIPPED  ${e.file} :: ${e.label}`); continue; }
  if (!s.includes(e.find)) { console.log(`MISSING  ${e.file} :: ${e.label}  (do this one by hand)`); bad++; continue; }
  fs.writeFileSync(file, s.replace(e.find, e.replace));
  console.log(`PATCHED  ${e.file} :: ${e.label}`);
}
console.log(bad ? `\n${bad} edit(s) need doing by hand (see README).` : '\nAll done.');
