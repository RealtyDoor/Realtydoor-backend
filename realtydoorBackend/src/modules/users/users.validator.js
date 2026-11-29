const { z } = require('zod');
const { objectId } = require('../../utils/validators');
const { phoneField } = require('../../lib/phoneUtils');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE, unsignUrl } = require('../../lib/signedUrls');

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. Answers echo what was
// typed, and every answer signs private file links, so a private link typed as a whole text field came back as a fresh signed link.
// Typed text never needs to be one. (Ticket photos may be private ticket uploads: see isAllowedTicketPhotoLink below.)
const profileText = (schema) => schema.refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

// Security audit run-2 (28 Nov 2026), users.tickets.photo-links-not-own-uploads. Every answer signs any private file link of our
// bucket, and admins open ticket photos, so a buyer who put someone's KYC or document link in `photos` got a fresh signed link to it.
// Ticket photos are stored as tickets/<buyer id>/<random name> (POST /user/tickets/photos), so a private link is allowed here only
// in that shape; every other private folder (kyc/, documents/, visits/ ...) is refused. That the <buyer id> is the sender's own is
// checked by the service (assertOwnPhotoLinks), which knows who is asking. Public links (listing images, or a host in
// TRUSTED_MEDIA_HOSTS) are still checked by the service.
const TICKET_PHOTO_MESSAGE = 'Photos must be uploaded with this ticket';
function ticketPhotoOwner(value) {
  if (typeof value !== 'string') return null;
  let u;
  try { u = new URL(unsignUrl(value)); } catch { return null; }
  let key;
  try { key = decodeURIComponent(u.pathname.slice(1)); } catch { return null; }
  const parts = key.split('/');
  if (parts.length !== 3 || parts[0] !== 'tickets' || !/^[a-f0-9]{24}$/.test(parts[1])) return null;
  if (!/^[A-Za-z0-9-]+\.[a-z0-9]+$/.test(parts[2])) return null;
  return parts[1];
}
function isAllowedTicketPhotoLink(value) {
  if (typeof value !== 'string') return false;
  let u;
  try { u = new URL(unsignUrl(value)); } catch { return false; }
  const bucket = `${process.env.AWS_S3_BUCKET}.s3.${process.env.AWS_REGION}.amazonaws.com`.toLowerCase();
  if (u.hostname.toLowerCase() !== bucket) return true; // other hosts: the service allows only TRUSTED_MEDIA_HOSTS
  let key;
  try { key = decodeURIComponent(u.pathname.slice(1)); } catch { return false; }
  const parts = key.split('/');
  if (parts.includes('..') || parts.includes('.')) return false; // tickets%2F..%2Fkyc%2F... style names
  if (!isPrivateFileLink(value)) return true; // a public file of ours (a listing image)
  return ticketPhotoOwner(value) !== null;
}
const ticketPhotos = z.array(z.string().url().refine(isAllowedTicketPhotoLink, { message: TICKET_PHOTO_MESSAGE })).max(10).optional();

const requestPhoneOtpSchema = z.object({
  phone: phoneField,
});

// phone is required here too — verification must be checked against the
// number the caller is proving they own, not whatever is on the user row.
const verifyPhoneOtpSchema = z.object({
  phone: phoneField,
  otp: z.string().length(6, 'OTP must be exactly 6 digits').regex(/^\d{6}$/, 'OTP must be numeric'),
});

const toggleFavoriteSchema = z.object({
  propertyId: objectId,
});

const DOCUMENT_TYPES = [
  'PAN_CARD', 'AADHAR', 'SALARY_SLIP', 'FORM_16', 'BANK_STATEMENT',
  'PASSPORT', 'OCI_PIO_CARD', 'POA_DRAFT', 'POA_NOTARIZED', 'NRE_NRO_PROOF',
];

const uploadDocumentSchema = z.object({
  documentType: z.enum(DOCUMENT_TYPES, {
    errorMap: () => ({ message: `documentType must be one of: ${DOCUMENT_TYPES.join(', ')}` }),
  }),
});

const raiseTicketSchema = z.object({
  // Optional — services aren't live yet, so most tickets today have no
  // subscription behind them. Omitted entirely when the user has none; sent
  // when they do (still validated for ownership in raiseTicket itself).
  subscriptionId: objectId.optional(),
  subject: profileText(z.string().min(3, 'Subject must be at least 3 characters').max(200)),
  description: profileText(z.string().min(5, 'Description must be at least 5 characters').max(2000)),
  category: z.enum(['PLUMBING', 'ELECTRICAL', 'PAINTING', 'GENERAL']).optional(),
  priority: z.enum(['NORMAL', 'HIGH', 'URGENT']).optional(),
  propertyId: objectId.optional(),
  // 7.8 — the deal this post-purchase ticket traces back to, when the user
  // knows it (e.g. raised right after a specific closed deal). Admin can
  // also set/correct this later via PATCH .../tickets/:id/link-deal.
  leadId: objectId.optional(),
  photos: ticketPhotos,
});

const reopenTicketSchema = z.object({
  reason: profileText(z.string().min(3, 'Reason must be at least 3 characters').max(1000)),
});

const verifyTicketSchema = z.object({
  vendorRating: z.number().int().min(1).max(5).optional(),
  vendorRatingComment: profileText(z.string().max(1000)).optional(),
});

const ticketCommentSchema = z.object({
  text: profileText(z.string().min(1).max(2000)),
  photos: ticketPhotos,
});

