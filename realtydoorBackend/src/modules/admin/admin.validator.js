const { z } = require('zod');
const { tidyLocality } = require('../../lib/localityName');
const { objectId, roleEnum, userStatusEnum } = require('../../utils/validators');
const { phoneField } = require('../../lib/phoneUtils');
const { ADMIN_PERMISSION_SCOPES, ADMIN_STAFF_ROLES } = require('../../utils/adminPermissions');
const { DROP_REASON_CODES } = require('../../lib/leadHygiene');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. Every answer signs
// private file links of our bucket, so a private link typed into a free-text or free-link field here came back (to the admin, and
// for listings, services and team members to the public) as a fresh signed link that anyone could keep renewing. Typed text and
// typed links never need to be one. Left unchecked on purpose, because they hold real private uploads the server wrote:
// updateVideoTourSchema.videoUrl (the video-tours/ upload, which the admin form sends back on every update) and
// resolveTicketSchema.resolutionUrls (ticket evidence). Listing images/videos stay as in properties.validator.js.
const np = (schema) => schema.refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

// GET /admin/users — previously req.query went straight to getAllUsers with
// no validation at all, so `status`/`isNRI` were silently ignored (the
// service only ever read `role`/`search`) rather than rejected or applied.
// isNRI is 'true'/'false' as a query string, not a real boolean — z.coerce.
// boolean() would treat ANY non-empty string (including the literal text
// "false") as true, which is exactly wrong here.
const getUsersQuerySchema = z.object({
  role: roleEnum.optional(),
  status: userStatusEnum.optional(),
  isNRI: z.enum(['true', 'false']).transform((v) => v === 'true').optional(),
  search: z.string().trim().min(1).max(100).optional(),
});

// 6.4a — admin logs a lead that came in off-platform. Either propertyId (a
// live listing) or propertyInterest (free text, when the property isn't
// listed) must be present; refined below rather than made mutually exclusive,
// since an admin may legitimately have both a listing and extra context.
const createLeadSchema = z.object({
  buyerName:        np(z.string().min(2).max(100)),
  buyerPhone:       phoneField,
  buyerEmail:       z.string().email().optional(),
  source:           z.enum(['PHONE', 'WALK_IN', 'REFERRAL', 'EMAIL', 'OTHER']),
  // The campaign this lead came from. A lead with a campaign is the only kind the automatic picker assigns, in rotation.
  campaign:         np(z.string().trim().min(2).max(60)).optional(),
  propertyId:       objectId.optional(),
  propertyInterest: np(z.string().max(300)).optional(),
  // backend-work-still-open.md #3 — required when propertyId is absent, so
  // commission.service.js's rate-card resolution has a city to look up a
  // city-level card against. Accepted but unused when propertyId IS given
  // (the real listing's own city always wins there).
  city:             np(z.string().min(2).max(100)).optional(),
  budget:           np(z.string().max(100)).optional(),
  note:             np(z.string().max(1000)).optional(),
  partnerId:        objectId.optional(),
  // docs-backend-gaps-handoff.md #4 — admin is attesting consent on behalf of
  // a buyer who never interacted with the platform directly, same as the
  // partner self-sourced path. Must be the literal boolean true, not merely
  // truthy — a checkbox that was left unchecked.
  consent: z.literal(true, { errorMap: () => ({ message: 'Buyer consent is required to log this lead' }) }),
}).refine((d) => d.propertyId || d.propertyInterest, {
  message: 'Provide either propertyId (a live listing) or propertyInterest (free text)',
  path: ['propertyId'],
}).refine((d) => d.propertyId || d.city, {
  message: 'city is required when propertyId is not given, so a rate card can be looked up',
  path: ['city'],
});

const confirmLeadSchema = z.object({
  partnerId: objectId.optional(),
});

const rejectLeadSchema = z.object({
  reason: np(z.string().min(5, 'Please provide a meaningful reason (min 5 characters)').max(500)),
  reasonCode: z.enum(DROP_REASON_CODES).optional(),
});

