import mongoose from 'mongoose';

const point = () => ({
  type: { type: String, enum: ['Point'], default: 'Point' },
  coordinates: { type: [Number], required: true }, // [lng, lat]
});
const place = (withNote) => ({
  name: { type: String, trim: true, maxlength: 160, required: true },
  ...(withNote ? { note: { type: String, trim: true, maxlength: 200 } } : {}), // pickup note only
  location: point(),
});

// One price proposal in the haggling between a rider and a driver. A driver always has at most one live conversation per Drop.
const offerSchema = new mongoose.Schema(
  {
    by: { type: String, enum: ['driver', 'passenger'], required: true },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true },
    driverUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    fare: { type: Number, required: true }, // naira
    status: { type: String, enum: ['pending', 'accepted', 'declined', 'countered', 'replaced'], default: 'pending' },
    at: { type: Date, default: Date.now },
  }
);

// A Drop with a free pickup and destination (no route, no stops). One document is the whole life of the trip.
const taxiTripSchema = new mongoose.Schema(
  {
    passengerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver' },
    driverUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    pickup: place(true),
    dest: place(false),
    // Set when the booker is not the one riding. The trip code is shown to the booker and must be given to the driver.
    rider: { name: { type: String, trim: true, maxlength: 80 }, phone: { type: String, trim: true, maxlength: 20 } },
    distanceM: { type: Number, required: true },
    distanceSource: { type: String, enum: ['road', 'estimate'], default: 'estimate' },
    suggestedFare: { type: Number, required: true }, // naira, from the admin rates
    fare: { type: Number, required: true }, // naira, the price agreed (the rider's offer, inside the band)
    paymentMethod: { type: String, enum: ['cash', 'wallet'], default: 'cash' },
    heldKobo: { type: Number, default: 0 },
    settledAt: Date,
    cancelFeeKobo: { type: Number, default: 0 },
    paymentConfirmed: { type: Boolean, default: false },
    code: { type: String, required: true },
    status: {
      type: String,
      enum: ['scheduled', 'searching', 'accepted', 'arriving', 'picked_up', 'completed', 'cancelled', 'expired'],
      default: 'searching',
    },
    active: { type: Boolean, default: true },
    expiresAt: Date, // while searching: nobody accepted by then
    acceptedAt: Date,
    driverArrivedAt: Date,
    pickedUpAt: Date,
    completedAt: Date,
    cancelledAt: Date,
    cancelledBy: { type: String, enum: ['passenger', 'driver', 'system', 'admin'] },
    cancelReason: String,
    rated: { type: Boolean, default: false }, // the rider has rated the driver
    ratingScore: Number,
    riderRated: { type: Boolean, default: false }, // the driver has rated the rider
    // Booked ahead: waits as 'scheduled' (not active, so it blocks nothing) until shortly before pickup time.
    scheduledFor: Date,
    scheduledReleasedAt: Date,
    // Haggling. When a price other than the rider's first one is agreed, fare is updated and chargeKobo is what is taken from the wallet.
    offers: { type: [offerSchema], default: [] },
    chargeKobo: Number,
  },
  { timestamps: true }
);
taxiTripSchema.index({ 'pickup.location': '2dsphere' });
taxiTripSchema.index({ status: 1, expiresAt: 1 });
taxiTripSchema.index({ status: 1, scheduledFor: 1 });
taxiTripSchema.index({ passengerId: 1, createdAt: -1 });
taxiTripSchema.index({ driverId: 1, completedAt: -1 });
taxiTripSchema.index({ passengerId: 1 }, { unique: true, partialFilterExpression: { active: true }, name: 'one_active_taxi_per_passenger' });
taxiTripSchema.index({ driverId: 1 }, { unique: true, partialFilterExpression: { active: true, driverId: { $exists: true } }, name: 'one_active_taxi_per_driver' });

export const TaxiTrip = mongoose.model('TaxiTrip', taxiTripSchema);

// Where a Drop driver is right now. Drivers who offer free-destination Drops ping this; seat-sharing sessions are separate.
const presenceSchema = new mongoose.Schema(
  {
    driverId: { type: mongoose.Schema.Types.ObjectId, ref: 'Driver', required: true, unique: true },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    online: { type: Boolean, default: true },
    location: point(),
    lastSeen: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
presenceSchema.index({ location: '2dsphere' });

export const TaxiPresence = mongoose.model('TaxiPresence', presenceSchema);
