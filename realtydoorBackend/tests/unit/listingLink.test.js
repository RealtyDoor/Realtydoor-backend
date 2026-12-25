// Admin gives a live listing its units by linking it to a builder project (8 Dec 2026).
jest.mock('../../src/lib/prisma', () => ({
  property: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  project: { findUnique: jest.fn(), create: jest.fn(), delete: jest.fn(), findMany: jest.fn() },
  user: { findUnique: jest.fn() },
}));
jest.mock('../../src/modules/projects/inventory.service', () => ({ syncProjectListingFigures: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
const fs = require('fs');
const path = require('path');
const prisma = require('../../src/lib/prisma');
const { createAuditLog } = require('../../src/lib/auditLog');
const svc = require('../../src/modules/projects/listingLink');

const LISTING = {
  id: 'l1', title: 'Aashrithaa Divine – Where Happiness Begins', description: 'Plots near Jigani.', address: 'Jigani, Bengaluru', locality: 'Jigani',
  city: 'Bengaluru', state: 'Karnataka', pincode: '560105', latitude: 12.7, longitude: 77.6, reraNumber: 'PRM/KA/1', partnerId: 'owner1',
  projectId: null, publishStatus: 'APPROVED',
};
beforeEach(() => {
  jest.clearAllMocks();
  prisma.property.findUnique.mockResolvedValue({ ...LISTING });
  prisma.user.findUnique.mockResolvedValue({ role: 'ADMIN', kycStatus: null, isSuspended: false, deletedAt: null });
  prisma.project.create.mockResolvedValue({ id: 'np1', title: 'Aashrithaa Divine' });
  prisma.property.updateMany.mockResolvedValue({ count: 1 });
});

describe('Set up units', () => {
  test('makes an approved project from the listing (name without the tagline, its address and RERA, owner as builder) and links it', async () => {
    const r = await svc.linkListing('l1', {}, 'admin1', '1.2.3.4');
    expect(r).toEqual({ projectId: 'np1', title: 'Aashrithaa Divine', created: true });
    const data = prisma.project.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ title: 'Aashrithaa Divine', locality: 'Jigani', pincode: '560105', reraProjectNumber: 'PRM/KA/1', builderId: 'owner1', publishStatus: 'APPROVED', reviewedByAdminId: 'admin1' });
    expect(data.slug).toMatch(/^aashrithaa-divine-\d+$/);
    expect(prisma.property.updateMany).toHaveBeenCalledWith({ where: { id: 'l1', OR: [{ projectId: null }, { projectId: { isSet: false } }] }, data: { projectId: 'np1' } });
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'LISTING_PROJECT_LINKED', targetId: 'l1', after: { projectId: 'np1', createdProject: true } }));
  });
  test('a double click: the second loses the race, its project is removed, and it says the listing is already set up', async () => {
    prisma.property.updateMany.mockResolvedValue({ count: 0 });
    prisma.property.findUnique.mockResolvedValueOnce({ ...LISTING }).mockResolvedValueOnce({ ...LISTING, projectId: 'np0' });
    await expect(svc.linkListing('l1', {}, 'admin1')).rejects.toMatchObject({ statusCode: 409, data: { code: 'ALREADY_LINKED', projectId: 'np0' } });
    expect(prisma.project.delete).toHaveBeenCalledWith({ where: { id: 'np1' } });
    expect(createAuditLog).not.toHaveBeenCalled();
  });
  test('already linked, not live, missing address parts, owner not in good standing, or no listing: refused, nothing made', async () => {
    prisma.property.findUnique.mockResolvedValue({ ...LISTING, projectId: 'p9' });
    await expect(svc.linkListing('l1', {}, 'a')).rejects.toMatchObject({ statusCode: 409 });
    prisma.property.findUnique.mockResolvedValue({ ...LISTING, publishStatus: 'PENDING_APPROVAL' });
    await expect(svc.linkListing('l1', {}, 'a')).rejects.toMatchObject({ data: { code: 'LISTING_NOT_LIVE' } });
    prisma.property.findUnique.mockResolvedValue({ ...LISTING, pincode: ' ', state: null });
    await expect(svc.linkListing('l1', {}, 'a')).rejects.toMatchObject({ statusCode: 400, data: { code: 'LISTING_INCOMPLETE', missing: ['state', 'pincode'] } });
    prisma.property.findUnique.mockResolvedValue({ ...LISTING });
    prisma.user.findUnique.mockResolvedValue({ role: 'PARTNER', kycStatus: 'PENDING', isSuspended: false, deletedAt: null });
    await expect(svc.linkListing('l1', {}, 'a')).rejects.toMatchObject({ data: { code: 'LISTING_OWNER_KYC' } });
    prisma.property.findUnique.mockResolvedValue(null);
    await expect(svc.linkListing('l1', {}, 'a')).rejects.toMatchObject({ statusCode: 404 });
    expect(prisma.project.create).not.toHaveBeenCalled();
    expect(prisma.property.updateMany).not.toHaveBeenCalled();
  });
  test('or link to an existing project (which must exist); nothing new is made', async () => {
    prisma.project.findUnique.mockResolvedValue({ id: 'p7', title: 'Existing' });
    expect(await svc.linkListing('l1', { projectId: 'p7' }, 'a')).toEqual({ projectId: 'p7', title: 'Existing', created: false });
    expect(prisma.project.create).not.toHaveBeenCalled();
    prisma.project.findUnique.mockResolvedValue(null);
    await expect(svc.linkListing('l1', { projectId: 'p8' }, 'a')).rejects.toMatchObject({ statusCode: 404 });
  });
  test('the project name drops the tagline after a dash', () => {
    expect(svc.projectName('NewtownJ – A Modern Era Township')).toBe('NewtownJ');
    expect(svc.projectName('Vrunda City')).toBe('Vrunda City');
  });
});

