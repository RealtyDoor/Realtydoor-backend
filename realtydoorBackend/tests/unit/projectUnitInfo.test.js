// Unit info sheet (owner, 6 Dec 2026): booking, payment and loan details on a unit, for the builder and admin only.
jest.mock('../../src/lib/prisma', () => ({
  project: { findUnique: jest.fn() },
  projectUnit: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn(() => Promise.resolve()) }));

const fs = require('fs');
const path = require('path');
const prisma = require('../../src/lib/prisma');
const { createAuditLog } = require('../../src/lib/auditLog');
const svc = require('../../src/modules/projects/unitInfo.service');
const { unitInfoSchema } = require('../../src/modules/projects/project.validator');
const { BUYER_UNIT_SELECT } = require('../../src/modules/projects/unitFields');

const unit = { id: 'u1', projectId: 'p1', unitNumber: 'A-101', customerPhone: null, totalPaid: 100000 };
beforeEach(() => {
  jest.clearAllMocks();
  prisma.projectUnit.update.mockImplementation(async ({ data }) => ({ ...unit, ...data }));
});

describe('the sheet', () => {
  test('rules: money is a number from 0, phone and email must be real, no future booking, disbursed within the loan, nothing unknown', () => {
    expect(unitInfoSchema.parse({ customerPhone: '9876543210', customerEmail: ' A@B.COM ', bookingDate: '2026-11-01', agreementAmount: 7000000 }))
      .toMatchObject({ customerPhone: '+919876543210', customerEmail: 'a@b.com', agreementAmount: 7000000 });
    expect(unitInfoSchema.safeParse({ agreementAmount: -1 }).success).toBe(false);
    expect(unitInfoSchema.safeParse({ customerPhone: '12' }).success).toBe(false);
    expect(unitInfoSchema.safeParse({ bookingDate: '2099-01-01' }).success).toBe(false);
    expect(unitInfoSchema.safeParse({ loanAmount: 100, disbursedAmount: 200 }).success).toBe(false);
    expect(unitInfoSchema.safeParse({ loanStatus: 'MAYBE' }).success).toBe(false);
    expect(unitInfoSchema.safeParse({ price: 1 }).success).toBe(false);
    expect(unitInfoSchema.parse({ customerName: '', customerPhone: '', loanStatus: null })).toEqual({ customerName: null, customerPhone: null, loanStatus: null });
  });
  test('totals and balance are worked out, never typed', () => {
    expect(svc.infoTotals({ agreementAmount: 7000000, agreementGst: 350000, otherCharges: 200000, otherChargesGst: 36000, totalPaid: 1500000, dueAsPerWork: 2000000 }))
      .toEqual({ totalWithGst: 7350000, totalOtherCharge: 236000, balance: 6086000, overdue: 500000 });
    expect(svc.infoTotals({})).toEqual({ totalWithGst: null, totalOtherCharge: null, balance: null, overdue: null });
    expect(svc.infoTotals({ dueAsPerWork: 10, totalPaid: 50 }).overdue).toBe(0);
  });
  test('a builder saves only on their own project; the audit says a phone changed, never the number', async () => {
    prisma.project.findUnique.mockResolvedValueOnce({ builderId: 'other' });
    await expect(svc.setByBuilder('p1', 'u1', { id: 'b1' }, { totalPaid: 1 })).rejects.toMatchObject({ statusCode: 403 });
    prisma.project.findUnique.mockResolvedValue({ builderId: 'b1' });
    prisma.projectUnit.findFirst.mockResolvedValue(unit);
    const out = await svc.setByBuilder('p1', 'u1', { id: 'b1', name: 'Prestige' }, { customerPhone: '+919876543210', totalPaid: 200000, agreementAmount: 1000000 }, '1.1.1.1');
    expect(prisma.projectUnit.update.mock.calls[0][0]).toMatchObject({ where: { id: 'u1' }, data: { customerPhone: '+919876543210', totalPaid: 200000, infoUpdatedByName: 'Prestige' } });
    expect(out.totals).toMatchObject({ totalWithGst: 1000000, balance: 800000 });
    const a = createAuditLog.mock.calls[0][0];
    expect(a).toMatchObject({ action: 'PROJECT_UNIT_INFO_UPDATED', actorRole: 'PARTNER', after: { customerPhone: 'changed', totalPaid: 200000 }, before: { totalPaid: 100000 } });
    expect(JSON.stringify(a)).not.toContain('9876543210');
  });
  test('admin can correct any unit; an empty save is refused', async () => {
    prisma.projectUnit.findUnique.mockResolvedValue(unit);
    await svc.setByAdmin('u1', { id: 'a1', name: 'Asha' }, { loanStatus: 'SANCTIONED', loanAmount: 5000000 });
    expect(createAuditLog.mock.calls[0][0]).toMatchObject({ actorRole: 'ADMIN', adminId: 'a1' });
    await expect(svc.setByAdmin('u1', { id: 'a1' }, {})).rejects.toMatchObject({ statusCode: 400 });
  });
  test('routes: builder with KYC on own project, admin with LISTINGS; never in a public read', () => {
    const partner = fs.readFileSync(path.join(__dirname, '../../src/modules/partners/partners.routes.js'), 'utf8');
    expect(partner).toMatch(/router\.patch\('\/projects\/:id\/units\/:unitId\/info',\s+requireKyc, projectCtrl\.setUnitInfo\)/);
    const admin = fs.readFileSync(path.join(__dirname, '../../src/modules/admin/admin.routes.js'), 'utf8');
    expect(admin).toMatch(/router\.patch\('\/inventory\/units\/:unitId\/info', validateObjectId\('unitId'\), requirePermission\('LISTINGS'\), projectCtrl\.inventorySetUnitInfo\)/);
    for (const k of svc.INFO_FIELDS) expect(BUYER_UNIT_SELECT).not.toHaveProperty(k);
  });
});

