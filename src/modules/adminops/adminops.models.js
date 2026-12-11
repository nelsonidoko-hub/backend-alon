import mongoose from 'mongoose';

const ref = (to) => ({ type: mongoose.Schema.Types.ObjectId, ref: to });

// Who looked at or exported people's personal data. Separate from the change audit, which only records changes.
const accessLogSchema = new mongoose.Schema(
  {
    adminId: { ...ref('User'), required: true, index: true },
    adminName: String,
    action: { type: String, enum: ['view_user', 'search', 'export_users'], required: true },
    targetUserId: ref('User'),
    detail: String,
    count: Number,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
accessLogSchema.index({ createdAt: -1 });
export const AdminAccessLog = mongoose.model('AdminAccessLog', accessLogSchema);

// Settings the team can change without a deploy.
const settingSchema = new mongoose.Schema(
  { key: { type: String, required: true, unique: true }, value: mongoose.Schema.Types.Mixed, updatedBy: ref('User') },
  { timestamps: true }
);
export const AppSetting = mongoose.model('AppSetting', settingSchema);

// One refund per booking, ever.
const refundSchema = new mongoose.Schema(
  {
    bookingId: { ...ref('Booking'), required: true, unique: true },
    userId: { ...ref('User'), required: true },
    amountKobo: { type: Number, required: true },
    reason: { type: String, required: true, maxlength: 300 },
    by: { ...ref('User'), required: true },
  },
  { timestamps: true }
);
export const Refund = mongoose.model('Refund', refundSchema);

// Remembers which overdue items the on-call team was already texted about.
const alertLogSchema = new mongoose.Schema({ key: { type: String, required: true, unique: true }, createdAt: { type: Date, default: Date.now, expires: 60 * 60 * 24 * 30 } });
export const AdminAlertLog = mongoose.model('AdminAlertLog', alertLogSchema);

// A blocked person asking for their account back. They cannot sign in, so this is filed from the sign-in screen.
const appealSchema = new mongoose.Schema(
  {
    userId: { ...ref('User'), required: true, index: true },
    message: { type: String, required: true, maxlength: 1000 },
    status: { type: String, enum: ['open', 'accepted', 'declined'], default: 'open', index: true },
    decisionNote: { type: String, maxlength: 300 },
    decidedBy: ref('User'),
    decidedAt: Date,
  },
  { timestamps: true }
);
export const Appeal = mongoose.model('Appeal', appealSchema);
