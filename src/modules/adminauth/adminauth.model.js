import mongoose from 'mongoose';

// A one-time code for setting or resetting an admin password. Deleted automatically after it expires.
const schema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
  codeHash: { type: String, required: true },
  attempts: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
});
export const AdminReset = mongoose.model('AdminReset', schema);
