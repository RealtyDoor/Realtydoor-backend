const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { ON_MARKET } = require('../properties/availability.service');
const { LIVE_PARTNER, listingOwnerBlocker } = require('../../lib/partnerStanding');
const { formatContact, maskPhone, maskEmail } = require('../../lib/phoneUtils');
const { generate, expiresAt, isExpired, isLocked, lockUntil, maxAttemptsReached, MAX_ATTEMPTS } = require('../../lib/otp');
const { sendSiteVisitOtp, notifyUser } = require('../../lib/wati');
const wa = (...args) => Promise.resolve(notifyUser?.(...args)).catch(() => null); // WhatsApp copy; skipped until the template is approved (lib/wati.js LIVE_TEMPLATES)
const { createNotification, broadcastNotification, notifyAdmins } = require('../../lib/notifications');
const logger = require('../../lib/logger');
const { sendLeadAssigned, sendVisitScheduled } = require('../../lib/email');
const { createAuditLog } = require('../../lib/auditLog');
const { isVisitTooEarly, DEFAULT_EARLY_WINDOW_HOURS } = require('../../lib/visitWindow');
const { withKeyLock } = require('../../lib/keyLock');
const { getConfigNumber } = require('../config/config.service');
const { nextRefCode } = require('../../lib/refCode');
const { assertLeadNotPaused } = require('../../lib/accountDeletion');
const { buildPartnerQuote } = require('../../lib/commissionQuote');
const { decideBuyerOwnership, OWNERSHIP_TEXT } = require('../../lib/leadOwnership');
const { holdInfo, HOLD_EXTENSION_DAYS, HOLD_REMINDER_DAYS } = require('../../lib/leadTimers');
const { canLinkLeadToUser } = require('../../lib/leadClaim');
const { LIVE_LEADS } = require('../../lib/poolLeads');
const { getMoneySettings } = require('../money/moneyConfig');

const DEFAULT_MAX_ACTIVE_INQUIRIES = 5;
const DEFAULT_MAX_INQUIRIES_PER_DAY = 3;
// B36 — release() deducts escrow_platform_fee_pct (default 1) of the held
// amount. The partner-facing "you receive" figure must use that same rate;
// it used a per-lead snapshot of platform_commission_pct (a share of the
// brokerage fee, a different base), so identical tokens showed ₹49,000 on one
// deal and ₹50,000 on another.
// Money model Rev 3: the old 1%-of-token platform fee is gone; the token-level
// fee is escrow_token_platform_fee_pct (default 0). Same key moneyConfig reads.
const ESCROW_PLATFORM_FEE_PCT_KEY = 'escrow_token_platform_fee_pct';
const DEFAULT_ESCROW_PLATFORM_FEE_PCT = 0;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// The actual UTC instant corresponding to 00:00:00 IST "today" — regardless
// of what timezone the server process itself runs in. The old code used
// `new Date().setHours(0,0,0,0)`, which is the server's *local* midnight —
// silently wrong (off by 5.5 hours) the moment this runs on a UTC host,
// which every production box is.
function startOfTodayIST() {
  const shifted = new Date(Date.now() + IST_OFFSET_MS);
  const istMidnightAsUtc = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return new Date(istMidnightAsUtc - IST_OFFSET_MS);
}

// Dev feedback, 2026-10-07 — shared by both the buyer- and partner-facing
// sanitizers below. These are the lead's commission/owner-invoice bookkeeping
// (the assigned partner's OWN commission view is a separate, deliberately
// narrow endpoint — commission.service.js's getPartnerRateCards, "the
// platform's cut is not their business") and the contact-reveal audit trail
// (contactRevealedIp — security metadata, not something either a buyer or a
// partner has any reason to see). Neither sanitizer hid any of this before;
// sanitizeLeadForPartner in particular let every one of these straight
// through, undermining getPartnerRateCards' whole point of showing a partner
// only their own slice.
const COMMISSION_INTERNAL_LEAD_FIELDS = [
  'feePct', 'dealPriceAtLock', 'commissionLockedAt', 'commissionVersion', 'rateCardId', 'rateCardVersion',
  'platformCommissionPct', 'commissionAmountPaise', 'commissionStatus', 'invoiceUrl', 'invoicedAt', 'collectedAt',
  'contactRevealedIp',
  // Money model Rev 3 — the partner gets a built quote (commissionQuote), the
  // buyer gets nothing of the seller-side rates.
  'partnerRatePct', 'platformFeePct', 'commissionRateSource', 'commissionRateCustom', 'commissionRateReason',
];

// Internal-only fields a buyer never needs: admin/partner free-text notes,
// OTP attempt bookkeeping, and the full commission/drop-request workflow
// state. siteVisitOTP is deliberately kept — the buyer is the one who reads
// it out to the partner at the site-visit gate. contactRevealedByPartnerId
// completes the contact-reveal audit trail alongside contactRevealedIp
// above — a raw partner user id with no purpose on the buyer's own read of
// their own lead (not added to COMMISSION_INTERNAL_LEAD_FIELDS/shared with
// the partner sanitizer: it's usually the partner's OWN id, harmless for
// them to see back).
const BUYER_HIDDEN_LEAD_FIELDS = [
  'adminNotes', 'partnerNotes', 'visitNotes', 'otpAttempts',
  ...COMMISSION_INTERNAL_LEAD_FIELDS,
  'dropRequestedByPartner', 'dropRequestNote', 'dropRequestedAt', 'droppedReason', 'droppedAt', 'droppedByAdminId',
  'contactRevealedByPartnerId',
];

// Audit Nov 2026 (L4). Staff-only columns: the sales desk's working fields, where an ad lead came from, the raw answers of the ad
// form (they repeat the buyer's phone and email as typed, so they would hand a partner the number before any visit), and the stamps
// the background jobs keep. Neither a partner nor a buyer sees these.
const STAFF_ONLY_LEAD_FIELDS = [
  'adminNotes', 'addedByAdminId', 'salesStage', 'temperature', 'ownerStaffId', 'ownerAssignedAt', 'nextFollowUpAt', 'salesVisitAt', 'salesVisitBookedAt', 'lastContactedAt',
  'qualifiedAt', 'notQualifiedReason', 'contactAttempts', 'responseReminderAt',
  'poolBatch', 'poolGroup', 'poolGroupReason', 'poolReleasedAt', 'originalLeadAt', // qualification pool: staff only
  'campaign', 'sourceDetail', 'utmSource', 'utmMedium', 'utmCampaign', 'utmContent', 'utmTerm', 'adClickId', 'intakeIntegrationId', 'intakeAnswers',
  'windowWarnedAt', 'proofWarnedAt', 'holdExtensionEscalatedAt', 'holdExtensionEscalatedFiveAt', 'assignmentNudgedAt', 'assignmentDueNotifiedAt',
  'lateNotifiedAt', 'lateEscalatedAt', 'whatsappSentAt', 'secondFollowupSentAt', 'allocationLetterVerifiedBy', 'droppedByAdminId',
];

