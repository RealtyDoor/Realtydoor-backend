const { z } = require('zod');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');
// A private file link typed into a profile field would come back freshly signed in the response (security audit run-2).
const notPrivate = (schema) => schema.refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

const updateProfileSchema = z.object({
  name:            z.string().min(2).max(100).optional(),
  companyName:     z.string().min(2).max(200).optional(),
  bio:             notPrivate(z.string().max(1000)).optional(),
  websiteUrl:      notPrivate(z.string().url('Invalid URL')).optional().or(z.literal('')),
  profileImageUrl: notPrivate(z.string().url('Invalid URL')).optional(),
  partnerSubType:  z.enum(['AGENT', 'BUILDER', 'ADVISOR', 'OWNER']).optional(), // was any string: an unknown value reached Prisma as a 500
  // B1.6 / B1.8 / admin 3.2-3.3 — structured instead of "read it off the
  // uploaded KYC PDF". panNumber (money model Rev 3: PAN is required for
  // payouts, TDS is 20% without it) may be added by the partner ONLY while none
  // is on file; changing an existing PAN stays admin-only (service refuses with
  // 409 PAN_LOCKED), since it would invalidate what admin verified.
  panNumber:       z.string().trim().toUpperCase().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'Invalid PAN (format ABCDE1234F)').optional(),
  reraNumber:      z.string().max(60).optional(),
  // Audit Nov 2026 (P7): a real GSTIN, or empty to clear it.
  gstin:           z.string().trim().toUpperCase().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z]{1}[A-Z\d]{1}Z[A-Z\d]{1}$/, 'Invalid GSTIN format').optional().or(z.literal('')),
  coverageAreas:   z.array(z.string().min(1).max(100)).max(50).optional(),
  address:         notPrivate(z.string().max(500)).optional(),
}).refine(
  (data) => Object.keys(data).length > 0,
  { message: 'At least one field must be provided' }
);

// B126 — the edit-profile form sends fields the backend has no column for
// (languages, agency / agent registration number, email). zod drops unknown
// keys silently, so the form reported "saved" while nothing was. The
// controller rejects them by name using this list.
const UPDATE_PROFILE_FIELDS = [
  'name', 'companyName', 'bio', 'websiteUrl', 'profileImageUrl', 'partnerSubType',
  'reraNumber', 'gstin', 'panNumber', 'coverageAreas', 'address',
];
function unsupportedProfileFields(body) {
  return Object.keys(body || {}).filter((k) => !UPDATE_PROFILE_FIELDS.includes(k));
}

const VALID_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const TIME_RE    = /^([01]\d|2[0-3]):[0-5]\d$/; // HH:MM

const updateSettingsSchema = z.object({
  visitDays:               z.array(z.enum(['Mon','Tue','Wed','Thu','Fri','Sat','Sun'])).optional(),
  visitFromTime:           z.string().regex(TIME_RE, 'Use HH:MM format').optional(),
  visitToTime:             z.string().regex(TIME_RE, 'Use HH:MM format').optional(),
  notifNewLead:            z.boolean().optional(),
  notifLeadExpiring:       z.boolean().optional(),
  notifEscrowReleased:     z.boolean().optional(),
  notifListingUpdate:      z.boolean().optional(),
  notifWeeklyReport:       z.boolean().optional(),
  leadAutoAccept:          z.boolean().optional(),
  leadPauseOverloaded:     z.boolean().optional(),
  leadPreferredLocalities: z.array(z.string().max(100)).optional(),
}).refine((d) => Object.keys(d).length > 0, { message: 'At least one field required' });

const updateBankAccountSchema = z.object({
  bankName:               z.string().min(2).max(100),
  bankBranch:             z.string().min(2).max(100).optional(),
  bankAccountNo:          z.string().min(5).max(20),
  bankIfsc:               z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Invalid IFSC code'),
  bankHolderName:         z.string().min(2).max(100),
});

// R8 — all optional individually (a partner may fill these in over several
// visits), but at least one must be given per call.
const updateBillingSchema = z.object({
  billingLegalName: z.string().min(2).max(200).optional(),
  gstin: z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z]{1}[A-Z\d]{1}Z[A-Z\d]{1}$/, 'Invalid GSTIN format').optional(),
  billingAddress: z.string().min(5).max(500).optional(),
  billingAccountsContactName: z.string().min(2).max(100).optional(),
  billingAccountsContactEmail: z.string().email().optional(),
  billingAccountsContactPhone: z.string().min(5).max(20).optional(),
}).refine((d) => Object.keys(d).length > 0, { message: 'At least one field required' });

const createSupportTicketSchema = z.object({
  subject:     z.string().min(5).max(200),
  description: z.string().min(10).max(2000),
  category:    z.enum(['LEAD', 'ESCROW', 'LISTING', 'PAYMENT', 'GENERAL']).optional(),
});

// B73 — a follow-up from the partner on their own ticket.
const supportTicketReplySchema = z.object({
  message: z.string().trim().min(2, 'Write at least 2 characters').max(2000),
});

// B12.3 — the agreement version the partner is accepting. Free-form string
// (e.g. "2026-10-v1") rather than an enum so a new version needs no deploy.
const acceptTermsSchema = z.object({
  version: z.string().min(1).max(40),
});

// B12.1 — RazorpayX payout account onboarding. IFSC and PAN are checked
// against their real formats here so a typo fails locally instead of as an
// opaque provider error. accountNumber length is per RBI's 9-18 digit range.
const createPayoutAccountSchema = z.object({
  legalName:     z.string().min(2).max(120),
  accountNumber: z.string().regex(/^\d{9,18}$/, 'Account number must be 9-18 digits'),
  ifsc:          z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Invalid IFSC code'),
  panNumber:     z.string().regex(/^[A-Z]{5}\d{4}[A-Z]$/, 'Invalid PAN').optional(),
  bankName:      z.string().max(120).optional(),
});

// BE-14 — the only path to change an ACTIVE payout account's bank details.
const requestPayoutAccountChangeSchema = z.object({
  legalName:     z.string().min(2).max(120),
  accountNumber: z.string().regex(/^\d{9,18}$/, 'Account number must be 9-18 digits'),
  ifsc:          z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Invalid IFSC code'),
  bankName:      z.string().max(120).optional(),
  reason:        z.string().min(5, 'A reason of at least 5 characters is required').max(500),
});

const PAYOUT_STATUSES = ['ACTIVE', 'PENDING_VALIDATION', 'NEEDS_CLARIFICATION', 'SUSPENDED'];

const setPayoutStatusSchema = z.object({
  status: z.enum(PAYOUT_STATUSES),
  note:   z.string().max(500).optional(),
}).refine((d) => d.status === 'ACTIVE' || !!d.note, {
  message: 'A note is required when the status is not ACTIVE',
  path: ['note'],
});

module.exports = {
  createPayoutAccountSchema,
  requestPayoutAccountChangeSchema,
  setPayoutStatusSchema,
  PAYOUT_STATUSES,
  acceptTermsSchema,
  updateProfileSchema, unsupportedProfileFields,
  updateSettingsSchema,
  updateBankAccountSchema, updateBillingSchema,
  createSupportTicketSchema,
  supportTicketReplySchema,
};