const assignLeadSchema = z.object({
  partnerId: objectId,
  // Needed to move a lead off a partner who already has a site visit booked (the visit is cancelled).
  reason: np(z.string().trim().max(500)).optional(),
});

const rejectPropertySchema = z.object({
  // B122 — either a canned reason, a free-text note, or both; the service joins them.
  reason: np(z.string().min(3).max(200)).optional(),
  note: np(z.string().min(5, 'Rejection note must be at least 5 characters').max(500)).optional(),
}).refine((d) => d.reason || d.note, { message: 'Give a reason or a note for the rejection' });

const verifyKycSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT'], {
    errorMap: () => ({ message: 'action must be APPROVE or REJECT' }),
  }),
  note: np(z.string().min(5).max(500)).optional(),
}).refine(
  (data) => data.action === 'APPROVE' || !!data.note,
  { message: 'Rejection note is required when rejecting KYC', path: ['note'] }
);

const updateLoanStatusSchema = z.object({
  status: z.enum([
    'DOCUMENTS_PENDING', 'DOCUMENTS_SUBMITTED', 'DOCUMENTS_VERIFIED',
    'SENT_TO_BANK', 'AWAITING_SANCTION', 'SANCTIONED', 'DISBURSED', 'REJECTED',
  ], { errorMap: () => ({ message: 'Invalid loan status' }) }),
  adminNote: np(z.string().max(1000)).optional(),
  // B129 — optional reason shown to the buyer when status is REJECTED. Stored as
  // the transition's note (statusHistory / adminNote) and put in the notification.
  rejectionReason: np(z.string().max(1000)).optional(),
  // B61 — what the bank actually sanctioned (paise). Omitted = the requested amount, as before.
  sanctionedAmountPaise: z.number().positive().optional(),
  interestRatePct:   z.number().positive().max(100).optional(),
  tenureMonths:      z.number().int().positive().optional(),
  emiPaise:          z.number().int().positive().optional(),
  sanctionLetterUrl: np(z.string().url()).optional(),
});

const changeUserRoleSchema = z.object({
  role: roleEnum,
});

// 4.14 — the visibility choice on the approve modal. All optional, so an
// approve with no body keeps the previous behaviour: public and searchable,
// not featured.
const approvePropertySchema = z.object({
  visibility: z.object({
    searchable:       z.boolean().optional(),
    homepageFeatured: z.boolean().optional(),
  }).optional(),
}).optional().prefault({});

// 4.15 — the checklist of fixes. At least one item, because a change request
// with nothing in it tells the partner nothing.
const requestPropertyChangesSchema = z.object({
  items: z.array(np(z.string().min(3, 'Each item must be at least 3 characters').max(300)))
    .min(1, 'At least one requested change is required')
    .max(20, 'At most 20 requested changes'),
  note: np(z.string().max(1000)).optional(),
});

// R9 — the checklist of specific documents admin wants. dueInDays is
// optional and purely informational, not enforced server-side.
const requestKycDocumentsSchema = z.object({
  items: z.array(np(z.string().min(3, 'Each item must be at least 3 characters').max(300)))
    .min(1, 'At least one requested document is required')
    .max(20, 'At most 20 requested documents'),
  note: np(z.string().max(1000)).optional(),
  dueInDays: z.number().int().positive().max(90).optional(),
});

// Admin edit of a listing: every field a listing has, typed. Unknown or protected fields (partnerId, slug, id, counters,
// timestamps) are rejected rather than passed through. `null` clears an optional field; required ones cannot be cleared.
const url = z.string().url().max(2000);
const link = np(url); // a typed link (not a photo or video upload)
const posNum = z.number().positive();
const posInt = z.number().int().positive();
const nonNegInt = z.number().int().min(0);
const list = (max, itemMax) => z.array(np(z.string().trim().min(1).max(itemMax))).max(max);