// Every column of Lead is in exactly one of "visible" and "hidden", for the partner and for the buyer; a unit test fails when a new
// column is in neither, so a new column is never shown just because nobody thought about it.
const PARTNER_HIDDEN_LEAD_FIELDS = [...new Set(['siteVisitOTP', ...STAFF_ONLY_LEAD_FIELDS, ...COMMISSION_INTERNAL_LEAD_FIELDS])];
const PARTNER_VISIBLE_LEAD_FIELDS = [
  'id', 'refCode', 'buyerName', 'buyerEmail', 'buyerPhone', 'buyerId', 'buyerMessage', 'propertyId', 'propertyInterest', 'city', 'budget',
  'source', 'status', 'addedByPartnerId', 'buyerConsentAt', 'relatedLeadId', 'assignedPartnerId', 'assignedAt', 'doNotContactAt',
  'creditContestedAt', 'creditContestNote', 'registrationLapsedAt', 'holdExtensionRequestedAt', 'holdExtensionNote', 'holdExtensionDecidedAt',
  'holdExtensionApproved', 'holdExtensionDays', 'projectId', 'noShowFlaggedAt', 'visitNoShowConfirmedAt', 'siteVisitScheduledAt',
  'otpGeneratedAt', 'visitBookedAt', 'otpExpiresAt', 'otpAttempts', 'otpLockedUntil', 'isOtpVerified', 'otpVerifiedAt', 'otpOverrideRequestedByPartner',
  'otpOverrideRequestedAt', 'buyerFeedbackStatus', 'feedbackReceivedAt', 'visitNotes', 'visitPhotoUrls', 'closureDocumentUrls', 'partnerNotes',
  'closingPrice', 'allocationLetterUrl', 'allocationLetterUploadedAt', 'allocationLetterVerifiedAt', 'tokenReceiptUrl', 'closedAt',
  'contactRevealedAt', 'contactRevealedByPartnerId', 'visitOutcome', 'visitOutcomeAt', 'buyerRating', 'buyerRatingComment',
  'buyerRatingEditedAt', 'buyerRatedAt', 'dropRequestedByPartner', 'dropRequestNote', 'dropRequestReasonCode', 'dropRequestedAt',
  'droppedReason', 'droppedReasonCode', 'droppedAt', 'createdAt', 'updatedAt',
];
const BUYER_HIDDEN_ALL = [...new Set([
  ...BUYER_HIDDEN_LEAD_FIELDS, ...STAFF_ONLY_LEAD_FIELDS,
  // The partner's side of the lead rules: not the buyer's business.
  'creditContestedAt', 'creditContestNote', 'registrationLapsedAt', 'holdExtensionRequestedAt', 'holdExtensionNote', 'holdExtensionDecidedAt',
  'holdExtensionApproved', 'holdExtensionDays', 'otpOverrideRequestedByPartner', 'otpOverrideRequestedAt', 'dropRequestReasonCode', 'droppedReasonCode',
  'visitBookedAt',
])];
const BUYER_VISIBLE_LEAD_FIELDS = [
  'id', 'refCode', 'buyerName', 'buyerEmail', 'buyerPhone', 'buyerId', 'buyerMessage', 'propertyId', 'propertyInterest', 'city', 'budget',
  'source', 'status', 'addedByPartnerId', 'buyerConsentAt', 'relatedLeadId', 'assignedPartnerId', 'assignedAt', 'doNotContactAt', 'projectId',
  'noShowFlaggedAt', 'visitNoShowConfirmedAt', 'siteVisitScheduledAt', 'siteVisitOTP', 'otpGeneratedAt', 'otpExpiresAt', 'otpLockedUntil',
  'isOtpVerified', 'otpVerifiedAt', 'buyerFeedbackStatus', 'feedbackReceivedAt', 'visitPhotoUrls', 'closureDocumentUrls', 'closingPrice',
  'allocationLetterUrl', 'allocationLetterUploadedAt', 'allocationLetterVerifiedAt', 'tokenReceiptUrl', 'closedAt', 'contactRevealedAt',
  'visitOutcome', 'visitOutcomeAt', 'buyerRating', 'buyerRatingComment', 'buyerRatingEditedAt', 'buyerRatedAt', 'createdAt', 'updatedAt',
];

function sanitizeLeadForBuyer(lead) {
  if (!lead) return lead;
  const clean = { ...lead };
  for (const field of BUYER_HIDDEN_ALL) delete clean[field];
  return clean;
}

async function submitLead(data, user) {
  const property = await prisma.property.findUnique({ where: { id: data.propertyId }, select: { id: true, title: true, publishStatus: true, partnerId: true, availability: true } });
  if (!property) throw new ApiError(404, 'Property not found');
  if (property.publishStatus !== 'APPROVED') throw new ApiError(400, 'This property is not currently available for enquiry');
  // Inventory: a sold or rented listing takes no new enquiries.
  if (['SOLD', 'RENTED'].includes(property.availability)) throw new ApiError(409, `This property has been ${property.availability.toLowerCase()} and is no longer available.`, { code: 'LISTING_NOT_AVAILABLE' });
  // Audit Nov 2026 (P2). No enquiry on a listing whose partner is suspended, unverified or gone: nobody would answer it.
  const listingOwner = await prisma.user.findUnique({ where: { id: property.partnerId }, select: { role: true, kycStatus: true, isSuspended: true, deletedAt: true } });
  if (listingOwnerBlocker(listingOwner)) throw new ApiError(400, 'This property is not currently available for enquiry');

  // Re-keyed on the authenticated buyer, not a client-typed phone number
  // that doesn't have to belong to whoever is actually submitting.
  const existingForProperty = await prisma.lead.findFirst({
    where: { propertyId: data.propertyId, buyerId: user.id, status: { not: 'DROPPED' } },
  });
  if (existingForProperty) throw new ApiError(409, 'You have already submitted an enquiry for this property');

  const maxActive = await getConfigNumber('max_active_inquiries', DEFAULT_MAX_ACTIVE_INQUIRIES);
  const activeCount = await prisma.lead.count({
    where: { buyerId: user.id, status: { notIn: ['CLOSED', 'DROPPED'] } },
  });
  if (activeCount >= maxActive) {
    throw new ApiError(429, `You can have at most ${maxActive} active inquiries. Close or cancel one to send another.`, { code: 'ACTIVE_INQUIRY_LIMIT' });
  }

  const todayStart = startOfTodayIST();
  const maxDaily = await getConfigNumber('max_inquiries_per_day', DEFAULT_MAX_INQUIRIES_PER_DAY);
  const todayCount = await prisma.lead.count({
    where: { buyerId: user.id, createdAt: { gte: todayStart } },
  });
  if (todayCount >= maxDaily) {
    throw new ApiError(429, `You can submit at most ${maxDaily} inquiries per day.`, { code: 'DAILY_INQUIRY_LIMIT' });
  }

  // A partner may already have registered this very buyer for this very property. A second lead would put two leads, and possibly two
  // partners, on one buyer, so the buyer's enquiry joins the partner's lead instead. If the admin has not reviewed it yet the enquiry
  // is not lost: confirming the partner's lead links this buyer's account to it (confirmLead), and the admin is told now.
  const registered = await prisma.lead.findFirst({
    where: { propertyId: data.propertyId, buyerPhone: user.phone, addedByPartnerId: { isSet: true }, status: ACTIVE_LEAD_STATUSES },
    orderBy: { createdAt: 'asc' },
  });
  if (registered) {
    if (registered.status === 'AWAITING_ADMIN') {
      await notifyAdmins({
        title: 'Buyer enquired on their own',
        message: `${registered.refCode} · ${registered.buyerName} also enquired about "${property.title}" themselves while the partner's lead is waiting for review. No second lead was made; confirming the partner's lead links the buyer's account to it.`,
        type: 'LEAD_NEW',
        linkUrl: `/admin/leads/${registered.id}`,
      });
      return { merged: true, pendingReview: true, refCode: registered.refCode };
    }
    if (!registered.buyerId && canLinkLeadToUser(registered, user)) {
      const linked = await prisma.lead.update({ where: { id: registered.id }, data: { buyerId: user.id } });
      return { ...sanitizeLeadForBuyer(linked), merged: true };
    }
  }

  // Name/email/phone are always a snapshot of the verified account, never
  // client input — buyerName/buyerEmail/buyerPhone are no longer accepted
  // in the request body at all (leads.validator.js), closing the gap where
  // a submitted phone didn't have to match the authenticated buyer's own.
  const refCode = await nextRefCode('lead');
  const lead = await prisma.lead.create({
    data: {
      refCode,
      propertyId: data.propertyId,
      buyerMessage: data.buyerMessage,
      buyerName: data.buyerName || user.name,
      buyerEmail: user.email,
      buyerPhone: user.phone,
      buyerId: user.id,
      status: 'UNASSIGNED',
    },
  });

  // Race guard: two simultaneous submissions from the same buyer can both
  // pass the counts above before either writes — Mongo gives no cheap
  // cross-document transaction here. Recheck after creating and undo this
  // lead if it pushed either count over the limit, so a retry correctly
  // sees the real 429 instead of a phantom extra inquiry sitting in the DB.
  const activeRecount = await prisma.lead.count({ where: { buyerId: user.id, status: { notIn: ['CLOSED', 'DROPPED'] } } });
  if (activeRecount > maxActive) {
    await prisma.lead.delete({ where: { id: lead.id } });
    throw new ApiError(429, `You can have at most ${maxActive} active inquiries. Close or cancel one to send another.`, { code: 'ACTIVE_INQUIRY_LIMIT' });
  }
  const dailyRecount = await prisma.lead.count({ where: { buyerId: user.id, createdAt: { gte: todayStart } } });
  if (dailyRecount > maxDaily) {
    await prisma.lead.delete({ where: { id: lead.id } });
    throw new ApiError(429, `You can submit at most ${maxDaily} inquiries per day.`, { code: 'DAILY_INQUIRY_LIMIT' });
  }

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  await Promise.all(admins.map((admin) => createNotification({
    userId: admin.id,
    title: 'New Unassigned Lead',
    message: `${lead.refCode} · ${lead.buyerName} enquired about "${property.title}".`,
    type: 'LEAD_NEW',
    linkUrl: `/admin/leads/${lead.id}`,
  })));

  return sanitizeLeadForBuyer(lead);
}

