const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const logger = require('../../lib/logger');
const { LIVE_PARTNER, listingOwnerBlocker } = require('../../lib/partnerStanding');
const { withKeyLock } = require('../../lib/keyLock');
const { isTrustedMediaUrl } = require('../../lib/trustedUrl');
const { isAllowedTicketPhotoLink, ticketPhotoOwner } = require('./users.validator');
const { isPrivateFileLink } = require('../../lib/signedUrls');
const otpAuth = require('../../lib/otpAuth');
const escrowService = require('../escrow/escrow.service');
const { isPhoneUniqueViolation } = require('../../lib/phoneUtils');
const { sendWelcomeWhatsApp, notifyUser } = require('../../lib/wati');
const { sanitizeLeadForBuyer } = require('../leads/leads.service');
const { createPrivacyAuditLog } = require('../../lib/privacyAuditLog');
const { getMoneyInFlightReasons, revokeAllSessions } = require('../../lib/accountDeletion');
const { getLoanEligibility, resolveVerifiedDocIds, attachLoanDocuments } = require('../../lib/loanEligibility');
const { getConfigValue } = require('../config/config.service');
const { notifyAdmins, createNotification } = require('../../lib/notifications');
const { LIVE_LEADS } = require('../../lib/poolLeads');
const { canLinkLeadToUser, UNLINKED_LEAD_WHERE, UNLINKABLE_STATUSES } = require('../../lib/leadClaim');
const { presentTicketForBuyer } = require('../../lib/ticketPresenter');
const { getMoneySettings } = require('../money/moneyConfig');
const { buildServiceReceiptPdf } = require('../../lib/pdfReceipt');

const DELETION_GRACE_PERIOD_DAYS = 30;
const DEFAULT_TERMS_VERSION = '1';
const DEFAULT_PRIVACY_VERSION = '1';

// Lazy phone verification for already-authenticated users (favorites, tickets,
// loan applications, etc. — gated by requirePhone). Backed by the shared
// PhoneOtp table (purpose: PROFILE_VERIFY) — see lib/otpAuth.js. The old
// phoneOtp* columns on User are no longer read or written here.
async function requestPhoneOtp(userId, phone) {
  const duplicate = await prisma.user.findFirst({ where: { phone, NOT: { id: userId } } });
  if (duplicate) {
    throw new ApiError(409, 'Phone number already registered to another account', { code: 'PHONE_IN_USE' });
  }

  // Do NOT write `phone` to the user row here — it isn't verified yet, and
  // writing it early lets anyone lock another person's real number onto their
  // own account before ever proving they own it. The number only lands on
  // the row once verifyPhoneOtp below actually checks the code.
  const result = await otpAuth.createAndSendOtp({ phone, purpose: 'PROFILE_VERIFY' });
  return { message: 'OTP sent via WhatsApp', ...result };
}

async function verifyPhoneOtp(userId, phone, code) {
  await otpAuth.verifyOtp({ phone, purpose: 'PROFILE_VERIFY', code });

  // Re-check for a race: someone else may have claimed this number between
  // the OTP request and this verify call.
  const duplicate = await prisma.user.findFirst({ where: { phone, NOT: { id: userId } } });
  if (duplicate) {
    throw new ApiError(409, 'Phone number already registered to another account', { code: 'PHONE_IN_USE' });
  }

  const before = await prisma.user.findUnique({ where: { id: userId }, select: { phoneVerifiedAt: true, role: true } });
  try {
    await prisma.user.update({
      where: { id: userId },
      data: { phone, phoneVerified: true, phoneVerifiedAt: new Date() },
    });
  } catch (err) {
    // Same TOCTOU race as the check above — the DB-level partial unique
    // index (scripts/createPhoneUniqueIndex.js) is the real backstop.
    if (isPhoneUniqueViolation(err)) {
      throw new ApiError(409, 'Phone number already registered to another account', { code: 'PHONE_IN_USE' });
    }
    throw err;
  }
  if (before && !before.phoneVerifiedAt) sendWelcomeWhatsApp(userId, before.role).catch(() => {});
  return { phoneVerified: true, phone };
}

