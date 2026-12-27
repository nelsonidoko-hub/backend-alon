import { SosAlert } from './sos.model.js';
import { Booking } from '../bookings/booking.model.js';
import { CommuteBooking } from '../commute/commute.models.js';
import { TaxiTrip } from '../taxi/taxi.model.js';
import { Driver } from '../drivers/driver.model.js';
import { ensureShareToken } from '../bookings/bookings.service.js';
import { sendSms } from '../notifications/sms.service.js';
import { emitToAdmin } from '../../realtime/io.js';
import { env, riderUrl } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';

export async function createSos(user, { bookingId, commuteBookingId, taxiTripId, lat, lng, note }) {
  let booking = null;
  if (bookingId) {
    booking = await Booking.findOne({
      _id: bookingId,
      $or: [{ passengerId: user._id }, { driverUserId: user._id }],
    });
  }
  let commuteBooking = null;
  if (commuteBookingId) {
    commuteBooking = await CommuteBooking.findOne({
      _id: commuteBookingId,
      $or: [{ passengerId: user._id }, { driverUserId: user._id }],
    });
  }
  let taxiTrip = null;
  if (taxiTripId) {
    taxiTrip = await TaxiTrip.findOne({ _id: taxiTripId, $or: [{ passengerId: user._id }, { driverUserId: user._id }] });
  }
  const hasLocation = lat !== undefined && lng !== undefined;
  const alert = await SosAlert.create({
    userId: user._id,
    bookingId: booking?._id,
    commuteBookingId: commuteBooking?._id,
    taxiTripId: taxiTrip?._id,
    location: hasLocation ? { lat, lng } : undefined,
    note,
  });

  let tripLink = '';
  if (booking?.active && String(booking.passengerId) === String(user._id)) {
    tripLink = ` Trip: ${riderUrl}/share/${await ensureShareToken(booking)}`;
  }

  // A Drop has no share page, so the text says where it is going and which car.
  if (taxiTrip) {
    let car = '';
    if (taxiTrip.driverId) {
      const d = await Driver.findById(taxiTrip.driverId).populate('vehicleId', 'plate colour make model').lean();
      if (d?.vehicleId) car = ` Car: ${[d.vehicleId.colour, d.vehicleId.make, d.vehicleId.model].filter(Boolean).join(' ')} ${d.vehicleId.plate}.`;
    }
    tripLink = ` Drop from ${taxiTrip.pickup.name} to ${taxiTrip.dest.name}.${car}`;
  }

  let contactNotified = false;
  const contact = user.emergencyContact;
  if (contact?.phone) {
    const where = hasLocation ? ` Location: https://maps.google.com/?q=${lat},${lng}.` : '';
    await sendSms(contact.phone, `SOS from ${user.name || user.phone} on FoloRide.${where}${tripLink}`);
    contactNotified = true;
  }

  emitToAdmin('sos:triggered', {
    alertId: String(alert._id),
    userId: String(user._id),
    name: user.name,
    phone: user.phone,
    bookingId: booking ? String(booking._id) : null,
    commuteBookingId: commuteBooking ? String(commuteBooking._id) : null,
    taxiTripId: taxiTrip ? String(taxiTrip._id) : null,
    location: hasLocation ? { lat, lng } : null,
    note,
    at: alert.createdAt,
  });
  return { alert, contactNotified };
}

export const listAlerts = (status) =>
  SosAlert.find(status ? { status } : {}).sort('-createdAt').limit(200).populate('userId', 'name phone role');

export async function handleAlert(id, admin) {
  const alert = await SosAlert.findByIdAndUpdate(
    id,
    { $set: { status: 'handled', handledBy: admin._id, handledAt: new Date() } },
    { new: true }
  );
  if (!alert) throw new AppError(404, 'Alert not found', 'NOT_FOUND');
  return alert;
}