const ACTIVE_LEAD_STATUSES = { notIn: ['CLOSED', 'DROPPED'] };

// B3.1–B3.5 — partner logs a buyer they sourced themselves. Lands as
// AWAITING_ADMIN: admin vets it before it enters the normal pipeline, so a
// partner can't self-assign work or manufacture leads that look platform-sourced.
//
// buyerId is deliberately left null even when a registered account has this
// phone. This is the partner's claim about someone who hasn't authenticated or
// consented to it — attributing it to their account would surface it in that
// buyer's own dashboard as an inquiry they never made, and would eat into
// their submitLead quota.
// A lead belongs to a partner when they added it or it is assigned to them.
const isPartnersOwn = (lead, partnerId) => [lead.addedByPartnerId, lead.assignedPartnerId].some((id) => id && String(id) === String(partnerId));

// Loads what the platform knows about this phone and applies the one-number-one-buyer rules (lib/leadOwnership).
// `before`/`excludeLeadId` let the admin Confirm step re-run it for an existing lead as at the time it was added.
async function evaluateBuyerOwnership(phone, partnerId, { excludeLeadId, before } = {}) {
  const [priorLeads, account, settings] = await Promise.all([
    prisma.lead.findMany({
      where: {
        buyerPhone: phone,
        ...(excludeLeadId && { id: { not: excludeLeadId } }),
        ...(before && { createdAt: { lt: before } }),
      },
      select: {
        id: true, addedByPartnerId: true, registrationLapsedAt: true, holdExtensionApproved: true, holdExtensionDays: true, createdAt: true, assignedAt: true, siteVisitScheduledAt: true,
        // visitNoShowConfirmedAt: a confirmed no-show must not count as activity here either (security audit run-2).
        otpGeneratedAt: true, otpVerifiedAt: true, visitOutcomeAt: true, closedAt: true, visitNoShowConfirmedAt: true,
        visitBookedAt: true, // the booking moment the hold counts, not the last code sent (security audit run-2, rebooking variant)
        escrowTransactions: { select: { createdAt: true, heldAt: true, releasedAt: true } },
      },
    }),
    prisma.user.findFirst({ where: { phone, role: 'USER', deletedAt: { isSet: false } }, select: { createdAt: true } }),
    getMoneySettings(),
  ]);
  return decideBuyerOwnership({
    priorLeads, accountCreatedAt: account?.createdAt ?? null, partnerId,
    windowDays: settings.partnerLeadWindowDays, asOf: before ?? new Date(),
  });
}

// BUG-063: two identical requests at the same instant both passed the duplicate check below. Only one may run at a time per
// buyer + property; the other is answered exactly as a repeat sent a moment later would be.
async function partnerAddLead(partnerId, data) {
  const out = await withKeyLock(`partnerLead:${data.propertyId}:${data.buyerPhone}`, () => addPartnerLeadLocked(partnerId, data));
  if (out.busy) throw new ApiError(409, 'There is already an active lead for this buyer and property', { code: 'DUPLICATE_LEAD' });
  return out.value;
}

async function addPartnerLeadLocked(partnerId, data) {
  // 28 Oct 2026 (owner decision): a partner can add a buyer they met offline to ANY live listing or project on the
  // platform, not only their own. That is how a partner earns commission on another partner's or a builder's property
  // (a partner cannot earn it on their own listing). Admin still reviews and confirms every partner-added lead, and
  // the ownership rules below (one mobile number is one buyer) still apply.
  // B10 — only a live (approved) listing: a rejected or pending one is not something a buyer can be sent to.
  const property = await prisma.property.findFirst({
    where: { id: data.propertyId, publishStatus: 'APPROVED', ...LIVE_PARTNER, ...ON_MARKET },
    select: { id: true, title: true },
  });
  if (!property) throw new ApiError(404, 'Property not found among live listings');

  // A partner cannot register their own number as a buyer: that is self-dealing.
  const me = await prisma.user.findUnique({ where: { id: partnerId }, select: { phone: true } });
  if (me?.phone && me.phone === data.buyerPhone) {
    throw new ApiError(400, 'You cannot register your own number as a buyer.', { code: 'SELF_REGISTRATION' });
  }

  // Optional cap (off unless partner_max_unconfirmed is set): registrations with no sign of life yet, so mass registering cannot block buyers.
  const { partnerMaxUnconfirmed } = await getMoneySettings();
  if (partnerMaxUnconfirmed > 0) {
    const open = await prisma.lead.count({
      where: {
        addedByPartnerId: partnerId, registrationLapsedAt: { isSet: false }, status: { notIn: ['CLOSED', 'DROPPED'] },
        siteVisitScheduledAt: { isSet: false }, isOtpVerified: false, escrowTransactions: { none: {} },
      },
    });
    if (open >= partnerMaxUnconfirmed) {
      throw new ApiError(429, `You already have ${open} registered buyers with no visit or token yet. Get a visit booked on some of them, or wait for them to lapse, before adding more.`, { code: 'REGISTRATION_CAP' });
    }
  }

  // B3.2 — same buyer, same property, still active.
  const duplicate = await prisma.lead.findFirst({
    where: { AND: [{ propertyId: data.propertyId, buyerPhone: data.buyerPhone, status: ACTIVE_LEAD_STATUSES }, LIVE_LEADS] },
    select: { id: true, refCode: true, status: true, addedByPartnerId: true, assignedPartnerId: true },
  });
  if (duplicate) {
    // Show the lead's reference only when it is this partner's own. Someone else's lead id and status are not theirs to see.
    throw new ApiError(409, 'There is already an active lead for this buyer and property', {
      code: 'DUPLICATE_LEAD',
      ...(isPartnersOwn(duplicate, partnerId) && { lead: { id: duplicate.id, refCode: duplicate.refCode, status: duplicate.status } }),
    });
  }

  // B3.3 — same buyer, different property: link back to their latest lead so
  // admin sees this is a repeat buyer rather than a new one.
  const earlier = await prisma.lead.findFirst({
    where: { buyerPhone: data.buyerPhone },
    orderBy: { createdAt: 'desc' },
    select: { id: true, refCode: true, addedByPartnerId: true, assignedPartnerId: true },
  });

  const ownership = await evaluateBuyerOwnership(data.buyerPhone, partnerId);

  const dncSince = await require('../../lib/doNotContact').doNotContactSince(data.buyerPhone); // audit Nov 2026 (L3)
  const refCode = await nextRefCode('lead');
  const lead = await prisma.lead.create({
    data: {
      refCode,
      ...(dncSince && { doNotContactAt: dncSince }),
      buyerName: data.buyerName,
      buyerPhone: data.buyerPhone,
      // buyerEmail is required on the model; partner-added leads may not have
      // one, so store empty rather than inventing an address.
      buyerEmail: data.buyerEmail ?? '',
      buyerMessage: data.note,
      budget: data.budget,
      propertyId: property.id,
      source: 'PARTNER',
      status: 'AWAITING_ADMIN',
      addedByPartnerId: partnerId,
      // The validator only accepts the literal boolean true, so by the time
      // this runs consent was given — recorded as the timestamp the partner
      // actually attested it, not a bare echo of the request body.
      buyerConsentAt: new Date(),
      ...(earlier && { relatedLeadId: earlier.id }),
    },
  });

  wa(partnerId, 'lead_registration_received', { name: '$userName', lead_ref: lead.refCode || 'your lead' });
  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  await Promise.all(admins.map((admin) => createNotification({
    userId: admin.id,
    title: 'Partner-added lead needs review',
    message: `${lead.refCode} · ${lead.buyerName} for "${property.title}" — added by a partner, awaiting your confirmation. ${OWNERSHIP_TEXT[ownership.reason]}`,
    type: 'LEAD_NEW',
    linkUrl: `/admin/leads/${lead.id}`,
  })));

  return { ...sanitizeLeadForPartner(lead), isRepeatBuyer: !!earlier,
    relatedLead: earlier && isPartnersOwn(earlier, partnerId) ? { id: earlier.id, refCode: earlier.refCode } : null,
    // The partner is told the outcome, never who else holds the buyer (that is another partner's internal id).
    ownership: { credited: ownership.credited, reason: ownership.reason },
  };
}