describe('unlink', () => {
  test('clears only the link, audited; the project stays', async () => {
    prisma.property.findUnique.mockResolvedValue({ ...LISTING, projectId: 'p7' });
    await svc.unlinkListing('l1', 'a', null);
    expect(prisma.property.update).toHaveBeenCalledWith({ where: { id: 'l1' }, data: { projectId: null } });
    expect(prisma.project.delete).not.toHaveBeenCalled();
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'LISTING_PROJECT_UNLINKED', before: { projectId: 'p7' } }));
  });
  test('nothing to unlink is a 409', async () => {
    await expect(svc.unlinkListing('l1', 'a')).rejects.toMatchObject({ statusCode: 409 });
  });
});

test('routes: LISTINGS permission, ids checked', () => {
  const r = fs.readFileSync(path.join(__dirname, '../../src/modules/admin/admin.routes.js'), 'utf8');
  expect(r).toMatch(/router\.post\('\/listings\/:id\/link-project',\s+validateObjectId\('id'\), requirePermission\('LISTINGS'\), listingLink\.linkCtrl\)/);
  expect(r).toMatch(/router\.post\('\/listings\/:id\/unlink-project', validateObjectId\('id'\), requirePermission\('LISTINGS'\), listingLink\.unlinkCtrl\)/);
  expect(r).toMatch(/router\.get\('\/inventory\/linkable-projects', requirePermission\('LISTINGS'\), listingLink\.projectsCtrl\)/);
});

test('every field read from a listing exists on the Property model (a mock would not catch a wrong name)', () => {
  const dir = path.join(__dirname, '../../prisma/schema');
  const schema = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const model = schema.match(/^model Property \{([\s\S]*?)^\}/m)[1];
  const fields = new Set(model.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean));
  for (const k of Object.keys(svc.LISTING_SELECT)) expect(fields.has(k) ? k : `missing: ${k}`).toBe(k);
});
