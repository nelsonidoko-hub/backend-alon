import mongoose from 'mongoose';
import { User } from '../users/user.model.js';
import { Driver } from '../drivers/driver.model.js';
import { Booking } from '../bookings/booking.model.js';
import { Complaint } from '../complaints/complaint.model.js';
import { SosAlert } from '../sos/sos.model.js';
import { endActiveSession } from '../sessions/sessions.service.js';
import { adminAdjust, toKobo } from '../wallet/wallet.service.js';
import { sendSms } from '../notifications/sms.service.js';
import { sendEmail } from '../notifications/email.service.js';
import { env } from '../../config/env.js';
import { forgot } from '../adminauth/adminauth.service.js';
import { AppError } from '../../utils/AppError.js';
import { AdminAccessLog, Refund } from './adminops.models.js';

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Text the person if they have a phone, otherwise email them.
const tell = (user, text) => {
  if (user.phone) sendSms(user.phone, text.slice(0, 300)).catch(() => {});
  else if (user.email) sendEmail(user.email, 'Your FoloRide account', text).catch(() => {});
};
const logAccess = (admin, data) => AdminAccessLog.create({ adminId: admin._id, adminName: admin.name || admin.phone, ...data }).catch(() => {});

// One box that finds people by name, phone or email, and a booking by its id.
export async function search(admin, q) {
  const term = q.trim();
  if (term.length < 2) return { users: [], booking: null };
  const or = [{ name: new RegExp(esc(term), 'i') }, { email: new RegExp(`^${esc(term.toLowerCase())}`) }];
  const digits = term.replace(/[^\d+]/g, '');
  if (digits.length >= 4) {
    const norm = digits.startsWith('0') ? `+234${digits.slice(1)}` : digits;
    or.push({ phone: new RegExp(`^${esc(norm)}`) });
  }
  const users = await User.find({ $or: or }).sort('-createdAt').limit(30);
  let booking = null;
  if (/^[a-f\d]{24}$/i.test(term)) {
    booking = await Booking.findById(term).select('-code -shareToken').populate('passengerId', 'name phone').populate('routeId', 'name').lean();
  }
  logAccess(admin, { action: 'search', detail: term.slice(0, 40), count: users.length });
  return { users, booking };
}