// `buyer` is only present when the caller's query included it (getPartnerLeads/
// getPartnerLeadById do; a bare prisma.lead.update() result, like uploadDocs
// returns, does not) — buyerRef/buyerPhoneVerified just come out undefined
// (and get dropped by JSON.stringify) in that case, same as if the fields
// never existed.
function sanitizeLeadForPartner(lead) {
  const { buyer, ...rest } = lead;
  // Backend gaps handoff, 2026-10-10 (#2) — once the buyer has requested
  // account deletion, a partner must stop being handed fresh contact
  // details for them, same "no contact before earned" instinct as the OTP
  // gate itself, just triggered by the opposite end of the relationship.
  const contactVisible = lead.isOtpVerified && !buyer?.deletionRequestedAt;
  const clean = {
    ...rest,
    buyerPhone: formatContact(lead.buyerPhone, contactVisible, maskPhone),
    buyerEmail: formatContact(lead.buyerEmail, contactVisible, maskEmail),
    buyerRef: buyer?.refCode,
    buyerPhoneVerified: buyer?.phoneVerified,
  };
  // The visit code, admin notes, staff-only fields and the commission bookkeeping (the partner's own commission view is
  // getPartnerRateCards, not the raw lead record). See PARTNER_HIDDEN_LEAD_FIELDS.
  for (const field of PARTNER_HIDDEN_LEAD_FIELDS) delete clean[field];
  return clean;
}

const PARTNER_LEAD_BUYER_SELECT = { select: { refCode: true, phoneVerified: true, deletionRequestedAt: true } };

// B4.13 / 6.9 — "STALLED 6d" on the leads list and the admin stalled digest.
// Computed, not stored: "last activity" is the newest of the timestamps that
// represent someone actually doing something, so it can't go stale the way a
// stored flag would. A lead in a terminal state is never stalled.
const STALLED_AFTER_DAYS = 5;

// Where the hold on a buyer stands, for the partner who registered them (nothing for a lead someone else brought).
function holdFor(lead, partnerId, settings) {
  // The partner who registered the buyer, or the partner a company lead (not partner-brought) was given to.
  const mine = lead.addedByPartnerId ? String(lead.addedByPartnerId) === String(partnerId) : lead.assignedPartnerId && String(lead.assignedPartnerId) === String(partnerId);
  if (!mine) return {};
  return { hold: holdInfo(lead, new Date(), settings.partnerLeadWindowDays) };
}

function stalledInfoFor(lead) {
  if (['CLOSED', 'DROPPED', 'AWAITING_ADMIN'].includes(lead.status)) {
    return { isStalled: false, daysStalled: 0 };
  }
  const activity = [
    lead.visitOutcomeAt, lead.otpVerifiedAt, lead.siteVisitScheduledAt,
    lead.otpGeneratedAt, lead.assignedAt, lead.createdAt,
  ].filter(Boolean).map((d) => new Date(d).getTime());
  if (!activity.length) return { isStalled: false, daysStalled: 0 };

  const days = Math.floor((Date.now() - Math.max(...activity)) / 86_400_000);
  return { isStalled: days >= STALLED_AFTER_DAYS, daysStalled: days };
}

const PARTNER_LEAD_ESCROW_SELECT = {
  select: {
    id: true, amount: true, currency: true, status: true,
    heldAt: true, releasedAt: true, refundedAt: true, failedAt: true, createdAt: true,
    // B38 — what was recorded at release; the partner finance table falls back to partnerShareAmount for its Commission column.
    netAmount: true, partnerShareAmount: true,
  },
  orderBy: { createdAt: 'desc' },
};

// What the partner actually receives: the escrow amount less the platform fee,
// at the same escrow_platform_fee_pct rate release() deducts (B36). null when
// there's no escrow yet — the partner UI has nothing to show a net for until
// money is held.
function netAmountFor(lead, feePct) {
  const escrow = lead.escrowTransactions?.[0];
  if (!escrow || typeof escrow.amount !== 'number') return null;
  const pct = feePct;
  return Math.round((escrow.amount - (escrow.amount * pct) / 100) * 100) / 100;
}

async function getPartnerLeads(partnerId) {
  // Rule 2: Partner sees only their assigned leads
  const [leads, feePct, settings] = await Promise.all([
    prisma.lead.findMany({
      where: { assignedPartnerId: partnerId },
      include: {
        property: { select: { title: true, slug: true, locality: true, city: true } },
        buyer: PARTNER_LEAD_BUYER_SELECT,
        escrowTransactions: PARTNER_LEAD_ESCROW_SELECT,
      },
      orderBy: { createdAt: 'desc' },
    }),
    getConfigNumber(ESCROW_PLATFORM_FEE_PCT_KEY, DEFAULT_ESCROW_PLATFORM_FEE_PCT),
    // The hold information is extra: if the settings cannot be read, the partner still gets their leads (without it).
    getMoneySettings().catch(() => ({ partnerLeadWindowDays: 0 })),
  ]);
  return leads.map((lead) => ({
    ...sanitizeLeadForPartner(lead),
    commissionQuote: buildPartnerQuote(lead),
    netAmount: netAmountFor(lead, feePct),
    ...stalledInfoFor(lead),
    ...holdFor(lead, partnerId, settings),
  }));
}

async function getPartnerLeadById(leadId, partnerId) {
  const [lead, feePct, settings] = await Promise.all([
    prisma.lead.findFirst({
      where: { id: leadId, assignedPartnerId: partnerId },
      include: {
        // Audit Nov 2026 (L4): the listing may be another partner's. Public fields only, never its papers, loan details or admin notes.
        property: { select: Object.fromEntries(require('../properties/properties.service').PUBLIC_PROPERTY_FIELDS.map((f) => [f, true])) },
        buyer: PARTNER_LEAD_BUYER_SELECT,
        escrowTransactions: PARTNER_LEAD_ESCROW_SELECT,
      },
    }),
    getConfigNumber(ESCROW_PLATFORM_FEE_PCT_KEY, DEFAULT_ESCROW_PLATFORM_FEE_PCT),
    // The hold information is extra: if the settings cannot be read, the partner still gets their leads (without it).
    getMoneySettings().catch(() => ({ partnerLeadWindowDays: 0 })),
  ]);
  if (!lead) throw new ApiError(404, 'Lead not found');
  return { ...sanitizeLeadForPartner(lead), commissionQuote: buildPartnerQuote(lead), netAmount: netAmountFor(lead, feePct), ...stalledInfoFor(lead), ...holdFor(lead, partnerId, settings) };
}

const DO_NOT_CONTACT = 'The buyer has asked not to be contacted, so this cannot go ahead. Please contact the Realtydoor team.';

// Audit Nov 2026 (L2, L3, L5). One guard for every partner action around the visit code. A dropped lead keeps its partner, so without
// the status check its partner could book a visit on it and bring it back to life.
const OTP_SEND_GAP_MS = 60 * 1000;
function assertVisitAction(lead, allowedStatuses, { sendsCode = false } = {}) {
  if (lead.doNotContactAt) throw new ApiError(409, DO_NOT_CONTACT, { code: 'DO_NOT_CONTACT' });
  if (!allowedStatuses.includes(lead.status)) {
    const why = lead.isOtpVerified && lead.status === 'SITE_VISIT_DONE' ? 'The site visit on this lead is already verified.'
      : `This cannot be done on a lead that is ${String(lead.status || 'not open').toLowerCase().replace(/_/g, ' ')}.`;
    throw new ApiError(400, why, { code: 'LEAD_NOT_OPEN' });
  }
  if (sendsCode) {
    if (isLocked(lead.otpLockedUntil)) {
      throw new ApiError(429, 'OTP is locked after too many failed attempts. Request an admin override instead.', { code: 'LEAD_OTP_LOCKED' });
    }
    // Each send is a WhatsApp to the buyer: one a minute for a lead, whichever button it comes from.
    if (lead.otpGeneratedAt && Date.now() - new Date(lead.otpGeneratedAt).getTime() < OTP_SEND_GAP_MS) {
      throw new ApiError(429, 'A code was sent to the buyer less than a minute ago. Please wait a minute before sending another.', { code: 'OTP_JUST_SENT' });
    }
  }
}

