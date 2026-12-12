'use strict';
// Pure rules for the partner manager (role split, 12 Dec 2026). No database here, so each rule is tested on its own.

const isFull = (u) => !!u && u.role === 'ADMIN' && (u.staffRole == null || u.staffRole === 'SUPER_ADMIN');

/** Who may open one partner's manager view: the owner / super admin, or the partner's own manager. */
function mayViewPartner(user, partner) {
  if (!user || user.role !== 'ADMIN' || !partner) return false;
  if (isFull(user)) return true;
  return (user.adminPermissions || []).includes('PARTNER_MANAGER') && partner.partnerManagerId === user.id;
}

/** Who may be made a partner's manager: an active staff (ADMIN) account. */
function canBeManager(staff) {
  return !!staff && staff.role === 'ADMIN' && !staff.isSuspended && !staff.deletedAt;
}

/** Digits only, with India's 91 in front, for wa.me and tel: links. Null when there is no usable number. */
function waNumber(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) return `91${d}`;
  if (d.length === 12 && d.startsWith('91')) return d;
  return null;
}

/** What a partner sees about their manager: name and number only. */
function managerCard(staff) {
  if (!staff) return null;
  const phone = staff.callPhone || staff.phone || null;
  return { name: staff.name || 'Your Realtydoor manager', phone, whatsapp: waNumber(phone) };
}

module.exports = { mayViewPartner, canBeManager, managerCard, waNumber };
