import crypto from 'node:crypto';
import { promisify } from 'node:util';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';
import { User } from '../users/user.model.js';
import { RefreshToken } from '../auth/refreshToken.model.js';
import { sendEmail } from '../notifications/email.service.js';
import { AdminReset } from './adminauth.model.js';

const scrypt = promisify(crypto.scrypt);
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const RESET_MS = 15 * 60 * 1000;
const RESET_RESEND_MS = 60 * 1000;
const MAX_CODE_TRIES = 5;

// Passwords are stored as "salt:hash" using scrypt (built into Node, no extra package).
export async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}
async function checkPassword(pw, stored) {
  const [saltHex, keyHex] = String(stored || '').split(':');
  if (!saltHex || !keyHex) return false;
  const key = await scrypt(pw, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(keyHex, 'hex');
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

const hashToken = (t) => crypto.createHash('sha256').update(t).digest('hex');
const hashCode = (id, code) => crypto.createHmac('sha256', env.OTP_SECRET).update(`admin-reset:${id}:${code}`).digest('hex');
const publicUser = (u) => { const o = u.toObject ? u.toObject() : { ...u }; delete o.passwordHash; return o; };

async function issueTokens(user) {
  const accessToken = jwt.sign({ role: user.role }, env.JWT_SECRET, { subject: String(user._id), expiresIn: env.ACCESS_TOKEN_TTL });
  const refreshToken = crypto.randomBytes(48).toString('hex');
  await RefreshToken.create({ userId: user._id, tokenHash: hashToken(refreshToken), expiresAt: new Date(Date.now() + env.REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000) });
  return { accessToken, refreshToken };
}

const BAD = () => new AppError(401, 'Wrong email or password', 'BAD_CREDENTIALS');

export async function login(email, password) {
  const user = await User.findOne({ email, role: 'admin' }).select('+passwordHash');
  if (!user || !user.passwordHash) {
    await scrypt(password, 'x'.repeat(16), 64); // same work either way, so timing does not reveal which emails exist
    throw BAD();
  }
  if (user.lockedUntil && user.lockedUntil > new Date()) throw new AppError(429, 'Too many wrong attempts. Try again in 15 minutes, or reset your password.', 'LOCKED');
  if (!(await checkPassword(password, user.passwordHash))) {
    const fails = (user.failedLogins || 0) + 1;
    await User.updateOne({ _id: user._id }, fails >= MAX_FAILS ? { $set: { failedLogins: 0, lockedUntil: new Date(Date.now() + LOCK_MS) } } : { $set: { failedLogins: fails } });
    throw BAD();
  }
  if (user.status !== 'active') throw new AppError(403, 'Account blocked', 'BLOCKED');
  await User.updateOne({ _id: user._id }, { $set: { failedLogins: 0 }, $unset: { lockedUntil: 1 } });
  return { user: publicUser(user), ...(await issueTokens(user)) };
}

// Sends a reset code when the email belongs to an active admin. Always answers the same, so nobody can test which emails exist.
export async function forgot(email, { invite = false } = {}) {
  const user = await User.findOne({ email, role: 'admin', status: 'active' });
  if (!user) return;
  const existing = await AdminReset.findOne({ userId: user._id });
  if (existing && Date.now() - existing.createdAt.getTime() < RESET_RESEND_MS) return;
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  await AdminReset.findOneAndUpdate(
    { userId: user._id },
    { codeHash: hashCode(user._id, code), attempts: 0, createdAt: new Date(), expiresAt: new Date(Date.now() + RESET_MS) },
    { upsert: true }
  );
  const text = invite
    ? `You have been added as a FoloRide admin. To set your password, open the admin sign-in page, choose "Forgot password", enter this email and this code: ${code}. It expires in 15 minutes.`
    : `Your FoloRide admin password reset code is ${code}. It expires in 15 minutes. If you did not ask for this, ignore this email and your password stays the same.`;
  const sent = await sendEmail(email, invite ? 'Welcome to FoloRide admin' : 'FoloRide admin password reset', text);
  if (!sent) await AdminReset.deleteOne({ userId: user._id });
}

export function checkNewPassword(pw) {
  if (pw.length < 10) throw new AppError(400, 'Use at least 10 characters', 'WEAK_PASSWORD');
  if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) throw new AppError(400, 'Use letters and at least one number', 'WEAK_PASSWORD');
}

export async function reset(email, code, newPassword) {
  checkNewPassword(newPassword);
  const user = await User.findOne({ email, role: 'admin', status: 'active' });
  const bad = () => new AppError(400, 'That code is wrong or has expired', 'RESET_INVALID');
  if (!user) throw bad();
  const rec = await AdminReset.findOne({ userId: user._id });
  if (!rec || rec.expiresAt < new Date()) throw bad();
  if (rec.attempts >= MAX_CODE_TRIES) { await rec.deleteOne(); throw bad(); }
  const a = Buffer.from(rec.codeHash);
  const b = Buffer.from(hashCode(user._id, code));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) { rec.attempts += 1; await rec.save(); throw bad(); }
  await rec.deleteOne();
  await User.updateOne({ _id: user._id }, { $set: { passwordHash: await hashPassword(newPassword), passwordChangedAt: new Date(), failedLogins: 0 }, $unset: { lockedUntil: 1 } });
  await RefreshToken.deleteMany({ userId: user._id }); // signs the account out everywhere
  const fresh = await User.findById(user._id);
  return { user: publicUser(fresh), ...(await issueTokens(fresh)) };
}

export async function changePassword(userId, current, next) {
  checkNewPassword(next);
  const user = await User.findById(userId).select('+passwordHash');
  if (!user || !user.passwordHash || !(await checkPassword(current, user.passwordHash))) throw new AppError(400, 'Your current password is wrong', 'BAD_CREDENTIALS');
  await User.updateOne({ _id: userId }, { $set: { passwordHash: await hashPassword(next), passwordChangedAt: new Date() } });
  await RefreshToken.deleteMany({ userId });
  return issueTokens(user);
}
