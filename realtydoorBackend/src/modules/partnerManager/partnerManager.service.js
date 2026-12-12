'use strict';
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { createAuditLog } = require('../../lib/auditLog');
const r = require('./partnerManager.rules');

const PARTNER_SELECT = { id: true, name: true, email: true, phone: true, companyName: true, kycStatus: true, partnerManagerId: true, createdAt: true };
const STAFF_SELECT = { id: true, name: true, email: true, role: true, phone: true, callPhone: true, isSuspended: true, deletedAt: true };

/** The partners this manager looks after, with counts. Owners and super admins see every partner that has a manager. */
async function myPartners(user) {
  const full = user.staffRole == null || user.staffRole === 'SUPER_ADMIN';
  const where = { role: 'PARTNER', OR: [{ deletedAt: { isSet: false } }, { deletedAt: null }], ...(full ? { partnerManagerId: { not: null } } : { partnerManagerId: user.id }) };
  const partners = await prisma.user.findMany({ where, select: PARTNER_SELECT, orderBy: { name: 'asc' }, take: 500 });
  const ids = partners.map((p) => p.id);
  const [listings, leads] = ids.length ? await Promise.all([
    prisma.property.groupBy({ by: ['partnerId'], where: { partnerId: { in: ids } }, _count: { _all: true } }),
    prisma.lead.groupBy({ by: ['assignedPartnerId'], where: { assignedPartnerId: { in: ids } }, _count: { _all: true } }),
  ]) : [[], []];
  const l = Object.fromEntries(listings.map((x) => [x.partnerId, x._count._all]));
  const d = Object.fromEntries(leads.map((x) => [x.assignedPartnerId, x._count._all]));
  return { partners: partners.map((p) => ({ ...p, listings: l[p.id] || 0, leads: d[p.id] || 0 })) };
}

/** One partner: KYC, listings, leads (with visits) and deals. Only for their own manager (or the owner). */
async function partnerView(user, partnerId) {
  const partner = await prisma.user.findFirst({ where: { id: partnerId, role: 'PARTNER' }, select: { ...PARTNER_SELECT, kycDocumentUrls: true } });
  if (!partner || !r.mayViewPartner(user, partner)) throw new ApiError(404, 'Partner not found');
  const [listings, leads] = await Promise.all([
    prisma.property.findMany({ where: { partnerId }, select: { id: true, title: true, publishStatus: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 200 }),
    prisma.lead.findMany({
      where: { assignedPartnerId: partnerId },
      select: {
        id: true, refCode: true, buyerName: true, status: true, createdAt: true, siteVisitScheduledAt: true, visitOutcome: true,
        escrowTransactions: { select: { id: true, status: true, amount: true, createdAt: true }, orderBy: { createdAt: 'desc' } },
      },
      orderBy: { createdAt: 'desc' }, take: 300,
    }),
  ]);
  const visits = leads.filter((x) => x.siteVisitScheduledAt).map(({ id, refCode, buyerName, siteVisitScheduledAt, visitOutcome }) => ({ id, refCode, buyerName, siteVisitScheduledAt, visitOutcome }));
  const deals = leads.filter((x) => x.escrowTransactions.length).map(({ id, refCode, buyerName, status, escrowTransactions }) => ({ id, refCode, buyerName, status, escrow: escrowTransactions[0] }));
  return { partner: { ...partner, kycDocumentCount: (partner.kycDocumentUrls || []).length, kycDocumentUrls: undefined }, listings, leads: leads.map(({ escrowTransactions, ...x }) => x), visits, deals };
}

/** Staff with STAFF or USERS set or clear a partner's manager. */
async function setManager(user, partnerId, managerId, ip) {
  const partner = await prisma.user.findFirst({ where: { id: partnerId, role: 'PARTNER' }, select: { id: true, partnerManagerId: true } });
  if (!partner) throw new ApiError(404, 'Partner not found');
  let manager = null;
  if (managerId) {
    manager = await prisma.user.findUnique({ where: { id: managerId }, select: STAFF_SELECT });
    if (!r.canBeManager(manager)) throw new ApiError(400, 'Choose an active staff member as the manager.', { code: 'MANAGER_INVALID' });
  }
  await prisma.user.update({ where: { id: partnerId }, data: { partnerManagerId: managerId || null } });
  await createAuditLog({ adminId: user.id, action: 'PARTNER_MANAGER_SET', targetType: 'User', targetId: partnerId, before: { partnerManagerId: partner.partnerManagerId || null }, after: { partnerManagerId: managerId || null }, ipAddress: ip });
  return { partnerManagerId: managerId || null, manager: manager ? { id: manager.id, name: manager.name || manager.email } : null };
}

/** The partner portal's "your manager" card. Null when none is assigned. */
async function myManager(partnerUser) {
  const me = await prisma.user.findUnique({ where: { id: partnerUser.id }, select: { partnerManagerId: true } });
  if (!me?.partnerManagerId) return { manager: null };
  const staff = await prisma.user.findUnique({ where: { id: me.partnerManagerId }, select: STAFF_SELECT });
  return { manager: r.canBeManager(staff) ? r.managerCard(staff) : null };
}

module.exports = { myPartners, partnerView, setManager, myManager };
