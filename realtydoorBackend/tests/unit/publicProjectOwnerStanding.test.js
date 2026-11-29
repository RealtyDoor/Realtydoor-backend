// Security audit run-2 (28 Nov 2026), project.service:public-project-missing-owner-standing.
// A suspended, deleted or not-verified builder's approved project is not public (same rule as properties),
// and the builder's standing fields never reach the public builder card.

jest.mock('../../src/lib/prisma', () => ({
  project: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn() },
}));

const prisma = require('../../src/lib/prisma');
const { LIVE_PARTNER } = require('../../src/lib/partnerStanding');
const svc = require('../../src/modules/projects/project.service');

const GOOD = { id: 'b1', name: 'Builder', companyName: 'Builders Ltd', role: 'PARTNER', kycStatus: 'VERIFIED', isSuspended: false, deletedAt: null };
const row = (builder) => ({
  id: 'pr1', slug: 'green-park', title: 'Green Park', publishStatus: 'APPROVED', builderId: 'b1',
  units: [{ id: 'u1', status: 'AVAILABLE', price: 9000000 }], builder,
});

beforeEach(() => jest.clearAllMocks());

describe('getProjectBySlug', () => {
  test.each([
    ['suspended', { ...GOOD, isSuspended: true }],
    ['deleted', { ...GOOD, deletedAt: new Date() }],
    ['KYC not verified', { ...GOOD, kycStatus: 'REJECTED' }],
    ['owner row missing', null],
  ])('a %s builder: 404', async (_label, builder) => {
    prisma.project.findUnique.mockResolvedValue(row(builder));
    await expect(svc.getProjectBySlug('green-park')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('selects the standing fields so the rule can be applied', async () => {
    prisma.project.findUnique.mockResolvedValue(row(GOOD));
    await svc.getProjectBySlug('green-park');
    const sel = prisma.project.findUnique.mock.calls[0][0].include.builder.select;
    expect(sel).toMatchObject({ role: true, kycStatus: true, isSuspended: true, deletedAt: true });
  });

  test('control: a builder in good standing is public, and the card carries only id, name and company', async () => {
    prisma.project.findUnique.mockResolvedValue(row(GOOD));
    const out = await svc.getProjectBySlug('green-park');
    expect(out.title).toBe('Green Park');
    expect(out.builder).toEqual({ id: 'b1', name: 'Builder', companyName: 'Builders Ltd' });
    expect(out.units).toHaveLength(1);
  });
});

describe('searchProjects', () => {
  test('filters on the builder standing (LIVE_PARTNER on the builder relation) in both find and count', async () => {
    prisma.project.findMany.mockResolvedValue([]);
    prisma.project.count.mockResolvedValue(0);
    await svc.searchProjects({ city: 'Bengaluru' }, 0, 10);
    const findWhere = prisma.project.findMany.mock.calls[0][0].where;
    const countWhere = prisma.project.count.mock.calls[0][0].where;
    expect(findWhere.builder).toEqual(LIVE_PARTNER.partner);
    expect(findWhere.publishStatus).toBe('APPROVED');
    expect(countWhere.builder).toEqual(LIVE_PARTNER.partner);
  });

  test('control: results still come back with public fields and commercials', async () => {
    prisma.project.findMany.mockResolvedValue([row(undefined)]);
    prisma.project.count.mockResolvedValue(1);
    const out = await svc.searchProjects({}, 0, 10);
    expect(out.total).toBe(1);
    expect(out.data[0].title).toBe('Green Park');
    expect(out.data[0].commercials.availableUnits).toBe(1);
  });
});
