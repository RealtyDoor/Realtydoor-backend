const { literal } = require('../../lib/searchText');
const { PropertyType, ListingType } = require('@prisma/client');
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { paginate } = require('../../utils/pagination');
const { withCache, cacheDel } = require('../../lib/cache');
const CACHE_KEYS = require('../../lib/cacheKeys');
const logger = require('../../lib/logger');
const { recordOwnerReport } = require('../listings/integrity.service');
const { canonicalizeCity, cityAliasQueryGroup } = require('../../lib/cityAlias');
const { LIVE_PARTNER, listingOwnerBlocker } = require('../../lib/partnerStanding');

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;

// 4.14 — "appears in search results". null means searchable: these fields were
// added after 18 listings were already live, and on MongoDB a Prisma default
// is applied only at create time, so those rows have the field MISSING rather
// than set.
//
// The form matters. Verified against the real data: { isSet: false } matches
// all 18, while { isSearchable: null } and { isSearchable: { not: false } }
// each match ZERO — so the intuitive "not explicitly false" filter would have
// emptied search completely.
//
// Scope is deliberate: this gates search and related-listing results only. It
// does NOT affect direct access by slug (a listing can be public-by-link but
// unlisted), the aggregate city counts, or the B2B partner feed.
// Applied as an entry in `AND`, never spread at the top level: searchProperties
// assigns where.OR for the free-text query, which would overwrite a top-level
// OR and silently drop the visibility filter from every keyword search.
const SEARCHABLE = { OR: [{ isSearchable: true }, { isSearchable: { isSet: false } }] };
// Inventory: a sold or rented listing keeps its page but is not offered in search, peers or the homepage.
const { ON_MARKET } = require('./availability.service');

const SORT_MAP = {
  price_asc: { price: 'asc' },
  price_desc: { price: 'desc' },
  newest: { createdAt: 'desc' },
  area_asc: { carpetArea: 'asc' },
};