// Minimum partner fields for a buyer to see once a lead is assigned — no
// phone (final decision: the partner's phone is never exposed to the buyer
// at all; "Contact agent" always dials the shared telecaller number instead,
// see platform config key telecaller_phone), no email, no KYC/bank fields.
// No "city" either — User has no such field for a partner (only
// preferredCity, which is a *buyer's* onboarding preference and means
// nothing here); companyName is the real, useful identifying field instead.
const BUYER_LEAD_INCLUDE = {
  // locality/price/builtUpArea/carpetArea/bhk back the inquiry page's summary
  // lines ("Whitefield · ₹1.05Cr · 1,840 sqft" and "Agent · Whitefield") —
  // without them those lines have nothing to render on real data.
  property: { select: { title: true, slug: true, city: true, locality: true, images: true, price: true, builtUpArea: true, carpetArea: true, bhk: true } },
  // Buyers previously had no way to see their own escrow status at all —
  // not here, and not through any dedicated endpoint either (see
  // GET /api/escrow/:id, added alongside this).
  escrowTransactions: {
    select: {
      id: true, amount: true, currency: true, status: true,
      heldAt: true, releasedAt: true, refundedAt: true, failedAt: true, createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
  },
  assignedPartner: {
    select: { id: true, name: true, profileImageUrl: true, companyName: true, partnerSubType: true },
  },
};

// B21 — partner-added leads carry no buyerId. A buyer whose OTP-verified phone
// matches the number the partner entered can list and claim them here; claiming
// is what makes the inquiry (and its escrow payment) appear under their account.
async function getClaimableLeads(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, phone: true, phoneVerified: true, deletedAt: true, isSuspended: true },
  });
  if (!user?.phone || user.phoneVerified !== true) return [];
  return prisma.lead.findMany({
    where: { AND: [UNLINKED_LEAD_WHERE, LIVE_LEADS, { buyerPhone: user.phone }, { status: { notIn: UNLINKABLE_STATUSES } }] },
    select: {
      id: true, refCode: true, status: true, createdAt: true, propertyInterest: true,
      property: { select: { title: true, slug: true, city: true, locality: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
}

async function claimLead(userId, leadId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, phone: true, phoneVerified: true, deletedAt: true, isSuspended: true },
  });
  if (user?.phoneVerified !== true) {
    throw new ApiError(403, 'Verify your phone number before claiming an inquiry', { code: 'PHONE_NOT_VERIFIED' });
  }
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  // Same 404 whether it doesn't exist or isn't this buyer's to claim — a
  // different phone number must not learn that the lead exists.
  if (!lead || !canLinkLeadToUser(lead, user)) throw new ApiError(404, 'Inquiry not found');

  // Atomic: only the first claim wins if two requests race.
  const claim = await prisma.lead.updateMany({
    where: { AND: [{ id: leadId }, UNLINKED_LEAD_WHERE, LIVE_LEADS] },
    data: { buyerId: userId },
  });
  if (claim.count === 0) throw new ApiError(409, 'This inquiry has already been claimed', { code: 'LEAD_ALREADY_CLAIMED' });

  await notifyAdmins({
    title: 'Partner-added inquiry claimed by buyer',
    message: `${lead.refCode} was claimed by its buyer.`,
    type: 'LEAD_CLAIMED',
    linkUrl: `/admin/leads/${leadId}`,
  });
  return getMyLead(userId, leadId);
}

async function getMyLeads(userId) {
  const leads = await prisma.lead.findMany({
    where: { buyerId: userId },
    include: BUYER_LEAD_INCLUDE,
    orderBy: { createdAt: 'desc' },
  });
  return leads.map(sanitizeLeadForBuyer);
}

// Every payment the buyer has made (and any refund of it), newest first, for the Wallet page. Only payments that were
// actually captured appear; an abandoned checkout is not a payment. Amounts are paise. A receipt exists for each of these
// (and a processing-fee tax invoice when a fee was charged), both through /escrow/:id/receipt and /escrow/:id/fee-invoice.
const PAID_ESCROW_STATUSES = ['HELD', 'HELD_PAYOUT_FAILED', 'RELEASED', 'REFUNDED', 'FROZEN'];
async function getMyPayments(userId) {
  const rows = await prisma.escrowTransaction.findMany({
    where: { buyerId: userId, status: { in: PAID_ESCROW_STATUSES } },
    include: { lead: { select: { id: true, refCode: true, property: { select: { title: true } }, propertyInterest: true } } },
    orderBy: { createdAt: 'desc' },
  });
  return rows.map((e) => {
    const tokenPaise = e.amountPaise ?? Math.round((e.amount || 0) * 100);
    const feePaise = e.processingFeePaise > 0 ? e.processingFeePaise : 0;
    return {
      id: e.id,
      leadId: e.leadId,
      refCode: e.lead?.refCode || null,
      propertyTitle: e.lead?.property?.title || e.lead?.propertyInterest || null,
      status: e.status === 'HELD_PAYOUT_FAILED' ? 'HELD' : e.status,
      tokenPaise,
      processingFeePaise: feePaise,
      paidPaise: e.chargedPaise ?? tokenPaise + feePaise,
      // What the card was charged in all (token + Razorpay's own charge under Customer Fee Bearer), when known.
      capturedPaise: e.capturedPaise ?? null,
      gatewayChargePaise: e.gatewayChargePaise ?? null,
      paidAt: e.heldAt || e.createdAt,
      paymentId: e.razorpayPaymentId || null,
      refundedPaise: e.status === 'REFUNDED' ? (e.refundedAmountPaise > 0 ? e.refundedAmountPaise : null) : null,
      refundedAt: e.status === 'REFUNDED' ? (e.refundedAt || null) : null,
      cancellationChargePaise: e.cancellationChargePaise || 0,
      hasReceipt: true,
      hasRefundReceipt: e.status === 'REFUNDED',
      hasFeeInvoice: feePaise > 0,
    };
  });
}

// The buyer's paid service subscriptions (the price includes GST, so the split is shown), newest first.
async function getMyServicePayments(userId) {
  const [rows, settings] = await Promise.all([
    prisma.userSubscription.findMany({
      where: { userId, paymentStatus: 'SUCCESS' },
      include: { service: { select: { name: true, category: true } } },
      orderBy: { startDate: 'desc' },
    }),
    getMoneySettings(),
  ]);
  const gstPct = settings?.commission?.gstPct ?? 18;
  return rows.map((s) => {
    const paidPaise = s.amountPaidPaise ?? Math.round((s.amountPaid || 0) * 100);
    const gstPaise = paidPaise - Math.round(paidPaise / (1 + gstPct / 100));
    return {
      id: s.id, serviceName: s.service?.name || 'Service', category: s.service?.category || null,
      paidPaise, gstPaise, netPaise: paidPaise - gstPaise,
      paidAt: s.startDate, validUntil: s.endDate, paymentId: s.razorpayPaymentId || null, hasReceipt: true,
    };
  });
}

async function getServiceReceipt(userId, subscriptionId) {
  const sub = await prisma.userSubscription.findFirst({
    where: { id: subscriptionId, userId, paymentStatus: 'SUCCESS' },
    include: { service: { select: { name: true } } },
  });
  if (!sub) throw new ApiError(404, 'Payment not found');
  const [user, settings] = await Promise.all([prisma.user.findUnique({ where: { id: userId }, select: { name: true } }), getMoneySettings()]);
  return buildServiceReceiptPdf({
    serviceName: sub.service?.name, buyerName: user?.name,
    amountPaise: sub.amountPaidPaise ?? Math.round((sub.amountPaid || 0) * 100), gstPct: settings?.commission?.gstPct ?? 18,
    razorpayPaymentId: sub.razorpayPaymentId, paidAt: sub.startDate, validUntil: sub.endDate, company: settings?.company || {},
    feeBearer: settings?.processingFee?.bearer, // service payments do not record the mode; the current one is used
  });
}

// Single-lead detail for a buyer — findFirst scoped to buyerId, so another
// user's lead id (or a nonexistent one) both give the same 404, not a 403
// that would confirm the id exists. :id is validated as an ObjectId at the
// route layer, so a malformed id 400s instead of reaching Prisma at all.
async function getMyLead(userId, id) {
  const lead = await prisma.lead.findFirst({
    where: { id, buyerId: userId },
    include: BUYER_LEAD_INCLUDE,
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  return sanitizeLeadForBuyer(lead);
}

const RATEABLE_STATUSES = ['SITE_VISIT_DONE', 'CLOSED'];
// B88 — how long after rating a buyer can still change it.
const RATING_EDIT_DAYS = 7;
const ratingEditableUntil = (ratedAt) => (ratedAt ? new Date(new Date(ratedAt).getTime() + RATING_EDIT_DAYS * 24 * 3600e3) : null);

// B88 — the buyer's own ratings, newest first, each with whether it can still be changed.
async function getMyRatings(userId, now = new Date()) {
  const leads = await prisma.lead.findMany({
    where: { buyerId: userId, buyerRating: { not: null } },
    select: {
      id: true, refCode: true, buyerRating: true, buyerRatingComment: true, buyerRatedAt: true, buyerRatingEditedAt: true,
      property: { select: { title: true, city: true } },
      assignedPartner: { select: { name: true } },
    },
    orderBy: { buyerRatedAt: 'desc' },
  });
  return leads.map((l) => {
    const editableUntil = ratingEditableUntil(l.buyerRatedAt);
    return {
      leadId: l.id, refCode: l.refCode, partnerName: l.assignedPartner?.name ?? null,
      propertyTitle: l.property?.title ?? null, city: l.property?.city ?? null,
      rating: l.buyerRating, comment: l.buyerRatingComment, ratedAt: l.buyerRatedAt, editedAt: l.buyerRatingEditedAt,
      editableUntil, canEdit: !!editableUntil && now < editableUntil,
    };
  });
}

// B88 — change a rating already given, within RATING_EDIT_DAYS of the first one.
async function updateLeadRating(userId, leadId, { rating, comment }, now = new Date()) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, buyerId: userId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.buyerRating == null) throw new ApiError(400, 'You have not rated this partner yet', { code: 'NOT_RATED_YET' });
  const until = ratingEditableUntil(lead.buyerRatedAt);
  if (!until || now >= until) {
    throw new ApiError(409, `A rating can be changed for ${RATING_EDIT_DAYS} days after you give it. That time has passed.`, { code: 'RATING_EDIT_WINDOW_CLOSED' });
  }
  const updated = await prisma.lead.update({
    where: { id: leadId },
    data: { buyerRating: rating, buyerRatingComment: comment ?? null, buyerRatingEditedAt: now },
  });
  return sanitizeLeadForBuyer(updated);
}

async function rateLead(userId, leadId, { rating, comment }) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, buyerId: userId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!RATEABLE_STATUSES.includes(lead.status)) {
    throw new ApiError(400, 'You can rate the partner only after a site visit has taken place');
  }
  if (lead.buyerRating != null) throw new ApiError(409, 'You have already rated this partner for this lead');

  // Audit Nov 2026 (U8). Written only while no rating is set, so a double click cannot rate twice.
  const claim = await prisma.lead.updateMany({
    where: { id: leadId, buyerId: userId, OR: [{ buyerRating: null }, { buyerRating: { isSet: false } }] },
    data: {
      buyerRating:        rating,
      buyerRatingComment: comment ?? null,
      buyerRatedAt:        new Date(),
    },
  });
  if (claim.count === 0) throw new ApiError(409, 'You have already rated this partner for this lead');
  const updated = await prisma.lead.findUnique({ where: { id: leadId } });
  return sanitizeLeadForBuyer(updated);
}

