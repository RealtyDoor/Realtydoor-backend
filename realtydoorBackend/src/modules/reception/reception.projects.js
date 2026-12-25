'use strict';

// Projects at the reception desk (8 Dec 2026, owner: "show all the properties ... with all the material ... at single place";
// "take from db itself"). A receptionist shows a waiting buyer any live project: photos, video, floor plan, brochure, amenities,
// RERA, location. Read straight from the project listings (approved, marked as a project, not B2B-only), so a project added or
// changed in admin shows at the desk by itself. Nothing is uploaded for reception.
//
// Only what the public project page shows (properties.service PUBLIC_PROPERTY_FIELDS), and less: never the listing papers
// (`documents`), loan or co-owner details, admin notes, the partner, or the B2B commission. The brochure is the one document
// reached, through its own route, the same way the public brochure route finds it. Private bucket links in a response are signed
// by the router (lib/signedUrls signPrivateUrls), like every other response.

const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { isTrustedMediaUrl } = require('../../lib/trustedUrl');
const { approvedUnits } = require('../projects/brokerInventory');

const LIVE_PROJECT = { publishStatus: 'APPROVED', isFeaturedProject: true, isB2BOnly: false };

// "Aashrithaa Divine – Where Happiness Begins" → name "Aashrithaa Divine", tagline "Where Happiness Begins".
function splitTitle(title) {
  const t = String(title || '').trim();
  const m = t.match(/^(.*?)\s[–—-]\s(.+)$/);
  return m ? { name: m[1].trim(), tagline: m[2].trim() } : { name: t, tagline: null };
}

// The cover first, then the rest in their saved order.
function orderedImages(images, coverIndex) {
  const list = (Array.isArray(images) ? images : []).filter((u) => typeof u === 'string' && u);
  const i = Number.isInteger(coverIndex) && coverIndex >= 0 && coverIndex < list.length ? coverIndex : 0;
  return list.length ? [list[i], ...list.filter((_, n) => n !== i)] : [];
}

// The listing's stored brochure, found the way GET /properties/:slug/brochure finds it: on our own storage and named as a brochure.
// Anything else in `documents` (a sale agreement, a RERA certificate kept with the papers) is never reached from the desk.
function storedBrochure(documents) {
  return (Array.isArray(documents) ? documents : []).find((d) => d && isTrustedMediaUrl(d.url) && /brochure/i.test(d.name || '')) || null;
}

const LIST_SELECT = {
  id: true, slug: true, title: true, locality: true, city: true, propertyType: true, propertyStatus: true, price: true, priceMax: true,
  images: true, coverImageIndex: true, videoUrl: true, videos: true, floorPlanUrl: true, reraNumber: true, unitsLeft: true,
  possessionDate: true, documents: true,
};

/** Every live project, by name: the card on the desk's Projects screen. */
async function listProjects() {
  const rows = await prisma.property.findMany({ where: LIVE_PROJECT, select: LIST_SELECT, orderBy: { title: 'asc' }, take: 200 });
  return rows.map((p) => {
    const { name, tagline } = splitTitle(p.title);
    const images = orderedImages(p.images, p.coverImageIndex);
    return {
      id: p.id, slug: p.slug, name, tagline, locality: p.locality || null, city: p.city || null,
      propertyType: p.propertyType, propertyStatus: p.propertyStatus, price: p.price ?? null, priceMax: p.priceMax ?? null,
      cover: images[0] || null, photoCount: images.length,
      hasVideo: !!(p.videoUrl || (p.videos || []).length), hasFloorPlan: !!p.floorPlanUrl, hasBrochure: !!storedBrochure(p.documents),
      reraNumber: p.reraNumber || null, unitsLeft: p.unitsLeft ?? null, possessionDate: p.possessionDate || null,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

const DETAIL_SELECT = {
  ...LIST_SELECT,
  description: true, address: true, state: true, pincode: true, latitude: true, longitude: true, mapLink: true, nearbyLandmarks: true,
  priceNegotiable: true, developer: true, landAreaValue: true, landAreaUnit: true, openSpacePct: true, totalUnits: true,
  unitConfigurations: true, plotArea: true, bhk: true, facing: true, bankApprovals: true, amenities: true,
  societyFeatures: true, virtualTourUrl: true, isVerified: true, projectId: true,
};

/** One project with all its material, for the project page and "Show to buyer". */
async function getProject(id) {
  const p = await prisma.property.findFirst({ where: { id, ...LIVE_PROJECT }, select: DETAIL_SELECT });
  if (!p) throw new ApiError(404, 'This project is not live.', { code: 'PROJECT_NOT_FOUND' });
  const { documents, title, images, coverImageIndex, videos, projectId, ...rest } = p;
  const { name, tagline } = splitTitle(title);
  const photos = orderedImages(images, coverImageIndex);
  return {
    ...rest, name, tagline,
    photos,
    videos: [p.videoUrl, ...(videos || [])].filter((v, n, all) => typeof v === 'string' && v && all.indexOf(v) === n),
    hasBrochure: !!storedBrochure(documents),
    // The builder project's units, read only, as channel partners see them (owner, 8 Dec 2026); null when there are none to show.
    units: await approvedUnits(projectId).catch(() => null), // the page still loads without them
    amenities: rest.amenities || [], societyFeatures: rest.societyFeatures || [], bankApprovals: rest.bankApprovals || [],
  };
}

/** The live project's stored brochure link (plain; the controller signs it), or null when it has none. */
async function brochureFor(id) {
  const p = await prisma.property.findFirst({ where: { id, ...LIVE_PROJECT }, select: { documents: true } });
  if (!p) throw new ApiError(404, 'This project is not live.', { code: 'PROJECT_NOT_FOUND' });
  return storedBrochure(p.documents)?.url || null;
}

module.exports = { listProjects, getProject, brochureFor, splitTitle, orderedImages, storedBrochure, LIVE_PROJECT };