async function searchProperties(query, skip, limit, page) {
  const where = {
    publishStatus: 'APPROVED',
    isB2BOnly: false,
    AND: [SEARCHABLE, LIVE_PARTNER, ON_MARKET],
  };

  if (query.q) {
    // Plain text, not a pattern: "(" used to be a 500 and "." matched every listing (lib/searchText.js).
    const q = literal(query.q);
    where.OR = [
      { title: { contains: q, mode: 'insensitive' } },
      { description: { contains: q, mode: 'insensitive' } },
      { locality: { contains: q, mode: 'insensitive' } },
    ];
  }
  // Backend gaps handoff, 2026-10-10 (#7C) — OR over the full alias group
  // (Bengaluru/Bangalore/Bangaluru/Banglore all mean the same city), not an
  // exact (even case-insensitive) match — that only covered case, not the
  // genuinely different spellings the data actually holds. Pushed onto
  // where.AND, not where.city directly, since where.OR below is already
  // used for the free-text `q` search on a different field set.
  if (query.city) {
    if (!where.AND) where.AND = [];
    where.AND.push({ OR: cityAliasQueryGroup(query.city).map((v) => ({ city: { equals: literal(v), mode: 'insensitive' } })) });
  }
  if (query.locality) where.locality = { contains: literal(query.locality), mode: 'insensitive' };
  // A made-up value used to reach Prisma and come back as a 500; say what is wrong instead.
  if (query.propertyType) {
    if (!Object.prototype.hasOwnProperty.call(PropertyType, query.propertyType)) throw new ApiError(400, `Unknown propertyType. Use one of: ${Object.keys(PropertyType).join(', ')}`);
    where.propertyType = query.propertyType;
  }
  if (query.listingType) {
    if (!Object.prototype.hasOwnProperty.call(ListingType, query.listingType)) throw new ApiError(400, `Unknown listingType. Use one of: ${Object.keys(ListingType).join(', ')}`);
    where.listingType = query.listingType;
  }
  if (query.bhk) where.bhk = Number(query.bhk);
  if (query.minPrice || query.maxPrice) {
    // RENT/LEASE listings price on monthlyRent, not price — filtering price
    // unconditionally meant a rent search with a price range silently
    // excluded every rental listing (monthlyRent-only rows have price: null).
    const priceField = (query.listingType === 'RENT' || query.listingType === 'LEASE') ? 'monthlyRent' : 'price';
    // Backend gaps handoff, 2026-10-10 (#7B) — always include a `gte`
    // (defaulting to 0) whenever either bound is given. A max-only range
    // ({lte: maxPrice} alone) let listings with no price/monthlyRent at all
    // match, since a missing field isn't excluded the way it would be from
    // a genuinely bounded range — measured against real data, not assumed.
    where[priceField] = { gte: Number(query.minPrice ?? 0) };
    if (query.maxPrice) where[priceField].lte = Number(query.maxPrice);
  }
  if (query.minArea || query.maxArea) {
    where.carpetArea = {};
    if (query.minArea) where.carpetArea.gte = Number(query.minArea);
    if (query.maxArea) where.carpetArea.lte = Number(query.maxArea);
  }
  if (query.furnishing) where.furnishing = query.furnishing;
  if (query.propertyStatus) where.propertyStatus = query.propertyStatus;
  if (query.isVerified !== undefined) where.isVerified = query.isVerified;
  if (query.amenities) {
    // D.2: search both amenities[] AND societyFeatures[] — property must have
    // each selected amenity in at least one of the two arrays
    const selected = query.amenities.split(',').map((a) => a.trim()).filter(Boolean);
    if (!where.AND) where.AND = [];
    selected.forEach((amenity) => {
      where.AND.push({
        OR: [
          { amenities:       { has: amenity } },
          { societyFeatures: { has: amenity } },
        ],
      });
    });
  }

  // Backend gaps handoff, 2026-10-10 (#7A) — a single sort key (especially
  // price/area, with many ties) left paging non-deterministic: the same row
  // could appear on two pages, or never appear at all, as ties got ordered
  // differently between requests (measured against real data: 47 rows /
  // 39 unique across a full paged walk). createdAt desc, then id asc as a
  // hard final tiebreaker, guarantees a total order.
  const orderBy = [SORT_MAP[query.sort] ?? { createdAt: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }];

  const select = {
    id: true, title: true, slug: true, price: true, monthlyRent: true,
    propertyType: true, listingType: true, propertyStatus: true,
    bhk: true, balconies: true, carpetArea: true, locality: true, city: true,
    images: true, coverImageIndex: true, isVerified: true, isFeatured: true, isExclusive: true, isPhysicallyVerified: true, availability: true,
    reraNumber: true, createdAt: true, facing: true, furnishing: true,
    previousPrice: true, priceChange6m: true, unitsLeft: true, viewsThisWeek: true,
    // Used by the property detail page's peer-comparison ("Better/below
    // average" tags for built-up area, age, and floor) — it fetches this
    // same search endpoint for peers and was silently getting undefined
    // for these three without them in the select.
    builtUpArea: true, ageOfProperty: true, floorNumber: true, totalFloors: true,
    // What a card shows for a plot, a new project or a house: size, units, layout, developer, configurations, price range.
    bathrooms: true, plotArea: true, totalUnits: true, landAreaValue: true, landAreaUnit: true, openSpacePct: true,
    developer: true, unitConfigurations: true, priceMax: true, possessionDate: true,
    // Needed for a map view (pins for every result on the listing page)
    // without round-tripping to the per-property detail endpoint.
    latitude: true, longitude: true,
  };

  // Backend gaps handoff, 2026-10-10 (#7D) — for a sort whose key can be
  // genuinely absent (price/area), an unpriced listing has no meaningful
  // position in that order, so it's pushed to a second group (sorted
  // createdAt desc) after every valued row, instead of landing wherever
  // Mongo happens to place a missing field. `total` is always counted
  // against the original, unsplit `where` — this only changes order, not
  // how many results exist.
  const splitField = SORT_SPLIT_FIELD[query.sort];
  if (splitField) {
    const field = splitField === 'price' && (query.listingType === 'RENT' || query.listingType === 'LEASE')
      ? 'monthlyRent' : splitField;

    const valuedWhere   = withValuePresence(where, field, true);
    const unpricedWhere = withValuePresence(where, field, false);
    const unpricedOrderBy = [{ createdAt: 'desc' }, { id: 'asc' }];

    const [total, valuedTotal] = await Promise.all([
      prisma.property.count({ where }),
      prisma.property.count({ where: valuedWhere }),
    ]);

    let data;
    if (skip < valuedTotal) {
      const valuedRows = await prisma.property.findMany({ where: valuedWhere, orderBy, skip, take: limit, select });
      if (valuedRows.length < limit) {
        const unpricedRows = await prisma.property.findMany({
          where: unpricedWhere, orderBy: unpricedOrderBy, skip: 0, take: limit - valuedRows.length, select,
        });
        data = [...valuedRows, ...unpricedRows];
      } else {
        data = valuedRows;
      }
    } else {
      data = await prisma.property.findMany({
        where: unpricedWhere, orderBy: unpricedOrderBy, skip: skip - valuedTotal, take: limit, select,
      });
    }

    return paginate(data, total, page, limit);
  }

  const [data, total] = await prisma.$transaction([
    prisma.property.findMany({ where, orderBy, skip, take: limit, select }),
    prisma.property.count({ where }),
  ]);

  return paginate(data, total, page, limit);
}

const SORT_SPLIT_FIELD = { price_asc: 'price', price_desc: 'price', area_asc: 'carpetArea' };

// Same "OR: [{field: null}, {field: {isSet: false}}]" idiom as SEARCHABLE
// above, for whichever numeric field this sort depends on — Mongo missing
// vs. explicit-null again, same reasoning, different field.
function withValuePresence(where, field, present) {
  const condition = present
    ? { AND: [{ [field]: { not: null } }, { [field]: { isSet: true } }] }
    : { OR: [{ [field]: null }, { [field]: { isSet: false } }] };
  return { ...where, AND: [...(where.AND || []), condition] };
}

