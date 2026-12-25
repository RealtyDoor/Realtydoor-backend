// Unit inventory, phase 1 (owner, 6 Dec 2026): every property type on a unit, a tower / block, and facing.
jest.mock('../../src/lib/prisma', () => ({
  project: { findUnique: jest.fn() },
  projectUnit: { create: jest.fn(), findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  property: { updateMany: jest.fn(), findMany: jest.fn() },
  user: { findMany: jest.fn() },
}));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn(), createNotification: jest.fn() }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/cache', () => ({ withCache: jest.fn((k, t, fn) => fn()), cacheDel: jest.fn(), cacheDelPattern: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const { unitSchema, UNIT_TYPES, FACINGS } = require('../../src/modules/projects/project.validator');
const units = require('../../src/modules/projects/projectUnit.service');
const inv = require('../../src/modules/projects/inventory.service');

describe('unit fields', () => {
  test('every property type except a whole project is allowed', () => {
    for (const t of ['INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL', 'FLAT', 'PLOT']) expect(unitSchema.safeParse({ unitNumber: 'U1', unitType: t }).success).toBe(true);
    expect(unitSchema.safeParse({ unitNumber: 'U1', unitType: 'NEW_PROJECT' }).success).toBe(false);
    expect(UNIT_TYPES).toHaveLength(9);
  });
  test('tower is trimmed and limited; facing must be one of the eight directions; both can be cleared with null', () => {
    expect(unitSchema.parse({ unitNumber: 'U1', tower: '  Tower A ' }).tower).toBe('Tower A');
    expect(unitSchema.safeParse({ unitNumber: 'U1', tower: '   ' }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'U1', tower: 'x'.repeat(41) }).success).toBe(false);
    expect(FACINGS).toHaveLength(8);
    expect(unitSchema.safeParse({ unitNumber: 'U1', facing: 'North-East' }).success).toBe(true);
    expect(unitSchema.safeParse({ unitNumber: 'U1', facing: 'Up' }).success).toBe(false);
    expect(unitSchema.partial().parse({ tower: null, facing: null })).toEqual({ tower: null, facing: null });
  });
  test('adding and editing a unit saves tower and facing', async () => {
    prisma.project.findUnique.mockResolvedValue({ builderId: 'b1' });
    prisma.projectUnit.create.mockImplementation(async ({ data }) => data);
    prisma.projectUnit.findMany.mockResolvedValue([]);
    prisma.property.updateMany.mockResolvedValue({});
    await units.addUnit('p1', 'b1', { unitNumber: 'A-101', tower: 'A', facing: 'East', junk: 1 });
    expect(prisma.projectUnit.create.mock.calls[0][0].data).toEqual({ unitNumber: 'A-101', tower: 'A', facing: 'East', projectId: 'p1' });
    prisma.projectUnit.findFirst.mockResolvedValue({ id: 'u1', status: 'AVAILABLE', price: 1 });
    prisma.projectUnit.update.mockResolvedValue({});
    await units.updateUnit('p1', 'u1', 'b1', { tower: null });
    expect(prisma.projectUnit.update.mock.calls[0][0].data).toEqual({ tower: null });
  });
  test('the import keeps tower and facing', async () => {
    prisma.projectUnit.findMany.mockResolvedValue([]);
    const r = await inv.importUnits('p1', [{ unitNumber: 'B-1', tower: 'B', facing: 'West', unitType: 'WAREHOUSE' }], { dryRun: true });
    expect(r).toMatchObject({ validCount: 1, errorCount: 0 });
  });
  test('the Excel export has Tower / block and Facing columns', () => {
    const heads = inv.COLUMNS.map(([h]) => h);
    expect(heads.indexOf('Tower / block')).toBe(heads.indexOf('Unit') - 1);
    expect(heads).toContain('Facing');
    expect(heads.indexOf('Price (INR)')).toBe(12);
    expect(heads.indexOf('Last changed')).toBe(14);
  });
  test('plotted / phased projects: phase, landowner or developer share, corner site, plot size, area and road width (6 Dec 2026)', async () => {
    const ok = unitSchema.parse({ unitNumber: 'P-12', unitType: 'PLOT', phase: ' Phase 2 ', share: 'LANDOWNER', cornerSite: true, plotDimensions: '30x40', plotArea: 1200, roadWidth: 30 });
    expect(ok).toMatchObject({ phase: 'Phase 2', share: 'LANDOWNER', cornerSite: true, plotDimensions: '30x40', plotArea: 1200, roadWidth: 30 });
    expect(unitSchema.safeParse({ unitNumber: 'P', share: 'BUILDER' }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'P', roadWidth: 0 }).success).toBe(false);
    expect(unitSchema.partial().parse({ phase: null, share: null, cornerSite: null })).toEqual({ phase: null, share: null, cornerSite: null });
    prisma.project.findUnique.mockResolvedValue({ builderId: 'b1' });
    prisma.projectUnit.create.mockImplementation(async ({ data }) => data);
    prisma.projectUnit.findMany.mockResolvedValue([]);
    await units.addUnit('p1', 'b1', ok);
    expect(prisma.projectUnit.create.mock.calls.at(-1)[0].data).toMatchObject({ phase: 'Phase 2', share: 'LANDOWNER', cornerSite: true, roadWidth: 30 });
  });
  test('Rented is a status builders and admins can set', () => {
    const { setUnitStatusSchema, adminStatusSchema } = require('../../src/modules/projects/project.validator');
    expect(setUnitStatusSchema.parse({ status: 'RENTED' }).status).toBe('RENTED');
    expect(adminStatusSchema.parse({ status: 'RENTED', reason: 'Let out for 11 months' }).status).toBe('RENTED');
    expect(inv.STATUSES).toContain('RENTED');
  });
  test('the public project page gets buyer fields only, never the share', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/modules/projects/project.service.js'), 'utf8');
    expect(src).toMatch(/units: \{ where: \{ status: 'AVAILABLE' \}, orderBy: \{ unitNumber: 'asc' \}, select: \{ \.\.\.BUYER_UNIT_SELECT, status: true \} \}/);
    const { BUYER_UNIT_SELECT } = require('../../src/modules/projects/unitFields');
    expect(BUYER_UNIT_SELECT).not.toHaveProperty('share');
  });
});