// What a buyer would get back if they cancelled now, for the confirm screen
// (money model Rev 3, 2.2). Moves nothing.
// Token states where our team, not the buyer, decides what happens to the money next.
const TOKEN_ON_HOLD = ['FROZEN', 'HELD_PAYOUT_FAILED', 'PARTIALLY_REFUNDED'];

async function getCancelQuote(userId, leadId) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, buyerId: userId }, select: { id: true, status: true } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  const escrow = await prisma.escrowTransaction.findFirst({ where: { leadId, status: { in: ['HELD', ...TOKEN_ON_HOLD] } } });
  if (!escrow) return { hasEscrow: false };
  // A frozen, part-refunded or payout-failed token is money our team is holding: cancelling cannot refund it (and cancelLead refuses).
  if (TOKEN_ON_HOLD.includes(escrow.status)) return { hasEscrow: true, escrowId: escrow.id, stage: 'ON_HOLD', refundable: false };
  // cancelLead refuses a closed or dropped inquiry, so the quote must not promise a refund for one.
  if (['CLOSED', 'DROPPED'].includes(lead.status)) {
    return { hasEscrow: true, escrowId: escrow.id, stage: 'CLOSED', refundable: false };
  }
  const quote = await escrowService.refund(escrow.id, userId, null, { reason: 'BUYER_CANCEL', dryRun: true });
  // Razorpay's own charge on this payment (Customer Fee Bearer): the buyer paid it to Razorpay and a refund does not return it.
  return { hasEscrow: true, escrowId: escrow.id, ...quote, gatewayChargePaise: escrow.gatewayChargePaise ?? null, capturedPaise: escrow.capturedPaise ?? null };
}

async function cancelLead(userId, leadId, { reason, reasonLabel, acceptCancellationCharge }) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, buyerId: userId } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (['CLOSED', 'DROPPED'].includes(lead.status)) {
    throw new ApiError(400, `This inquiry is already ${lead.status.toLowerCase()}`);
  }

  // A token our team is holding (frozen for a dispute, partly refunded, or a failed payout) must not be orphaned: dropping the inquiry
  // here would leave the money locked with no inquiry attached, and cancelLead has no refund to give for it.
  const onHold = await prisma.escrowTransaction.findFirst({ where: { leadId, status: { in: TOKEN_ON_HOLD } }, select: { id: true, status: true } });
  if (onHold && TOKEN_ON_HOLD.includes(onHold.status)) {
    throw new ApiError(409,
      'Your token is on hold with our team, so this inquiry cannot be cancelled right now. Please contact support, or check your dispute, and we will release or refund it.',
      { code: 'ESCROW_ON_HOLD' });
  }

  const escrow = await prisma.escrowTransaction.findFirst({
    where: { leadId, status: { in: ['HELD', 'PAYMENT_PENDING'] } },
  });

  let refund;
  if (escrow?.status === 'HELD') {
    // Money model Rev 3: inside the free window the token comes back; after it,
    // and before the allocation letter is verified, the token comes back minus
    // the cancellation charge (shown at checkout, and confirmed here); after
    // verification nothing is refunded by the platform (dispute route).
    const quote = await escrowService.refund(escrow.id, userId, null, { reason: 'BUYER_CANCEL', dryRun: true });
    if (!quote.refundable) {
      // Dropping the inquiry here would leave the token HELD with no inquiry attached to it.
      throw new ApiError(409,
        'Your allocation letter has been verified, so this token can no longer be refunded by cancelling. Raise a dispute if something is wrong.',
        { code: 'NOT_REFUNDABLE_AFTER_VERIFICATION', quote });
    }
    {
      if (quote.cancellationChargePaise > 0 && acceptCancellationCharge !== true) {
        throw new ApiError(409,
          `Cancelling now keeps a cancellation charge of ₹${(quote.cancellationChargePaise / 100).toLocaleString('en-IN')} from your token. Confirm to go ahead.`,
          { code: 'CANCELLATION_CHARGE_NOT_ACCEPTED', quote });
      }
      const updatedEscrow = await escrowService.refund(escrow.id, userId, null, { reason: 'BUYER_CANCEL', actorType: 'BUYER' });
      refund = {
        amount: updatedEscrow.refundedAmountPaise / 100,
        tokenAmount: updatedEscrow.amount,
        cancellationCharge: (updatedEscrow.cancellationChargePaise || 0) / 100,
        feeReturned: false,
        refundId: updatedEscrow.razorpayRefundId,
        refundTo: 'original payment method',
        eta: '5-7 business days',
      };
    }
  } else if (escrow?.status === 'PAYMENT_PENDING') {
    // Nothing was ever captured — just close it out, no Razorpay call, no refund to report.
    await prisma.escrowTransaction.update({
      where: { id: escrow.id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    });
  }

  await prisma.lead.update({
    where: { id: leadId },
    data: {
      status: 'DROPPED',
      droppedReason: `${reasonLabel} — ${reason}`,
      droppedAt: new Date(),
    },
  });

  return { refund };
}

// B29 — the buyer confirms in the app that the deal is done. This is the same answer the WhatsApp "yes" reply gives
// (buyerFeedbackStatus VERIFIED_CLOSED), which the admin sees as the advisory "Buyer confirmed the deal" release condition.
// Only a buyer who has actually paid the token can say it, and only on their own lead. Idempotent.
async function confirmDeal(userId, leadId) {
  const lead = await prisma.lead.findFirst({ where: { id: leadId, buyerId: userId }, select: { id: true, refCode: true, status: true, buyerFeedbackStatus: true } });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.status === 'DROPPED') throw new ApiError(400, 'This inquiry is closed', { code: 'LEAD_DROPPED' });
  const paid = await prisma.escrowTransaction.findFirst({ where: { leadId, status: { in: ['HELD', 'HELD_PAYOUT_FAILED', 'RELEASED'] } }, select: { id: true } });
  if (!paid) throw new ApiError(400, 'You can confirm the deal once your token has been paid', { code: 'TOKEN_NOT_PAID' });
  if (lead.buyerFeedbackStatus === 'VERIFIED_CLOSED') return { confirmed: true, alreadyConfirmed: true };

  await prisma.lead.update({ where: { id: leadId }, data: { buyerFeedbackStatus: 'VERIFIED_CLOSED', feedbackReceivedAt: new Date() } });
  await notifyAdmins({
    title: 'Buyer confirmed the deal',
    message: `${lead.refCode || 'A buyer'} confirmed in the app that the deal is done.`,
    type: 'BUYER_CONFIRMED_DEAL',
    linkUrl: `/admin/leads/${leadId}`,
  });
  return { confirmed: true, alreadyConfirmed: false };
}

