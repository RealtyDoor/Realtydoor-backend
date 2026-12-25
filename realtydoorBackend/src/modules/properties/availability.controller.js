const { z } = require('zod');
const { success } = require('../../utils/ApiResponse');
const service = require('./availability.service');

const availabilitySchema = z.object({
  availability: z.enum(['AVAILABLE', 'ON_HOLD', 'SOLD', 'RENTED']),
  note: z.string().trim().max(300).optional(),
});

async function set(req, res, next) {
  try {
    const { availability, note } = availabilitySchema.parse(req.body);
    // staffRole and adminPermissions decide whether a staff admin may touch another partner's listing (security audit run-2,
    // 28 Nov 2026, availability.service:partner-route-admin-bypasses-listings-permission).
    const { id, role, staffRole, adminPermissions } = req.user;
    const r = await service.setAvailability(req.params.id, availability, { note, actor: { id, role, staffRole, adminPermissions }, ip: req.ip });
    success(res, r, r.changed ? `Listing marked ${availability.replace('_', ' ').toLowerCase()}` : 'No change');
  } catch (err) { next(err); }
}

module.exports = { set, availabilitySchema };