async function scheduleVisit(leadId, partnerId, scheduledAt) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  assertVisitAction(lead, ['ASSIGNED', 'SITE_VISIT_SCHEDULED'], { sendsCode: true });
  await assertLeadNotPaused(lead.buyerId);

  const otp = generate();
  const otpExp = expiresAt();
  const now = new Date();

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      status: 'SITE_VISIT_SCHEDULED',
      siteVisitScheduledAt: new Date(scheduledAt),
      siteVisitOTP: otp,
      otpGeneratedAt: now,
      otpExpiresAt: otpExp,
      // Security audit run-2 (28 Nov 2026), leads.scheduleVisit.unbounded-future-slot-extends-buyer-hold (rebooking variant):
      // the hold counts the booking from visitBookedAt. Only the first booking sets it; moving the visit keeps it (a row booked
      // before this field existed keeps its last booking moment), so moving a visit every few days no longer restarts the hold.
      visitBookedAt: lead.status === 'ASSIGNED' ? now : (lead.visitBookedAt || lead.otpGeneratedAt || now),
      // Only the first booking starts the wrong-try count afresh. Moving a booked visit must not hand out three new tries.
      ...(lead.status === 'ASSIGNED' ? { otpAttempts: 0, otpLockedUntil: null } : {}),
    },
  });

  try {
    await sendSiteVisitOtp(lead.buyerPhone, otp);
  } catch (err) {
    const logger = require('../../lib/logger');
    logger.error('[scheduleVisit] WATI OTP send failed', { leadId, error: err.message });
  }

  // B21/B34 — the buyer's app showed nothing when a visit was booked. The OTP
  // itself stays WhatsApp-only; this just points at it. Partner-added leads
  // have no buyerId by design, so they are skipped here.
  if (lead.buyerId) {
    await createNotification({
      userId: lead.buyerId,
      title: 'Site visit scheduled',
      message: `Your site visit for ${lead.refCode || 'your inquiry'} is set for ${new Date(scheduledAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })} IST. Your visit code was sent on WhatsApp.`,
      type: 'VISIT_SCHEDULED',
      linkUrl: `/user/inquiries/${leadId}`,
    }).catch(() => null);
    (async () => {
      const u = await prisma.user.findUnique({ where: { id: lead.buyerId }, select: { email: true } });
      if (!u?.email) return;
      const prop = lead.propertyId ? await prisma.property.findUnique({ where: { id: lead.propertyId }, select: { title: true } }) : null;
      await sendVisitScheduled(u.email, {
        propertyTitle: prop?.title || lead.propertyInterest || 'the property', leadId,
        whenText: new Date(scheduledAt).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' }) + ' IST',
      });
    })().catch((err) => logger.warn('[scheduleVisit] visit email failed', { leadId, error: err.message }));
  }
  return { message: 'Visit scheduled. OTP sent to buyer via WhatsApp.' };
}

// Resends the site-visit OTP without touching siteVisitScheduledAt (unlike
// scheduleVisit) and deliberately does NOT reset otpAttempts/otpLockedUntil —
// a resend must not be a free way to reset the 3-attempt anti-leakage lock
// (§12.2). A locked lead can't resend at all; it has to go through the
// admin-override request (§12.3) instead.
async function resendOtp(leadId, partnerId) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.siteVisitScheduledAt) throw new ApiError(400, 'No site visit scheduled for this lead');
  // BE-21 — a locked lead answers LEAD_OTP_LOCKED, so the FE can tell it from a plain rate-limit 429.
  assertVisitAction(lead, ['SITE_VISIT_SCHEDULED'], { sendsCode: true });
  await assertLeadNotPaused(lead.buyerId);

  const otp = generate();
  const otpExp = expiresAt();

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      siteVisitOTP: otp, otpGeneratedAt: new Date(), otpExpiresAt: otpExp,
      // A resend is not a new booking. A row booked before visitBookedAt existed keeps its booking moment here, so resending the
      // code cannot restart the hold through the otpGeneratedAt fallback (security audit run-2, 28 Nov 2026, rebooking variant).
      ...(!lead.visitBookedAt && { visitBookedAt: lead.otpGeneratedAt || new Date() }),
    },
  });

  try {
    await sendSiteVisitOtp(lead.buyerPhone, otp);
  } catch (err) {
    logger.error('[resendOtp] WATI OTP send failed', { leadId, error: err.message });
  }
  return { message: 'A new OTP has been sent to the buyer via WhatsApp.' };
}

// Partner-side request only — flags the lead for Admin and notifies every
// admin. It never unlocks the OTP itself; only an explicit admin action does.
async function requestOtpOverride(leadId, partnerId) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!isLocked(lead.otpLockedUntil)) throw new ApiError(400, "This lead's OTP is not currently locked");

  await prisma.lead.update({
    where: { id: leadId },
    data: { otpOverrideRequestedByPartner: true, otpOverrideRequestedAt: new Date() },
  });

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  if (admins.length > 0) {
    await broadcastNotification({
      userIds: admins.map((a) => a.id),
      title: 'OTP override requested',
      message: `A partner requested an OTP unlock for a locked lead (buyer: ${lead.buyerName}).`,
      type: 'OTP_OVERRIDE_REQUESTED',
    });
  }

  return { message: 'Admin has been notified.' };
}

async function verifyOtp(leadId, partnerId, inputOtp, ip) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  return completeVisitWithCode(lead, inputOtp, { ip, by: 'the partner' });
}

/**
 * The one way a visit becomes done with the buyer's code, shared by the broker (verifyOtp) and reception (23 Nov 2026,
 * modules/reception). Every guard runs here: open status, do-not-contact, paused buyer, expiry, early window, and the shared attempt
 * counter with its 3-try lock, so reception cannot guess codes either. The buyer's contact is revealed to the assigned broker, as before.
 */