async function toggleFavorite(userId, propertyId) {
  const existing = await prisma.favorite.findFirst({ where: { userId, propertyId } });
  if (existing) {
    // Removing is always allowed, even once the listing is no longer live.
    await prisma.favorite.deleteMany({ where: { id: existing.id } });
    return { favorited: false };
  }
  // Audit Nov 2026 (U1). Only a listing the public can see may be saved; an id of a draft or hidden listing answers like a missing one.
  const property = await prisma.property.findFirst({
    where: { id: propertyId, publishStatus: 'APPROVED', isB2BOnly: false, ...LIVE_PARTNER },
    select: { id: true },
  });
  if (!property) throw new ApiError(404, 'Property not found');
  try {
    await prisma.favorite.create({ data: { userId, propertyId } });
  } catch (err) {
    if (err.code !== 'P2002') throw err; // a double click: the other request already saved it
  }
  return { favorited: true };
}

async function getFavorites(userId) {
  const favs = await prisma.favorite.findMany({
    where: { userId },
    include: {
      property: {
        select: {
          id: true, title: true, slug: true, price: true, monthlyRent: true,
          propertyType: true, listingType: true, bhk: true, locality: true,
          city: true, images: true, coverImageIndex: true, isVerified: true,
          publishStatus: true, facing: true, furnishing: true, isB2BOnly: true,
          partner: { select: { role: true, kycStatus: true, isSuspended: true, deletedAt: true } },
        },
      },
    },
    orderBy: { savedAt: 'desc' },
  });
  return favs.map((f) => {
    const p = f.property;
    const live = p && p.publishStatus === 'APPROVED' && !p.isB2BOnly && !listingOwnerBlocker(p.partner);
    if (!live) {
      // A saved listing that is no longer public shows as a placeholder, with none of its details.
      return {
        id: f.propertyId, title: 'This listing is no longer available', slug: null, images: [], unavailable: true,
        publishStatus: p ? 'UNAVAILABLE' : 'REMOVED', favoritedAt: f.savedAt,
      };
    }
    const { partner: _partner, isB2BOnly: _b2b, ...pub } = p;
    return { ...pub, favoritedAt: f.savedAt };
  });
}

async function updateProfile(userId, { notificationPreferences, city, ...rest }, ipAddress, userAgent) {
  const data = { ...rest };
  if (city !== undefined) data.preferredCity = city;

  // Backend gaps handoff, 2026-10-10 (#4) — old values are read first so
  // the audit log can record one row PER KEY THAT ACTUALLY CHANGED, not one
  // row for the whole request regardless of whether anything moved (e.g.
  // re-sending the same `push: true` the user already had shouldn't write
  // a log entry). Never phone/email/message bodies — just which boolean
  // flipped and its old/new value.
  const oldPrefs = notificationPreferences
    ? await prisma.user.findUnique({
        where: { id: userId },
        select: { notifPush: true, notifEmail: true, notifWhatsapp: true, marketingOptIn: true, notifVisitReminders: true },
      })
    : null;

  if (notificationPreferences) {
    const { push, email, whatsapp, marketing, visitReminders } = notificationPreferences;
    if (push           !== undefined) data.notifPush           = push;
    if (email          !== undefined) data.notifEmail          = email;
    if (whatsapp       !== undefined) data.notifWhatsapp       = whatsapp;
    // Privacy spec, 2026-10-10 — the Settings screen's "Marketing
    // communication" toggle now writes the same marketingOptIn/
    // marketingOptInAt pair the onboarding consent screen uses
    // (updateConsent below), instead of the old, unsynced notifMarketing.
    if (marketing      !== undefined) {
      data.marketingOptIn   = marketing;
      data.marketingOptInAt = marketing ? new Date() : null;
    }
    if (visitReminders !== undefined) data.notifVisitReminders = visitReminders;
  }

  const user = await prisma.user.update({
    where: { id: userId },
    data,
    select: {
      id: true, name: true, email: true, phone: true, phoneVerified: true,
      isNRI: true, profileImageUrl: true, role: true, updatedAt: true,
      address: true, language: true, preferredCity: true,
      buyerType: true, budget: true, bhk: true, timeline: true,
      notifPush: true, notifEmail: true, notifWhatsapp: true, marketingOptIn: true, notifVisitReminders: true,
    },
  });

  if (notificationPreferences && oldPrefs) {
    const candidates = [
      ['push',           oldPrefs.notifPush,        user.notifPush],
      ['email',          oldPrefs.notifEmail,        user.notifEmail],
      ['whatsapp',       oldPrefs.notifWhatsapp,      user.notifWhatsapp],
      ['marketing',      oldPrefs.marketingOptIn,     user.marketingOptIn],
      ['visitReminders', oldPrefs.notifVisitReminders, user.notifVisitReminders],
    ];
    for (const [field, from, to] of candidates) {
      if (notificationPreferences[field] !== undefined && from !== to) {
        await createPrivacyAuditLog({
          userId, action: 'NOTIFICATION_PREFERENCE_CHANGED', ipAddress, userAgent,
          metadata: { field, from, to },
        });
      }
    }
  }

  return formatProfileSettings(user);
}

// Shared re-nesting so the API returns notificationPreferences/city in the
// same shape the PATCH body accepts them in, not as flat DB columns.
function formatProfileSettings(user) {
  const { preferredCity, notifPush, notifEmail, notifWhatsapp, marketingOptIn, notifVisitReminders, ...rest } = user;
  return {
    ...rest,
    ...(preferredCity !== undefined && { city: preferredCity }),
    ...(notifPush !== undefined && {
      notificationPreferences: {
        push: notifPush, email: notifEmail, whatsapp: notifWhatsapp,
        marketing: marketingOptIn, visitReminders: notifVisitReminders,
      },
    }),
  };
}

// Backend gaps handoff, 2026-10-10 (follow-up) — the client's documentVersion
// is accepted (still in the schema, so an older build that still sends one
// doesn't 400) but no longer trusted to decide what got accepted. The
// frontend's own wording-revision string ("2026-06-1") would never equal a
// bumped PlatformConfig terms_version/privacy_version ("2"), so every user
// would show requiresReconsent: true the moment an admin published a new
// version — the server is the one place that actually knows which version
// is current, so it stamps that, not whatever the client happened to send.
async function updateConsent(userId, { termsAccepted, privacyAccepted, marketingOptIn }, ipAddress, userAgent) {
  const data = {};
  const now = new Date();

  let currentTermsVersion;
  let currentPrivacyVersion;
  if (termsAccepted) {
    currentTermsVersion = await getConfigValue('terms_version', DEFAULT_TERMS_VERSION);
    data.termsAcceptedAt = now;
    data.termsAcceptedVersion = currentTermsVersion;
  }
  if (privacyAccepted) {
    currentPrivacyVersion = await getConfigValue('privacy_version', DEFAULT_PRIVACY_VERSION);
    data.privacyAcceptedAt = now;
    data.privacyAcceptedVersion = currentPrivacyVersion;
  }
  if (marketingOptIn !== undefined) {
    data.marketingOptIn   = marketingOptIn;
    data.marketingOptInAt = marketingOptIn ? now : null;
  }

  const updated = await prisma.user.update({
    where: { id: userId },
    data,
    select: {
      id: true, termsAcceptedAt: true, termsAcceptedVersion: true,
      privacyAcceptedAt: true, privacyAcceptedVersion: true,
      marketingOptIn: true, marketingOptInAt: true,
    },
  });

  // One row per consent actually given this call, not one row for the whole
  // request — a caller accepting terms AND opting into marketing in the same
  // PATCH did two separate consent-worthy things, and the spec wants each
  // event individually recorded.
  if (termsAccepted)   await createPrivacyAuditLog({ userId, action: 'TERMS_ACCEPTED', documentVersion: currentTermsVersion, ipAddress, userAgent });
  if (privacyAccepted) await createPrivacyAuditLog({ userId, action: 'PRIVACY_ACCEPTED', documentVersion: currentPrivacyVersion, ipAddress, userAgent });
  if (marketingOptIn !== undefined) {
    await createPrivacyAuditLog({
      userId, action: marketingOptIn ? 'MARKETING_OPT_IN' : 'MARKETING_OPT_OUT', ipAddress, userAgent,
    });
  }

  return updated;
}

