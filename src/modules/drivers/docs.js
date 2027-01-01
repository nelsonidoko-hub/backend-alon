// Driver documents: optional for a grace period, then required before going online.
import { env } from '../../config/env.js';
import { AppError } from '../../utils/AppError.js';

// Drivers approved before documents could be saved get their grace period counted from this day, not from when they were approved.
const ROLLOUT = new Date('2027-01-01T01:52:23.965Z');

export const REQUIRED_DOCS = [
  ['licencePhotoKey', "Driver's licence"],
  ['idPhotoKey', 'ID card'],
  ['vehiclePapersKey', 'Vehicle papers'],
];

export function docsInfo(driver) {
  const graceDays = env.DRIVER_DOCS_GRACE_DAYS;
  const missing = REQUIRED_DOCS.filter(([k]) => !driver[k]).map(([field, label]) => ({ field, label }));
  const base = new Date(driver.approvedAt || driver.createdAt || Date.now());
  const start = base > ROLLOUT ? base : ROLLOUT;
  const deadline = new Date(start.getTime() + graceDays * 24 * 60 * 60 * 1000);
  const overdue = missing.length > 0 && Date.now() > deadline.getTime();
  const daysLeft = Math.max(0, Math.ceil((deadline.getTime() - Date.now()) / (24 * 60 * 60 * 1000)));
  return {
    graceDays,
    deadline,
    daysLeft,
    overdue,
    missing,
    have: {
      profilePhotoKey: Boolean(driver.profilePhotoKey),
      licencePhotoKey: Boolean(driver.licencePhotoKey),
      idPhotoKey: Boolean(driver.idPhotoKey),
      vehiclePapersKey: Boolean(driver.vehiclePapersKey),
    },
  };
}

export function assertDocsCurrent(driver) {
  if (docsInfo(driver).overdue) {
    throw new AppError(403, 'Please upload your documents to keep driving. Open Me, then Documents.', 'DOCS_REQUIRED');
  }
}