describe('unit info in the admin Excel export (6 Dec 2026)', () => {
  test('columns at the end, with worked-out totals, loan status in words, rupee and date formats', async () => {
    jest.resetModules();
    jest.doMock('../../src/lib/prisma', () => ({
      projectUnit: { count: jest.fn().mockResolvedValue(1), findMany: jest.fn().mockResolvedValue([{
        id: 'u1', unitNumber: '663', status: 'BOOKED', price: 7000000, updatedAt: new Date('2026-12-01'), project: { title: 'P', builderId: 'b1' },
        customerName: 'Ravi', customerPhone: '+919876543210', bookingDate: new Date('2026-11-01'), agreementAmount: 7000000, agreementGst: 350000,
        totalPaid: 1500000, dueAsPerWork: 2000000, loanStatus: 'PART_DISBURSED', loanAmount: 5000000, disbursedAmount: 1000000,
      }]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      property: { updateMany: jest.fn() },
    }));
    jest.doMock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn(() => Promise.resolve()) }));
    jest.doMock('../../src/lib/cache', () => ({ cacheDel: jest.fn(), withCache: jest.fn(), cacheDelPattern: jest.fn() }));
    const inv = require('../../src/modules/projects/inventory.service');
    const ExcelJS = require('exceljs');
    const { buffer } = await inv.exportUnits({}, 'ad', null);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer);
    const ws = wb.getWorksheet('Inventory');
    const head = ws.getRow(1).values.slice(1);
    const cell = (name) => ws.getRow(2).getCell(head.indexOf(name) + 1);
    expect(head.indexOf('Customer name')).toBeGreaterThan(head.indexOf('Road width (ft)'));
    expect(cell('Customer phone').value).toBe('+919876543210');
    expect(cell('Total with GST').value).toBe(7350000);
    expect(cell('Balance').value).toBe(5850000);
    expect(cell('Overdue now').value).toBe(500000);
    expect(cell('Loan status').value).toBe('Partly disbursed');
    expect(cell('Balance').numFmt).toBe('#,##0');
    expect(cell('Booking date').numFmt).toBe('dd-mmm-yyyy');
    expect(cell('Price (INR)').numFmt).toBe('#,##0');
  });
});