// Backend gaps handoff, 2026-10-10 (#7F) — accepts either the slug or the
// raw ObjectId. GET /user/properties/:id/inquiry-sent and notification
// links hand back the property id, not the slug, and that previously 404'd
// here outright (findUnique only ever matched slug). Same
// approved-only/not-B2B-only rules either way — this is not a back door to
// an unpublished or B2B-only listing via its id.
// Microsites spec — a microsite view must NOT count toward the property's
// own viewsThisWeek (spec: "count them separately so listing analytics
// aren't skewed" — decided not to count microsite views at all for now).
// countView defaults to true so the one existing caller (the real property
// detail page) is unaffected.
// Audit Nov 2026 (A2). What the public listing page may see of a Property row. Anything not named here stays on the server:
// listing papers, loan and co-owner details, admin notes and ids, the partner's own map pin, the B2B commission offer.
// A new column must be added to one of the two lists; tests/unit/audit2026_11_access.test.js fails until it is.
const PUBLIC_PROPERTY_FIELDS = [
  'id', 'title', 'slug', 'description', 'availability', 'price', 'previousPrice', 'priceChange6m', 'monthlyRent', 'priceNegotiable',
  'propertyType', 'listingType', 'propertyStatus', 'publishStatus', 'isFeatured', 'isFeaturedProject', 'isExclusive', 'isPhysicallyVerified', 'isSearchable', 'isB2BOnly',
  'bhk', 'bathrooms', 'balconies', 'carpetArea', 'builtUpArea', 'plotArea', 'floorNumber', 'totalFloors', 'ageOfProperty',
  'furnishing', 'facing', 'possessionDate', 'unitsLeft', 'viewsThisWeek', 'developer', 'projectId', 'landAreaValue', 'landAreaUnit',
  'openSpacePct', 'totalUnits', 'unitConfigurations', 'priceMax', 'address', 'locality', 'city', 'state', 'pincode', 'latitude',
  'longitude', 'nearbyLandmarks', 'mapLink', 'mapLinkLatitude', 'mapLinkLongitude', 'locationSource', 'locationVerifiedAt',
  'isVerified', 'verifiedAt', 'reraNumber', 'reraApplicable', 'bankApprovals', 'images', 'videos', 'coverImageIndex', 'floorPlanUrl', 'virtualTourUrl',
  'videoUrl', 'amenities', 'societyFeatures', 'metaTitle', 'metaDescription', 'partnerId', 'createdAt', 'updatedAt', 'facts',
];
const PRIVATE_PROPERTY_FIELDS = [
  'rejectionNote', 'adminEditNote', 'requestedChanges', 'requestedChangesNote', 'changesRequestedAt', 'changesRequestedByAdminId',
  'partnerPinLatitude', 'partnerPinLongitude', 'locationVerifiedByAdminId', 'isMortgaged', 'mortgageLender', 'loanNocStatus',
  'loanNocUrl', 'hasCoOwners', 'documents', 'commissionSplitOffer', 'b2bUrgent', 'availabilityChangedAt', 'adminFacts',
];
function pickPublicProperty(property) {
  const out = {};
  for (const k of PUBLIC_PROPERTY_FIELDS) if (k in property) out[k] = property[k];
  out.partner = property.partner ?? null;
  return out;
}