// Privacy spec, 2026-10-10 — "the app can't see what a user agreed to
// today." A single read covering every consent/preference surface the
// Settings screen shows, so the app doesn't have to assemble it from
// several endpoints.
async function getConsentState(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      termsAcceptedAt: true, privacyAcceptedAt: true,
      marketingOptIn: true, marketingOptInAt: true,
      consentWithdrawnAt: true,
      notifPush: true, notifEmail: true, notifWhatsapp: true, notifVisitReminders: true,
      deletionRequestedAt: true, deletionScheduledAt: true, deletionCancelledAt: true,
      kycConsentAt: true, partnerTermsVersion: true, partnerTermsAcceptedAt: true,
    },
  });
  if (!user) throw new ApiError(404, 'User not found');

  const {
    role, notifPush, notifEmail, notifWhatsapp, notifVisitReminders, marketingOptIn,
    kycConsentAt, partnerTermsVersion, partnerTermsAcceptedAt,
    ...rest
  } = user;

  return {
    ...rest,
    marketingOptIn,
    notificationPreferences: {
      push: notifPush, email: notifEmail, whatsapp: notifWhatsapp,
      marketing: marketingOptIn, visitReminders: notifVisitReminders,
    },
    deletionRequested: Boolean(user.deletionRequestedAt && user.deletionScheduledAt),
    // Partner-only consent surfaces — omitted entirely for buyers, rather
    // than sent as null, so the app doesn't render a partner section for a
    // role that was never shown it.
    ...(role === 'PARTNER' && { kycConsentAt, partnerTermsVersion, partnerTermsAcceptedAt }),
  };
}

// Backend gaps handoff, 2026-10-10 (#1) — nested shape the frontend's
// PrivacyActionModal/settings page actually reads (src/lib/privacy.ts),
// distinct from GET /user/consent's flatter shape above which is kept
// unchanged for whatever still reads it. requiresReconsent is true only
// when the user accepted a SPECIFIC earlier version that no longer matches
// what's currently published — never accepting at all is a different,
// pre-existing state the frontend already handles via a null acceptedAt.
async function getPrivacyState(userId) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      termsAcceptedAt: true, termsAcceptedVersion: true,
      privacyAcceptedAt: true, privacyAcceptedVersion: true, consentWithdrawnAt: true,
      marketingOptIn: true, marketingOptInAt: true,
      notifPush: true, notifEmail: true, notifWhatsapp: true, notifVisitReminders: true,
      deletionRequestedAt: true, deletionScheduledAt: true,
    },
  });
  if (!user) throw new ApiError(404, 'User not found');

  const [currentTermsVersion, currentPrivacyVersion] = await Promise.all([
    getConfigValue('terms_version', DEFAULT_TERMS_VERSION),
    getConfigValue('privacy_version', DEFAULT_PRIVACY_VERSION),
  ]);

  const requiresReconsent = Boolean(
    (user.termsAcceptedAt && user.termsAcceptedVersion && user.termsAcceptedVersion !== currentTermsVersion)
    || (user.privacyAcceptedAt && user.privacyAcceptedVersion && user.privacyAcceptedVersion !== currentPrivacyVersion)
  );

  return {
    terms:   { acceptedAt: user.termsAcceptedAt, version: user.termsAcceptedVersion },
    privacy: { acceptedAt: user.privacyAcceptedAt, version: user.privacyAcceptedVersion, withdrawnAt: user.consentWithdrawnAt },
    marketingOptIn: user.marketingOptIn,
    notificationPreferences: {
      push: user.notifPush, email: user.notifEmail, whatsapp: user.notifWhatsapp,
      marketing: user.marketingOptIn, visitReminders: user.notifVisitReminders,
    },
    currentVersions: { terms: currentTermsVersion, privacy: currentPrivacyVersion },
    requiresReconsent,
    deletion: { requestedAt: user.deletionRequestedAt, scheduledFor: user.deletionScheduledAt },
  };
}

// Backend gaps handoff, 2026-10-10 (follow-up) — scope: 'MARKETING' just
// flips the marketing opt-in off (lighter, reversible). scope: 'ALL'
// withdraws consent to processing generally AND starts the same 30-day
// deletion flow as requestAccountDeletion below (shares its core,
// including the money-in-flight block).
//
// Decided: check first, write nothing on a block (option A of the two the
// frontend asked us to pick between). The money-in-flight check runs
// before anything is written — a blocked scope:'ALL' call leaves the
// account exactly as it was (no CONSENT_WITHDRAWN, no row touched),
// 409 DELETION_BLOCKED, same as requestAccountDeletion's own block. This
// was picked over "keep the withdrawal, auto-start deletion once the
// money clears" because that needs the daily cron to track users who
// withdrew-but-couldn't-delete as a new, separate case it doesn't have
// today — this keeps withdraw-consent a single atomic action instead of
// introducing that extra state and a silent background follow-up the user
// never explicitly asked this call to do for them later.
async function withdrawConsent(userId, scope, ipAddress, userAgent) {
  const normalizedScope = scope === 'ALL' ? 'ALL' : 'MARKETING';

  if (normalizedScope === 'MARKETING') {
    const updated = await prisma.user.update({
      where: { id: userId },
      data: { marketingOptIn: false, marketingOptInAt: null },
      select: { id: true, marketingOptIn: true },
    });
    await createPrivacyAuditLog({ userId, action: 'MARKETING_OPT_OUT', ipAddress, userAgent, metadata: { scope: normalizedScope } });
    return updated;
  }

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletedAt: true } });
  if (!user) throw new ApiError(404, 'User not found');
  if (user.deletedAt) throw new ApiError(400, 'This account has already been deleted');

  const blockingReasons = await getMoneyInFlightReasons(userId);
  if (blockingReasons.length) {
    throw new ApiError(409, `Account deletion is blocked: ${blockingReasons.join('; ')}`, {
      code: 'DELETION_BLOCKED', reasons: blockingReasons,
    });
  }

  const updated = await prisma.user.update({
    where: { id: userId },
    // Security audit run-2 (28 Nov 2026), users/consent-withdrawal-all-not-enforced: withdrawing all consent also turns off
    // marketing and the WhatsApp and email switches, so every sender that reads them stops. Transactional and legal notices
    // ignore these switches and still go. In-app (notifPush) is left alone: it is not a message sent to the buyer's phone or inbox.
    data: { consentWithdrawnAt: new Date(), marketingOptIn: false, marketingOptInAt: null, notifWhatsapp: false, notifEmail: false },
    select: { id: true, consentWithdrawnAt: true },
  });
  await createPrivacyAuditLog({ userId, action: 'CONSENT_WITHDRAWN', ipAddress, userAgent, metadata: { scope: normalizedScope } });

  const deletion = await requestAccountDeletion(userId, 'Consent withdrawn (scope=ALL)', ipAddress, userAgent);
  return {
    ...updated,
    deletion: { requestedAt: deletion.deletionRequestedAt, scheduledFor: deletion.deletionScheduledAt },
    scheduledFor: deletion.deletionScheduledAt,
  };
}

