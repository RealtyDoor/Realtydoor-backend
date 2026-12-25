const { z } = require('zod');
const { tidyLocality } = require('../../lib/localityName');
const { paginationSchema } = require('../../utils/validators');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. These links are typed
// in, not uploaded, and every answer signs private file links, so a private link pasted here (floor plan and tour links are even
// public listing fields) became a fresh signed link. The refine sits on the inner string so updatePropertySchema's unwrap() keeps it.
const typedLink = (schema) => schema.refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

// T25 — a listing without a price cannot be approved or shown. SALE needs
// `price`, RENT/LEASE need `monthlyRent`. Checked on create only (the update
// schema is a partial of the object, so it cannot carry this rule).
function missingPriceMessage(data) {
  if (data.listingType === 'SALE' && !data.price) return 'Price is required for a sale listing';
  if ((data.listingType === 'RENT' || data.listingType === 'LEASE') && !data.monthlyRent && !data.price) {
    return 'Monthly rent is required for a rent or lease listing';
  }
  return null;
}

const createPropertySchema = z.object({
  title: z.string().min(5).max(200),
  description: z.string().min(20).max(10000), // Audit Nov 2026 (P14): was unbounded
  price: z.number().positive().optional(),
  monthlyRent: z.number().positive().optional(),
  priceNegotiable: z.boolean().optional(),
  propertyType: z.enum(['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP', 'INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL', 'NEW_PROJECT']),
  listingType: z.enum(['SALE', 'RENT', 'LEASE']),
  // SOLD/RENTED are deliberately not partner-settable here — same as before,
  // only PRE_LAUNCH is newly added for project-status reporting.
  propertyStatus: z.enum(['PRE_LAUNCH', 'READY_TO_MOVE', 'UNDER_CONSTRUCTION']).optional(),
  bhk: z.number().int().min(1).max(10).optional(),
  bathrooms: z.number().int().min(1).optional(),
  carpetArea: z.number().positive().optional(),
  builtUpArea: z.number().positive().optional(),
  plotArea: z.number().positive().optional(),
  floorNumber: z.number().int().min(0).optional(),
  totalFloors: z.number().int().min(1).optional(),
  ageOfProperty: z.number().int().min(0).optional(),
  furnishing: z.string().optional(),
  facing: z.string().optional(),
  possessionDate: z.string().datetime().optional(),
  address: z.string().min(5),
  locality: z.string().min(2).transform(tidyLocality),
  city: z.string().min(2),
  state: z.string().min(2),
  pincode: z.string().regex(/^\d{6}$/),
  latitude: z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
  nearbyLandmarks: z.array(z.string().max(200)).max(50).optional(),

  // 4.6 — the partner's own location evidence. mapLink is parsed into
  // mapLinkLatitude/Longitude on write (lib/mapLink.js, no geocoding service
  // involved); partnerPin* is the pin they dropped, kept separate so admin
  // can cross-check the two rather than one overwriting the other.
  mapLink: typedLink(z.string().max(2000)).optional(),
  partnerPinLatitude: z.number().min(-90).max(90).optional(),
  partnerPinLongitude: z.number().min(-180).max(180).optional(),
  reraNumber: z.string().optional(),
  // Before / after RERA (6 Dec 2026): false = no RERA number ("Before RERA"). See property.prisma.
  reraApplicable: z.boolean().optional(),
  bankApprovals: z.array(z.string().max(100)).max(40).optional(),

  // 4.5 — a mortgaged unit cannot transfer without the lender's NOC.
  // isMortgaged is nullable rather than defaulted: null means "not recorded",
  // which is the truth for every listing that predates these fields, and is
  // a different thing from someone having actively answered "no".
  isMortgaged: z.boolean().optional(),
  mortgageLender: z.string().max(200).optional(),
  loanNocStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'RECEIVED', 'REJECTED']).optional(),
  loanNocUrl: typedLink(z.string().url()).optional(),
  // R19 — turns on the CO_OWNER_CONSENT checklist item (checklist.service.js).
  // Nullable, same reasoning as isMortgaged: null means "not recorded".
  hasCoOwners: z.boolean().optional(),
  amenities: z.array(z.string().max(100)).max(100).optional(),
  societyFeatures: z.array(z.string().max(100)).max(100).optional(),
  metaTitle: z.string().max(60).optional(),
  metaDescription: z.string().max(160).optional(),

  // Project-level details — for a developer-led project/township listing
  // (see isFeaturedProject), not a regular single-unit listing.
  developer: z.string().max(200).optional(),
  landAreaValue: z.number().positive().optional(),
  landAreaUnit: z.string().max(20).optional(),
  openSpacePct: z.number().int().min(0).max(100).optional(),
  totalUnits: z.number().int().positive().optional(),

  // New-project listings.
  unitConfigurations: z.array(z.string().trim().min(1).max(80)).max(30).optional(),
  priceMax: z.number().positive().optional(),

  // Added so a partner can edit every field of their own listing.
  balconies: z.number().int().min(0).optional(),
  unitsLeft: z.number().int().min(0).optional(),
  floorPlanUrl: typedLink(z.string().url().max(2000)).optional(),
  virtualTourUrl: typedLink(z.string().url().max(2000)).optional(),
  videoUrl: typedLink(z.string().url().max(2000)).optional(),
});