// `includePrivate` is for server-side callers only (the brochure route reads `documents`); never pass it for a response body.
async function getPropertyByIdOrSlug(idOrSlug, { countView = true, includePrivate = false } = {}) {
  const property = await prisma.property.findFirst({
    where: {
      publishStatus: 'APPROVED',
      ...(OBJECT_ID_RE.test(idOrSlug) ? { OR: [{ slug: idOrSlug }, { id: idOrSlug }] } : { slug: idOrSlug }),
    },
  });
  // isB2BOnly listings must never be reachable by slug — searchProperties
  // already excludes them from the public list, but the direct-fetch path
  // had no equivalent check, so a known/guessed slug could still see one.
  if (!property || property.isB2BOnly) throw new ApiError(404, 'Property not found');

  // Fixed 2026-10-12 — partner is fetched separately rather than via Prisma
  // `include`, which throws "Inconsistent query result" when the required
  // relation can't resolve. Found live: 27 of 59 properties (two separate
  // hard-deleted partner accounts, predating the soft-delete-only
  // convention this codebase relies on everywhere else) currently have a
  // partnerId pointing at nobody — every one of them 500'd this endpoint
  // instead of just rendering without a "Listed by partner" card.
  property.partner = await prisma.user.findUnique({
    where: { id: property.partnerId },
    select: { id: true, name: true, companyName: true, partnerSubType: true, kycStatus: true, profileImageUrl: true, role: true, isSuspended: true, deletedAt: true },
  });
  // Audit Nov 2026 (P2). Not public while the account behind it is suspended, deleted, unverified or gone.
  if (listingOwnerBlocker(property.partner)) throw new ApiError(404, 'Property not found');
  // Used for the check only; not part of the public partner card.
  for (const k of ['role', 'isSuspended', 'deletedAt']) delete property.partner[k];

  // Fire-and-forget — a view counter shouldn't add latency to the page load,
  // and a lost increment under a race is harmless for this metric.
  if (countView) {
    prisma.property.update({
      where: { id: property.id },
      data: { viewsThisWeek: { increment: 1 } },
    }).catch(() => {});
  }

  const [peers, localityInsight] = await Promise.all([
    prisma.property.findMany({
      where: {
        publishStatus: 'APPROVED', isB2BOnly: false,
        city: property.city, propertyType: property.propertyType,
        id: { not: property.id },
        AND: [SEARCHABLE, LIVE_PARTNER, ON_MARKET],
      },
      take: 6,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true, title: true, slug: true, locality: true, city: true, images: true, propertyType: true,
        developer: true, propertyStatus: true, landAreaValue: true, landAreaUnit: true,
        openSpacePct: true, totalUnits: true,
      },
    }),
    property.city && property.locality
      ? prisma.localityInsight.findFirst({
          where: { city: { equals: literal(property.city), mode: 'insensitive' }, locality: { equals: literal(property.locality), mode: 'insensitive' } },
        })
      : null,
  ]);

  // Rating is never partner-self-reported — computed live from real,
  // moderated PropertyReview rows for the main property and every peer in
  // one batched query, rather than N+1 queries or a stored, gameable field.
  const ratingGroups = await prisma.propertyReview.groupBy({
    by: ['propertyId'],
    where: { propertyId: { in: [property.id, ...peers.map((p) => p.id)] }, isApproved: true },
    _avg: { rating: true },
    _count: { rating: true },
  });
  const ratingsById = new Map(ratingGroups.map((g) => [g.propertyId, { avg: g._avg.rating, count: g._count.rating }]));

  // Existing flat shape is returned untouched (nothing that already reads
  // `data.price`, `data.bhk`, `data.partner.companyName`, etc. changes) —
  // `property`/`propertyDetailsComparison`/`localityInsights` are additive,
  // for the new nested contract, built from this same real data.
  return {
    ...(includePrivate ? property : pickPublicProperty(property)),
    projectUnits: await availableProjectUnits(property.projectId),
    property: shapePropertyDetail(property, ratingsById.get(property.id)),
    propertyDetailsComparison: shapeComparison(peers, ratingsById),
    localityInsights: shapeLocalityInsights(property, localityInsight),
  };
}

// Unit inventory, phase 3 (owner, 6 Dec 2026): a buyer sees the units of a builder project that are still available. Only while the
// project itself is approved; only AVAILABLE units (never booked, sold or on hold); only what a buyer needs to choose a unit (no
// ids, no status history, no builder data). null when the listing is not tied to a project, so nothing changes for other listings.
const { BUYER_UNIT_SELECT } = require('../projects/unitFields');
const BUYER_UNITS_MAX = 500;
async function availableProjectUnits(projectId) {
  if (!projectId) return null;
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { publishStatus: true } });
    if (project?.publishStatus !== 'APPROVED') return null;
    const where = { projectId, status: 'AVAILABLE' };
    const [units, total] = await Promise.all([
      prisma.projectUnit.findMany({ where, select: BUYER_UNIT_SELECT, orderBy: [{ tower: 'asc' }, { floorNumber: 'asc' }, { unitNumber: 'asc' }], take: BUYER_UNITS_MAX }),
      prisma.projectUnit.count({ where }),
    ]);
    return { total, units };
  } catch (err) {
    // The page still loads without the unit list.
    logger.warn('[Property] could not read the project units', { projectId, error: err.message });
    return null;
  }
}

