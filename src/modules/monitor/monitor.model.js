import mongoose from 'mongoose';

// A breadcrumb of where a driver was, so staff can replay a trip. Old points are deleted automatically after 21 days.
const pingSchema = new mongoose.Schema({
  kind: { type: String, enum: ['seat', 'taxi'], required: true }, // seat = shared-seat session, taxi = a Drop
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  refId: { type: mongoose.Schema.Types.ObjectId, required: true }, // the session (seat) or the driver's id (taxi)
  lat: { type: Number, required: true },
  lng: { type: Number, required: true },
  speed: Number,
  at: { type: Date, default: Date.now },
});
pingSchema.index({ userId: 1, at: -1 });
pingSchema.index({ refId: 1, at: 1 });
pingSchema.index({ at: 1 }, { expireAfterSeconds: 21 * 24 * 3600 });

export const LocationPing = mongoose.model('LocationPing', pingSchema);
