import { Driver } from '../drivers/driver.model.js';
import { Complaint } from '../complaints/complaint.model.js';
import { SosAlert } from '../sos/sos.model.js';
import { sendSms } from '../notifications/sms.service.js';
import { env } from '../../config/env.js';
import { logger } from '../../utils/logger.js';
import { Appeal, AdminAlertLog } from './adminops.models.js';

const phones = () => String(env.SOS_ONCALL_PHONES || '').split(',').map((s) => s.trim()).filter(Boolean);
const mins = (m) => new Date(Date.now() - m * 60 * 1000);

// Texts the on-call team once for each item that has waited too long. Run every few minutes.
export async function sendOverdueAlerts() {
  const to = phones();
  if (!to.length) return;
  const found = [];
  const soon = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const [drivers, complaints, sos, licences, appeals] = await Promise.all([
    Driver.find({ status: 'pending', createdAt: { $lte: mins(Number(env.ALERT_DRIVER_PENDING_MIN || 360)) } }).select('_id').lean(),
    Complaint.find({ status: 'open', createdAt: { $lte: mins(Number(env.ALERT_COMPLAINT_OPEN_MIN || 120)) } }).select('_id').lean(),
    SosAlert.find({ status: 'open', createdAt: { $lte: mins(Number(env.ALERT_SOS_OPEN_MIN || 5)) } }).select('_id').lean(),
    Driver.find({ status: 'approved', licenceExpiry: { $lte: soon } }).select('_id licenceExpiry').lean(),
    Appeal.find({ status: 'open', createdAt: { $lte: mins(Number(env.ALERT_APPEAL_OPEN_MIN || 720)) } }).select('_id').lean(),
  ]);
  drivers.forEach((d) => found.push({ key: `drv:${d._id}`, kind: 'driver application' }));
  complaints.forEach((c) => found.push({ key: `cmp:${c._id}`, kind: 'complaint' }));
  licences.forEach((d) => found.push({ key: `lic:${d._id}:${new Date(d.licenceExpiry).toISOString().slice(0, 10)}`, kind: 'licence expiry' }));
  appeals.forEach((a) => found.push({ key: `apl:${a._id}`, kind: 'appeal' }));
  sos.forEach((s) => found.push({ key: `sos:${s._id}`, kind: 'SOS alert' }));
  const fresh = [];
  for (const f of found) {
    try { await AdminAlertLog.create({ key: f.key }); fresh.push(f); } catch { /* already texted */ }
  }
  if (!fresh.length) return;
  const count = (k) => fresh.filter((f) => f.kind === k).length;
  const parts = ['SOS alert', 'complaint', 'driver application', 'appeal', 'licence expiry'].filter(count).map((k) => `${count(k)} ${k}${count(k) > 1 ? 's' : ''}`);
  const msg = `FoloRide admin: waiting too long: ${parts.join(', ')}. Open the admin app.`;
  await Promise.all(to.map((p) => sendSms(p, msg).catch((e) => logger.error({ err: e }, 'Overdue alert SMS failed'))));
}