// Dev feedback, 2026-10-08 — tenureMonths and submittedDocIds already exist
// on the model but were never accepted here, so the form's tenure slider
// and document-sharing step had nowhere to land. Field names/requiredness
// here match the frontend's actual ShareConsentScreen payload exactly
// (documentSharingConsent, required on every submission — the frontend
// only allows submitting after the checkbox is ticked, so this mirrors
// that, not a looser "only when documents are attached" rule).
// documentSharingConsentVersion is optional — the frontend doesn't send
// one yet, but it's accepted and stored the moment it does, same
// two-field shape as partners.validator.js's acceptTermsSchema.version.
// tenureMonths here is the REQUEST field name only — createLoanApplication
// stores it as tenureMonthsRequested, since admin sets a (possibly
// different) sanctioned tenureMonths later via updateLoanStatusSchema and
// the two must not collide.
const createLoanSchema = z.object({
  // Which property the loan is for: required (a loan is always for a property the buyer has an inquiry on).
  propertyId: objectId,
  // The inquiry the buyer applied from (optional: when absent, the buyer's matching visited, paid inquiry for that property is used).
  leadId: objectId.optional(),
  preferredBank: profileText(z.string().max(100)).optional(),
  loanAmountRequestedPaise: z.number().int().positive().optional(),
  tenureMonths: z.number().int().positive().max(480).optional(),
  submittedDocIds: z.array(objectId).max(20).optional(),
  documentSharingConsent: z.literal(true, { errorMap: () => ({ message: 'Document-sharing consent is required to submit a loan application' }) }),
  documentSharingConsentVersion: z.string().min(1).max(40).optional(),
});

const notificationPreferencesSchema = z.object({
  push:           z.boolean().optional(),
  email:          z.boolean().optional(),
  whatsapp:       z.boolean().optional(),
  marketing:      z.boolean().optional(),
  visitReminders: z.boolean().optional(),
});

const updateProfileSchema = z.object({
  name:    profileText(z.string().min(2).max(100)).optional(),
  isNRI:   z.boolean().optional(),
  address: profileText(z.string().max(500)).optional(),
  language: z.enum(['en', 'kn', 'hi']).optional(),
  notificationPreferences: notificationPreferencesSchema.optional(),
  buyerType: z.enum(['BUYER', 'RENTER', 'INVESTOR']).optional(),
  city:      profileText(z.string().max(100)).optional(),
  budget:    profileText(z.string().max(100)).optional(),
  bhk:       z.array(profileText(z.string())).optional(),
  timeline:  z.enum(['NOW', '3_6_MONTHS', 'BROWSING']).optional(),
}).refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided' });

const requestVideoTourSchema = z.object({
  propertyId: objectId,
  userNote:   profileText(z.string().max(500)).optional(),
});

const raiseDisputeSchema = z.object({
  type:        z.enum(['LEAD', 'ESCROW', 'SERVICE'], {
    errorMap: () => ({ message: 'type must be LEAD, ESCROW, or SERVICE' }),
  }),
  referenceId: objectId,
  reason:      profileText(z.string().min(5).max(200)),
  description: profileText(z.string().min(10).max(2000)),
});

const rateLeadSchema = z.object({
  rating:  z.number().int().min(1).max(5),
  comment: profileText(z.string().max(1000)).optional(),
});

const cancelLeadSchema = z.object({
  reason:      profileText(z.string().min(3).max(1000)),
  reasonLabel: profileText(z.string().min(2).max(200)),
  // Money model Rev 3 — the buyer has seen and accepted the cancellation charge.
  acceptCancellationCharge: z.boolean().optional(),
});

const updateConsentSchema = z.object({
  termsAccepted:   z.boolean().optional(),
  privacyAccepted: z.boolean().optional(),
  marketingOptIn:  z.boolean().optional(),
  // Backend gaps handoff, 2026-10-10 (#4) — which published version of the
  // terms/privacy doc this acceptance is for, compared against config keys
  // terms_version/privacy_version to compute requiresReconsent later.
  documentVersion: z.string().min(1).max(40).optional(),
}).refine((d) => Object.keys(d).length > 0, { message: 'At least one field must be provided' });

// Backend gaps handoff, 2026-10-10 (#1) — the new canonical POST
// /user/consent/withdraw body. The legacy alias (POST /user/privacy/
// withdraw-consent) sends no body at all and isn't validated against this
// — see users.controller.js.
const withdrawConsentSchema = z.object({
  scope: z.enum(['MARKETING', 'ALL'], {
    errorMap: () => ({ message: 'scope must be MARKETING or ALL' }),
  }),
});

// Backend gaps handoff, 2026-10-10 (#1) — the new canonical POST
// /user/account/deletion-request body. confirm must be the literal true,
// not merely truthy — same explicit-intent pattern as createLoanSchema's
// documentSharingConsent. The legacy alias (POST /user/privacy/
// delete-account) sends no body and isn't validated against this.
const requestDeletionSchema = z.object({
  confirm: z.literal(true, { errorMap: () => ({ message: 'confirm must be true to request account deletion' }) }),
  reason: profileText(z.string().max(1000)).optional(),
});

module.exports = {
  requestPhoneOtpSchema,
  verifyPhoneOtpSchema,
  toggleFavoriteSchema,
  uploadDocumentSchema,
  raiseTicketSchema,
  isAllowedTicketPhotoLink,
  ticketPhotoOwner,
  createLoanSchema,
  updateProfileSchema,
  requestVideoTourSchema,
  raiseDisputeSchema,
  rateLeadSchema,
  updateConsentSchema,
  withdrawConsentSchema,
  requestDeletionSchema,
  reopenTicketSchema,
  verifyTicketSchema,
  ticketCommentSchema,
  cancelLeadSchema,
};