// Full picture of one person. Every call is written to the access log.
export async function userProfile(admin, id) {
  const user = await User.findById(id);
  if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');
  const uid = user._id;
  const [trips, byStatus, complaintsBy, complaintsAbout, sosCount, driver] = await Promise.all([
    Booking.countDocuments({ $or: [{ passengerId: uid }, { driverUserId: uid }] }),
    Booking.aggregate([{ $match: { $or: [{ passengerId: uid }, { driverUserId: uid }] } }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    Complaint.find({ userId: uid }).sort('-createdAt').limit(10).lean(),
    complaintsAboutUser(uid),
    SosAlert.countDocuments({ userId: uid }),
    user.role === 'driver' ? Driver.findOne({ userId: uid }).select('status totalTrips ratingAvg ratingCount rejectionReason').lean() : null,
  ]);
  logAccess(admin, { action: 'view_user', targetUserId: uid });
  return {
    user,
    stats: { trips, byStatus: Object.fromEntries(byStatus.map((r) => [r._id, r.n])), sosCount },
    complaintsBy,
    complaintsAbout,
    driver,
  };
}

// Complaints filed by other people on trips this person was part of (as rider or driver).
async function complaintsAboutUser(uid) {
  const ids = (await Booking.find({ $or: [{ passengerId: uid }, { driverUserId: uid }] }).sort('-requestedAt').limit(500).select('_id').lean()).map((b) => b._id);
  if (!ids.length) return [];
  return Complaint.find({ bookingId: { $in: ids }, userId: { $ne: uid } }).sort('-createdAt').limit(10).lean();
}

export async function blockUser(admin, id, reason) {
  if (String(admin._id) === id) throw new AppError(400, 'You cannot block yourself', 'INVALID_ACTION');
  const user = await User.findByIdAndUpdate(id, { $set: { status: 'blocked', blockReason: reason, blockedAt: new Date(), blockedBy: admin._id } }, { new: true });
  if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');
  if (user.role === 'driver') {
    const driver = await Driver.findOne({ userId: user._id }).select('_id');
    if (driver) await endActiveSession(driver._id, 'Driver account blocked');
  }
  const appeal = env.SUPPORT_CONTACT ? ` To appeal, contact ${env.SUPPORT_CONTACT}.` : '';
  tell(user, `Your FoloRide account has been suspended. Reason: ${reason}.${appeal}`);
  return user;
}

export async function unblockUser(admin, id, note) {
  const user = await User.findByIdAndUpdate(id, { $set: { status: 'active' }, $unset: { blockReason: 1, blockedAt: 1, blockedBy: 1 } }, { new: true });
  if (!user) throw new AppError(404, 'User not found', 'NOT_FOUND');
  tell(user, 'Your FoloRide account is active again. You can sign in.');
  return user;
}

export async function setStaffRole(admin, id, staffRole) {
  if (String(admin._id) === id) throw new AppError(400, 'You cannot change your own role', 'INVALID_ACTION');
  const user = await User.findOneAndUpdate({ _id: id, role: 'admin' }, { $set: { staffRole } }, { new: true });
  if (!user) throw new AppError(404, 'Admin not found', 'NOT_FOUND');
  return user;
}

export const logExport = (admin, count, detail) => AdminAccessLog.create({ adminId: admin._id, adminName: admin.name || admin.phone, action: 'export_users', count, detail: String(detail || '').slice(0, 100) });

export async function accessLog(page = 1, limit = 30) {
  const skip = (page - 1) * limit;
  const [items, total] = await Promise.all([
    AdminAccessLog.find().sort('-createdAt').skip(skip).limit(limit).populate('targetUserId', 'name phone').lean(),
    AdminAccessLog.countDocuments(),
  ]);
  return { items, total };
}

// Money back to a rider's wallet for one booking. Only once per booking.
export async function refundBooking(admin, bookingId, reason) {
  const b = await Booking.findById(bookingId);
  if (!b) throw new AppError(404, 'Booking not found', 'NOT_FOUND');
  if (!['completed', 'cancelled', 'no_show', 'expired'].includes(b.status)) throw new AppError(400, 'Only finished bookings can be refunded', 'INVALID_ACTION');
  if (b.paymentMethod === 'cash') throw new AppError(400, 'This booking was paid in cash. There is nothing to refund to the wallet.', 'INVALID_ACTION');
  if (!b.fare) throw new AppError(400, 'This booking had no fare', 'INVALID_ACTION');
  const kobo = toKobo(b.fare);
  try {
    await Refund.create({ bookingId: b._id, userId: b.passengerId, amountKobo: kobo, reason, by: admin._id });
  } catch (e) {
    if (e?.code === 11000) throw new AppError(409, 'This booking was already refunded', 'ALREADY_REFUNDED');
    throw e;
  }
  try {
    await adminAdjust(admin, b.passengerId, kobo, `Refund for booking ${b._id}: ${reason}`);
  } catch (e) {
    await Refund.deleteOne({ bookingId: b._id }); // let the admin try again
    throw e;
  }
  return { refunded: kobo, userId: b.passengerId };
}

// Numbers for deciding where to grow.
export async function insights() {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const tz = 'Africa/Lagos';
  const [signups, byHour, topStops, passengers, bookedRiders, drivers] = await Promise.all([
    User.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: tz } }, role: '$role' }, n: { $sum: 1 } } },
      { $sort: { '_id.d': 1 } },
    ]),
    Booking.aggregate([
      { $match: { requestedAt: { $gte: since } } },
      { $group: { _id: { $hour: { date: '$requestedAt', timezone: tz } }, n: { $sum: 1 } } },
      { $sort: { _id: 1 } },
    ]),
    Booking.aggregate([
      { $match: { requestedAt: { $gte: since } } },
      { $group: { _id: '$fromStopId', n: { $sum: 1 } } },
      { $sort: { n: -1 } },
      { $limit: 8 },
      { $lookup: { from: 'stops', localField: '_id', foreignField: '_id', as: 's' } },
      { $project: { n: 1, name: { $arrayElemAt: ['$s.name', 0] } } },
    ]),
    User.countDocuments({ role: 'passenger', status: { $ne: 'deleted' } }),
    Booking.distinct('passengerId').then((a) => a.length),
    Driver.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]),
  ]);
  const days = {};
  for (const r of signups) { days[r._id.d] ||= { date: r._id.d, riders: 0, drivers: 0 }; days[r._id.d][r._id.role === 'driver' ? 'drivers' : 'riders'] += r.n; }
  return {
    signupsPerDay: Object.values(days),
    bookingsByHour: Array.from({ length: 24 }, (_, h) => ({ hour: h, n: byHour.find((x) => x._id === h)?.n || 0 })),
    topPickupStops: topStops.map((s) => ({ name: s.name || 'Unknown', n: s.n })),
    riders: { total: passengers, neverBooked: Math.max(0, passengers - bookedRiders) },
    driversByStatus: Object.fromEntries(drivers.map((d) => [d._id, d.n])),
  };
}

// Add a new admin by email. They set their own password with the code we email them.
export async function inviteAdmin(admin, { email, name, staffRole }) {
  const exists = await User.findOne({ email });
  if (exists) throw new AppError(409, 'That email is already used by an account', 'EMAIL_TAKEN');
  const user = await User.create({ email, name, role: 'admin', status: 'active', staffRole });
  await forgot(email, { invite: true });
  return user;
}

export async function setLicenceExpiry(driverId, date) {
  const d = await Driver.findByIdAndUpdate(driverId, { $set: { licenceExpiry: date ? new Date(date) : undefined } }, { new: true });
  if (!d) throw new AppError(404, 'Driver not found', 'NOT_FOUND');
  return d;
}
