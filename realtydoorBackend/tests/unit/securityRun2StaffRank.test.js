// Security audit run-2 (28 Nov 2026): staff rank checks on two writes reachable without the matching gate.
//   availability.service:partner-route-admin-bypasses-listings-permission
//   telephony-setcallphone-missing-admin-rank-check
jest.mock('../../src/lib/prisma', () => ({
  property: { findUnique: jest.fn(), updateMany: jest.fn() },
  lead: { count: jest.fn().mockResolvedValue(0) },
  user: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn().mockResolvedValue({}) },
}));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/cache', () => ({ cacheDel: jest.fn(), withCache: jest.fn((k, t, fn) => fn()), cacheDelPattern: jest.fn() }));
jest.mock('../../src/modules/microsites/microsite.service', () => ({ invalidateCacheForPropertyStatusChange: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const controller = require('../../src/modules/properties/availability.controller');
const telephony = require('../../src/modules/telephony/telephony.service');

const OID = (n) => String(n).padStart(24, '0');
const LIVE = { id: OID(1), title: 'T', slug: 't', partnerId: OID(2), publishStatus: 'APPROVED', listingType: 'SALE', availability: null };

// Runs the real controller (as the partner route does) and returns the error passed to next, or the response.
async function patchAvailability(user, body = { availability: 'SOLD' }) {
  const req = { params: { id: LIVE.id }, body, user, ip: '1.1.1.1' };
  const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
  let error = null;
  await controller.set(req, res, (err) => { error = err; });
  return { error, res };
}

beforeEach(() => {
  jest.clearAllMocks();
  prisma.property.findUnique.mockResolvedValue(LIVE);
  prisma.property.updateMany.mockResolvedValue({ count: 1 });
  prisma.user.findFirst.mockResolvedValue(null);
});

describe('listing availability: a staff admin needs LISTINGS to touch another partner\'s listing', () => {
  test.each([
    ['FINANCE_STAFF', ['FINANCE']],
    ['CONTENT_MANAGER', ['CONTENT']],
    ['SUPPORT', ['TICKETS', 'USERS']],
  ])('%s without LISTINGS gets 404 and nothing is written', async (staffRole, adminPermissions) => {
    const { error } = await patchAvailability({ id: OID(9), role: 'ADMIN', staffRole, adminPermissions });
    expect(error).toMatchObject({ statusCode: 404 });
    expect(prisma.property.updateMany).not.toHaveBeenCalled();
  });

  test.each([
    ['an unscoped admin', { staffRole: null }],
    ['a SUPER_ADMIN', { staffRole: 'SUPER_ADMIN', adminPermissions: [] }],
    ['a staff admin holding LISTINGS', { staffRole: 'LISTINGS_MANAGER', adminPermissions: ['LISTINGS'] }],
  ])('%s may change it', async (_label, extra) => {
    const { error } = await patchAvailability({ id: OID(9), role: 'ADMIN', ...extra });
    expect(error).toBeNull();
    expect(prisma.property.updateMany.mock.calls[0][0].data.availability).toBe('SOLD');
  });

  test('control: the owning partner may change their own listing; another partner may not', async () => {
    expect((await patchAvailability({ id: OID(2), role: 'PARTNER' })).error).toBeNull();
    expect(prisma.property.updateMany).toHaveBeenCalledTimes(1);
    expect((await patchAvailability({ id: OID(3), role: 'PARTNER' })).error).toMatchObject({ statusCode: 404 });
    expect(prisma.property.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe('staff call phone: a limited staff admin cannot change an unrestricted admin\'s number', () => {
  const LIMITED = { id: OID(9), role: 'ADMIN', staffRole: 'SUPPORT', adminPermissions: ['STAFF'] };
  const UNRESTRICTED = { id: OID(8), role: 'ADMIN', staffRole: null };

  test.each([
    ['a SUPER_ADMIN', 'SUPER_ADMIN'],
    ['an unscoped admin', null],
  ])('limited actor on %s gets 403 ADMIN_OUTRANKS_YOU and nothing is written', async (_label, staffRole) => {
    prisma.user.findUnique.mockResolvedValue({ id: OID(5), role: 'ADMIN', staffRole, callPhone: '9663517799' });
    await expect(telephony.setCallPhone(OID(5), '9822222222', LIMITED, 'ip')).rejects.toMatchObject({ statusCode: 403, data: { code: 'ADMIN_OUTRANKS_YOU' } });
    await expect(telephony.setCallPhone(OID(5), '', LIMITED, 'ip')).rejects.toMatchObject({ statusCode: 403 });
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  test('control: a limited actor may set a limited staff member\'s number, and an unrestricted admin may set anyone\'s', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: OID(6), role: 'ADMIN', staffRole: 'BDE', callPhone: null });
    await expect(telephony.setCallPhone(OID(6), '9822222222', LIMITED, 'ip')).resolves.toEqual({ callPhone: '9822222222' });
    prisma.user.findUnique.mockResolvedValue({ id: OID(5), role: 'ADMIN', staffRole: 'SUPER_ADMIN', callPhone: null });
    await expect(telephony.setCallPhone(OID(5), '9833333333', UNRESTRICTED, 'ip')).resolves.toEqual({ callPhone: '9833333333' });
    expect(prisma.user.update).toHaveBeenCalledTimes(2);
  });
});