// Facts kept from onboarding (10 Dec 2026): { type, items: [{ key, value }] }. Admin only; partners cannot write them.
const factsSchema = z.object({
  type: z.string().trim().max(40),
  items: z.array(z.object({ key: z.string().trim().min(1).max(60), value: z.string().trim().min(1).max(2000) })).max(60),
}).nullable();
const editPropertySchema = z.object({
  facts:           factsSchema,
  adminFacts:      factsSchema,
  // basics
  title:           np(z.string().min(5).max(200)),
  description:     np(z.string().min(20).max(5000)),
  price:           posNum.nullable(),
  previousPrice:   posInt.nullable(),
  monthlyRent:     posNum.nullable(),
  priceNegotiable: z.boolean(),
  propertyType:    z.enum(['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP', 'INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL', 'NEW_PROJECT']),
  listingType:     z.enum(['SALE', 'RENT', 'LEASE']),
  propertyStatus:  z.enum(['PRE_LAUNCH', 'READY_TO_MOVE', 'UNDER_CONSTRUCTION', 'SOLD', 'RENTED']),
  publishStatus:   z.enum(['PENDING_APPROVAL', 'APPROVED', 'REJECTED']),
  rejectionNote:   np(z.string().max(500)).nullable(),
  adminEditNote:   np(z.string().max(1000)).nullable(),
  // specs
  bhk:             z.number().int().min(1).max(10).nullable(),
  bathrooms:       nonNegInt.nullable(),
  balconies:       nonNegInt.nullable(),
  carpetArea:      posNum.nullable(),
  builtUpArea:     posNum.nullable(),
  plotArea:        posNum.nullable(),
  floorNumber:     nonNegInt.nullable(),
  totalFloors:     posInt.nullable(),
  ageOfProperty:   nonNegInt.nullable(),
  furnishing:      np(z.string().max(50)).nullable(),
  facing:          np(z.string().max(50)).nullable(),
  possessionDate:  z.string().datetime().nullable(),
  unitsLeft:       nonNegInt.nullable(),
  developer:       np(z.string().max(200)).nullable(),
  landAreaValue:   posNum.nullable(),
  landAreaUnit:    np(z.string().max(20)).nullable(),
  openSpacePct:    z.number().int().min(0).max(100).nullable(),
  totalUnits:      posInt.nullable(),
  unitConfigurations: list(30, 80),
  priceMax:        posNum.nullable(),
  // location
  address:         np(z.string().min(5).max(500)),
  locality:        np(z.string().min(2).max(120)).transform(tidyLocality),
  city:            np(z.string().min(2).max(100)),
  state:           np(z.string().min(2).max(100)),
  pincode:         z.string().regex(/^\d{6}$/, 'Pincode must be 6 digits'),
  latitude:        z.number().min(-90).max(90).nullable(),
  longitude:       z.number().min(-180).max(180).nullable(),
  nearbyLandmarks: list(30, 120),
  mapLink:         np(z.string().max(2000)).nullable(),
  // compliance
  reraNumber:      np(z.string().max(100)).nullable(),
  bankApprovals:   list(30, 80),
  isMortgaged:     z.boolean().nullable(),
  mortgageLender:  np(z.string().max(200)).nullable(),
  loanNocStatus:   z.enum(['NOT_REQUIRED', 'PENDING', 'RECEIVED', 'REJECTED']).nullable(),
  loanNocUrl:      link.nullable(),
  hasCoOwners:     z.boolean().nullable(),
  // media
  images:          z.array(url).max(30),
  videos:          z.array(url).max(10),
  coverImageIndex: nonNegInt,
  floorPlanUrl:    link.nullable(),
  virtualTourUrl:  link.nullable(),
  videoUrl:        link.nullable(),
  // lists and search
  amenities:       list(60, 80),
  societyFeatures: list(60, 80),
  metaTitle:       np(z.string().max(60)).nullable(),
  metaDescription: np(z.string().max(160)).nullable(),
  // admin flags
  isFeatured:        z.boolean(),
  isFeaturedProject: z.boolean(),
  isExclusive:       z.boolean().nullable(),
  isPhysicallyVerified: z.boolean().nullable(),
  isSearchable:      z.boolean().nullable(),
  isVerified:        z.boolean(),
  isB2BOnly:         z.boolean(),
  b2bUrgent:         z.boolean(),
  commissionSplitOffer: np(z.string().max(200)).nullable(),
}).partial().strict().refine(
  (data) => Object.keys(data).length > 0,
  { message: 'At least one field must be provided' },
).refine(
  (data) => !data.images || data.coverImageIndex === undefined || data.coverImageIndex < Math.max(data.images.length, 1),
  { message: 'Cover photo must be one of the photos', path: ['coverImageIndex'] },
);