// Fields with no backing data anywhere in the schema (parking, legal
// verification, agent experience/designation/stats) are returned as null
// rather than invented — never fabricate numbers for a real listing.
function shapePropertyDetail(property, ratingData) {
  const coverImage = property.images?.[property.coverImageIndex] ?? property.images?.[0] ?? null;
  const pricePerSqft = property.price && property.carpetArea
    ? Math.round(property.price / property.carpetArea) : null;
  const carpetEfficiency = property.carpetArea && property.builtUpArea
    ? Math.round((property.carpetArea / property.builtUpArea) * 100) : null;

  return {
    id: property.id,
    title: property.title,
    propertyType: property.propertyType,
    listingType: property.listingType,
    status: property.publishStatus,

    location: {
      address: property.address,
      locality: property.locality,
      city: property.city,
      state: property.state,
      country: 'India',
      pincode: property.pincode,
    },

    pricing: {
      // One price per listing, so minPrice and maxPrice are equal, except for a new project, where `price` is the starting
      // price and `priceMax` the top of its range.
      minPrice: property.price ?? null,
      maxPrice: property.priceMax ?? property.price ?? null,
      monthlyRent: property.monthlyRent ?? null,
      priceNegotiable: property.priceNegotiable,
      currency: 'INR',
      pricePerSqft,
    },

    configuration: {
      bhk: property.bhk ?? null,
      bathrooms: property.bathrooms ?? null,
      balconies: property.balconies ?? null,
      facing: property.facing ?? null,
      furnishing: property.furnishing ?? null,
    },

    area: {
      carpetArea: property.carpetArea ?? null,
      builtUpArea: property.builtUpArea ?? null,
      plotArea: property.plotArea ?? null,
      carpetEfficiency,
      unit: 'sqft',
    },

    floorDetails: {
      floorNumber: property.floorNumber ?? null,
      totalFloors: property.totalFloors ?? null,
    },

    propertyAge: property.ageOfProperty != null ? { value: property.ageOfProperty, unit: 'years' } : null,

    parking: null, // not modeled on Property today

    // Project-level details — only meaningful for a developer-led project
    // listing (isFeaturedProject); null across the board for a regular
    // single-unit listing that was never given this info.
    projectDetails: {
      developer: property.developer ?? null,
      projectStatus: property.propertyStatus,
      // Computed live from real, moderated PropertyReview rows — never a
      // partner-self-reported number. null when there are no reviews yet.
      rating: ratingData?.avg != null ? Math.round(ratingData.avg * 10) / 10 : null,
      ratingCount: ratingData?.count ?? 0,
      landArea: (property.landAreaValue != null) ? { value: property.landAreaValue, unit: property.landAreaUnit || null } : null,
      openSpace: property.openSpacePct ?? null,
      totalUnits: property.totalUnits ?? null,
    },

    description: property.description,

    media: {
      coverImage,
      images: property.images || [],
      totalImages: property.images?.length || 0,
      videoTour: {
        available: !!(property.videoUrl || property.videos?.length),
        url: property.videoUrl || property.videos?.[0] || null,
      },
      virtualTour: {
        available: !!property.virtualTourUrl,
        url: property.virtualTourUrl || null,
      },
      floorPlanUrl: property.floorPlanUrl || null,
    },

    verification: {
      realtyDoorVerified: property.isVerified,
      // B52 — we only store the RERA registration number, not a separate
      // "this number was checked" flag. A number that merely passes a format
      // check is not verified, so require the admin's own verification flag
      // (isVerified) as well before claiming "RERA Verified" publicly.
      reraVerified: !!property.reraNumber && property.isVerified === true,
      reraNumber: property.reraNumber || null,
      // "Before RERA" listing (6 Dec 2026): the partner said it has no RERA number; buyers see "RERA not applicable".
      reraNotApplicable: property.reraApplicable === false && !property.reraNumber,
      legalVerified: null, // not modeled
      loanApproved: (property.bankApprovals?.length || 0) > 0,
      bankApprovals: property.bankApprovals || [],
    },

    badges: deriveBadges(property),

    amenities: property.amenities || [],
    societyFeatures: property.societyFeatures || [],

    propertyMetrics: {
      carpetEfficiency,
      // unitsRemaining/priceIncreaseLast6Months mirror unitsLeft/priceChange6m,
      // which nothing in this codebase currently writes to — they'll read as
      // null until a real update path exists for them.
      unitsRemaining: property.unitsLeft ?? null,
      weeklyViews: property.viewsThisWeek,
      priceIncreaseLast6Months: property.priceChange6m ?? null,
    },

    agent: {
      id: property.partner?.id ?? null,
      name: property.partner?.name ?? null,
      companyName: property.partner?.companyName ?? null,
      designation: property.partner?.partnerSubType ?? null,
      verified: property.partner?.kycStatus === 'VERIFIED',
      profileImage: property.partner?.profileImageUrl ?? null,
      // experienceYears, rating, statistics: not modeled on the partner
      // profile today — real partner ratings exist (Lead.buyerRating,
      // surfaced via GET /partner/ratings) but aren't joined into this
      // public response.
    },

    timestamps: { createdAt: property.createdAt, updatedAt: property.updatedAt },
  };
}

function deriveBadges(property) {
  const badges = [];
  if (property.isExclusive) badges.push('EXCLUSIVE');
  if (property.isFeatured) badges.push('FEATURED');
  if (property.isVerified) badges.push('REALTYDOOR_VERIFIED');
  if (property.bankApprovals?.length > 0) badges.push('BANK_APPROVED');
  return badges;
}

// Built from the same peer listings the current property page already fetches
// client-side for its own comparison logic — reshaped, not duplicated.
// developer/rating/landArea/openSpace/totalUnits come from Property's own
// project-level fields (added specifically for this) — null on a regular
// single-unit listing that was never given project details, same as any
// other optional field, not a placeholder.
function shapeComparison(peers, ratingsById) {
  if (!peers.length) return null;
  return {
    title: 'Similar Properties',
    properties: peers.map((p) => {
      const r = ratingsById.get(p.id);
      return {
        id: p.id,
        name: p.title,
        slug: p.slug,
        location: { locality: p.locality, city: p.city },
        image: p.images?.[0] || null,
        basicInformation: {
          developer: p.developer ?? null,
          projectStatus: p.propertyStatus,
          // Computed from real PropertyReview rows, same as the main property.
          rating: r?.avg != null ? Math.round(r.avg * 10) / 10 : null,
          ratingCount: r?.count ?? 0,
          propertyType: p.propertyType,
          landArea: (p.landAreaValue != null) ? { value: p.landAreaValue, unit: p.landAreaUnit || null } : null,
          openSpace: p.openSpacePct ?? null,
          totalUnits: p.totalUnits ?? null,
        },
      };
    }),
  };
}

