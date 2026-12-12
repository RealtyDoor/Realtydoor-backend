// Role split (12 Dec 2026): partner portal closed to scoped staff, partner manager, sales manager, BDE lead entry and visit booking.
const { requirePartner } = require('../../src/middleware/requireRole');
const { restrictSalesOnly } = require('../../src/middleware/salesOnly');
const { isLimitedStaff, limitedStaffMayReach } = require('../../src/lib/staffLockdown');
const { DEFAULT_PERMISSIONS_BY_STAFF_ROLE, ADMIN_STAFF_ROLES, ADMIN_PERMISSION_SCOPES } = require('../../src/utils/adminPermissions');
const f = require('../../src/lib/leadSales');
const r = require('../../src/modules/partnerManager/partnerManager.rules');
const { buildTeam, istDay } = require('../../src/modules/leadSales/salesTeam');

const OID = 'a'.repeat(24);
const staff = (staffRole, perms) => ({ id: 's1', role: 'ADMIN', staffRole, adminPermissions: perms ?? DEFAULT_PERMISSIONS_BY_STAFF_ROLE[staffRole] });
const pass = (mw, req) => { let out = 'next'; mw(req, {}, (e) => { out = e ? e.statusCode : 'next'; }); return out; };

describe('partner-portal routes admit only partners, owners and super admins', () => {
  test.each([
    [{ role: 'PARTNER' }, 'next'], [{ role: 'ADMIN', staffRole: null }, 'next'], [{ role: 'ADMIN', staffRole: 'SUPER_ADMIN' }, 'next'],
    [staff('CONTENT_MANAGER'), 403], [staff('FINANCE_STAFF'), 403], [staff('CRM_MANAGER'), 403], [staff('SUPPORT'), 403],
    [staff('PARTNER_MANAGER'), 403], [staff('SALES_MANAGER'), 403], [{ role: 'USER' }, 403],
  ])('%j -> %s', (user, want) => expect(pass(requirePartner, { user })).toBe(want));
  test('no user -> 401', () => expect(pass(requirePartner, {})).toBe(401));
});

describe('new roles and scopes exist', () => {
  test('presets', () => {
    expect(ADMIN_STAFF_ROLES).toEqual(expect.arrayContaining(['PARTNER_MANAGER', 'SALES_MANAGER']));
    expect(ADMIN_PERMISSION_SCOPES).toEqual(expect.arrayContaining(['PARTNER_MANAGER', 'SALES_TEAM']));
    expect(DEFAULT_PERMISSIONS_BY_STAFF_ROLE.SALES_MANAGER).toEqual(['SALES', 'SALES_TEAM']);
    expect(DEFAULT_PERMISSIONS_BY_STAFF_ROLE.PARTNER_MANAGER).toEqual(['PARTNER_MANAGER']);
  });
});

describe('partner manager lock', () => {
  const pm = staff('PARTNER_MANAGER');
  test('is limited staff, reaches /api/admin and auth only', () => {
    expect(isLimitedStaff(pm)).toBe(true);
    expect(limitedStaffMayReach(pm, '/api/admin/my-partners')).toBe(true);
    expect(limitedStaffMayReach(pm, '/api/partners/my-manager')).toBe(false);
    expect(limitedStaffMayReach(pm, '/api/leads/partner/x')).toBe(false);
  });
  test.each([['GET', '/my-partners', 'next'], ['GET', `/my-partners/${OID}`, 'next'], ['GET', '/leads', 403], ['GET', '/users', 403], ['GET', '/kyc', 403], ['PATCH', `/partners/${OID}/manager`, 403]])(
    '%s %s -> %s', (method, path, want) => expect(pass(restrictSalesOnly, { user: pm, method, path })).toBe(want));
  test('sees only own partners', () => {
    expect(r.mayViewPartner({ ...pm, id: 'm1' }, { partnerManagerId: 'm1' })).toBe(true);
    expect(r.mayViewPartner({ ...pm, id: 'm1' }, { partnerManagerId: 'm2' })).toBe(false);
    expect(r.mayViewPartner({ ...pm, id: 'm1' }, { partnerManagerId: null })).toBe(false);
    expect(r.mayViewPartner(staff('CONTENT_MANAGER'), { partnerManagerId: 's1' })).toBe(false);
    expect(r.mayViewPartner({ role: 'ADMIN', staffRole: null }, { partnerManagerId: 'x' })).toBe(true);
  });
  test('manager card: name, number, WhatsApp link number', () => {
    expect(r.managerCard({ name: 'Asha', callPhone: '98444 12345' })).toEqual({ name: 'Asha', phone: '98444 12345', whatsapp: '919844412345' });
    expect(r.managerCard({ name: 'Asha', phone: '+91 98444 12345' }).whatsapp).toBe('919844412345');
    expect(r.managerCard({ name: 'Asha' }).whatsapp).toBeNull();
    expect(r.managerCard(null)).toBeNull();
    expect(r.canBeManager({ role: 'ADMIN' })).toBe(true);
    expect(r.canBeManager({ role: 'PARTNER' })).toBe(false);
    expect(r.canBeManager({ role: 'ADMIN', isSuspended: true })).toBe(false);
  });
});