const updateTicketSchema = z.object({
  status:      z.enum(['OPEN', 'IN_PROGRESS', 'RESOLVED']).optional(),
  vendorName:  np(z.string().min(2).max(100)).optional(),
  vendorPhone: z.string().min(5).max(20).optional(),
}).refine(
  (d) => d.status !== undefined || d.vendorName !== undefined || d.vendorPhone !== undefined,
  { message: 'At least one of status, vendorName, or vendorPhone must be provided' },
);

// 7.2 — a real vendor dispatch, distinct from updateTicketSchema's free-text
// quick edit above.
const dispatchTicketSchema = z.object({
  vendorId: z.string().min(1),
  scheduledSlot: z.string().datetime().optional(),
  tenantContactName: np(z.string().min(2).max(100)).optional(),
  tenantContactPhone: z.string().min(5).max(20).optional(),
  quotedChargeAmount: z.number().min(0).optional(),
});

// 7.5
const resolveTicketSchema = z.object({
  resolutionUrls: z.array(z.string().url()).max(10).optional(),
  visitCharge: z.number().min(0).optional(),
  partsCharge: z.number().min(0).optional(),
  note: np(z.string().max(1000)).optional(),
});

// 7.8
const linkTicketToDealSchema = z.object({
  leadId: z.string().min(1),
});

const SERVICE_CATEGORIES = ['MAINTENANCE', 'CONSTRUCTION', 'LEGAL', 'LOAN', 'VALUATION'];

const createServiceSchema = z.object({
  name:        np(z.string().min(2).max(100)),
  shortDesc:   np(z.string().min(5).max(200)),
  description: np(z.string().min(10).max(5000)),
  price:       z.number().positive(),
  category:    z.enum(SERVICE_CATEGORIES),
  features:    z.array(np(z.string().min(1))).min(1).max(20),
  isActive:    z.boolean().default(true),
  sortOrder:   z.number().int().min(0).default(0),
  imageUrl:    np(z.string().url()).optional(),
});

const updateServiceSchema = z.object({
  name:        np(z.string().min(2).max(100)).optional(),
  shortDesc:   np(z.string().min(5).max(200)).optional(),
  description: np(z.string().min(10).max(5000)).optional(),
  price:       z.number().positive().optional(),
  category:    z.enum(SERVICE_CATEGORIES).optional(),
  features:    z.array(np(z.string().min(1))).min(1).max(20).optional(),
  isActive:    z.boolean().optional(),
  sortOrder:   z.number().int().min(0).optional(),
  imageUrl:    np(z.string().url()).optional(),
}).refine(
  (data) => Object.keys(data).length > 0,
  { message: 'At least one field must be provided' },
);

const verifyDocumentSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT'], {
    errorMap: () => ({ message: 'action must be APPROVE or REJECT' }),
  }),
  note: np(z.string().min(5).max(500)).optional(),
}).refine(
  (d) => d.action === 'APPROVE' || !!d.note,
  { message: 'Rejection note is required when rejecting a document', path: ['note'] },
);