async function completeVisitWithCode(lead, inputOtp, { ip = null, by = 'the partner', actor = null } = {}) {
  const leadId = lead.id;
  const partnerId = lead.assignedPartnerId;
  assertVisitAction(lead, ['SITE_VISIT_SCHEDULED']); // verifying reveals the buyer's number
  await assertLeadNotPaused(lead.buyerId);
  if (!lead.siteVisitOTP) throw new ApiError(400, 'No OTP generated for this lead');
  if (isLocked(lead.otpLockedUntil)) throw new ApiError(429, 'OTP locked. Contact Admin to override.', { code: 'LEAD_OTP_LOCKED' }); // BE-21
  if (isExpired(lead.otpExpiresAt)) throw new ApiError(400, 'OTP has expired');

  // B15 — checked before the OTP comparison so an early attempt never burns
  // one of the three tries.
  const earlyWindowHours = await getConfigNumber('visit_otp_early_window_hours', DEFAULT_EARLY_WINDOW_HOURS);
  if (isVisitTooEarly(lead.siteVisitScheduledAt, Date.now(), earlyWindowHours)) {
    throw new ApiError(400, `The visit is scheduled for ${new Date(lead.siteVisitScheduledAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })} IST. You can verify the OTP from ${earlyWindowHours} hour(s) before that.`, { code: 'VISIT_NOT_STARTED' });
  }

  if (lead.siteVisitOTP !== inputOtp) {
    // Counted by the database, not read-add-write: guesses sent at the same moment used to all read the same count, so the
    // 3-try lock never closed (security pass, 28 Oct 2026).
    const bumped = await prisma.lead.update({
      where: { id: leadId },
      data: { otpAttempts: { increment: 1 } },
      select: { otpAttempts: true },
    });
    const newAttempts = Number.isFinite(bumped?.otpAttempts) ? bumped.otpAttempts : (lead.otpAttempts || 0) + 1;
    const locked = maxAttemptsReached(newAttempts) ? lockUntil() : null;
    if (locked) await prisma.lead.update({ where: { id: leadId }, data: { otpLockedUntil: locked } });
    if (locked) throw new ApiError(429, 'Maximum OTP attempts reached. Lead is locked. Contact Admin.', { code: 'LEAD_OTP_LOCKED' }); // BE-21
    // BE-21 — LEAD_OTP_INVALID with attemptsLeft, instead of only encoding
    // it into the message text (which the FE must never parse).
    throw new ApiError(400, `Incorrect OTP. ${MAX_ATTEMPTS - newAttempts} attempt(s) remaining.`, { code: 'LEAD_OTP_INVALID', attemptsLeft: MAX_ATTEMPTS - newAttempts });
  }

  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: {
      isOtpVerified: true,
      otpVerifiedAt: new Date(),
      status: 'SITE_VISIT_DONE',
      siteVisitOTP: null,
      // 6.7 — verifying the OTP IS the contact-reveal event, so record who
      // did it and from where. Admin's deal-flow view needs this to answer
      // "who saw this buyer's number".
      contactRevealedAt: new Date(),
      contactRevealedByPartnerId: partnerId,
      contactRevealedIp: ip ?? null,
    },
  });

  // B16 — admins had no signal that the visit happened.
  await notifyAdmins({
    title: 'Site visit logged',
    message: `${lead.refCode || 'A lead'} · ${lead.buyerName}: ${by} verified the visit OTP.`,
    type: 'VISIT_LOGGED',
    linkUrl: `/admin/leads/${leadId}`,
  });
  if (lead.buyerId) {
    await createNotification({
      userId: lead.buyerId,
      title: 'Site visit confirmed',
      message: `Your site visit for ${lead.refCode || 'your inquiry'} has been confirmed.`,
      type: 'VISIT_LOGGED',
      linkUrl: `/user/inquiries/${leadId}`,
    }).catch(() => null);
  }

  // The broker path had no audit row (found 23 Nov 2026); one now records who completed the visit, and how.
  await createAuditLog({
    adminId: actor?.adminId ?? null, actorRole: actor?.role ?? 'PARTNER', action: 'VISIT_CODE_VERIFIED', targetType: 'Lead', targetId: leadId,
    after: { status: 'SITE_VISIT_DONE', by, partnerId: partnerId ?? null }, ipAddress: ip ?? null,
  }).catch(() => null);

  return {
    message: 'OTP verified. Buyer contact revealed.',
    buyerPhone: updated.buyerPhone,
    revealedAt: updated.contactRevealedAt,
  };
}

async function uploadDocs(leadId, partnerId, data, fileUrls) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.status === 'DROPPED') throw new ApiError(400, 'This lead is dropped, so nothing can be uploaded to it.', { code: 'LEAD_NOT_OPEN' });
  // Audit Nov 2026 (L7): once Finance has verified the letter it cannot be swapped under them; the release checklist reads that mark.
  if (fileUrls.allocationLetter && lead.allocationLetterVerifiedAt) {
    throw new ApiError(409, 'The allocation letter is already verified, so it cannot be replaced. Please contact the Realtydoor team if it is wrong.', { code: 'LETTER_ALREADY_VERIFIED' });
  }

  // Previously returned the raw update result — unmasked buyerPhone/
  // buyerEmail and the live siteVisitOTP, regardless of isOtpVerified. A
  // partner could call this right after assignment (no OTP needed) to read
  // both the buyer's real contact details and the site-visit OTP itself.
  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: {
      visitNotes: data.visitNotes,
      partnerNotes: data.partnerNotes,
      ...(fileUrls.visitPhotos ? { visitPhotoUrls: { push: fileUrls.visitPhotos } } : {}),
      ...(fileUrls.closureDocs ? { closureDocumentUrls: { push: fileUrls.closureDocs } } : {}),
      // B5.3/B5.4 — single-file slots, not arrays: there is one allocation
      // letter and one token receipt per deal, and closeLead gates on the
      // letter being present. Re-uploading replaces.
      ...(fileUrls.allocationLetter ? {
        allocationLetterUrl: fileUrls.allocationLetter,
        allocationLetterUploadedAt: new Date(),
      } : {}),
      ...(fileUrls.tokenReceipt ? { tokenReceiptUrl: fileUrls.tokenReceipt } : {}),
    },
  });
  return sanitizeLeadForPartner(updated);
}

// B4.12 — partner reports what came of the visit. Informational only: it
// never moves lead.status, so it can't be used to sidestep closeLead's
// Rule 6 escrow gate or requestDrop's admin approval.
async function updateVisitOutcome(leadId, partnerId, { outcome, note }) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (['CLOSED', 'DROPPED'].includes(lead.status)) {
    throw new ApiError(400, `This lead is already ${lead.status.toLowerCase()}`);
  }
  // An outcome only means something once the visit actually happened, which
  // is exactly what the OTP proves.
  if (!lead.isOtpVerified) {
    throw new ApiError(400, 'Verify the site-visit OTP before reporting an outcome', { code: 'OTP_NOT_VERIFIED' });
  }

  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: {
      visitOutcome: outcome,
      visitOutcomeAt: new Date(),
      ...(note !== undefined && { partnerNotes: note }),
    },
  });
  return sanitizeLeadForPartner(updated);
}

async function closeLead(leadId, partnerId, { closingPrice } = {}) {
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, assignedPartnerId: partnerId },
    include: { escrowTransactions: true },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');

  // Rule 6: A HELD escrow with a captured payment is required before closing
  const heldEscrow = lead.escrowTransactions.find((e) => e.status === 'HELD' && e.razorpayPaymentId);
  if (!heldEscrow) throw new ApiError(400, 'Escrow payment must be captured (HELD) before closing a deal (PRD Rule 6)');

  // Rule 7: CLOSED is irreversible by partner
  if (lead.status === 'CLOSED') throw new ApiError(400, 'Lead is already closed');

  // B5.3 — the allocation letter is mandatory before a deal can close. This
  // gate existed only in the frontend until now, so a direct API call could
  // close a deal with no letter on file at all. Upload it via
  // PATCH /leads/partner/:id/document (field name `allocationLetter`).
  if (!lead.allocationLetterUrl) {
    throw new ApiError(400, 'Upload the allocation letter before closing this deal', { code: 'ALLOCATION_LETTER_REQUIRED' });
  }

  await prisma.lead.update({
    where: { id: leadId },
    data: { status: 'CLOSED', closedAt: new Date(), ...(closingPrice !== undefined && { closingPrice }) },
  });

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  await Promise.all(admins.map((admin) => createNotification({
    userId: admin.id,
    title: 'Deal Closed — Escrow Review Needed',
    // B44 — the readable ref code, not the Mongo id.
    message: `Lead ${lead.refCode || `#${leadId}`} has been marked as closed. Review escrow release.`,
    type: 'DEAL_CLOSED',
    linkUrl: `/admin/leads/${leadId}`,
  })));

  // B34 — the buyer saw the inquiry card change but got no bell entry.
  if (lead.buyerId) {
    await createNotification({
      userId: lead.buyerId,
      title: 'Deal Closed',
      message: `${lead.refCode || 'Your inquiry'} has been marked as closed by your partner. Admin is reviewing the escrow release.`,
      type: 'DEAL_CLOSED',
      linkUrl: `/user/inquiries/${leadId}`,
    }).catch(() => null);
  }

  return { message: 'Lead marked as closed. Admin will review escrow release.' };
}

// ─── DROP FLOW ───────────────────────────────────────────────────────────────