// Reuses the real, already-working LocalityInsight model (the same one
// powering the existing locality-insights panel) — remapped field names,
// not a second parallel data source. Returns null when no admin-curated
// row exists for this city/locality yet, same fallback as today.
function shapeLocalityInsights(property, insight) {
  if (!insight) return null;
  return {
    locality: insight.locality,
    lastUpdated: insight.dataAsOfDate,
    market: {
      averagePrice: Math.round(insight.avgPricePerSqftPaise / 100),
      currency: 'INR',
      priceUnit: 'sqft',
      oneYearAppreciation: insight.priceTrends?.growth?.oneYear ?? null,
      rentYield: insight.avgRentYieldPct ?? null,
      estimatedMonthlyRent: insight.avgRentPerMonthPaise ? Math.round(insight.avgRentPerMonthPaise / 100) : null,
    },
    // We only store landmark names (Property.nearbyLandmarks), never
    // distance/travel-time/status per landmark, so those fields are omitted
    // rather than invented.
    nearbyPlaces: (property.nearbyLandmarks || []).map((name) => ({ name })),
  };
}

async function createProperty(data, partnerId) {
  const slug = data.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '') + '-' + Date.now();

  if (!data.facing) data.facing = 'East';
  if (!data.furnishing) data.furnishing = 'Unfurnished';
  // Backend gaps handoff, 2026-10-10 (#7C) — canonicalized at the one
  // place every new listing's city is written, so the data stops drifting
  // further while scripts/canonicalizeCityNames.js cleans up what's
  // already there.
  if (data.city) data.city = canonicalizeCity(data.city);

  // 4.6 — a stored mapLink without its parsed coordinates would describe
  // nothing, so they are derived wherever mapLink is written.
  const { withMapLinkCoords } = require('../listings/location.service');

  const property = await prisma.property.create({
    data: { ...withMapLinkCoords(data), slug, partnerId, publishStatus: 'PENDING_APPROVAL' },
  });

  // 4.4 — submission is the moment a duplicate becomes detectable, so the
  // conflict check runs here rather than waiting for an admin to ask. Required
  // lazily to avoid a circular import, and a detector failure is logged rather
  // than propagated: a transient problem finding conflicts must not reject a
  // listing the partner has legitimately submitted. Admin can re-run it on
  // demand via POST /admin/properties/:id/detect-conflicts.
  try {
    const { detectConflicts } = require('../listings/integrity.service');
    await detectConflicts(property.id);
  } catch (err) {
    logger.error('[createProperty] conflict detection failed', { propertyId: property.id, error: err.message });
  }

  return property;
}

// Compares a submitted patch against the stored row and returns only the
// fields that actually differ, as { field: { before, after } }.
//
// Values are JSON-encoded because a property carries arrays (amenities,
// images, nearbyLandmarks) and nullable scalars. Comparing those with String()
// would report [] and [''] as equal and lose the difference between null and
// an empty string, so the diff would silently drop real edits.
function diffProperty(property, data) {
  const changes = {};
  for (const [field, after] of Object.entries(data)) {
    const beforeJson = JSON.stringify(property[field] ?? null);
    const afterJson = JSON.stringify(after ?? null);
    if (beforeJson !== afterJson) changes[field] = { before: beforeJson, after: afterJson };
  }
  return changes;
}