const createTeamMemberSchema = z.object({
  name:      np(z.string().min(2).max(100)),
  title:     np(z.string().min(2).max(100)),
  email:     z.string().email().optional(),
  phone:     np(z.string()).optional(),
  avatarUrl: np(z.string().url()).optional(),
  isActive:  z.boolean().default(true),
  sortOrder: z.number().int().min(0).default(0),
});

const updateTeamMemberSchema = z.object({
  name:      np(z.string().min(2).max(100)).optional(),
  title:     np(z.string().min(2).max(100)).optional(),
  email:     z.string().email().optional(),
  phone:     np(z.string()).optional(),
  avatarUrl: np(z.string().url()).optional(),
  isActive:  z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
}).refine(
  (d) => Object.keys(d).length > 0,
  { message: 'At least one field must be provided' },
);

const createVendorSchema = z.object({
  name:     np(z.string().min(2).max(100)),
  phone:    z.string().min(5).max(20),
  email:    z.string().email().optional(),
  category: z.enum(['PLUMBING', 'ELECTRICAL', 'PAINTING', 'GENERAL', 'CARPENTRY', 'OTHER']),
  city:     np(z.string().max(100)).optional(),
  notes:    np(z.string().max(500)).optional(),
  // 7.1 — the vendor's base location, for the directory's distance column.
  latitude:  z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
});

const updateVendorSchema = z.object({
  name:     np(z.string().min(2).max(100)).optional(),
  phone:    z.string().min(5).max(20).optional(),
  email:    z.string().email().optional(),
  category: z.enum(['PLUMBING', 'ELECTRICAL', 'PAINTING', 'GENERAL', 'CARPENTRY', 'OTHER']).optional(),
  city:     np(z.string().max(100)).optional(),
  notes:    np(z.string().max(500)).optional(),
  isActive: z.boolean().optional(),
  latitude:  z.number().min(-90).max(90).optional(),
  longitude: z.number().min(-180).max(180).optional(),
}).refine(
  (d) => Object.keys(d).length > 0,
  { message: 'At least one field must be provided' },
);

// 16.x
const createStaffMemberSchema = z.object({
  staffRole: z.enum(ADMIN_STAFF_ROLES),
  permissions: z.array(z.enum(ADMIN_PERMISSION_SCOPES)).optional(),
});

const updateStaffPermissionsSchema = z.object({
  staffRole: z.enum(ADMIN_STAFF_ROLES).nullable().optional(),
  permissions: z.array(z.enum(ADMIN_PERMISSION_SCOPES)).optional(),
}).refine(
  (d) => d.staffRole !== undefined || d.permissions !== undefined,
  { message: 'At least one of staffRole or permissions must be provided' },
);

// 7.1 — a vendor's recurring weekly availability window.
const TIME_HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const addVendorAvailabilitySchema = z.object({
  dayOfWeek: z.number().int().min(0).max(6),
  startTime: z.string().regex(TIME_HHMM, 'startTime must be HH:mm, 24-hour'),
  endTime:   z.string().regex(TIME_HHMM, 'endTime must be HH:mm, 24-hour'),
}).refine((d) => d.startTime < d.endTime, { message: 'endTime must be after startTime', path: ['endTime'] });

const adminResolveDisputeSchema = z.object({
  status:    z.enum(['UNDER_REVIEW', 'RESOLVED', 'CLOSED']).optional(),
  adminNote: np(z.string().min(5).max(1000)).optional(),
}).refine(
  (d) => d.status !== undefined || d.adminNote !== undefined,
  { message: 'At least one of status or adminNote must be provided' },
);

const moderateReviewSchema = z.object({
  action: z.enum(['APPROVE', 'REJECT'], {
    errorMap: () => ({ message: 'action must be APPROVE or REJECT' }),
  }),
});

const updateVideoTourSchema = z.object({
  assignedTo:  objectId.optional(),
  videoUrl:    z.string().url().optional(),
  scheduledAt: z.string().datetime().optional(),
  adminNote:   np(z.string().max(500)).optional(),
  status:      z.enum(['PENDING', 'ASSIGNED', 'COMPLETED']).optional(),
}).refine(
  (d) => Object.values(d).some((v) => v !== undefined),
  { message: 'At least one field must be provided' },
);

