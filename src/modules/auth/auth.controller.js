import { asyncHandler } from '../../utils/asyncHandler.js';
import * as auth from './auth.service.js';
import { phoneIsNew } from './signup-rules.js';

export const requestOtp = asyncHandler(async (req, res) => {
  const isNew = await phoneIsNew(req.body.phone);
  await auth.requestOtp(req.body.phone);
  res.json({ message: 'Code sent', isNew });
});

export const requestEmailOtp = asyncHandler(async (req, res) => {
  res.json({ message: 'Code sent', ...(await auth.requestEmailOtp(req.body)) });
});

export const verifyEmailOtp = asyncHandler(async (req, res) => {
  res.json(await auth.verifyEmailOtp(req.body));
});

export const verifyOtp = asyncHandler(async (req, res) => {
  res.json(await auth.verifyOtp(req.body));
});

export const refresh = asyncHandler(async (req, res) => {
  res.json(await auth.refresh(req.body.refreshToken));
});

export const logout = asyncHandler(async (req, res) => {
  await auth.logout(req.body.refreshToken);
  res.json({ message: 'Logged out' });
});

export const social = asyncHandler(async (req, res) => {
  res.json(await auth.socialLogin(req.body));
});

export const socialPhone = asyncHandler(async (req, res) => {
  res.json(await auth.socialLinkPhone(req.body));
});

export const socialComplete = asyncHandler(async (req, res) => {
  res.json(await auth.socialComplete(req.body));
});
