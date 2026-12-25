'use strict';

// Admin gives a live listing its unit inventory (owner, 8 Dec 2026: "Admin links them"). The six real project listings are plot
// listings with no builder project, so no units show anywhere. "Set up units" creates the project record from the listing and
// links the two (Property.projectId); the admin then imports the plot list on the project's inventory page. The project is created
// approved, because the listing it comes from is already approved by admin; its units therefore show as soon as they are imported
// (the buyer's unit list, the partners' Project inventory, the reception project page). The builder is the listing's owner.
// A project-level rate card would apply to the listing once linked (commission.service resolveRateCard); a new project has none.

const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { createAuditLog } = require('../../lib/auditLog');
const { listingOwnerBlocker } = require('../../lib/partnerStanding');
const { success } = require('../../utils/ApiResponse');

const NEEDED = ['address', 'locality', 'city', 'state', 'pincode'];
const LISTING_SELECT = {
  id: true, title: true, description: true, address: true, locality: true, city: true, state: true, pincode: true,
  latitude: true, longitude: true, reraNumber: true, partnerId: true, projectId: true, publishStatus: true,
};

// "Aashrithaa Divine – Where Happiness Begins" → "Aashrithaa Divine": the project is named without the listing's tagline.
const projectName = (title) => (String(title || '').trim().match(/^(.*?)\s[–—-]\s.+$/)?.[1] || String(title || '').trim()).trim();
const slugOf = (title) => `${String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '')}-${Date.now()}`; // as project.service

async function readListing(propertyId) {
  const p = await prisma.property.findUnique({ where: { id: propertyId }, select: LISTING_SELECT });
  if (!p) throw new ApiError(404, 'Listing not found', { code: 'LISTING_NOT_FOUND' });
  return p;
}

/**
 * Link a listing to a builder project: an existing one (projectId) or, without one, a new project made from the listing.
 * Safe on a double click: the link is written only while the listing has none, and a project made for a lost race is removed.
 */
async function linkListing(propertyId, { projectId } = {}, adminId, ip) {
  const listing = await readListing(propertyId);
  if (listing.projectId) throw new ApiError(409, 'This listing already has units set up.', { code: 'ALREADY_LINKED', projectId: listing.projectId });

  let project;
  let created = false;
  if (projectId) {
    project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, title: true } });
    if (!project) throw new ApiError(404, 'Project not found', { code: 'PROJECT_NOT_FOUND' });
  } else {
    if (listing.publishStatus !== 'APPROVED') throw new ApiError(400, 'Approve the listing first; its units go live with it.', { code: 'LISTING_NOT_LIVE' });
    const missing = NEEDED.filter((k) => !String(listing[k] ?? '').trim());
    if (missing.length) throw new ApiError(400, `The listing needs its ${missing.join(', ')} first.`, { code: 'LISTING_INCOMPLETE', missing });
    const owner = await prisma.user.findUnique({ where: { id: listing.partnerId }, select: { role: true, kycStatus: true, isSuspended: true, deletedAt: true } });
    const blocker = listingOwnerBlocker(owner);
    if (blocker) throw new ApiError(409, blocker.message, { code: blocker.code });
    const title = projectName(listing.title);
    project = await prisma.project.create({
      data: {
        title, slug: slugOf(title), description: String(listing.description || '').trim() || title,
        address: listing.address, locality: listing.locality, city: listing.city, state: listing.state, pincode: listing.pincode,
        latitude: listing.latitude ?? null, longitude: listing.longitude ?? null, reraProjectNumber: listing.reraNumber || null,
        builderId: listing.partnerId, publishStatus: 'APPROVED', reviewedByAdminId: adminId, reviewedAt: new Date(),
      },
      select: { id: true, title: true },
    });
    created = true;
  }

  // A listing saved without the field (made from an onboarding request) has no projectId at all, which `projectId: null` does not
  // match in MongoDB, so linking it always looked like a lost race (11 Dec 2026, Vrunda City).
  const { count } = await prisma.property.updateMany({
    where: { id: propertyId, OR: [{ projectId: null }, { projectId: { isSet: false } }] }, data: { projectId: project.id },
  });
  if (!count) {
    if (created) { try { await prisma.project.delete({ where: { id: project.id } }); } catch { /* left empty and unlinked; harmless */ } }
    const now = await readListing(propertyId);
    throw new ApiError(409, 'This listing already has units set up.', { code: 'ALREADY_LINKED', projectId: now.projectId });
  }
  await createAuditLog({
    adminId, action: 'LISTING_PROJECT_LINKED', targetType: 'Property', targetId: propertyId,
    before: { projectId: null }, after: { projectId: project.id, createdProject: created }, ipAddress: ip,
  });
  // Linking to a project that already has units gives the listing its counts at once (10 Dec 2026).
  await require('./inventory.service').syncProjectListingFigures(project.id);
  return { projectId: project.id, title: project.title, created };
}

/** Undo a link made by mistake. Only the link is removed; the project and its units stay (an admin can link them again). */
async function unlinkListing(propertyId, adminId, ip) {
  const listing = await readListing(propertyId);
  if (!listing.projectId) throw new ApiError(409, 'This listing has no units set up.', { code: 'NOT_LINKED' });
  await prisma.property.update({ where: { id: propertyId }, data: { projectId: null } });
  await createAuditLog({
    adminId, action: 'LISTING_PROJECT_UNLINKED', targetType: 'Property', targetId: propertyId,
    before: { projectId: listing.projectId }, after: { projectId: null }, ipAddress: ip,
  });
  return { projectId: null };
}

/** Projects an admin can pick when linking to an existing one (newest first, capped). */
async function linkableProjects() {
  return prisma.project.findMany({ select: { id: true, title: true, locality: true, publishStatus: true }, orderBy: { updatedAt: 'desc' }, take: 200 });
}

async function linkCtrl(req, res, next) {
  try {
    const projectId = req.body?.projectId;
    if (projectId !== undefined && projectId !== null && !/^[a-f0-9]{24}$/i.test(String(projectId))) throw new ApiError(400, 'Invalid project id', { code: 'BAD_REQUEST' });
    success(res, await linkListing(req.params.id, { projectId: projectId || undefined }, req.user.id, req.ip));
  } catch (err) { next(err); }
}
async function unlinkCtrl(req, res, next) {
  try { success(res, await unlinkListing(req.params.id, req.user.id, req.ip)); } catch (err) { next(err); }
}
async function projectsCtrl(req, res, next) {
  try { success(res, await linkableProjects()); } catch (err) { next(err); }
}

module.exports = { LISTING_SELECT, linkListing, unlinkListing, linkableProjects, projectName, linkCtrl, unlinkCtrl, projectsCtrl };
