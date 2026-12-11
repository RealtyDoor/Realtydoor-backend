// Admin edits a unit from a listing or the inventory (owner, 10 Dec 2026).
jest.mock('../../src/lib/prisma', () => ({
  project: { findUnique: jest.fn() },
  projectUnit: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), findMany: jest.fn().mockResolvedValue([]), count: jest.fn() },
  property: { updateMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  user: { findMany: jest.fn() },
}));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn(), createNotification: jest.fn() }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/cache', () => ({ withCache: jest.fn((k, t, fn) => fn()), cacheDel: jest.fn(), cacheDelPattern: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const { createAuditLog } = require('../../src/lib/auditLog');
const units = require('../../src/modules/projects/projectUnit.service');

beforeEach(() => jest.clearAllMocks());

test('admin can change price, size and facing, even on a sold unit, and the change is audited', async () => {
  prisma.projectUnit.findUnique.mockResolvedValue({ id: 'u1', projectId: 'p1', unitNumber: 'A-1', status: 'SOLD', price: 4800000, facing: null });
  prisma.projectUnit.findFirst.mockResolvedValue(null);
  prisma.projectUnit.update.mockImplementation(async ({ data }) => ({ id: 'u1', unitNumber: 'A-1', ...data }));
  await units.adminUpdateUnit('u1', 'a1', { price: 5000000, facing: 'East', plotDimensions: '30x40' }, '1.1.1.1');
  expect(prisma.projectUnit.update).toHaveBeenCalledWith({ where: { id: 'u1' }, data: expect.objectContaining({ price: 5000000, facing: 'East', plotDimensions: '30x40' }) });
  expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'INVENTORY_UNIT_EDITED', targetId: 'u1', before: expect.objectContaining({ price: 4800000 }), after: expect.objectContaining({ price: 5000000 }) }));
});

test('an unknown unit is a 404, and a taken unit number is refused', async () => {
  prisma.projectUnit.findUnique.mockResolvedValue(null);
  await expect(units.adminUpdateUnit('nope', 'a1', { price: 1 })).rejects.toMatchObject({ statusCode: 404 });
  prisma.projectUnit.findUnique.mockResolvedValue({ id: 'u1', projectId: 'p1', unitNumber: 'A-1' });
  prisma.projectUnit.findMany.mockResolvedValueOnce([{ id: 'u2', unitNumber: 'A-2' }]);
  await expect(units.adminUpdateUnit('u1', 'a1', { unitNumber: 'A-2' })).rejects.toMatchObject({ statusCode: 409 });
  expect(prisma.projectUnit.update).not.toHaveBeenCalled();
});