// PATCH /properties/:id (partner): every field optional, and the optional ones can be cleared with null. Required fields
// (title, description, address, locality, city, state, pincode, type) cannot be cleared. Unknown and admin-only fields are dropped.
const CLEARABLE_ON_UPDATE = [
  'price', 'monthlyRent', 'bhk', 'bathrooms', 'balconies', 'carpetArea', 'builtUpArea', 'plotArea', 'floorNumber', 'totalFloors',
  'ageOfProperty', 'furnishing', 'facing', 'possessionDate', 'unitsLeft', 'latitude', 'longitude', 'mapLink',
  'partnerPinLatitude', 'partnerPinLongitude', 'reraNumber', 'reraApplicable', 'isMortgaged', 'mortgageLender', 'loanNocStatus', 'loanNocUrl',
  'hasCoOwners', 'metaTitle', 'metaDescription', 'developer', 'landAreaValue', 'landAreaUnit', 'openSpacePct', 'totalUnits',
  'floorPlanUrl', 'virtualTourUrl', 'videoUrl', 'priceMax',
];
const updatePropertySchema = createPropertySchema.partial().extend({
  ...Object.fromEntries(CLEARABLE_ON_UPDATE.map((k) => [k, createPropertySchema.shape[k].unwrap().nullable().optional()])),
  // Remove or reorder what is already on the listing, and pick the cover. New files go through the upload endpoints; the service
  // refuses any link that is not already on the listing.
  images: z.array(z.string().url().max(2000)).max(30).optional(),
  videos: z.array(z.string().url().max(2000)).max(10).optional(),
  coverImageIndex: z.number().int().min(0).optional(),
}).refine(
  (d) => !d.images || d.coverImageIndex === undefined || d.coverImageIndex < Math.max(d.images.length, 1),
  { message: 'Cover photo must be one of the photos', path: ['coverImageIndex'] },
);

const searchSchema = paginationSchema.extend({
  q: z.string().max(100).optional(),
  city: z.string().max(100).optional(),
  locality: z.string().max(100).optional(),
  propertyType: z.string().max(100).optional(),
  listingType: z.string().max(100).optional(),
  bhk: z.coerce.number().int().optional(),
  minPrice: z.coerce.number().optional(),
  maxPrice: z.coerce.number().optional(),
  minArea: z.coerce.number().optional(),
  maxArea: z.coerce.number().optional(),
  furnishing: z.string().max(100).optional(),
  propertyStatus: z.string().max(100).optional(),
  // Audit Nov 2026 (U5). z.coerce.boolean() turns the text "false" into true.
  isVerified: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  amenities: z.string().max(500).optional(),
  sort: z.enum(['price_asc', 'price_desc', 'newest', 'area_asc']).optional(),
});

const constructionUpdateSchema = z.object({
  milestoneTitle: z.string().min(3).max(200),
  description:    z.string().max(2000).optional(),
  mediaUrls:      z.array(typedLink(z.string().url())).max(10).optional(),
  completionPct:  z.number().int().min(0).max(100).optional(),
});

// R27 — public, unauthenticated: the actual owner may have no RealtyDoor
// account at all, so this can't require a phone/email on file the way an
// authenticated report could. At least one contact channel is required so
// admin can follow up at all.
const reportUnauthorizedListingSchema = z.object({
  reporterName: z.string().min(2).max(100),
  reporterEmail: z.string().email().optional(),
  reporterPhone: z.string().min(5).max(20).optional(),
  message: z.string().min(10).max(1000),
}).refine((d) => !!d.reporterEmail || !!d.reporterPhone, {
  message: 'Provide an email or phone number so we can follow up',
  path: ['reporterEmail'],
});

module.exports = { createPropertySchema, updatePropertySchema, missingPriceMessage, searchSchema, constructionUpdateSchema, reportUnauthorizedListingSchema };
