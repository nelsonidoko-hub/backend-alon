import { env } from '../../config/env.js';
import { haversine } from '../../utils/geo.js';
import { getSetting } from '../adminops/settings.js';
import { TAXI_DEFAULTS } from './taxi.defaults.js';

const round50 = (n) => Math.round(n / 50) * 50;
const ceil50 = (n) => Math.ceil(n / 50) * 50;
const floor50 = (n) => Math.floor(n / 50) * 50;

/**
 * Distance to drive between two points, in metres. Asks an OSRM routing server (set OSRM_URL to your own for heavy use;
 * the free public one is for light traffic). If it cannot answer, falls back to straight-line distance x 1.35, which is
 * about what winding Nigerian roads add. `source` says which one was used.
 */
export async function roadDistance(a, b) {
  const base = (env.OSRM_URL || process.env.OSRM_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
  try {
    const res = await fetch(`${base}/route/v1/driving/${a.lng},${a.lat};${b.lng},${b.lat}?overview=false`, { signal: AbortSignal.timeout(4000) });
    if (res.ok) {
      const d = await res.json();
      const m = d?.routes?.[0]?.distance;
      if (Number.isFinite(m) && m > 0) return { meters: Math.round(m), source: 'road' };
    }
  } catch { /* fall through to the estimate */ }
  return { meters: Math.round(haversine(a, b) * 1.35), source: 'estimate' };
}

/** The admin's rates, with defaults for anything not set yet. */
export async function getRates() {
  const out = {};
  for (const [k, v] of Object.entries(TAXI_DEFAULTS)) out[k] = await getSetting(k, v);
  return out;
}

/** Pure maths, so it can be tested: suggested fare and the band a rider/driver may agree inside. */
export function priceFor(meters, rates) {
  const km = meters / 1000;
  const suggested = Math.max(rates.dropMinFare, round50(rates.dropBaseFare + rates.dropPerKm * km));
  return {
    km: Math.round(km * 10) / 10,
    suggested,
    min: Math.min(suggested, Math.max(50, ceil50((suggested * rates.dropBandLowPercent) / 100))),
    max: Math.max(suggested, floor50((suggested * rates.dropBandHighPercent) / 100)),
  };
}

export async function quote(pickup, dest) {
  const { meters, source } = await roadDistance(pickup, dest);
  const rates = await getRates();
  return { distanceM: meters, source, ...priceFor(meters, rates) };
}