async function requestDrop(leadId, partnerId, reason, reasonCode) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (['CLOSED', 'DROPPED'].includes(lead.status)) {
    throw new ApiError(400, `Cannot request a drop on a ${lead.status.toLowerCase()} lead`);
  }
  if (lead.dropRequestedByPartner) throw new ApiError(400, 'A drop request is already pending for this lead');

  // A buyer the partner registered themselves is theirs to give up: it drops at once and the buyer is free. Unless a visit was verified or a
  // token paid, and never for a lead the company gave them: those need admin's approval.
  if (lead.addedByPartnerId && String(lead.addedByPartnerId) === String(partnerId) && !lead.isOtpVerified && !(await hasHeldMoney(leadId))) {
    const now = new Date();
    await prisma.lead.update({
      where: { id: leadId },
      data: { status: 'DROPPED', droppedAt: now, droppedReason: reason, droppedReasonCode: reasonCode || 'OTHER', registrationLapsedAt: lead.registrationLapsedAt || now },
    });
    await createAuditLog({ adminId: null, actorRole: 'PARTNER', action: 'PARTNER_DROPPED_OWN_LEAD', targetType: 'Lead', targetId: leadId, after: { reason, reasonCode: reasonCode || 'OTHER' } }).catch(() => null);
    await notifyAdmins({ title: 'A partner dropped their own buyer', message: `${lead.refCode || 'A lead'}: dropped by the partner who registered it. Reason: ${reason}`, type: 'LEAD_DROPPED', linkUrl: `/admin/leads/${leadId}` }).catch(() => null);
    return { message: 'Dropped. This buyer is free again.', dropped: true };
  }

  await prisma.lead.update({
    where: { id: leadId },
    data: { dropRequestedByPartner: true, dropRequestNote: reason, dropRequestReasonCode: reasonCode || 'OTHER', dropRequestedAt: new Date() },
  });

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN' }, select: { id: true } });
  await Promise.all(admins.map((admin) => createNotification({
    userId: admin.id,
    title: 'Lead Drop Requested',
    message: `Partner has requested to drop ${lead.refCode || `Lead #${leadId}`}. Reason: ${reason}`,
    type: 'LEAD_DROP_REQUESTED',
    linkUrl: `/admin/leads/${leadId}`,
  })));

  return { message: 'Drop request submitted. Admin will review.' };
}

// Leads this partner brought that they do not hold: waiting for the team's review, or sitting in the company pool (the buyer was already
// ours, or another partner registered them first). Read-only and deliberately thin: the buyer's name, the property and where it stands.
// The partner is never told who else holds the buyer, and never sees the buyer's number.
async function getPooledLeads(partnerId) {
  const leads = await prisma.lead.findMany({
    where: { addedByPartnerId: partnerId, status: { in: ['AWAITING_ADMIN', 'UNASSIGNED'] } },
    orderBy: { createdAt: 'desc' },
    take: 100,
    select: {
      id: true, refCode: true, buyerName: true, status: true, createdAt: true, creditContestedAt: true, creditContestNote: true,
      property: { select: { title: true, city: true, locality: true } },
    },
  });
  return leads.map((l) => ({ ...l, canContest: l.status === 'UNASSIGNED' && !l.creditContestedAt }));
}

// A partner who brought the buyer and sees the lead sitting in the company pool can say so once; the admin is told and decides (assigning
// the lead to anyone settles it). The partner is never told who else holds the buyer.
// The registering partner asks, once, to hold the buyer up to 10 more days. Only in the last days of the hold. Admin decides.
async function requestHoldExtension(leadId, partnerId, note) {
  const lead = await prisma.lead.findFirst({
    where: { id: leadId, OR: [{ addedByPartnerId: partnerId }, { assignedPartnerId: partnerId, addedByPartnerId: { isSet: false } }] },
    include: { escrowTransactions: { select: { createdAt: true, heldAt: true, releasedAt: true } } },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.holdExtensionRequestedAt) throw new ApiError(409, 'You have already asked for more time on this buyer. It can be asked for once.', { code: 'EXTENSION_ALREADY_ASKED' });
  const settings = await getMoneySettings();
  const info = holdInfo(lead, new Date(), settings.partnerLeadWindowDays);
  if (!info.canRequest) {
    throw new ApiError(400, `You can ask for more time only in the last ${HOLD_REMINDER_DAYS} days of the hold, while the lead is open.`, { code: 'EXTENSION_NOT_AVAILABLE' });
  }
  await prisma.lead.update({ where: { id: leadId }, data: { holdExtensionRequestedAt: new Date(), holdExtensionNote: note } });
  await notifyAdmins({
    title: 'Partner asks for more time on a buyer',
    message: `${lead.refCode || 'A lead'}: the partner asks to hold the buyer ${HOLD_EXTENSION_DAYS} more days. Reason: ${note}`,
    type: 'LEAD_EXTENSION_REQUESTED', linkUrl: `/admin/leads/${leadId}`,
  }).catch(() => null);
  return { message: `Sent to admin. If approved, you keep this buyer ${HOLD_EXTENSION_DAYS} more days.` };
}

// Admin's decision on that request. Approving adds the days; declining ends it. Either way the partner is told, and it is recorded.
async function adminDecideHoldExtension(leadId, approve, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.holdExtensionRequestedAt || lead.holdExtensionDecidedAt) throw new ApiError(400, 'There is no pending request for more time on this lead');
  const now = new Date();
  await prisma.lead.update({
    where: { id: leadId },
    data: { holdExtensionDecidedAt: now, holdExtensionApproved: !!approve, ...(approve ? { holdExtensionDays: HOLD_EXTENSION_DAYS } : {}) },
  });
  wa(lead.addedByPartnerId || lead.assignedPartnerId, approve ? 'lead_extension_approved' : 'lead_extension_declined',
    approve ? { name: '$userName', lead_ref: lead.refCode || 'your lead', days: HOLD_EXTENSION_DAYS } : { name: '$userName', lead_ref: lead.refCode || 'your lead' });
  await createNotification({
    userId: lead.addedByPartnerId || lead.assignedPartnerId,
    title: approve ? 'More time approved' : 'More time declined',
    message: approve
      ? `${lead.refCode || 'Your lead'}: you keep this buyer ${HOLD_EXTENSION_DAYS} more days.`
      : `${lead.refCode || 'Your lead'}: admin did not extend the hold, so it ends as planned.`,
    type: 'LEAD_ASSIGNED', linkUrl: `/partners/leads/${leadId}`,
  }).catch(() => null);
  await createAuditLog({
    adminId, action: approve ? 'HOLD_EXTENSION_APPROVED' : 'HOLD_EXTENSION_DECLINED', targetType: 'Lead', targetId: leadId,
    after: { days: approve ? HOLD_EXTENSION_DAYS : 0 }, ipAddress: ip,
  });
  return { approved: !!approve };
}

// The partner who registered the buyer says the booked visit did not happen. It stops counting as a sign of life. Not for company-given leads.
async function partnerConfirmNoShow(leadId, partnerId) {
  // The partner who registered the buyer and still holds the lead; not a visit some other partner booked.
  const lead = await prisma.lead.findFirst({ where: { id: leadId, addedByPartnerId: partnerId, assignedPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.siteVisitScheduledAt) throw new ApiError(400, 'No visit is booked on this lead');
  if (lead.isOtpVerified || lead.otpVerifiedAt || lead.visitOutcomeAt) throw new ApiError(400, 'The visit was attended, so it cannot be marked a no-show');
  if (new Date(lead.siteVisitScheduledAt) > new Date()) throw new ApiError(400, 'The visit has not happened yet');
  if (lead.visitNoShowConfirmedAt) return { confirmed: true };
  const now = new Date();
  await prisma.lead.update({ where: { id: leadId }, data: { visitNoShowConfirmedAt: now } });
  await createAuditLog({ adminId: null, actorRole: 'PARTNER', action: 'VISIT_NO_SHOW_CONFIRMED', targetType: 'Lead', targetId: leadId, after: { visitNoShowConfirmedAt: now } }).catch(() => null);
  return { confirmed: true };
}

// Admin confirms that a booked visit was not attended. From then on it no longer counts as a sign of life for the hold. Recorded.
async function adminConfirmNoShow(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.siteVisitScheduledAt) throw new ApiError(400, 'No visit is booked on this lead');
  if (lead.isOtpVerified || lead.otpVerifiedAt || lead.visitOutcomeAt) throw new ApiError(400, 'The visit was attended, so it cannot be marked a no-show');
  if (new Date(lead.siteVisitScheduledAt) > new Date()) throw new ApiError(400, 'The visit has not happened yet');
  if (lead.visitNoShowConfirmedAt) return { confirmed: true };
  const now = new Date();
  await prisma.lead.update({ where: { id: leadId }, data: { visitNoShowConfirmedAt: now } });
  await createAuditLog({ adminId, action: 'VISIT_NO_SHOW_CONFIRMED', targetType: 'Lead', targetId: leadId, after: { visitNoShowConfirmedAt: now }, ipAddress: ip });
  return { confirmed: true };
}

// Admin releases a partner's registration: the buyer stops being held. Needs a reason. Not allowed while a token is held or a visit was verified.
async function adminReleaseRegistration(leadId, reason, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.addedByPartnerId) throw new ApiError(400, 'This lead was not registered by a partner');
  if (lead.registrationLapsedAt) return { released: true };
  if (lead.isOtpVerified || await hasHeldMoney(leadId)) throw new ApiError(409, 'A visit was verified or a token was paid on this lead, so it has to be settled, not released.', { code: 'RELEASE_BLOCKED' });
  const now = new Date();
  const heldByAdder = lead.assignedPartnerId && String(lead.assignedPartnerId) === String(lead.addedByPartnerId);
  await prisma.lead.update({ where: { id: leadId }, data: { registrationLapsedAt: now, ...(heldByAdder ? { assignedPartnerId: null, status: 'UNASSIGNED', assignedAt: null } : {}) } });
  await createAuditLog({ adminId, action: 'PARTNER_REGISTRATION_RELEASED', targetType: 'Lead', targetId: leadId, after: { registrationLapsedAt: now, reason }, ipAddress: ip });
  return { released: true };
}

