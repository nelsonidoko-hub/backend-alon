import mongoose from 'mongoose';

const driverSchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'Vehicle', required: true },
    driverType: { type: String, enum: ['taxi', 'staff'], default: 'taxi' },
    licenceNumber: { type: String, required: true, trim: true },
    licencePhotoUrl: String,
    idPhotoUrl: String,
    vehiclePapersUrl: String,
    profilePhotoUrl: String,
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'suspended'],
      default: 'pending',
      index: true,
    },
    rejectionReason: String,
    ratingAvg: { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    totalTrips: { type: Number, default: 0 },
    approvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    // Entered by staff when they check the licence. Drivers with a licence expiring within 30 days trigger an alert.
    licenceExpiry: Date,
    // Set when a driver cancels too many bookings in a day. They cannot go online until then.
    cancelLockedUntil: Date,
    cancelledTrips: { type: Number, default: 0 },
    // DOC_KEYS: where the uploaded documents are kept (private storage keys)
    profilePhotoKey: String,
    licencePhotoKey: String,
    idPhotoKey: String,
    vehiclePapersKey: String,
  },
  { timestamps: true }
);

export const Driver = mongoose.model('Driver', driverSchema);
