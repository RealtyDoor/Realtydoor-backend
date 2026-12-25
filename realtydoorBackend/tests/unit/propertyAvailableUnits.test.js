// Unit inventory, phase 3 (owner, 6 Dec 2026): a buyer sees the available units of the builder project behind a listing.
jest.mock('../../src/lib/prisma', () => ({
  project: { findUnique: jest.fn() },
  projectUnit: { findMany: jest.fn(), count: jest.fn() },
  property: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn() },
  localityInsight: { findFirst: jest.fn() },
  propertyReview: { groupBy: jest.fn() },
}));

const prisma = require('../../src/lib/prisma');
const { getPropertyByIdOrSlug } = require('../../src/modules/properties/properties.service');

const listing = (over = {}) => ({ id: 'p1', title: 'Lake Towers', slug: 'lake', publishStatus: 'APPROVED', partnerId: 'u1', propertyType: 'NEW_PROJECT', city: 'Bengaluru', images: [], ...over });

beforeEach(() => {
  jest.resetAllMocks();
  prisma.user.findUnique.mockResolvedValue({ id: 'u1', name: 'B', role: 'PARTNER', kycStatus: 'VERIFIED', isSuspended: false, deletedAt: null });
  prisma.property.update.mockReturnValue(Promise.resolve({}));
  prisma.property.findMany.mockResolvedValue([]);
  prisma.localityInsight.findFirst.mockResolvedValue(null);
  prisma.propertyReview.groupBy.mockResolvedValue([]);
});

describe('available units on a project listing', () => {
  test('an approved project: only AVAILABLE units, only the fields a buyer needs, with the total', async () => {
    prisma.property.findFirst.mockResolvedValue(listing({ projectId: 'pr1' }));
    prisma.project.findUnique.mockResolvedValue({ publishStatus: 'APPROVED' });
    prisma.projectUnit.findMany.mockResolvedValue([{ unitNumber: 'A-101', tower: 'A', floorNumber: 1, bhk: 2, price: 6500000 }]);
    prisma.projectUnit.count.mockResolvedValue(1);
    const out = await getPropertyByIdOrSlug('lake');
    expect(out.projectUnits).toEqual({ total: 1, units: [{ unitNumber: 'A-101', tower: 'A', floorNumber: 1, bhk: 2, price: 6500000 }] });
    const q = prisma.projectUnit.findMany.mock.calls[0][0];
    expect(q.where).toEqual({ projectId: 'pr1', status: 'AVAILABLE' });
    expect(Object.keys(q.select).sort()).toEqual(['bhk', 'builtUpArea', 'carpetArea', 'cornerSite', 'facing', 'floorNumber', 'phase', 'plotArea', 'plotDimensions', 'price', 'roadWidth', 'tower', 'unitNumber', 'unitType']);
    expect(q.select).not.toHaveProperty('share'); // landowner / developer share is internal
    expect(q.take).toBe(500);
  });
  test('no project, a project not approved, or a read error: null, and the page still loads', async () => {
    prisma.property.findFirst.mockResolvedValue(listing());
    expect((await getPropertyByIdOrSlug('lake')).projectUnits).toBeNull();
    expect(prisma.project.findUnique).not.toHaveBeenCalled();

    prisma.property.findFirst.mockResolvedValue(listing({ projectId: 'pr1' }));
    prisma.project.findUnique.mockResolvedValue({ publishStatus: 'PENDING_APPROVAL' });
    expect((await getPropertyByIdOrSlug('lake')).projectUnits).toBeNull();
    expect(prisma.projectUnit.findMany).not.toHaveBeenCalled();

    prisma.project.findUnique.mockRejectedValue(new Error('db down'));
    const out = await getPropertyByIdOrSlug('lake');
    expect(out.projectUnits).toBeNull();
    expect(out.title).toBe('Lake Towers');
  });
});
