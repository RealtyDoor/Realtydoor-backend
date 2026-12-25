// Projects at the reception desk (8 Dec 2026): live project listings and their material, read-only, never the listing papers.
jest.mock('../../src/lib/prisma', () => ({
  property: { findMany: jest.fn(), findFirst: jest.fn() },
  project: { findFirst: jest.fn() }, projectUnit: { findMany: jest.fn() },
}));

const fs = require('fs');
const path = require('path');
const prisma = require('../../src/lib/prisma');

process.env.AWS_S3_BUCKET = 'rd-test';
process.env.AWS_REGION = 'ap-south-2';
const BUCKET = 'https://rd-test.s3.ap-south-2.amazonaws.com';
const svc = require('../../src/modules/reception/reception.projects');

const row = (over = {}) => ({
  id: '6a0000000000000000000001', slug: 'aashrithaa-divine', title: 'Aashrithaa Divine – Where Happiness Begins', locality: 'Jigani', city: 'Bengaluru',
  propertyType: 'PLOT', propertyStatus: 'UNDER_CONSTRUCTION', price: 5500000, priceMax: null,
  images: [`${BUCKET}/properties/a.jpg`, `${BUCKET}/properties/b.jpg`, `${BUCKET}/properties/c.jpg`], coverImageIndex: 1,
  videoUrl: 'https://www.youtube.com/watch?v=x', videos: [], floorPlanUrl: `${BUCKET}/properties/fp.jpg`, reraNumber: 'PRM/KA/1', unitsLeft: 12,
  possessionDate: null,
  documents: [{ name: 'Sale agreement', url: `${BUCKET}/properties/documents/sale.pdf` }, { name: 'Brochure', url: `${BUCKET}/properties/documents/brochure.pdf` }],
  ...over,
});

beforeEach(() => jest.clearAllMocks());

describe('the Projects list', () => {
  test('only live projects: approved, marked as a project, not B2B-only', async () => {
    prisma.property.findMany.mockResolvedValueOnce([]);
    await svc.listProjects();
    expect(prisma.property.findMany.mock.calls[0][0].where).toEqual({ publishStatus: 'APPROVED', isFeaturedProject: true, isB2BOnly: false });
  });

  test('a card: name without the tagline, cover first, what material it has; never the papers', async () => {
    prisma.property.findMany.mockResolvedValueOnce([row(), row({ id: '2', title: 'Hayath', images: [], videoUrl: null, floorPlanUrl: null, documents: [] })]);
    const [a, b] = await svc.listProjects();
    expect(a).toMatchObject({ name: 'Aashrithaa Divine', tagline: 'Where Happiness Begins', cover: `${BUCKET}/properties/b.jpg`, photoCount: 3, hasVideo: true, hasFloorPlan: true, hasBrochure: true });
    expect(b).toMatchObject({ name: 'Hayath', tagline: null, cover: null, photoCount: 0, hasVideo: false, hasFloorPlan: false, hasBrochure: false });
    expect(JSON.stringify([a, b])).not.toMatch(/sale\.pdf|documents/);
  });
});

describe('one project', () => {
  test('all its material, no listing papers, no partner, no commission', async () => {
    prisma.property.findFirst.mockResolvedValueOnce({ ...row(), description: 'Plots', amenities: ['Park'], societyFeatures: null, bankApprovals: ['SBI'] });
    const p = await svc.getProject('6a0000000000000000000001');
    expect(prisma.property.findFirst.mock.calls[0][0].where).toMatchObject({ id: '6a0000000000000000000001', publishStatus: 'APPROVED', isFeaturedProject: true, isB2BOnly: false });
    expect(p.photos).toEqual([`${BUCKET}/properties/b.jpg`, `${BUCKET}/properties/a.jpg`, `${BUCKET}/properties/c.jpg`]);
    expect(p.videos).toEqual(['https://www.youtube.com/watch?v=x']);
    expect(p).toMatchObject({ name: 'Aashrithaa Divine', hasBrochure: true, amenities: ['Park'], societyFeatures: [], bankApprovals: ['SBI'] });
    for (const k of ['documents', 'partner', 'partnerId', 'commissionSplitOffer', 'adminEditNote', 'images', 'title']) expect(p).not.toHaveProperty(k);
    const select = prisma.property.findFirst.mock.calls[0][0].select;
    for (const k of ['partnerId', 'commissionSplitOffer', 'adminEditNote', 'loanNocUrl', 'isMortgaged', 'partnerPinLatitude']) expect(select).not.toHaveProperty(k);
  });

  test('a listing that is not a live project is a 404', async () => {
    prisma.property.findFirst.mockResolvedValueOnce(null);
    await expect(svc.getProject('6a0000000000000000000009')).rejects.toMatchObject({ statusCode: 404 });
  });
});

