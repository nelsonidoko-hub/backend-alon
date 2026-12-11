import { AppSetting } from './adminops.models.js';
import { Driver } from '../drivers/driver.model.js';
import { env } from '../../config/env.js';

// Settings editable in the admin app. Anything not set falls back to the value from the environment.
export const SETTING_DEFS = {
  commissionPercent: { label: 'Commission on rides (%)', min: 0, max: 50, help: 'Taken from the fare of each completed ride.' },
  driverTrialDays: { label: 'Driver commission-free trial (days)', min: 0, max: 365, help: 'Counted from the day the driver was approved. During the trial no commission is taken on rides.' },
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
  if (kind !== 'ride') return getSetting('commuteCommissionPercent', env.COMMUTE_COMMISSION_PERCENT);
  const trialDays = await getSetting('driverTrialDays', 60);
  if (trialDays > 0 && driverUserId) {
    const d = await Driver.findOne({ userId: driverUserId }).select('approvedAt').lean();
    if (d?.approvedAt && Date.now() - new Date(d.approvedAt).getTime() < trialDays * 24 * 60 * 60 * 1000) return 0;
  }
  return getSetting('commissionPercent', env.COMMISSION_PERCENT);
}
