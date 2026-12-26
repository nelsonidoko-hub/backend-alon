import { AppSetting } from './adminops.models.js';
import { Driver } from '../drivers/driver.model.js';
import { env } from '../../config/env.js';

// Settings editable in the admin app. Anything not set falls back to the value from the environment.
export const SETTING_DEFS = {
  commissionPercent: { label: 'Commission on rides (%)', min: 0, max: 50, help: 'Taken from the fare of each completed ride.' },
  driverTrialDays: { label: 'Driver commission-free trial (days)', min: 0, max: 365, help: 'Counted from the day the driver was approved. During the trial no commission is taken on rides.' },
  dropBaseFare: { label: 'Drop: starting fare (N)', min: 0, max: 100000, help: 'Charged before distance. Used for free-destination Drops.' },
  dropPerKm: { label: 'Drop: price per km (N)', min: 0, max: 5000, help: 'Added for every kilometre of the trip.' },
  dropMinFare: { label: 'Drop: minimum fare (N)', min: 0, max: 100000, help: 'A Drop is never suggested for less than this.' },
  dropBandLowPercent: { label: 'Drop: lowest price allowed (% of suggested)', min: 30, max: 100, help: 'Riders and drivers cannot agree below this share of the suggested fare.' },
  dropBandHighPercent: { label: 'Drop: highest price allowed (% of suggested)', min: 100, max: 400, help: 'Nobody can agree above this share of the suggested fare.' },
  vehicleFactorMinivan: { label: 'Seat price: minivan (% of car fare)', min: 30, max: 150, help: 'A minivan charges this share of the normal fare per seat.' },
  vehicleFactorBus: { label: 'Seat price: bus (% of car fare)', min: 30, max: 150, help: 'A bus charges this share of the normal fare, unless you typed an exact bus price for that stop pair.' },
  vehicleFactorCoach: { label: 'Seat price: coach (% of car fare)', min: 30, max: 150, help: 'Same, for coaches.' },
  seatFloorPercent: { label: 'Seat price: lowest a driver may go (%)', min: 30, max: 100, help: 'A driver\'s -N100 / -N200 choice never takes a seat below this share of the standard price.' },
  seatCeilPercent: { label: 'Seat price: highest a driver may go (%)', min: 100, max: 300, help: 'A driver\'s +N100 / +N200 choice never goes above this share of the standard price.' },
  commuteCommissionPercent: { label: 'Commission on staff carpool (%)', min: 0, max: 50, help: 'Usually 0 because carpool is free.' },
};

const cache = new Map();
const TTL = 20 * 1000;

export async function getSetting(key, fallback) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit.value ?? fallback;
  const row = await AppSetting.findOne({ key }).lean();
  cache.set(key, { at: Date.now(), value: row?.value });
  return row?.value ?? fallback;
}

export async function setSetting(key, value, adminId) {
  const def = SETTING_DEFS[key];
  if (!def) throw new Error('Unknown setting');
  const n = Number(value);
  if (!Number.isFinite(n) || n < def.min || n > def.max) throw new Error(`${def.label} must be between ${def.min} and ${def.max}`);
  await AppSetting.findOneAndUpdate({ key }, { $set: { value: n, updatedBy: adminId } }, { upsert: true });
  cache.delete(key);
  return n;
}

// The commission to take on one finished booking. Used by wallet.service.js.
// Rides: 0 while the driver is inside their free trial, otherwise the commission setting.
export async function commissionFor(kind, driverUserId) {
  if (kind !== 'ride' && kind !== 'taxi') return getSetting('commuteCommissionPercent', env.COMMUTE_COMMISSION_PERCENT);
  const trialDays = await getSetting('driverTrialDays', 60);
  if (trialDays > 0 && driverUserId) {
    const d = await Driver.findOne({ userId: driverUserId }).select('approvedAt').lean();
    if (d?.approvedAt && Date.now() - new Date(d.approvedAt).getTime() < trialDays * 24 * 60 * 60 * 1000) return 0;
  }
  return getSetting('commissionPercent', env.COMMISSION_PERCENT);
}
