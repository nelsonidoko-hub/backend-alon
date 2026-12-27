import assert from 'node:assert/strict';
import * as o from './src/modules/taxi/taxi.offers.js';
const band = { min: 800, max: 1500 };
assert.equal(o.offerFareError(1000, band), null);
assert.match(o.offerFareError(700, band), /between/);
assert.match(o.offerFareError(1600, band), /between/);
assert.match(o.offerFareError(1000.5, band), /whole/);
const now = Date.now();
const offers = [
  { driverId: 'a', fare: 1200, status: 'pending', at: new Date(now - 1000) },
  { driverId: 'a', fare: 1100, status: 'pending', at: new Date(now - 500) },
  { driverId: 'b', fare: 900, status: 'pending', at: new Date(now - 4 * 60 * 1000) }, // lapsed
  { driverId: 'c', fare: 1000, status: 'declined', at: new Date(now) },
  { driverId: 'd', fare: 950, status: 'pending', at: new Date(now) },
];
const live = o.liveOffers(offers, now);
assert.deepEqual(live.map((x) => x.driverId).sort(), ['a', 'a', 'd']);
const best = o.latestByDriver(live);
assert.deepEqual(best.map((x) => [x.driverId, x.fare]), [['d', 950], ['a', 1100]]);
assert.match(o.scheduleError(new Date(now + 10 * 60 * 1000), now), /30 minutes/);
assert.equal(o.scheduleError(new Date(now + 2 * 3600 * 1000), now), null);
assert.match(o.scheduleError(new Date(now + 8 * 86400 * 1000), now), /7 days/);
assert.match(o.scheduleError(new Date('nope'), now), /valid/);
const w = o.releaseWindow(new Date(now + 3600e3), now);
assert.equal(w.opensAt, now + 3600e3 - o.RELEASE_BEFORE_MS);
assert.equal(w.closesAt, now + 3600e3 + o.SCHEDULE_GRACE_MS);
console.log('offers.test: all passed');