// backend-work-still-open.md #7 — typed routing-rule CRUD (the handoff
// doc's explicit storage-shape decision). entityType decides which
// condition fields are meaningful and which target is required;
// everything else is left loose (admin can over-specify, it's just
// never checked against that entityType in practice).
const routingRuleFields = {
  entityType:      z.enum(['LEAD', 'TICKET']),
  priority:        z.number().int().min(0).max(1000).optional(),
  isActive:        z.boolean().optional(),
  city:            np(z.string().max(100)).optional(),
  locality:        np(z.string().max(100)).optional(),
  source:          z.enum(['WEBSITE', 'PHONE', 'WALK_IN', 'REFERRAL', 'EMAIL', 'PARTNER', 'OTHER']).optional(),
  propertyType:    z.enum(['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP', 'INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL']).optional(),
  category:        np(z.string().max(50)).optional(),
  targetPartnerId: objectId.optional(),
  targetVendorId:  objectId.optional(),
};

const createRoutingRuleSchema = z.object(routingRuleFields).refine(
  (d) => (d.entityType === 'LEAD' ? !!d.targetPartnerId && !d.targetVendorId : !!d.targetVendorId && !d.targetPartnerId),
  { message: 'A LEAD rule needs targetPartnerId (and no targetVendorId); a TICKET rule needs targetVendorId (and no targetPartnerId)', path: ['targetPartnerId'] },
);

// entityType can't change on update — conditions/target/priority/isActive can.
const updateRoutingRuleSchema = z.object({
  priority:        z.number().int().min(0).max(1000).optional(),
  isActive:        z.boolean().optional(),
  city:            np(z.string().max(100)).nullable().optional(),
  locality:        np(z.string().max(100)).nullable().optional(),
  source:          z.enum(['WEBSITE', 'PHONE', 'WALK_IN', 'REFERRAL', 'EMAIL', 'PARTNER', 'OTHER']).nullable().optional(),
  propertyType:    z.enum(['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP', 'INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL']).nullable().optional(),
  category:        np(z.string().max(50)).nullable().optional(),
  targetPartnerId: objectId.nullable().optional(),
  targetVendorId:  objectId.nullable().optional(),
}).refine(
  (d) => Object.values(d).some((v) => v !== undefined),
  { message: 'At least one field must be provided' },
);

// Admin actions that took a loose req.body: bound the type and length of every field.
const overrideOtpSchema = z.object({ note: np(z.string().trim().max(500)).optional() }).prefault({});
const suspendUserSchema = z.object({
  suspend: z.boolean({ required_error: '"suspend" must be a boolean', invalid_type_error: '"suspend" must be a boolean' }),
  reason: np(z.string().trim().max(500)).optional(),
});

module.exports = {
  overrideOtpSchema, suspendUserSchema,
  getUsersQuerySchema,
  assignLeadSchema,
  createLeadSchema,
  confirmLeadSchema,
  rejectLeadSchema,
  rejectPropertySchema,
  verifyKycSchema,
  updateLoanStatusSchema,
  changeUserRoleSchema,
  editPropertySchema,
  approvePropertySchema,
  requestPropertyChangesSchema,
  requestKycDocumentsSchema,
  updateTicketSchema,
  dispatchTicketSchema,
  resolveTicketSchema,
  linkTicketToDealSchema,
  addVendorAvailabilitySchema,
  createStaffMemberSchema,
  updateStaffPermissionsSchema,
  createServiceSchema,
  updateServiceSchema,
  createTeamMemberSchema,
  updateTeamMemberSchema,
  verifyDocumentSchema,
  updateVideoTourSchema,
  createVendorSchema,
  updateVendorSchema,
  adminResolveDisputeSchema,
  moderateReviewSchema,
  createRoutingRuleSchema,
  updateRoutingRuleSchema,
};