describe('sales manager', () => {
  const sm = staff('SALES_MANAGER');
  test('manages the sales layer but is a team lead, not a LEADS manager', () => {
    expect(f.salesAccess(sm)).toMatchObject({ manager: true, teamLead: true, bde: false, canWork: true });
    expect(f.leadScope(sm)).toEqual({});
    expect(f.salesAccess(staff('BDE'))).toMatchObject({ manager: false, bde: true, teamLead: false });
    expect(f.salesAccess(staff('CRM_MANAGER', ['LEADS', 'SALES_TEAM']))).toMatchObject({ manager: true, teamLead: false });
  });
  test('may move a lead between owners (planSalesChange)', () => {
    const { data } = f.planSalesChange({ ownerStaffId: 'b1' }, { ownerStaffId: 'b2' }, f.salesAccess(sm));
    expect(data.ownerStaffId).toBe('b2');
  });
  test.each([['GET', '/calls/summary', 'next'], ['GET', '/sales/team', 'next'], ['GET', '/leads', 'next'], ['PATCH', `/leads/${OID}/sales`, 'next'],
    ['GET', '/leads/export', 403], ['PATCH', `/leads/${OID}/assign`, 403], ['GET', '/my-partners', 403], ['GET', '/users', 403]])(
    '%s %s -> %s', (method, path, want) => expect(pass(restrictSalesOnly, { user: sm, method, path })).toBe(want));
  test('a plain BDE does not get the team view', () => {
    expect(pass(restrictSalesOnly, { user: staff('BDE'), method: 'GET', path: '/sales/team' })).toBe(403);
    expect(pass(restrictSalesOnly, { user: staff('BDE'), method: 'POST', path: '/leads' })).toBe('next');
  });
  test('team view: calls, connects, visits per BDE per IST day', () => {
    const bdes = [{ id: 'b1', name: 'Ravi' }, { id: 'b2', name: 'Anu' }];
    const day = '2026-12-12T06:00:00Z';
    const calls = [
      { agentUserId: 'b1', direction: 'outbound', dialStatus: 'ANSWER', startedAt: day },
      { agentUserId: 'b1', direction: 'outbound', dialStatus: 'NoAnswer', startedAt: day },
      { agentUserId: 'b1', direction: 'inbound', dialStatus: 'ANSWER', startedAt: day },
      { agentUserId: 'x', direction: 'outbound', dialStatus: 'ANSWER', startedAt: day },
    ];
    const visits = [{ ownerStaffId: 'b2', salesVisitBookedAt: day }];
    const out = buildTeam(bdes, calls, visits, 7);
    expect(out.rows).toEqual(expect.arrayContaining([
      { staffId: 'b1', day: '2026-12-12', calls: 2, connects: 1, visitsBooked: 0, name: 'Ravi' },
      { staffId: 'b2', day: '2026-12-12', calls: 0, connects: 0, visitsBooked: 1, name: 'Anu' },
    ]));
    expect(out.totals.find((t) => t.staffId === 'b1')).toMatchObject({ calls: 2, connects: 1 });
    expect(istDay('2026-12-11T19:00:00Z')).toBe('2026-12-12'); // 00:30 IST
  });
});

describe('BDE visit booking', () => {
  const bde = f.salesAccess(staff('BDE'));
  const now = new Date('2026-12-12T05:00:00Z');
  test('books a visit and keeps the first booking time', () => {
    const { data, said } = f.planSalesChange({}, { salesVisitAt: '2026-12-14T05:30:00Z' }, bde, now);
    expect(data.salesVisitAt).toEqual(new Date('2026-12-14T05:30:00Z'));
    expect(data.salesVisitBookedAt).toEqual(now);
    expect(said.join(' ')).toMatch(/Visit booked/);
    const again = f.planSalesChange({ salesVisitBookedAt: now }, { salesVisitAt: '2026-12-15T05:30:00Z' }, bde, now);
    expect(again.data.salesVisitBookedAt).toBeUndefined();
  });
  test('removing and bad dates', () => {
    expect(f.planSalesChange({ salesVisitAt: now }, { salesVisitAt: null }, bde).data).toEqual({ salesVisitAt: null });
    expect(() => f.planSalesChange({}, { salesVisitAt: 'nope' }, bde)).toThrow(/visit date/);
  });
});
