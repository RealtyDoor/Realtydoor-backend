// Project units for channel partners, read only (owner, 8 Dec 2026).
jest.mock('../../src/lib/prisma', () => ({
  project: { findMany: jest.fn(), findFirst: jest.fn() },
  projectUnit: { findMany: jest.fn(), groupBy: jest.fn() },
}));
const fs = require('fs');
const path = require('path');
const prisma = require('../../src/lib/prisma');
const inv = require('../../src/modules/projects/brokerInventory');
const unitInfo = require('../../src/modules/projects/unitInfo.service');

beforeEach(() => jest.clearAllMocks());

describe('what a partner may see of a unit', () => {
  test('exactly these fields, and nothing from the builder side', () => {
    expect(Object.keys(inv.BROKER_UNIT_SELECT).sort()).toEqual([
      'bhk', 'builtUpArea', 'carpetArea', 'cornerSite', 'facing', 'floorNumber', 'id', 'phase', 'plotArea', 'plotDimensions', 'price',
      'roadWidth', 'status', 'tower', 'unitNumber', 'unitType',
    ].sort());
    expect(inv.BROKER_UNIT_SELECT).not.toHaveProperty('share');
    for (const k of unitInfo.INFO_FIELDS) expect(inv.BROKER_UNIT_SELECT).not.toHaveProperty(k);
  });
  test('only approved projects; a draft is a 404, so its existence is not given away', async () => {
    prisma.project.findFirst.mockResolvedValue(null);
    await expect(inv.getProject('p1')).rejects.toMatchObject({ statusCode: 404 });
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({ id: 'p1', publishStatus: 'APPROVED' });
    expect(prisma.projectUnit.findMany).not.toHaveBeenCalled();
  });
  test('the price shows only on unsold units', async () => {
    prisma.project.findFirst.mockResolvedValue({ id: 'p1', title: 'P', locality: 'L', city: 'C', reraProjectNumber: null });
    prisma.projectUnit.findMany.mockResolvedValue([
      { id: 'a', unitNumber: '1', status: 'AVAILABLE', price: 100 }, { id: 'b', unitNumber: '2', status: 'SOLD', price: 200 },
      { id: 'c', unitNumber: '3', status: 'BOOKED', price: 300 }, { id: 'd', unitNumber: '4', status: 'ON_HOLD', price: 400 },
    ]);
    const r = await inv.getProject('p1');
    expect(r.units.map((u) => u.price)).toEqual([100, null, null, null]);
    expect(prisma.projectUnit.findMany.mock.calls[0][0].select).toBe(inv.BROKER_UNIT_SELECT);
  });
});

describe('the project list', () => {
  test('approved only, search text escaped, projects with no units left out, counts and unsold price range', async () => {
    prisma.project.findMany.mockResolvedValue([{ id: 'p1', title: 'A' }, { id: 'p2', title: 'B' }]);
    prisma.projectUnit.groupBy
      .mockResolvedValueOnce([{ projectId: 'p1', status: 'AVAILABLE', _count: { _all: 3 } }, { projectId: 'p1', status: 'SOLD', _count: { _all: 2 } }])
      .mockResolvedValueOnce([{ projectId: 'p1', _min: { price: 50 }, _max: { price: 90 } }]);
    const r = await inv.listProjects({ q: 'a.b(' });
    const where = prisma.project.findMany.mock.calls[0][0].where;
    expect(where.publishStatus).toBe('APPROVED');
    expect(where.OR[0].title.contains).toBe('a\\.b\\(');
    expect(r).toEqual([{ id: 'p1', title: 'A', units: { total: 5, AVAILABLE: 3, ON_HOLD: 0, BOOKED: 0, SOLD: 2, RENTED: 0 }, minPrice: 50, maxPrice: 90 }]);
  });
  test('no approved projects, no unit queries', async () => {
    prisma.project.findMany.mockResolvedValue([]);
    expect(await inv.listProjects()).toEqual([]);
    expect(prisma.projectUnit.groupBy).not.toHaveBeenCalled();
  });
});

test('routes: KYC-verified partners only, id checked', () => {
  const routes = fs.readFileSync(path.join(__dirname, '../../src/modules/partners/partners.routes.js'), 'utf8');
  expect(routes).toMatch(/router\.get\('\/project-inventory',\s+requireKyc, brokerInventory\.listCtrl\)/);
  expect(routes).toMatch(/router\.get\('\/project-inventory\/:id',\s+requireKyc, validateObjectId\('id'\), brokerInventory\.getCtrl\)/);
  expect(routes.indexOf("router.use(authenticate, requirePartner")).toBeLessThan(routes.indexOf('/project-inventory'));
});