// Docs 4.8 — a partner editing a LIVE listing no longer writes to the
// property. Previously the edit applied immediately and flipped the listing
// back to PENDING_APPROVAL, which took the approved version dark along with
// the unreviewed one, and left no record of what changed (PropertyEditLog was
// only written for admin edits). Now the live listing is left exactly as it
// is and the diff waits in a PropertyChangeRequest for an admin decision.
//
// Edits to a listing that is not live still apply directly — there is nothing
// published to protect.
async function updateProperty(id, partnerId, data) {
  const property = await prisma.property.findUnique({ where: { id } });
  if (!property) throw new ApiError(404, 'Property not found');
  if (property.partnerId !== partnerId) throw new ApiError(403, 'Not your listing');

  // Audit Nov 2026 (P15). An archived listing was taken down by an admin; it is not the partner's to change.
  if (property.publishStatus === 'ARCHIVED') throw new ApiError(400, 'This listing is archived. Contact support to bring it back.', { code: 'LISTING_ARCHIVED' });

  const FORBIDDEN = ['publishStatus', 'isVerified', 'isPhysicallyVerified', 'partnerId'];
  FORBIDDEN.forEach((f) => delete data[f]);
  if (data.city) data.city = canonicalizeCity(data.city);

  // Photos and videos can be removed or reordered here, never added by link: a new file has to be uploaded to the listing.
  // On a live listing an uploaded file waits in the pending change request (Audit Nov 2026, P3), so those count as uploaded too.
  const pending = property.publishStatus === 'APPROVED'
    ? await prisma.propertyChangeRequest.findFirst({ where: { propertyId: id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } })
    : null;
  const waiting = pendingUploads(property, pending);
  for (const field of ['images', 'videos']) {
    const known = [...(property[field] || []), ...waiting[field]];
    if (data[field] && data[field].some((u) => !known.includes(u))) {
      throw new ApiError(400, `You can only remove or reorder the ${field} already on this listing. Upload new files instead.`);
    }
  }

  if (property.publishStatus === 'APPROVED') {
    // A new edit replaces the pending one, but files uploaded since the last review are not thrown away with it.
    for (const field of MEDIA_FIELDS) {
      if (!waiting[field].length) continue;
      const base = data[field] ?? property[field] ?? [];
      const have = new Set(base.map(mediaKey));
      data[field] = [...base, ...waiting[field].filter((x) => !have.has(mediaKey(x)))];
    }
    const changes = diffProperty(property, data);
    const fieldCount = Object.keys(changes).length;
    if (!fieldCount) {
      return { property, changeRequest: null, message: 'No changes to review' };
    }

    // Only the newest pending edit is reviewable. Older ones are marked
    // SUPERSEDED rather than deleted, so the partner's edit history stays
    // auditable and the admin queue never shows two competing diffs for the
    // same listing.
    const [, changeRequest] = await prisma.$transaction([
      prisma.propertyChangeRequest.updateMany({
        where: { propertyId: id, status: 'PENDING' },
        data: { status: 'SUPERSEDED' },
      }),
      prisma.propertyChangeRequest.create({
        data: { propertyId: id, partnerId, changes, fieldCount },
      }),
    ]);

    return { property, changeRequest, message: 'Changes submitted for admin review. Your listing stays live until they are reviewed.' };
  }

  // 4.15 — editing a listing that is sitting on a change checklist resubmits
  // it. The partner has acted on the feedback, so it belongs back in the
  // review queue and the old checklist no longer applies. Without this the
  // listing would stay in CHANGES_REQUESTED forever, invisible to buyers and
  // absent from the admin's pending queue.
  // Audit Nov 2026 (P15). A rejected listing that the partner has edited goes back to review too. Before this it stayed
  // REJECTED for ever: editable, but with no way to be looked at again. The rejection note is kept for the reviewer.
  const resubmitting = ['CHANGES_REQUESTED', 'REJECTED'].includes(property.publishStatus);
  if (resubmitting) {
    data.publishStatus = 'PENDING_APPROVAL';
    data.requestedChanges = [];
    data.requestedChangesNote = null;
    data.changesRequestedAt = null;
    data.changesRequestedByAdminId = null;
  }

  const { withMapLinkCoords } = require('../listings/location.service');
  const updated = await prisma.property.update({ where: { id }, data: withMapLinkCoords(data) });
  return {
    property: updated,
    changeRequest: null,
    message: resubmitting
      ? 'Changes saved and resubmitted for review'
      : 'Listing updated',
  };
}

async function getFeaturedProperties() {
  return withCache(CACHE_KEYS.FEATURED_PROPERTIES, 600, () => prisma.property.findMany({
    // Audit Nov 2026 (P2, P16): the homepage follows the same rules as search.
    where: { publishStatus: 'APPROVED', isFeatured: true, isB2BOnly: false, AND: [SEARCHABLE, LIVE_PARTNER, ON_MARKET] },
    take: 12,
    orderBy: { createdAt: 'desc' },
    select: {
      id: true, title: true, slug: true, price: true, monthlyRent: true,
      propertyType: true, listingType: true, bhk: true, balconies: true, locality: true, city: true,
      images: true, coverImageIndex: true, isVerified: true, isExclusive: true, isPhysicallyVerified: true, facing: true, furnishing: true,
      previousPrice: true, priceChange6m: true, unitsLeft: true, viewsThisWeek: true,
      latitude: true, longitude: true,
    },
  }));
}

// Audit Nov 2026 (P3). A new photo, video or document used to go straight onto a live listing, while a text edit waited
// for an admin. Now a file added to an APPROVED listing joins the pending change request (or opens one) and is public only
// after review. A listing that is not live still takes the file directly: there is nothing published to protect.
const MEDIA_FIELDS = ['images', 'videos', 'documents'];
const MEDIA_CAPS = { images: 30, videos: 10, documents: 20 };
const mediaKey = (x) => (x && typeof x === 'object' ? x.url : x);

function decodeJson(v) {
  if (v == null) return null;
  try { return JSON.parse(v); } catch { return null; }
}

// Files sitting in a pending change request that are not on the live listing yet, per media field.
function pendingUploads(property, pending) {
  const out = { images: [], videos: [], documents: [] };
  if (!pending) return out;
  for (const field of MEDIA_FIELDS) {
    const after = decodeJson(pending.changes?.[field]?.after);
    if (!Array.isArray(after)) continue;
    const live = new Set((property[field] || []).map(mediaKey));
    out[field] = after.filter((x) => !live.has(mediaKey(x)));
  }
  return out;
}

