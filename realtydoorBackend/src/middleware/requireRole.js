const ApiError = require('../utils/ApiError');
const { ROLES } = require('../utils/validators');

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return next(new ApiError(401, 'Not authenticated'));
    if (!roles.includes(req.user.role)) {
      return next(new ApiError(403, 'Insufficient permissions'));
    }
    next();
  };
}

const requireAdmin = requireRole('ADMIN');
// Partner-portal routes. An admin passes only as the owner (no staff role) or SUPER_ADMIN (role split, 12 Dec 2026): other staff
// (content, accounts, CRM, support, partner managers) work through /admin routes and must not act as a partner.
function requirePartner(req, res, next) {
  if (!req.user) return next(new ApiError(401, 'Not authenticated'));
  if (req.user.role === 'PARTNER') return next();
  if (req.user.role === 'ADMIN' && (req.user.staffRole == null || req.user.staffRole === 'SUPER_ADMIN')) return next();
  return next(new ApiError(403, 'Insufficient permissions'));
}
const requireUser = requireRole(...ROLES); // any authenticated role

module.exports = { requireRole, requireAdmin, requirePartner, requireUser };
