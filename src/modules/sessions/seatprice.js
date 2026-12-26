import { getSetting } from '../adminops/settings.js';
import { tierFare } from './pricing.js';

// What a driver may choose when going online for shared seats: naira off or on every seat.
export const PRICE_STEPS = [-200, -100, 0, 100, 200];

// Starting values. Staff can change all of these in the admin Settings page.
export const SEAT_PRICE_DEFAULTS = {
  vehicleFactorMinivan: 90, // % of the normal (car) fare charged on a minivan
  vehicleFactorBus: 60, // % on a bus
  vehicleFactorCoach: 60, // % on a coach
  seatFloorPercent: 60, // a driver's adjusted price never goes below this % of the standard price
  seatCeilPercent: 130, // ... or above this %
};

export async function getSeatRates() {
  const out = {};
  for (const [k, v] of Object.entries(SEAT_PRICE_DEFAULTS)) out[k] = await getSetting(k, v);
  return out;
}

const round50 = (n) => Math.round(n / 50) * 50;

/**
 * The price of this trip for a FULL vehicle of this type.
 * Car: the normal fare. Bus/coach: the exact "bus price" if the admin typed one for this pair, otherwise the normal fare x the type's %.
 */
export function vehicleBase(info, kind, rates) {
  if (!info || info.amount == null) return null;
  if (kind === 'car' || !kind) return info.amount;
  if ((kind === 'bus' || kind === 'coach') && info.busAmount != null) return info.busAmount;
  const pct = kind === 'minivan' ? rates.vehicleFactorMinivan : kind === 'bus' ? rates.vehicleFactorBus : rates.vehicleFactorCoach;
  return round50((info.amount * pct) / 100);
}

/** Price of one seat: comfort pricing first (fewer seats offered), then the driver's chip, kept inside the floor and ceiling. */
export function finalSeatFare(base, seatsTotal, seatsCapacity, adjust, rates) {
  if (base == null) return null;
  const standard = tierFare(base, seatsTotal, seatsCapacity);
  const lo = Math.min(standard, Math.ceil((standard * rates.seatFloorPercent) / 100 / 50) * 50);
  const hi = Math.max(standard, Math.floor((standard * rates.seatCeilPercent) / 100 / 50) * 50);
  return Math.min(hi, Math.max(lo, standard + (adjust || 0)));
}
