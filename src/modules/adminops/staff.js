import { AppError } from '../../utils/AppError.js';

// Admin accounts can have a narrower job. An admin with no staffRole set is a full admin ("super"), as before.
export const STAFF_ROLES = ['super', 'support', 'finance', 'safety'];
export const staffRoleOf = (user) => (user?.role === 'admin' ? user.staffRole || 'super' : null);

// requireStaff('finance') lets finance and super in. super always passes.
export const requireStaff = (...allowed) => (req, _res, next) => {
  const r = staffRoleOf(req.user);
  if (r === 'super' || allowed.includes(r)) return next();
  return next(new AppError(403, 'Your staff role cannot do this', 'FORBIDDEN'));
};
