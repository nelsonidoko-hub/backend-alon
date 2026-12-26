import { AppError } from '../../utils/AppError.js';
import { User } from '../users/user.model.js';

// Bump this when the Terms or Privacy Policy change in a way people must accept again.
export const TERMS_VERSION = '2026-12';

/**
 * Rules for a NEW account only. People who already have an account are never asked again.
 *  - a name (2+ characters)
 *  - confirmation that they are 18 or older and accept the Terms and Privacy Policy
 */
export function assertNewAccountDetails({ name, acceptTerms }) {
  if (!name || String(name).trim().length < 2) {
    throw new AppError(400, 'Please enter your name', 'NAME_REQUIRED');
  }
  if (acceptTerms !== true) {
    throw new AppError(400, 'Please confirm you are 18 or older and accept the Terms to create an account', 'CONSENT_REQUIRED');
  }
}

/** Fields stored on the new user as proof of what they agreed to and when. */
export function consentFields() {
  const now = new Date();
  return { ageConfirmedAt: now, termsAcceptedAt: now, termsVersion: TERMS_VERSION };
}

/** Lets the sign-in screen know whether to show the name and age boxes (new) or skip them (returning). */
export const phoneIsNew = async (phone) => !(await User.exists({ phone }));
export const emailIsNew = async (email) => !(await User.exists({ email }));