// Privacy spec, 2026-10-10 — 30-day grace period, cancellable, blocked while
// money is in flight. deletionRequestedAt/deletionScheduledAt are the ACTIVE
// request state (jobs/processAccountDeletions.js acts on deletionScheduledAt
// directly); the historical fact that a request happened lives permanently
// in the audit log, not in these two columns, which cancelAccountDeletion
// below clears back to null.
//
// Backend gaps handoff, 2026-10-10 (#1/#2) — `reason` is the optional
// free-text field the new POST /user/account/deletion-request body accepts
// (stored only in the audit log metadata, never on the User row itself —
// it has no business surviving into the anonymized record). Returns
// `scheduledFor` alongside the original `deletionScheduledAt` key so both
// the old and new frontend contracts read the field they expect from the
// same response. Clerk sessions are revoked best-effort so the read-only
// lock (middleware/auth.js) isn't the only thing standing between a token
// already in a browser and the rest of the app.
async function requestAccountDeletion(userId, reason, ipAddress, userAgent) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, clerkId: true, deletedAt: true } });
  if (!user) throw new ApiError(404, 'User not found');
  if (user.deletedAt) throw new ApiError(400, 'This account has already been deleted');

  const blockingReasons = await getMoneyInFlightReasons(userId);
  if (blockingReasons.length) {
    throw new ApiError(409, `Account deletion is blocked: ${blockingReasons.join('; ')}`, {
      code: 'DELETION_BLOCKED', reasons: blockingReasons,
    });
  }

  const now = new Date();
  const deletionScheduledAt = new Date(now.getTime() + DELETION_GRACE_PERIOD_DAYS * 24 * 60 * 60 * 1000);

  const updated = await prisma.user.update({
    where: { id: userId },
    data: { deletionRequestedAt: now, deletionScheduledAt, deletionCancelledAt: null },
    select: { id: true, deletionRequestedAt: true, deletionScheduledAt: true },
  });

  await createPrivacyAuditLog({
    userId, action: 'DELETION_REQUESTED', ipAddress, userAgent,
    metadata: reason ? { reason } : undefined,
  });
  await revokeAllSessions(user.clerkId);

  return { ...updated, scheduledFor: updated.deletionScheduledAt };
}

async function cancelAccountDeletion(userId, ipAddress, userAgent) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { deletionRequestedAt: true } });
  if (!user?.deletionRequestedAt) throw new ApiError(400, 'There is no pending deletion request to cancel');

  const updated = await prisma.user.update({
    where: { id: userId },
    data: { deletionRequestedAt: null, deletionScheduledAt: null, deletionCancelledAt: new Date() },
    select: { id: true, deletionCancelledAt: true },
  });

  await createPrivacyAuditLog({ userId, action: 'DELETION_CANCELLED', ipAddress, userAgent });
  return updated;
}

function serializeDoc(doc) {
  return {
    ...doc,
    uploadedAt: doc.uploadedAt?.toISOString?.() ?? doc.uploadedAt,
    // B123 — the admin's rejection reason under an explicit, always-present
    // key (null unless the document was rejected) for the vault screen.
    rejectionReason: doc.status === 'REJECTED' ? (doc.rejectionNote ?? null) : null,
  };
}

async function getDocuments(userId) {
  const docs = await prisma.userDocument.findMany({ where: { userId }, orderBy: { uploadedAt: 'desc' } });
  return docs.map(serializeDoc);
}

async function uploadDocument(userId, documentType, fileUrl, fileName) {
  const doc = await prisma.userDocument.create({
    data: { userId, documentType, fileUrl, fileName },
  });
  return serializeDoc(doc);
}

// Backend gaps handoff, 2026-10-10 (#5) — a document attached to a loan
// that hasn't reached a terminal state is evidence a lender relied on;
// deleting it out from under a live application would leave
// documentSnapshot pointing at nothing. DISBURSED/REJECTED are the only
// terminal LoanStatus values (same set lib/accountDeletion.js's
// hasMoneyInFlight uses for "is this loan still in progress").
async function deleteDocument(userId, docId) {
  const doc = await prisma.userDocument.findFirst({ where: { id: docId, userId } });
  if (!doc) throw new ApiError(404, 'Document not found');

  const attachedLoan = await prisma.loanApplication.findFirst({
    where: { userId, submittedDocIds: { has: docId }, status: { notIn: ['DISBURSED', 'REJECTED'] } },
    select: { id: true },
  });
  if (attachedLoan) {
    throw new ApiError(409, 'This document is attached to a loan application that is still in progress and cannot be deleted', {
      code: 'DOCUMENT_IN_USE',
    });
  }

  // Security audit run-2: the stored file is deleted too (it used to stay in the bucket for good). A file a past loan record still
  // points to is kept with that record; only this row goes.
  const { vaultKeyOf, loanDocumentIds } = require('../../lib/accountDeletion');
  const key = vaultKeyOf(doc.fileUrl);
  if (key && !(await loanDocumentIds(userId)).has(String(docId))) {
    await require('../../lib/fileUpload').deleteFile(key).catch((err) => logger.warn('[deleteDocument] stored file not deleted', { docId, error: err.message }));
  }
  await prisma.userDocument.delete({ where: { id: docId } });
}

async function getSubscriptions(userId) {
  return prisma.userSubscription.findMany({
    where: { userId },
    include: {
      service: { select: { name: true, category: true } },
      tickets: { orderBy: { createdAt: 'desc' } },
    },
    orderBy: { startDate: 'desc' },
  });
}

// Audit Nov 2026 (U7). Photos on a ticket must be files uploaded to our own storage: admins open these links.
// Security audit run-2 (28 Nov 2026), users.tickets.photo-links-not-own-uploads. Our bucket is a trusted host, so a buyer could
// list another person's private file (kyc/, documents/, visits/ ...) and every answer would hand back a signed link to it. A private
// link must be a ticket upload (tickets/<name>); checked here too, not only in the validator, because this is the last stop before
// the link is stored.
// 29 Nov 2026: photos are uploaded to tickets/<buyer id>/ (uploadTicketPhotos), so a private ticket link must also be in the
// sender's own folder. Another buyer's ticket photo is refused even if its link is known.
function assertOwnPhotoLinks(userId, photos) {
  if (photos != null && !Array.isArray(photos)) throw new ApiError(400, 'Photos must be a list.', { code: 'PHOTO_LINK_NOT_TRUSTED' });
  if ((photos || []).some((u) => !isTrustedMediaUrl(u))) {
    throw new ApiError(400, 'Photos must be uploaded here, not linked from another website.', { code: 'PHOTO_LINK_NOT_TRUSTED' });
  }
  if ((photos || []).some((u) => !isAllowedTicketPhotoLink(u) || (isPrivateFileLink(u) && ticketPhotoOwner(u) !== String(userId)))) {
    throw new ApiError(400, 'Photos must be uploaded with this ticket.', { code: 'PHOTO_LINK_NOT_OWN_UPLOAD' });
  }
}