describe('the brochure', () => {
  test('only the document named as a brochure, on our own storage', async () => {
    prisma.property.findFirst.mockResolvedValueOnce({ documents: row().documents });
    expect(await svc.brochureFor('x')).toBe(`${BUCKET}/properties/documents/brochure.pdf`);
    prisma.property.findFirst.mockResolvedValueOnce({ documents: [{ name: 'Sale agreement', url: `${BUCKET}/properties/documents/sale.pdf` }] });
    expect(await svc.brochureFor('x')).toBeNull();
    prisma.property.findFirst.mockResolvedValueOnce({ documents: [{ name: 'Brochure', url: 'https://evil.example/brochure.pdf' }] });
    expect(await svc.brochureFor('x')).toBeNull();
  });
});

describe('helpers', () => {
  test('title split and cover order', () => {
    expect(svc.splitTitle('Vrunda City - Capitalize on Hoskote')).toEqual({ name: 'Vrunda City', tagline: 'Capitalize on Hoskote' });
    expect(svc.splitTitle('E-City Plots')).toEqual({ name: 'E-City Plots', tagline: null });
    expect(svc.orderedImages(['a', 'b'], 5)).toEqual(['a', 'b']);
    expect(svc.orderedImages(null, 0)).toEqual([]);
  });
});

describe('routes', () => {
  test('read-only, behind the reception permission like the rest of the desk', () => {
    const routes = fs.readFileSync(path.join(__dirname, '../../src/modules/reception/reception.routes.js'), 'utf8');
    expect(routes).toMatch(/router\.use\(authenticate, requirePermission\('RECEPTION'\)/);
    expect(routes).toMatch(/router\.get\('\/projects', ctrl\.listProjects\)/);
    expect(routes).toMatch(/router\.get\('\/projects\/:id', ctrl\.getProject\)/);
    expect(routes).toMatch(/router\.get\('\/projects\/:id\/brochure', ctrl\.projectBrochure\)/);
    expect(routes).not.toMatch(/router\.(post|put|patch|delete)\('\/projects/);
  });
});

describe('units on the reception project page (8 Dec 2026)', () => {
  const UNITS = [{ id: 'u1', unitNumber: 'P-1', status: 'AVAILABLE', price: 100 }, { id: 'u2', unitNumber: 'P-2', status: 'SOLD', price: 200 }];
  test('a listing tied to an approved project: its units, read only, price on unsold only; the project id is not sent', async () => {
    prisma.property.findFirst.mockResolvedValue(row({ projectId: '6b0000000000000000000009' }));
    prisma.project.findFirst.mockResolvedValue({ id: '6b0000000000000000000009' });
    prisma.projectUnit.findMany.mockResolvedValue(UNITS);
    const p = await svc.getProject('6a0000000000000000000001');
    expect(prisma.project.findFirst.mock.calls[0][0].where).toEqual({ id: '6b0000000000000000000009', publishStatus: 'APPROVED' });
    expect(p.units.map((u) => u.price)).toEqual([100, null]);
    expect(p).not.toHaveProperty('projectId');
    expect(Object.keys(prisma.projectUnit.findMany.mock.calls[0][0].select)).not.toContain('share');
  });
  test('no project, a project not approved, or a failed read: no grid, and the page still loads', async () => {
    prisma.property.findFirst.mockResolvedValue(row({ projectId: null }));
    expect((await svc.getProject('6a0000000000000000000001')).units).toBeNull();
    expect(prisma.project.findFirst).not.toHaveBeenCalled();
    prisma.property.findFirst.mockResolvedValue(row({ projectId: '6b0000000000000000000009' }));
    prisma.project.findFirst.mockResolvedValue(null);
    expect((await svc.getProject('6a0000000000000000000001')).units).toBeNull();
    prisma.project.findFirst.mockRejectedValue(new Error('db down'));
    expect((await svc.getProject('6a0000000000000000000001')).units).toBeNull();
    expect(prisma.projectUnit.findMany).not.toHaveBeenCalled();
  });
});
