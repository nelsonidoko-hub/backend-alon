// Small pure helpers for Drop negotiation and booking ahead. No database in here, so they can be tested on their own.

export const OFFER_TTL_MS = 3 * 60 * 1000; // an offer stays open this long, then it lapses
export const MAX_OFFERS = 30; // most offers one Drop can collect (stops endless haggling)
export const SCHEDULE_MIN_MS = 30 * 60 * 1000; // a booked-ahead Drop must be at least this far away
export const SCHEDULE_MAX_MS = 7 * 24 * 60 * 60 * 1000; // ...and at most this far
export const RELEASE_BEFORE_MS = 30 * 60 * 1000; // drivers start seeing it this long before pickup time
export const SCHEDULE_GRACE_MS = 15 * 60 * 1000; // it stays open this long after the pickup time
export const MAX_SCHEDULED = 3; // booked-ahead Drops one rider can hold at once

/** The price someone proposes must be a whole naira amount inside the band. Returns a message, or null if fine. */
export function offerFareError(fare, band) {
  if (!Number.isInteger(fare)) return 'Enter a whole naira amount.';
  if (fare < band.min || fare > band.max) return `The price must be between ₦${band.min} and ₦${band.max} for this trip.`;
  return null;
}

/** Offers still waiting for an answer and not yet lapsed. */
export function liveOffers(offers = [], now = Date.now()) {
  return offers.filter((o) => o.status === 'pending' && new Date(o.at).getTime() + OFFER_TTL_MS > now);
}

/** The newest offer from each driver (a driver has one live conversation per Drop). */
export function latestByDriver(offers = []) {
  const best = new Map();
  for (const o of offers) {
    const k = String(o.driverId);
    const cur = best.get(k);
    if (!cur || new Date(o.at) >= new Date(cur.at)) best.set(k, o);
  }
  return [...best.values()].sort((a, b) => a.fare - b.fare);
}

/** null if the pickup time is acceptable, otherwise a plain message. */
export function scheduleError(when, now = Date.now()) {
  const t = when instanceof Date ? when.getTime() : NaN;
  if (!Number.isFinite(t)) return 'Choose a valid pickup time.';
  if (t < now + SCHEDULE_MIN_MS) return 'Book at least 30 minutes ahead. For sooner, book a Drop now.';
  if (t > now + SCHEDULE_MAX_MS) return 'You can book up to 7 days ahead.';
  return null;
}

/** When a booked-ahead Drop opens to drivers and when it stops waiting. */
export function releaseWindow(scheduledFor, now = Date.now()) {
  const t = new Date(scheduledFor).getTime();
  return { opensAt: t - RELEASE_BEFORE_MS, closesAt: Math.max(t, now) + SCHEDULE_GRACE_MS };
}