// POST /user/tickets/photos. Each file is checked against its image format (s3Upload) and stored under the buyer's own folder.
async function uploadTicketPhotos(userId, files) {
  if (!/^[a-f0-9]{24}$/.test(String(userId))) throw new ApiError(400, 'Photos could not be saved.', { code: 'PHOTO_OWNER_INVALID' });
  const { s3Upload } = require('../../lib/fileUpload');
  const urls = [];
  for (const f of files) {
    const { url } = await s3Upload(f.buffer, `tickets/${userId}`, f.originalname, f.mimetype);
    urls.push(url);
  }
  return urls;
}

async function raiseTicket(userId, subscriptionId, data) {
  assertOwnPhotoLinks(userId, data.photos);
  // Services aren't live yet — most tickets today have no subscription at
  // all. Only run the ownership/active checks when one was actually sent;
  // the 404-for-someone-else's-subscription behaviour is unchanged when it is.
  if (subscriptionId) {
    const sub = await prisma.userSubscription.findFirst({ where: { id: subscriptionId, userId } });
    if (!sub) throw new ApiError(404, 'Subscription not found');
    if (sub.paymentStatus !== 'SUCCESS') throw new ApiError(400, 'Service not active');
  }

  // Dropped from `rest` unconditionally, then re-added only when present —
  // an explicit `subscriptionId: undefined` in the create data is fine for
  // Prisma, but this keeps the intent explicit rather than relying on that.
  const { subscriptionId: _sid, ...rest } = data;
  const ticket = await prisma.serviceTicket.create({
    data: { ...rest, userId, ...(subscriptionId && { subscriptionId }) },
  });

  // B42 — admins only had the sidebar badge. Urgent tickets get a bell
  // entry; NORMAL ones stay badge-only so a busy queue doesn't flood it.
  if (ticket.priority === 'HIGH' || ticket.priority === 'URGENT') {
    await notifyAdmins({
      title: `${ticket.priority === 'URGENT' ? 'Urgent' : 'High-priority'} service ticket`,
      message: ticket.subject,
      type: 'TICKET_NEW',
      linkUrl: `/admin/tickets/${ticket.id}`,
    });
  }
  // WhatsApp receipt for the buyer (21 Nov 2026); silent until ticket_received is approved and listed in WATI_LIVE_TEMPLATES.
  Promise.resolve(notifyUser?.(userId, 'ticket_received', { name: '$userName', ticket_subject: ticket.subject || 'your request' }, { ticketId: ticket.id })).catch(() => {});
  return ticket;
}

async function getMyTickets(userId) {
  const tickets = await prisma.serviceTicket.findMany({
    where: { userId },
    include: { subscription: { include: { service: { select: { name: true } } } } },
    orderBy: { createdAt: 'desc' },
  });
  return tickets.map(presentTicketForBuyer);
}

async function getMyTicketById(userId, ticketId) {
  const ticket = await prisma.serviceTicket.findFirst({
    where: { id: ticketId, userId },
    include: { subscription: { include: { service: { select: { name: true } } } } },
  });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  return presentTicketForBuyer(ticket);
}

async function verifyTicket(userId, ticketId, { vendorRating, vendorRatingComment } = {}) {
  const ticket = await prisma.serviceTicket.findFirst({ where: { id: ticketId, userId } });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  if (ticket.status !== 'RESOLVED') throw new ApiError(400, 'Ticket is not yet resolved');

  const updated = await prisma.serviceTicket.update({
    where: { id: ticketId },
    data: {
      status: 'VERIFIED_BY_USER',
      verifiedAt: new Date(),
      ...(vendorRating !== undefined && { vendorRating }),
      ...(vendorRatingComment !== undefined && { vendorRatingComment }),
    },
  });
  // The admins were not told when a buyer closed a ticket (found on 25 Oct 2026). Never fails the buyer's action.
  await Promise.resolve(notifyAdmins({
    title: 'Ticket verified by the buyer',
    message: `${ticket.subject}${vendorRating !== undefined ? ` — vendor rated ${vendorRating} of 5` : ''}.`,
    type: 'TICKET_VERIFIED',
    linkUrl: `/admin/tickets/${ticketId}`,
  })).catch(() => {});
  return updated;
}

async function reopenTicket(userId, ticketId, reason) {
  const ticket = await prisma.serviceTicket.findFirst({ where: { id: ticketId, userId } });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  if (ticket.status !== 'RESOLVED') throw new ApiError(400, 'Only a resolved ticket can be reopened');

  // 7.6 — sticky once true: "first-time verify rate" asks whether THIS
  // ticket was ever reopened, not just whether the current resolve attempt
  // was clean.
  const updated = await prisma.serviceTicket.update({
    where: { id: ticketId },
    data: { status: 'IN_PROGRESS', reopenReason: reason, resolvedAt: null, wasReopened: true },
  });
  // The buyer says the fix did not work: admins must hear it (found on 25 Oct 2026: they did not).
  await Promise.resolve(notifyAdmins({
    title: 'Ticket reopened by the buyer',
    message: `${ticket.subject}: ${reason || 'the buyer says it is not fixed'}`,
    type: 'TICKET_REOPENED',
    linkUrl: `/admin/tickets/${ticketId}`,
  })).catch(() => {});
  return updated;
}

async function withdrawTicket(userId, ticketId) {
  const ticket = await prisma.serviceTicket.findFirst({ where: { id: ticketId, userId } });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  if (ticket.status !== 'OPEN' || ticket.vendorName) {
    throw new ApiError(400, 'This ticket can no longer be withdrawn');
  }

  await prisma.ticketComment.deleteMany({ where: { ticketId } });
  await prisma.serviceTicket.delete({ where: { id: ticketId } });
}

async function getTicketComments(userId, ticketId) {
  const ticket = await prisma.serviceTicket.findFirst({ where: { id: ticketId, userId } });
  if (!ticket) throw new ApiError(404, 'Ticket not found');

  return prisma.ticketComment.findMany({ where: { ticketId }, orderBy: { createdAt: 'asc' } });
}

async function addTicketComment(userId, ticketId, { text, photos }) {
  const ticket = await prisma.serviceTicket.findFirst({ where: { id: ticketId, userId } });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  assertOwnPhotoLinks(userId, photos);
  // Audit Nov 2026 (U7). Each note rings every admin, so a ticket takes at most 100 from the buyer.
  const mine = await prisma.ticketComment.count({ where: { ticketId, authorRole: 'USER' } });
  if (mine >= 100) throw new ApiError(429, 'This ticket has reached its limit of notes. Please wait for our reply.', { code: 'TICKET_NOTE_LIMIT' });

  const comment = await prisma.ticketComment.create({
    data: { ticketId, authorId: userId, authorRole: 'USER', text, photos: photos || [] },
  });

  // B42 — the admin never learned the user had added a note.
  await notifyAdmins({
    title: 'New note on a service ticket',
    message: `${ticket.subject}: ${text.length > 120 ? `${text.slice(0, 117)}...` : text}`,
    type: 'TICKET_USER_NOTE',
    linkUrl: `/admin/tickets/${ticketId}`,
  });
  return comment;
}