async function addMedia(id, partnerId, field, items) {
  const property = await prisma.property.findUnique({ where: { id } });
  if (!property) throw new ApiError(404, 'Property not found');
  if (property.partnerId !== partnerId) throw new ApiError(403, 'Not your listing');
  if (property.publishStatus === 'ARCHIVED') throw new ApiError(400, 'This listing is archived');

  const live = property.publishStatus === 'APPROVED';
  const pending = live
    ? await prisma.propertyChangeRequest.findFirst({ where: { propertyId: id, status: 'PENDING' }, orderBy: { createdAt: 'desc' } })
    : null;
  // What the listing would hold after this upload: the pending version of the field when there is one, else what is live.
  const pendingAfter = decodeJson(pending?.changes?.[field]?.after);
  const current = Array.isArray(pendingAfter) ? pendingAfter : (property[field] || []);
  if (current.length + items.length > MEDIA_CAPS[field]) {
    throw new ApiError(400, `A listing can hold at most ${MEDIA_CAPS[field]} ${field}. Remove some before adding more.`, { code: 'LISTING_MEDIA_LIMIT' });
  }

  if (!live) {
    return prisma.property.update({ where: { id }, data: { [field]: { push: items } } });
  }

  const changes = {
    ...(pending?.changes || {}),
    [field]: { before: JSON.stringify(property[field] ?? null), after: JSON.stringify([...current, ...items]) },
  };
  const fieldCount = Object.keys(changes).length;
  // Conditional on PENDING: if an admin decided the request in the meantime, open a new one rather than edit a closed one.
  const merged = pending
    ? await prisma.propertyChangeRequest.updateMany({ where: { id: pending.id, status: 'PENDING' }, data: { changes, fieldCount } })
    : { count: 0 };
  if (!merged.count) {
    await prisma.propertyChangeRequest.create({
      data: {
        propertyId: id, partnerId, fieldCount: 1,
        changes: { [field]: { before: JSON.stringify(property[field] ?? null), after: JSON.stringify([...(property[field] || []), ...items]) } },
      },
    });
  }
  return { ...property, pendingReview: true };
}

async function addImages(id, partnerId, urls) {
  return addMedia(id, partnerId, 'images', urls);
}

async function addVideos(id, partnerId, urls) {
  return addMedia(id, partnerId, 'videos', urls);
}

async function addDocuments(id, partnerId, files) {
  const docs = files.map((f) => ({
    name: f.originalname,
    url: f.path,
    uploadedAt: new Date().toISOString(),
  }));
  return addMedia(id, partnerId, 'documents', docs);
}

async function getPropertyEditLogs(propertyId, partnerId) {
  const property = await prisma.property.findFirst({ where: { id: propertyId, partnerId } });
  if (!property) throw new ApiError(404, 'Property not found');
  return prisma.propertyEditLog.findMany({
    where: { propertyId },
    orderBy: { editedAt: 'desc' },
  });
}

async function getConstructionUpdates(propertyId) {
  const property = await prisma.property.findFirst({
    where: { id: propertyId, publishStatus: 'APPROVED', isB2BOnly: false, ...LIVE_PARTNER },
    select: { id: true },
  });
  if (!property) throw new ApiError(404, 'Property not found');
  return prisma.constructionUpdate.findMany({
    where: { propertyId },
    orderBy: { postedAt: 'desc' },
  });
}

// R27 — public (the real owner may have no account), so this both logs a
// ContactMessage for the general admin inbox AND opens a ListingConflict
// (deduped against any already-OPEN one) so it also surfaces directly on
// the admin Conflicts screen, where integrity issues are actually reviewed
// rather than mixed in with support-ticket-style inbox traffic.
async function reportUnauthorizedListing(propertyId, { reporterName, reporterEmail, reporterPhone, message }) {
  const property = await prisma.property.findUnique({ where: { id: propertyId }, select: { id: true, title: true } });
  if (!property) throw new ApiError(404, 'Property not found');

  const contactMessage = await prisma.contactMessage.create({
    data: {
      name: reporterName, email: reporterEmail || null, phone: reporterPhone || null,
      subject: `Unauthorized listing report: "${property.title}"`,
      message,
      source: 'LISTING_REPORT',
    },
  });

  const { conflictCreated, conflictId } = await recordOwnerReport(propertyId, {
    reporterName, reporterContact: reporterEmail || reporterPhone, message,
  });

  return { contactMessageId: contactMessage.id, conflictCreated, conflictId };
}

async function addConstructionUpdate(propertyId, partnerId, data) {
  const property = await prisma.property.findFirst({ where: { id: propertyId, partnerId } });
  if (!property) throw new ApiError(404, 'Property not found');
  if (property.propertyStatus !== 'UNDER_CONSTRUCTION') {
    throw new ApiError(400, 'Construction updates are only for under-construction properties');
  }
  return prisma.constructionUpdate.create({ data: { ...data, propertyId } });
}

module.exports = {
  PUBLIC_PROPERTY_FIELDS, PRIVATE_PROPERTY_FIELDS,
  searchProperties, getPropertyByIdOrSlug, createProperty, updateProperty, getFeaturedProperties,
  addImages, addVideos, addDocuments, getPropertyEditLogs,
  getConstructionUpdates, addConstructionUpdate, reportUnauthorizedListing,
};