async function contestCredit(leadId, partnerId, note) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, addedByPartnerId: partnerId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.status !== 'UNASSIGNED') throw new ApiError(400, 'Only a lead that went to the company pool can be contested', { code: 'NOT_IN_POOL' });
  if (lead.creditContestedAt) throw new ApiError(409, 'You have already asked for this lead to be reviewed', { code: 'ALREADY_CONTESTED' });
  await prisma.lead.update({ where: { id: leadId }, data: { creditContestedAt: new Date(), creditContestNote: note } });
  await notifyAdmins({
    title: 'Partner contests a lead credit',
    message: `${lead.refCode || 'A lead'} · ${lead.buyerName}: the partner who brought this buyer says they should be credited. Their note: ${note}`,
    type: 'LEAD_NEW',
    linkUrl: `/admin/leads/${leadId}`,
  });
  return { message: 'Thank you. The team will review it and get back to you.' };
}

// Admin marks the partner's uploaded allocation letter as verified. This, not the upload, is the point after which
// the buyer can no longer cancel for a refund (money model Rev 3, 2.2). Idempotent: a second call changes nothing.
async function adminVerifyAllocationLetter(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.allocationLetterUrl) throw new ApiError(400, 'No allocation letter has been uploaded for this lead', { code: 'NO_ALLOCATION_LETTER' });
  if (lead.allocationLetterVerifiedAt) return lead;

  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: { allocationLetterVerifiedAt: new Date(), allocationLetterVerifiedBy: adminId },
  });
  if (lead.buyerId) {
    await createNotification({
      userId: lead.buyerId,
      title: 'Allocation letter verified',
      message: `The allocation letter for ${lead.refCode || 'your deal'} has been verified. Your token now stays in escrow until the deal is released; a refund is no longer available here. If something is wrong, raise a dispute.`,
      type: 'ALLOCATION_LETTER_VERIFIED',
      linkUrl: `/user/inquiries/${leadId}`,
    }).catch((err) => logger.warn('[Lead] letter-verified notification failed', { leadId, error: err.message }));
    // WhatsApp copy (21 Nov 2026); silent until allocation_letter_verified is approved and listed in WATI_LIVE_TEMPLATES.
    Promise.resolve(notifyUser?.(lead.buyerId, 'allocation_letter_verified', { name: '$userName', lead_ref: lead.refCode || 'your deal' }, { leadId })).catch(() => {});
  }
  await createAuditLog({
    adminId, action: 'ALLOCATION_LETTER_VERIFIED', targetType: 'Lead', targetId: leadId,
    before: { allocationLetterVerifiedAt: null }, after: { allocationLetterVerifiedAt: updated.allocationLetterVerifiedAt },
    ipAddress: ip,
  });
  return updated;
}

// A token that is sitting in escrow right now (not one already released or refunded).
async function hasMoneyInEscrow(leadId) {
  const n = await prisma.escrowTransaction.count({ where: { leadId, status: { in: ['HELD', 'HELD_PAYOUT_FAILED', 'FROZEN'] } } });
  return n > 0;
}

async function hasHeldMoney(leadId) {
  const n = await prisma.escrowTransaction.count({ where: { leadId, status: { in: ['HELD', 'HELD_PAYOUT_FAILED', 'FROZEN', 'RELEASED', 'PARTIALLY_REFUNDED'] } } });
  return n > 0;
}

async function adminApproveDrop(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.dropRequestedByPartner) throw new ApiError(400, 'No pending drop request for this lead');
  if (lead.status === 'DROPPED') throw new ApiError(400, 'Lead is already dropped');
  // Audit Nov 2026 (L9): refund and release do not look at the lead, so a drop here would leave the buyer's token held on a dead lead
  // with nothing asking anyone to settle it.
  if (await hasMoneyInEscrow(leadId)) {
    throw new ApiError(409, 'A token is held in escrow on this lead. Refund or release it first, then approve the drop.', { code: 'DROP_BLOCKED_MONEY_HELD' });
  }

  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: {
      status: 'DROPPED',
      droppedAt: new Date(),
      droppedByAdminId: adminId,
      droppedReason: lead.dropRequestNote,
      droppedReasonCode: lead.dropRequestReasonCode || 'OTHER',
      dropRequestedByPartner: false,
      // A dropped registration stops holding the buyer at once, unless a visit was verified or a token was paid (then the owner settles it).
      ...(lead.addedByPartnerId && !lead.registrationLapsedAt && !lead.isOtpVerified && !(await hasHeldMoney(leadId)) ? { registrationLapsedAt: new Date() } : {}),
    },
  });

  if (lead.assignedPartnerId) {
    wa(lead.assignedPartnerId, 'lead_drop_approved', { name: '$userName', lead_ref: lead.refCode || 'your lead' });
    await createNotification({
      userId: lead.assignedPartnerId,
      title: 'Drop Request Approved',
      message: `Your drop request for ${lead.refCode || `Lead #${leadId}`} has been approved.`,
      type: 'LEAD_DROPPED',
      linkUrl: `/partners/leads/${leadId}`,
    });
  }

  await createAuditLog({
    adminId, action: 'LEAD_DROPPED', targetType: 'Lead', targetId: leadId,
    before: { status: lead.status },
    after: { status: 'DROPPED', droppedReason: lead.dropRequestNote },
    ipAddress: ip,
  });

  return updated;
}

async function adminRejectDrop(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.dropRequestedByPartner) throw new ApiError(400, 'No pending drop request for this lead');

  await prisma.lead.update({
    where: { id: leadId },
    data: { dropRequestedByPartner: false, dropRequestNote: null, dropRequestedAt: null },
  });

  if (lead.assignedPartnerId) {
    wa(lead.assignedPartnerId, 'lead_drop_rejected', { name: '$userName', lead_ref: lead.refCode || 'your lead' });
    await createNotification({
      userId: lead.assignedPartnerId,
      title: 'Drop Request Rejected',
      message: `Your drop request for ${lead.refCode || `Lead #${leadId}`} has been rejected. Please continue working the lead.`,
      type: 'LEAD_DROP_REJECTED',
      linkUrl: `/partners/leads/${leadId}`,
    });
  }

  await createAuditLog({
    adminId, action: 'LEAD_DROP_REJECTED', targetType: 'Lead', targetId: leadId,
    after: { dropRequestRejected: true }, ipAddress: ip,
  });

  return { message: 'Drop request rejected. Partner notified.' };
}

module.exports = {
  PARTNER_VISIBLE_LEAD_FIELDS, PARTNER_HIDDEN_LEAD_FIELDS, BUYER_VISIBLE_LEAD_FIELDS, BUYER_HIDDEN_LEAD_FIELDS: BUYER_HIDDEN_ALL, sanitizeLeadForPartner,
  requestHoldExtension, adminDecideHoldExtension, adminConfirmNoShow, adminReleaseRegistration, partnerConfirmNoShow, contestCredit, getPooledLeads, evaluateBuyerOwnership, submitLead, sanitizeLeadForBuyer, stalledInfoFor, updateVisitOutcome, partnerAddLead, getPartnerLeads, getPartnerLeadById, scheduleVisit, resendOtp, requestOtpOverride, verifyOtp, completeVisitWithCode, uploadDocs, closeLead, requestDrop, adminApproveDrop, adminRejectDrop, adminVerifyAllocationLetter };