// Backend gaps handoff, 2026-10-10 (#5) — the frontend's document-upload
// step only *looked* mandatory; a direct API call could submit with no
// documents at all. submittedDocIds from the request body is accepted (so
// an older frontend build that still sends it doesn't 400) but ignored —
// the server decides which documents actually back this application, from
// whichever ones are currently verified, re-checked inside the same
// transaction as the insert so nothing changes between the check and the
// write.
async function createLoanApplication(userId, { documentSharingConsent: _documentSharingConsent, documentSharingConsentVersion, submittedDocIds: _submittedDocIds, tenureMonths, ...data }) {
  // The loan must be for one of this buyer's own inquiries where the visit is done and the token is paid (not someone else's, not a
  // cancelled one, not one that has not reached the payment yet).
  const ownInquiry = await prisma.lead.findFirst({
    where: {
      buyerId: userId, propertyId: data.propertyId, ...(data.leadId ? { id: data.leadId } : {}), status: { in: ['SITE_VISIT_DONE', 'CLOSED'] },
      escrowTransactions: { some: { status: { in: ['HELD', 'HELD_PAYOUT_FAILED', 'FROZEN', 'RELEASED'] } } },
    },
    select: { id: true },
  });
  if (!ownInquiry) {
    throw new ApiError(400, 'Choose an inquiry where your site visit is done and your token is paid. A loan application has to be for one of those properties.', { code: 'LOAN_PROPERTY_NOT_YOURS' });
  }
  const application = await prisma.$transaction(async (tx) => {
    const eligibility = await getLoanEligibility(userId, tx);
    if (!eligibility.eligible) {
      throw new ApiError(409, 'All required documents must be verified before you can apply', {
        code: 'DOCUMENTS_NOT_VERIFIED',
        blocking: eligibility.blocking,
      });
    }

    const verifiedDocIds = resolveVerifiedDocIds(eligibility);
    const documentSnapshot = eligibility.rows
      .filter((r) => r.state === 'verified' && r.document)
      .map((r) => ({
        documentId: r.document.id,
        documentType: r.document.documentType,
        fileName: r.document.fileName,
        fileUrl: r.document.fileUrl,
        verifiedAt: r.document.verifiedAt,
        verifiedByAdminId: r.document.verifiedByAdminId,
        uploadedAt: r.document.uploadedAt,
      }));

    return tx.loanApplication.create({
      data: {
        ...data, userId, leadId: ownInquiry.id,
        // tenureMonthsRequested, not tenureMonths — that column is admin-set
        // at sanction time (updateLoanStatus) and must not be clobbered by
        // what the user originally asked for.
        ...(tenureMonths != null && { tenureMonthsRequested: tenureMonths }),
        submittedDocIds: verifiedDocIds,
        documentSnapshot,
        // documentSharingConsent is required on every submission (validator
        // enforces the literal true), so this is always set, not conditional
        // on documents being attached.
        documentSharingConsentAt: new Date(),
        ...(documentSharingConsentVersion && { documentSharingConsentVersion }),
        // Dev feedback, 2026-10-08 (L4) — "on create seed the first one":
        // the tracker's dated step list should show DOCUMENTS_PENDING from
        // the very start, not only once the first admin-driven status
        // change happens.
        // B59 — an application can only be created once every required
        // document is already admin-verified (checked above), so it starts at
        // DOCUMENTS_VERIFIED. Starting at DOCUMENTS_PENDING left it stuck: the
        // admin loans screen offers Sanction/Reject only from DOCUMENTS_
        // SUBMITTED onwards and has no way to move a PENDING one forward.
        status: 'DOCUMENTS_VERIFIED',
        statusHistory: [
          { status: 'DOCUMENTS_PENDING', at: new Date().toISOString(), note: null },
          { status: 'DOCUMENTS_VERIFIED', at: new Date().toISOString(), note: 'All required documents were already verified' },
        ],
      },
    });
  });

  // B62 — neither side got an in-app signal that the application exists.
  // After the transaction commits; failures here must not undo the application.
  const applicant = await prisma.user.findUnique({ where: { id: userId }, select: { name: true } }).catch(() => null);
  await notifyAdmins({
    title: 'New loan application',
    message: `${applicant?.name || 'A buyer'} applied for a home loan${application.loanAmountRequestedPaise ? ` of ₹${Math.round(application.loanAmountRequestedPaise / 100).toLocaleString('en-IN')}` : ''}.`,
    type: 'LOAN_APPLICATION_NEW',
    linkUrl: '/admin/loans',
  });
  await createNotification({
    userId,
    title: 'Loan application received',
    message: 'We have received your loan application and will keep you posted here as it moves through the bank.',
    type: 'LOAN_STATUS_UPDATE',
    linkUrl: '/user/loans',
  }).catch(() => null);
  return application;
}

async function getLoanEligibilityForUser(userId) {
  return getLoanEligibility(userId);
}

async function getMyLoanApplications(userId) {
  const loans = await prisma.loanApplication.findMany({
    where: { userId },
    include: { property: { select: { title: true, slug: true, city: true } } },
    orderBy: { createdAt: 'desc' },
  });
  return attachLoanDocuments(loans);
}

async function getLoanApplicationById(userId, loanId) {
  const loan = await prisma.loanApplication.findFirst({ where: { id: loanId, userId } });
  if (!loan) throw new ApiError(404, 'Loan application not found');
  return attachLoanDocuments(loan);
}

async function requestVideoTour(userId, propertyId, userNote) {
  const property = await prisma.property.findFirst({
    where: { id: propertyId, publishStatus: 'APPROVED', ...LIVE_PARTNER, ...require('../properties/availability.service').ON_MARKET },
    select: { id: true, title: true },
  });
  if (!property) throw new ApiError(404, 'Property not found');

  // Audit Nov 2026 (U8). Check and write under one lock per buyer and listing, so a double click makes one request.
  const locked = await withKeyLock(`videotour:${userId}:${propertyId}`, async () => {
    const existing = await prisma.videoTourRequest.findFirst({
      where: { userId, propertyId, status: { in: ['PENDING', 'ASSIGNED'] } },
    });
    if (existing) throw new ApiError(409, 'You already have a pending video tour request for this property');
    return prisma.videoTourRequest.create({ data: { userId, propertyId, userNote } });
  });
  if (locked.busy) throw new ApiError(409, 'You already have a pending video tour request for this property');
  const tour = locked.value;
  // B79 — admins only had the sidebar count.
  await notifyAdmins({
    title: 'New video tour request',
    message: `A buyer requested a video tour of "${property.title}".`,
    type: 'VIDEO_TOUR_NEW',
  });
  return tour;
}

async function getMyVideoTours(userId) {
  return prisma.videoTourRequest.findMany({
    where: { userId },
    include: {
      property: { select: { id: true, title: true, slug: true, city: true, images: true } },
    },
    orderBy: { createdAt: 'desc' },
  });
}

const disputeService = require('../disputes/disputes.service');

module.exports = {
  getCancelQuote,
  requestPhoneOtp, verifyPhoneOtp, getClaimableLeads, claimLead, getMyLeads, getMyPayments, getMyServicePayments, getServiceReceipt, getMyLead, rateLead, getMyRatings, updateLeadRating, RATING_EDIT_DAYS, cancelLead, confirmDeal, toggleFavorite, getFavorites, updateProfile,
  formatProfileSettings,
  updateConsent,
  getConsentState, getPrivacyState, withdrawConsent, requestAccountDeletion, cancelAccountDeletion,
  getDocuments, uploadDocument, deleteDocument, getSubscriptions,
  uploadTicketPhotos, raiseTicket, getMyTickets, getMyTicketById, verifyTicket,
  reopenTicket, withdrawTicket, getTicketComments, addTicketComment,
  createLoanApplication, getMyLoanApplications, getLoanApplicationById, getLoanEligibilityForUser,
  requestVideoTour, getMyVideoTours,
  raiseDispute:    disputeService.raiseDispute,
  getMyDisputes:   disputeService.getMyDisputes,
};
