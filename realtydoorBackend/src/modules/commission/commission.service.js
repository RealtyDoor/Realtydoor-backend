const { literal } = require('../../lib/searchText'); // text a person typed is searched as plain text, never a pattern (10 Dec 2026)
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { withKeyLock } = require('../../lib/keyLock');
const { createAuditLog } = require('../../lib/auditLog');
const { createNotification } = require('../../lib/notifications');
const logger = require('../../lib/logger');
const { getConfigNumber, getConfigValue } = require('../config/config.service');
const { isSelfListedByAgent } = require('../listings/integrity.service');
const { getActiveReferralForPhone } = require('../referrals/referral.service');
const { buildCommissionReceiptPdf } = require('../../lib/pdfReceipt');
const { s3Upload } = require('../../lib/fileUpload');
const money = require('../../lib/moneyModel');
const { buildPartnerQuote } = require('../../lib/commissionQuote');
const ledger = require('../money/ledger.service');
const { getMoneySettings } = require('../money/moneyConfig');

// backend-gaps-frontend-integration.md #1 — reverses the 826a73c leftover-
// margin decision. The platform-default fee/share pre-fill is still
// config-controlled (an admin decision, just made once at platform level
// instead of per lead), but there is deliberately no hardcoded JS number
// fallback any more: "Admin sets every percentage" means nothing is ever
// silently guessed by code. If neither a rate card nor this config key
// exists, there's nothing to pre-fill and admin must enter terms by hand.
// Money model Rev 3 (22 Oct 2026) replaces these two keys with
// default_partner_rate_pct / default_platform_fee_pct (see money/moneyConfig.js,
// 1% + 1%), so there is always a platform default now. The old keys are no
// longer read.

// backend-gaps-frontend-integration.md #1, section 19 — R, the platform's
// cost-recovery retained amount, calculated from the real payment-gateway
// charges actually incurred on this fee (NOT a business margin, and NOT
// admin-entered). All four switchable via platform config — same mechanism
// as escrow.service.js's GST/TDS/fee-rate keys — and all default to 0 (a
// safe no-op) until the real Razorpay/RazorpayX schedule is supplied.
const GATEWAY_COLLECTION_PCT_KEY = 'commission_gateway_collection_pct';
const GATEWAY_PAYOUT_PCT_KEY = 'commission_gateway_payout_pct';
const GATEWAY_GST_PCT_KEY = 'commission_gateway_gst_pct';
// Open with the accountant (confirm): whether GST paid on gateway charges is
// claimed back as input credit. 'true' = it is (so it's not a real cost and
// is excluded from R); 'false' (default) = it is not, so it's added to R.
const GATEWAY_GST_INPUT_CREDIT_KEY = 'commission_gateway_gst_input_credit';

const PAYEE_ROLES = ['LISTING_AGENT', 'CLOSING_AGENT', 'ADVISOR'];
const PARTNER_ROLES = ['LISTING_AGENT', 'CLOSING_AGENT', 'ADVISOR'];
// LISTING_AGENT/CLOSING_AGENT default their payeeUserId to the lead's
// assigned partner when not given explicitly. ADVISOR never does — an
// advisor is always a different person, so it must always be named.
const ASSIGNED_PARTNER_ROLES = ['LISTING_AGENT', 'CLOSING_AGENT'];

// Float/rupee arithmetic can't land on an exact boundary, so compare with a
// cent of slack rather than requiring bit-for-bit equality.
const PCT_EPSILON = 0.01;
const RUPEE_EPSILON = 0.01;

async function getGatewayRates() {
  const [collectionPct, payoutPct, gstPct, inputCreditRaw] = await Promise.all([
    getConfigNumber(GATEWAY_COLLECTION_PCT_KEY, 0),
    getConfigNumber(GATEWAY_PAYOUT_PCT_KEY, 0),
    getConfigNumber(GATEWAY_GST_PCT_KEY, 0),
    getConfigValue(GATEWAY_GST_INPUT_CREDIT_KEY, 'false'),
  ]);
  return { collectionPct, payoutPct, gstPct, inputCreditClaimed: inputCreditRaw === 'true' };
}

// R = (collection charge + payout transfer charge) + GST on both — unless
// GST is claimed as input credit, in which case it's recoverable and so not
// a real cost, and R excludes it. feeAmount is B; pass null when it isn't
// known yet (price/feePct not set) and R comes back 0 (nothing to compute
// against yet, not a false "no cost" claim).
function computePlatformRetained(feeAmount, rates) {
  if (!feeAmount) return { retainedAmount: 0, platformPctOfFee: 0 };
  const rawCost = round2((feeAmount * (rates.collectionPct + rates.payoutPct)) / 100);
  const gst = round2((rawCost * rates.gstPct) / 100);
  const retainedAmount = rates.inputCreditClaimed ? rawCost : round2(rawCost + gst);
  const platformPctOfFee = round2((retainedAmount / feeAmount) * 100);
  return { retainedAmount, platformPctOfFee };
}

// backend-gaps-frontend-integration.md #1 — PLATFORM is no longer a
// commission LINE at all: its share is R, a gateway-cost figure computed
// independently of what admin enters here (see computePlatformRetained
// above), not a residual of these lines reaching 100%. This only resolves
// and validates the PARTNER lines actually submitted — the ΣPi + R > B
// refusal happens in setLeadTerms, once R is known.
//
// feeAmount (rupees) is required to convert an ADVISOR flat amount into its
// equivalent % of the fee — pass null when it isn't known yet (e.g. a rate
// card template, which never carries an ADVISOR line at all, or a lead whose
// price isn't set yet) and a flat-amount ADVISOR line will be refused with a
// clear reason instead of silently producing a wrong percentage.
function resolvePartnerLines(inputLines, feeAmount) {
  const submitted = inputLines || [];
  if (!submitted.length) {
    throw new ApiError(400, 'At least one commission line is required', { code: 'NO_COMMISSION_LINES' });
  }

  const seen = new Set();
  const resolved = [];
  for (const l of submitted) {
    if (!PARTNER_ROLES.includes(l.payeeRole)) {
      throw new ApiError(400, `Unknown payeeRole "${l.payeeRole}"`, { code: 'BAD_PAYEE_ROLE' });
    }
    if (seen.has(l.payeeRole)) {
      throw new ApiError(400, `Duplicate line for ${l.payeeRole}`, { code: 'DUPLICATE_PAYEE_ROLE' });
    }
    seen.add(l.payeeRole);

    if (l.payeeRole === 'ADVISOR' && l.flatAmountPaise != null) {
      if (!(l.flatAmountPaise > 0)) {
        throw new ApiError(400, 'ADVISOR flatAmountPaise must be positive', { code: 'BAD_FLAT_AMOUNT' });
      }
      if (!feeAmount) {
        throw new ApiError(400, 'A flat ADVISOR amount needs a known fee amount — set feePct and a deal price first', { code: 'FLAT_AMOUNT_NEEDS_FEE' });
      }
      if (l.flatAmountPaise > Math.round(feeAmount * 100)) {
        throw new ApiError(400, "ADVISOR's flat amount cannot exceed the fee itself", { code: 'FLAT_AMOUNT_EXCEEDS_FEE' });
      }
      resolved.push({ ...l, pct: round2((l.flatAmountPaise / 100 / feeAmount) * 100), flatAmountPaise: l.flatAmountPaise });
    } else {
      if (!(l.pct > 0)) {
        throw new ApiError(400, `${l.payeeRole} must have a positive pct`, { code: 'BAD_PCT' });
      }
      resolved.push({ ...l, flatAmountPaise: null });
    }
  }

  return resolved;
}

// Rate card templates: no ADVISOR (deal-specific, not knowable at
// template-design time — see the schema comment), no flat amounts, nothing
// to convert, and no PLATFORM line — a template only ever holds partner
// defaults now. Still bounded at 100%: a template whose partner lines alone
// already exceed the whole fee is nonsensical regardless of what R turns
// out to be for any specific lead it's later applied to.
function resolveRateCardLines(inputLines) {
  const submitted = inputLines || [];
  if (!submitted.length) {
    throw new ApiError(400, 'At least one commission line is required', { code: 'NO_COMMISSION_LINES' });
  }
  const seen = new Set();
  for (const l of submitted) {
    if (!ASSIGNED_PARTNER_ROLES.includes(l.payeeRole)) {
      throw new ApiError(400,
        `Rate card templates only support LISTING_AGENT/CLOSING_AGENT lines (got "${l.payeeRole}"). `
        + 'ADVISOR is set per deal, not in a template, since the specific advisor is not known in advance.',
        { code: 'BAD_PAYEE_ROLE' });
    }
    if (seen.has(l.payeeRole)) {
      throw new ApiError(400, `Duplicate line for ${l.payeeRole}`, { code: 'DUPLICATE_PAYEE_ROLE' });
    }
    seen.add(l.payeeRole);
    if (!(l.pct > 0)) throw new ApiError(400, `${l.payeeRole} must have a positive pct`, { code: 'BAD_PCT' });
  }
  const sum = submitted.reduce((s, l) => s + l.pct, 0);
  if (sum > 100 + PCT_EPSILON) {
    throw new ApiError(400,
      `These lines sum to ${sum.toFixed(2)}% of the fee, which leaves nothing for the platform's cost recovery.`,
      { code: 'LINES_EXCEED_FEE', sum });
  }
  return submitted;
}

// Safety net at lock time only — the lines being locked already passed this
// exact check in setLeadTerms, so it should never actually fail. It exists
// to catch a future bug in that check rather than to validate fresh admin
// input a second time.
function assertStoredLinesFitHeadroom(lines, feeAmount, retainedAmount) {
  if (feeAmount == null) return;
  const partnerTotal = lines.reduce((s, l) => s + (l.flatAmountPaise != null ? l.flatAmountPaise / 100 : round2((feeAmount * l.pct) / 100)), 0);
  if (round2(partnerTotal + retainedAmount) > feeAmount + RUPEE_EPSILON) {
    throw new ApiError(400,
      `Stored lines (₹${round2(partnerTotal)}) plus the platform's retained amount (₹${retainedAmount}) exceed the fee (₹${feeAmount}) — this is a bug, not an input error`,
      { code: 'LINES_EXCEED_HEADROOM', partnerTotal, retainedAmount, feeAmount });
  }
}

// ─── Rate cards (templates) ──────────────────────────────────────────────────

async function resolveRateCard({ propertyId, projectId, city, sellerType }) {
  // project card → property card → city card. Platform default is handled by
  // the caller, since it isn't a row. A project card is the negotiated rate
  // for one Project and applies to every listing linked to it
  // (Property.projectId), whatever the seller type.
  if (projectId) {
    const byProject = await prisma.rateCard.findFirst({
      where: { projectId, isActive: true },
      include: { lines: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (byProject) return { card: byProject, source: 'PROJECT' };
  }
  if (propertyId) {
    const byProperty = await prisma.rateCard.findFirst({
      where: { propertyId, sellerType, isActive: true },
      include: { lines: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (byProperty) return { card: byProperty, source: 'PROPERTY' };
  }
  if (city) {
    const byCity = await prisma.rateCard.findFirst({
      // A card created without a propertyId has the field MISSING, not null,
      // and a plain `null` filter doesn't match that — so city-level cards
      // never resolved and every lead fell through to the platform default.
      where: {
        city: { equals: literal(city), mode: 'insensitive' },
        OR: [{ propertyId: { isSet: false } }, { propertyId: null }],
        AND: [{ OR: [{ projectId: { isSet: false } }, { projectId: null }] }],
        sellerType,
        isActive: true,
      },
      include: { lines: true },
      orderBy: { updatedAt: 'desc' },
    });
    if (byCity) return { card: byCity, source: 'CITY' };
  }
  return { card: null, source: 'PLATFORM_DEFAULT' };
}

// The partner override replaces only the PARTNER's total share of the fee. The
// platform's cut is untouched, and the seller's price is untouched — the
// partner's slices are rescaled to fit the new share.
async function resolveOverride(partnerId, propertyId) {
  if (!partnerId) return null;
  const now = new Date();
  const candidates = await prisma.partnerCommissionOverride.findMany({
    where: {
      partnerId,
      isActive: true,
      // isSet: false as well as null — an override created without an expiry
      // has validUntil MISSING in Mongo, and a plain `null` filter does not
      // match a missing field, so a never-expiring override was silently
      // invisible and every lead fell through to the next precedence level.
      OR: [{ validUntil: { isSet: false } }, { validUntil: null }, { validUntil: { gt: now } }],
    },
    orderBy: { createdAt: 'desc' },
  });
  // A SELECTED override only applies to its listed properties; ALL applies
  // everywhere. Most recent wins.
  return candidates.find((o) =>
    o.scope === 'ALL' || (propertyId && o.propertyIds.includes(propertyId))
  ) || null;
}

// What a lead's terms WOULD be, without writing anything. Used to pre-fill at
// assignment and to show admin a preview before they agree terms.
async function previewTermsForLead(leadId) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      id: true, assignedPartnerId: true, propertyId: true, buyerPhone: true, city: true, createdAt: true,
      property: { select: { id: true, city: true, price: true, partnerId: true, projectId: true } },
    },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  // B27/B35 — read the listing partner separately instead of through the
  // required `partner` relation: a property whose partnerId points at a
  // deleted user made the nested select throw "Field partner is required … got
  // null" and blocked every release on that lead.
  const listingPartner = lead.property?.partnerId
    ? await prisma.user.findUnique({ where: { id: lead.property.partnerId }, select: { partnerSubType: true } })
    : null;

  // Who is selling drives which template applies. Falls back to AGENT, the
  // most common case, when the listing partner has no subtype set.
  //
  // R21 — an AGENT who is also the mandate's owner-of-record isn't bringing
  // a genuinely separate listing; there's no third-party owner paying an
  // agent's cut on top of the platform fee, so this resolves against the
  // OWNER rate card/template instead of AGENT's. assertPartnerNotOwnProperty
  // (3.17) is the hard backstop if a line still tries to pay that partner —
  // the fold below is what keeps prefill from hitting that error in the
  // first place, by not offering the line at all when it would only ever be
  // rejected.
  const listingSubType = listingPartner?.partnerSubType || 'AGENT';
  const selfListed = listingSubType === 'AGENT' && !!lead.propertyId && await isSelfListedByAgent(lead.propertyId);
  const sellerType = selfListed ? 'OWNER' : listingSubType;
  // backend-work-still-open.md #3 — a free-text (propertyInterest-only)
  // lead has no property to pull a city from; lead.city is the only source
  // then. A real listing's own city always wins when there is one.
  const { card, source } = await resolveRateCard({
    propertyId: lead.propertyId, projectId: lead.property?.projectId ?? null,
    city: lead.property?.city || lead.city, sellerType,
  });

  // Money model Rev 3 — the rate is the partner's % of the DEAL PRICE plus the
  // platform fee %, resolved deal terms > partner override > project >
  // property > city > platform default (moneyModel.resolveCommissionRate).
  // The platform default is a setting (1% + 1%), so there is always a rate.
  const settings = await getMoneySettings();
  const platformDefault = {
    partnerRatePct: settings.commission.partnerRatePct,
    platformFeePct: settings.commission.platformFeePct,
  };
  const cardRate = card ? rateFromCard(card) : null;
  const candidates = cardRate ? { [source]: cardRate } : {};
  const baseRate = money.resolveCommissionRate(candidates, platformDefault);

  let feePct = baseRate.totalFeePct;
  // Lines: a card brings its own split; with no card the partner takes the
  // whole partner rate as the closing agent. Pct is of the FEE, unrounded so
  // 2.5 / 3.5 stays exact when multiplied back.
  let lines = card?.lines?.length
    ? card.lines.map((l) => ({ payeeRole: l.payeeRole, pct: l.pct }))
    : platformDefault.partnerRatePct > 0
      ? [{ payeeRole: 'CLOSING_AGENT', pct: (baseRate.partnerRatePct / baseRate.totalFeePct) * 100 }]
      : [];

  // R21 — the template's LISTING_AGENT/CLOSING_AGENT line assumes whoever
  // ends up assigned is a genuine third party. When the lead has in fact
  // been assigned back to the self-listing agent themselves, that line
  // would always be refused at lock time — folded into PLATFORM instead,
  // the same shape a sale with no agent in the loop at all would have. A
  // *different* partner later assigned to close the deal is unaffected:
  // this only fires when the assignee IS the owner-of-record.
  if (selfListed && lead.assignedPartnerId && lead.assignedPartnerId === lead.property?.partnerId) {
    lines = foldSelfListedPartnerLines(lines);
  }

  // A partner override replaces only the partner's share OF THE FEE (existing
  // meaning, unchanged); the rate that results is labelled PARTNER_OVERRIDE.
  let rate = baseRate;
  const override = await resolveOverride(lead.assignedPartnerId, lead.propertyId);
  if (override) {
    lines = applyPartnerShareOverride(lines, override.partnerSharePct);
    const partnerRatePct = round6((baseRate.totalFeePct * override.partnerSharePct) / 100);
    rate = money.resolveCommissionRate({
      ...candidates,
      PARTNER_OVERRIDE: {
        partnerRatePct,
        platformFeePct: round6(baseRate.totalFeePct - partnerRatePct),
        reason: override.reason,
        ref: override.id,
      },
    }, platformDefault);
  } else if (card) {
    rate = { ...baseRate, reason: card.customReason ?? null, ref: card.id };
  }

  // R29 — this buyer was referred by an advisor; pre-fill their ADVISOR
  // line (no pct/flatAmountPaise — setLeadTerms's linesWithAdvisorDefault
  // looks up advisorStandardFeePaise, the same path a manually-added
  // advisor line without a rate already goes through) instead of requiring
  // admin to re-attach the same advisor by hand on every lead this buyer
  // generates. An explicit ADVISOR line already present (admin override,
  // or a different advisor named for this specific deal) always wins.
  const referral = await getActiveReferralForPhone(lead.buyerPhone, lead.createdAt);
  if (referral && !lines.some((l) => l.payeeRole === 'ADVISOR')) {
    lines = [...lines, { payeeRole: 'ADVISOR', payeeUserId: referral.advisorId }];
  }

  // backend-gaps-frontend-integration.md #1 — show the real headroom in the
  // preview too, not just after saving: admin should see whether these
  // lines even fit before committing to them.
  const dealPrice = lead.property?.price ?? null;
  const feeAmount = dealPrice && feePct ? round2((dealPrice * feePct) / 100) : null;
  const rates = await getGatewayRates();
  const { retainedAmount, platformPctOfFee } = computePlatformRetained(feeAmount, rates);
  const partnerTotal = feeAmount != null
    ? round2(lines.reduce((s, l) => s + (l.flatAmountPaise != null ? l.flatAmountPaise / 100 : round2((feeAmount * (l.pct || 0)) / 100)), 0))
    : null;

  return {
    leadId,
    sellerType,
    selfListed,
    referredByAdvisorId: referral?.advisorId ?? null,
    feePct,
    lines,
    dealPrice,
    feeAmount,
    platformRetained: retainedAmount,
    platformShareOfFee: platformPctOfFee,
    headroom: feeAmount != null ? round2(feeAmount - retainedAmount - partnerTotal) : null,
    resolvedFrom: rate.source,
    rate: {
      source: rate.source, partnerRatePct: rate.partnerRatePct, platformFeePct: rate.platformFeePct,
      totalFeePct: rate.totalFeePct, isCustom: rate.isCustom, reason: rate.reason,
    },
    rateCardId: card?.id ?? null,
    rateCardVersion: card?.version ?? null,
  };
}

const round6 = (n) => Math.round(n * 1e6) / 1e6;

// A card's partner rate and platform fee, whether it carries them (Rev 3) or
// predates them (partner rate = fee % x the partner lines' share of the fee).
function rateFromCard(card) {
  const total = card.feePct;
  const linesShare = (card.lines || []).reduce((sum, l) => sum + l.pct, 0);
  const partnerRatePct = card.partnerRatePct ?? round6((total * linesShare) / 100);
  const platformFeePct = card.platformFeePct ?? round6(total - partnerRatePct);
  return { partnerRatePct, platformFeePct, reason: card.customReason ?? null, ref: card.id };
}

// Rescale the ASSIGNED PARTNER's slices to a new total share. Unlike the
// pre-826a73c version, there is no PLATFORM line to recompute any more — R
// is independent of these lines entirely (see computePlatformRetained). A
// smaller partner total just means a bigger headroom, not a bigger
// platform cut.
//
// ADVISOR is deliberately excluded from the rescaling pool: a partner-share
// override changes what the assigned listing/closing partner is paid, never
// a separate advisor's flat, deal-specific fee. If an ADVISOR line is already
// present it passes through unchanged, and the override's partnerSharePct
// still applies only to LISTING_AGENT/CLOSING_AGENT.
function applyPartnerShareOverride(lines, partnerSharePct) {
  if (!(partnerSharePct >= 0 && partnerSharePct <= 100)) {
    throw new ApiError(400, 'partnerSharePct must be between 0 and 100');
  }
  const advisorLine = lines.find((l) => l.payeeRole === 'ADVISOR');
  const partnerLines = lines.filter((l) => ASSIGNED_PARTNER_ROLES.includes(l.payeeRole));
  const partnerTotal = partnerLines.reduce((s, l) => s + l.pct, 0);

  const out = [];
  if (partnerTotal > 0) {
    // Preserve the relative split between the partner roles.
    for (const l of partnerLines) {
      out.push({ ...l, pct: round2((l.pct / partnerTotal) * partnerSharePct) });
    }
  } else if (partnerSharePct > 0) {
    out.push({ payeeRole: 'CLOSING_AGENT', pct: round2(partnerSharePct) });
  }
  if (advisorLine) out.push(advisorLine);
  return out;
}

// R21 — removes LISTING_AGENT/CLOSING_AGENT lines outright when the
// assignee is the property's own self-listing partner (3.17 would refuse
// them anyway). Unlike the pre-826a73c version, nothing absorbs their
// share — it isn't "platform margin", it's just unallocated headroom now.
// ADVISOR is left untouched, same reasoning as applyPartnerShareOverride
// above: an advisor's flat, deal-specific fee has nothing to do with
// whether the listing/closing partner happens to be the owner.
function foldSelfListedPartnerLines(lines) {
  return lines.filter((l) => !ASSIGNED_PARTNER_ROLES.includes(l.payeeRole));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

// ─── Lead terms (the money record) ───────────────────────────────────────────

async function getLeadTerms(leadId) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      id: true, feePct: true, dealPriceAtLock: true, commissionLockedAt: true,
      commissionVersion: true, rateCardId: true, rateCardVersion: true,
      platformCommissionPct: true, commissionAmountPaise: true, commissionStatus: true,
      // R26 — otherwise invoiceLeadCommission/collectLeadCommission (which
      // return getLeadTerms(leadId) after writing these) silently drop them
      // from their own response despite the write having succeeded.
      invoiceUrl: true, invoicedAt: true, collectedAt: true,
    },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');

  const lines = await prisma.leadCommissionLine.findMany({
    where: { leadId, version: lead.commissionVersion },
    orderBy: { payeeRole: 'asc' },
  });

  return { ...lead, lines, locked: !!lead.commissionLockedAt, amounts: computeAmounts(lead, lines) };
}

// fee = price * feePct; each partner line = fee * pct. Seller residual is
// derived. backend-gaps-frontend-integration.md #1 — platformRetained (R)
// comes from the lead's own stored snapshot (platformCommissionPct/
// commissionAmountPaise), not from a line; headroom (B - R - ΣPi) is
// returned here so every read of a lead's terms shows it, not just the
// moment it's set.
function computeAmounts(lead, lines) {
  const price = lead.dealPriceAtLock;
  if (!price || !lead.feePct) return null;
  const feeAmount = round2((price * lead.feePct) / 100);
  const byPayee = lines.map((l) => ({
    payeeRole: l.payeeRole,
    payeeUserId: l.payeeUserId ?? null,
    pct: l.pct,
    // ADVISOR's stored flatAmountPaise is the figure that was actually
    // agreed — shown exactly, rather than recomputed from pct and risking
    // a paise of rounding drift on display.
    amount: l.flatAmountPaise != null ? round2(l.flatAmountPaise / 100) : round2((feeAmount * l.pct) / 100),
    flatAmountPaise: l.flatAmountPaise ?? null,
  }));
  const partnerTotal = round2(byPayee.reduce((s, l) => s + l.amount, 0));
  // platformCommissionPct is % of the FEE (R/B), by definition, since
  // computePlatformRetained is the only thing that ever writes it now.
  const platformRetained = lead.commissionAmountPaise != null ? round2(lead.commissionAmountPaise / 100) : 0;
  return {
    dealPrice: price,
    feeAmount,
    sellerNet: round2(price - feeAmount),
    platformRetained,
    platformShareOfFee: lead.platformCommissionPct ?? 0,
    partnerTotal,
    headroom: round2(feeAmount - platformRetained - partnerTotal),
    byPayee,
  };
}

// Write (or rewrite) a lead's negotiated lines. Before lock this edits the
// current version in place; after lock it writes a NEW version, since the old
// one is the record of what was already agreed.
//
// `lines` never includes PLATFORM — its share (R) is computed independently
// by computePlatformRetained below, never submitted. An ADVISOR line may
// omit both pct and flatAmountPaise; when it does, their standard rate
// (User.advisorStandardFeePaise) is used.
function assertMoneyNotMoved(lead) {
  const released = (lead.escrowTransactions || []).some((e) => ['RELEASED', 'HELD_PAYOUT_FAILED'].includes(e.status));
  if (released || (lead.commissionStatus && lead.commissionStatus !== 'PENDING')) {
    throw new ApiError(409, 'The money on this deal has already moved (token released or brokerage invoiced), so its rate can no longer be changed.', { code: 'DEAL_RATE_FROZEN' });
  }
}

// Audit Nov 2026 (P4). Everyone named on a commission line must be someone we could pay: a partner, KYC verified,
// not suspended and not deleted. A line with no payee falls to the assigned partner, who is checked the same way.
async function assertPayeesInGoodStanding(lines, assignedPartnerId) {
  const ids = [...new Set((lines || []).map((l) => l.payeeUserId ?? (ASSIGNED_PARTNER_ROLES.includes(l.payeeRole) ? assignedPartnerId : null)).filter(Boolean))];
  if (!ids.length) return;
  const users = await prisma.user.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, role: true, kycStatus: true, isSuspended: true, deletedAt: true },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  for (const id of ids) {
    const u = byId.get(id);
    const why = !u ? 'does not exist'
      : u.deletedAt ? 'has deleted their account'
      : u.role !== 'PARTNER' ? 'is not a partner'
      : u.isSuspended ? 'is suspended'
      : u.kycStatus !== 'VERIFIED' ? 'has no verified KYC'
      : null;
    if (why) {
      throw new ApiError(400, `${u?.name || 'The payee'} cannot be put on a commission line: this account ${why}.`, { code: 'PAYEE_NOT_ELIGIBLE', payeeUserId: id });
    }
  }
}

async function setLeadTerms(leadId, { feePct, dealPrice, lines, note, rateMeta }, adminId, ip) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      id: true, assignedPartnerId: true, commissionLockedAt: true, commissionVersion: true,
      feePct: true, dealPriceAtLock: true, city: true, propertyId: true, commissionStatus: true,
      partnerRatePct: true, platformFeePct: true,
      commissionLines: { select: { payeeRole: true, payeeUserId: true, pct: true, flatAmountPaise: true } },
      escrowTransactions: { select: { status: true } },
      property: { select: { price: true, city: true, partnerId: true, projectId: true } },
    },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  // Audit Nov 2026 (P4). The terms are what the payout and the brokerage invoice are read from, so they are frozen once
  // either has happened. This used to be checked only in setDealRate; the direct route had no guard at all.
  assertMoneyNotMoved(lead);
  await assertPayeesInGoodStanding(lines, lead.assignedPartnerId);
  const termsListingPartner = lead.property?.partnerId
    ? await prisma.user.findUnique({ where: { id: lead.property.partnerId }, select: { partnerSubType: true } })
    : null;

  // BE-13 — city/sellerType on the error data so the FE can deep-link
  // straight to the missing rate card/default, instead of admin having to
  // go find it themselves. A lightweight sellerType (listing partner's own
  // subtype, no self-listed fold) — good enough for "here's what's
  // missing," not a substitute for previewTermsForLead's real resolution.
  const diagnosticCity = lead.property?.city || lead.city || null;
  const diagnosticSellerType = termsListingPartner?.partnerSubType || 'AGENT';

  const effectiveFeePct = feePct ?? lead.feePct;
  if (!(effectiveFeePct > 0)) {
    throw new ApiError(400, 'feePct is required (no default could be resolved)', {
      code: 'FEE_PCT_REQUIRED', city: diagnosticCity, sellerType: diagnosticSellerType,
    });
  }
  const effectivePrice = dealPrice ?? lead.dealPriceAtLock ?? lead.property?.price ?? null;
  const feeAmount = effectivePrice != null ? round2((effectivePrice * effectiveFeePct) / 100) : null;

  // BE-13 — mirrors FEE_PCT_REQUIRED above: no lines were submitted and
  // there's nothing to fall back to (no rate card for this city/sellerType,
  // no platform-wide default_partner_share_pct) — a more actionable error
  // than resolvePartnerLines' own generic NO_COMMISSION_LINES, which says
  // nothing about WHY nothing could be pre-filled.
  if (!lines?.length) {
    const [{ card }, moneySettings] = await Promise.all([
      resolveRateCard({
        propertyId: lead.propertyId, projectId: lead.property?.projectId ?? null,
        city: diagnosticCity, sellerType: diagnosticSellerType,
      }),
      getMoneySettings(),
    ]);
    if (!card && !(moneySettings.commission.partnerRatePct > 0)) {
      throw new ApiError(400,
        'No commission lines were given, and no rate card or platform default exists for this city/seller type to fall back to.',
        { code: 'PARTNER_SHARE_PCT_REQUIRED', city: diagnosticCity, sellerType: diagnosticSellerType });
    }
  }

  // A line that names neither pct nor flatAmountPaise is only legal for
  // ADVISOR, and only when that advisor has a standard rate on file — filled
  // in here, before the lines are resolved, so resolvePartnerLines never
  // has to know about user profiles.
  const linesWithAdvisorDefault = await Promise.all((lines || []).map(async (l) => {
    if (l.payeeRole !== 'ADVISOR' || l.pct != null || l.flatAmountPaise != null) return l;
    const advisor = await prisma.user.findUnique({ where: { id: l.payeeUserId }, select: { advisorStandardFeePaise: true, name: true } });
    if (!advisor?.advisorStandardFeePaise) {
      throw new ApiError(400,
        `This advisor has no standard rate set and none was given for this deal. `
        + 'Set advisorStandardFeePaise on their profile, or pass flatAmountPaise/pct explicitly.',
        { code: 'ADVISOR_RATE_REQUIRED' });
    }
    return { ...l, flatAmountPaise: advisor.advisorStandardFeePaise };
  }));

  const resolvedLines = resolvePartnerLines(linesWithAdvisorDefault, feeAmount);

  // backend-gaps-frontend-integration.md #1 — R, calculated from the real
  // gateway rates, never admin-entered. Refuse outright if the partner
  // lines plus R would exceed the fee itself — ΣPi + R > B.
  const rates = await getGatewayRates();
  const { retainedAmount, platformPctOfFee } = computePlatformRetained(feeAmount, rates);
  if (feeAmount != null) {
    const partnerTotal = round2(resolvedLines.reduce((s, l) => s + (l.flatAmountPaise != null ? l.flatAmountPaise / 100 : round2((feeAmount * l.pct) / 100)), 0));
    if (round2(partnerTotal + retainedAmount) > feeAmount + RUPEE_EPSILON) {
      throw new ApiError(400,
        `Partner shares (₹${partnerTotal}) plus the platform's retained cost-recovery amount `
        + `(₹${retainedAmount}) exceed the brokerage fee itself (₹${feeAmount}). Reduce one or more shares.`,
        { code: 'LINES_EXCEED_HEADROOM', partnerTotal, retainedAmount, feeAmount,
          headroom: round2(feeAmount - retainedAmount - partnerTotal) });
    }
  }

  const wasLocked = !!lead.commissionLockedAt;
  const version = wasLocked ? lead.commissionVersion + 1 : lead.commissionVersion;

  // Money model Rev 3 — what the partner and the seller are quoted, frozen
  // with the terms: the assigned partner's % of the DEAL PRICE (their lines'
  // share of the fee x the fee %), and the platform fee as the rest. Terms
  // typed by hand count as DEAL; a pre-fill passes the card / override / default
  // it came from in rateMeta.
  const moneySettings = await getMoneySettings();
  const partnerLinesPct = resolvedLines
    .filter((l) => ASSIGNED_PARTNER_ROLES.includes(l.payeeRole))
    .reduce((sum, l) => sum + l.pct, 0);
  const snapPartnerRate = round6((effectiveFeePct * partnerLinesPct) / 100);
  const snapPlatformFee = round6(effectiveFeePct - snapPartnerRate);
  // Security audit run-2 (money): this route used to accept a 100% fee paid 100% to one partner, while /deal-rate and the rate
  // cards cap each side at 20% of the deal price. The same caps now hold here, so the per-deal route cannot pay out more.
  if (snapPartnerRate > 20 || snapPlatformFee > 20) {
    throw new ApiError(400, "The partner's share and Realtydoor's share can each be at most 20% of the deal price.", {
      code: 'RATE_ABOVE_CAP', partnerRatePct: snapPartnerRate, platformFeePct: snapPlatformFee,
    });
  }
  const rateSnapshot = {
    partnerRatePct: snapPartnerRate,
    platformFeePct: snapPlatformFee,
    commissionRateSource: rateMeta?.source ?? 'DEAL',
    commissionRateCustom: snapPartnerRate !== moneySettings.commission.partnerRatePct
      || snapPlatformFee !== moneySettings.commission.platformFeePct,
    commissionRateReason: rateMeta?.reason ?? note ?? null,
  };

  // Agent-never-earns-on-own-property (3.17): a partner must not be paid for
  // selling a listing they themselves own.
  await assertPartnerNotOwnProperty(leadId, resolvedLines);

  await prisma.$transaction([
    // Only the current unlocked version is replaced; superseded versions are
    // left in place as history.
    ...(wasLocked ? [] : [prisma.leadCommissionLine.deleteMany({ where: { leadId, version } })]),
    prisma.leadCommissionLine.createMany({
      data: resolvedLines.map((l) => ({
        leadId,
        payeeRole: l.payeeRole,
        // ASSIGNED_PARTNER_ROLES default to the lead's assigned partner.
        // ADVISOR never defaults — it is always a different, explicitly
        // named person, enforced by the validator requiring payeeUserId.
        payeeUserId: l.payeeUserId ?? (ASSIGNED_PARTNER_ROLES.includes(l.payeeRole) ? lead.assignedPartnerId : null),
        pct: l.pct,
        flatAmountPaise: l.flatAmountPaise ?? null,
        reason: l.reason ?? null,
        version,
      })),
    }),
    prisma.lead.update({
      where: { id: leadId },
      data: {
        feePct: effectiveFeePct,
        ...(effectivePrice != null && { dealPriceAtLock: effectivePrice }),
        commissionVersion: version,
        // backend-gaps-frontend-integration.md #1 — platformCommissionPct is
        // now R/B (platformPctOfFee), stored as a snapshot of the gateway
        // rates at the moment terms were set/revised, same as the rest of
        // this record. commissionAmountPaise is R itself, in paise.
        platformCommissionPct: platformPctOfFee,
        ...(feeAmount != null && { commissionAmountPaise: Math.round(retainedAmount * 100) }),
        ...rateSnapshot,
      },
    }),
  ]);

  await createAuditLog({
    adminId, action: wasLocked ? 'COMMISSION_REVISED' : 'COMMISSION_TERMS_SET',
    targetType: 'Lead', targetId: leadId,
    // Security audit run-2: the deal price is the multiplier of every payout, so both sides of it are recorded.
    before: {
      version: lead.commissionVersion, feePct: lead.feePct, dealPriceAtLock: lead.dealPriceAtLock ?? null,
      partnerRatePct: lead.partnerRatePct ?? null, platformFeePct: lead.platformFeePct ?? null,
      lines: lead.commissionLines ?? null,
    },
    after: {
      version, feePct: effectiveFeePct, dealPriceAtLock: effectivePrice, lines: resolvedLines, retainedAmount, note: note ?? null,
      partnerRatePct: snapPartnerRate, platformFeePct: snapPlatformFee,
      rateSource: rateSnapshot.commissionRateSource, custom: rateSnapshot.commissionRateCustom,
    },
    ipAddress: ip,
  });

  return getLeadTerms(leadId);
}

// Money model Rev 3 — "change the rate on this one deal": the partner's % and Realtydoor's % of the DEAL PRICE, which are
// what the partner earns and what the seller / developer is invoiced (partner + platform + GST). It writes the lead's
// commission terms through setLeadTerms, so it is audited, versioned (a locked deal gets a new version, the old one stays
// as history) and re-snapshots the rate on the lead. Nothing about the buyer's token changes.
// Refused once the deal's money has moved: the token is released, or the brokerage is already invoiced.
async function setDealRate(leadId, { partnerRatePct, platformFeePct, reason }, adminId, ip) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      id: true, refCode: true, assignedPartnerId: true, commissionLockedAt: true, commissionStatus: true, partnerRatePct: true,
      escrowTransactions: { select: { status: true } },
    },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (!lead.assignedPartnerId) throw new ApiError(400, 'Assign a partner to this deal before setting its rate', { code: 'NO_ASSIGNED_PARTNER' });
  const released = (lead.escrowTransactions || []).some((e) => ['RELEASED', 'HELD_PAYOUT_FAILED'].includes(e.status));
  if (released || (lead.commissionStatus && lead.commissionStatus !== 'PENDING')) {
    throw new ApiError(409, 'The money on this deal has already moved (token released or brokerage invoiced), so its rate can no longer be changed.', { code: 'DEAL_RATE_FROZEN' });
  }

  const settings = await getMoneySettings();
  const platform = platformFeePct ?? settings.commission.platformFeePct;
  const total = round6(partnerRatePct + platform);
  if (!(partnerRatePct > 0)) throw new ApiError(400, 'The partner rate must be above 0%', { code: 'PARTNER_RATE_REQUIRED' });
  if (!(total > 0)) throw new ApiError(400, 'The total rate must be above 0%', { code: 'FEE_PCT_REQUIRED' });
  const custom = partnerRatePct !== settings.commission.partnerRatePct || platform !== settings.commission.platformFeePct;
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (custom && cleanReason.length < 5) {
    throw new ApiError(400,
      `A rate different from the platform default (${settings.commission.partnerRatePct}% + ${settings.commission.platformFeePct}%) needs a reason of at least 5 characters.`,
      { code: 'RATE_REASON_REQUIRED' });
  }

  const terms = await module.exports.setLeadTerms(leadId, {
    feePct: total,
    lines: [{ payeeRole: 'CLOSING_AGENT', pct: round6((partnerRatePct / total) * 100) }],
    note: cleanReason || undefined,
    rateMeta: { source: 'DEAL', reason: cleanReason || null },
  }, adminId, ip);

  // A partner who already saw a locked rate is told it changed (before the work, not after the payout).
  if (lead.commissionLockedAt && lead.partnerRatePct != null && lead.partnerRatePct !== partnerRatePct) {
    await createNotification({
      userId: lead.assignedPartnerId,
      title: 'Commission rate changed',
      message: `Your commission on ${lead.refCode || 'a deal'} is now ${partnerRatePct}% of the deal price (was ${lead.partnerRatePct}%).${cleanReason ? ` Reason: ${cleanReason}` : ''}`,
      type: 'COMMISSION_RATE_CHANGED',
      linkUrl: `/partners/leads/${leadId}`,
    }).catch((err) => logger.warn('[Commission] rate-change notification failed', { leadId, error: err.message }));
  }
  return terms;
}

// 3.17 — refuse to pay a partner commission on their own listing.
async function assertPartnerNotOwnProperty(leadId, lines) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { assignedPartnerId: true, property: { select: { partnerId: true } } },
  });
  const ownerId = lead?.property?.partnerId;
  if (!ownerId) return;

  const paidPartnerIds = new Set(
    lines.filter((l) => PARTNER_ROLES.includes(l.payeeRole))
      .map((l) => l.payeeUserId ?? lead.assignedPartnerId)
      .filter(Boolean)
  );
  if (paidPartnerIds.has(ownerId)) {
    throw new ApiError(400, 'A partner cannot earn commission on their own listing', {
      code: 'OWN_PROPERTY_COMMISSION',
    });
  }
}

// Pre-fill from the template chain, then hand back the editable draft.
async function prefillLeadTerms(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { id: true, commissionLockedAt: true },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.commissionLockedAt) {
    throw new ApiError(400, 'Terms are already locked — revise them instead', { code: 'COMMISSION_LOCKED' });
  }

  const preview = await previewTermsForLead(leadId);

  // R21 — the fold in previewTermsForLead strips the only partner line this
  // lead had (it would just be rejected by assertPartnerNotOwnProperty
  // anyway), which leaves nothing to prefill. That's a real "needs a human
  // decision" state, not a bug — surfaced here with the actual cause instead
  // of letting it fall through to setLeadTerms' generic "at least one line
  // is required", which doesn't say why there's no line to begin with.
  if (preview.selfListed && !preview.lines.length) {
    throw new ApiError(400,
      "This lead is assigned to the property's own self-listing partner, who cannot earn commission on their "
      + 'own listing. Assign a different partner to close this deal, then set commission terms.',
      { code: 'SELF_LISTED_NO_PARTNER_ASSIGNED' });
  }

  const saved = await setLeadTerms(leadId, {
    feePct: preview.feePct,
    dealPrice: preview.dealPrice,
    lines: preview.lines,
    note: `Pre-filled from ${preview.resolvedFrom}`,
    rateMeta: { source: preview.rate.source, reason: preview.rate.reason },
  }, adminId, ip);

  await prisma.lead.update({
    where: { id: leadId },
    data: { rateCardId: preview.rateCardId, rateCardVersion: preview.rateCardVersion },
  });

  return { ...saved, resolvedFrom: preview.resolvedFrom };
}

async function lockLeadTerms(leadId, adminId, ip) {
  const terms = await getLeadTerms(leadId);
  if (terms.commissionLockedAt) {
    throw new ApiError(400, 'Terms are already locked', { code: 'COMMISSION_LOCKED' });
  }
  if (!terms.lines.length) {
    throw new ApiError(400, 'Set the commission terms before locking', { code: 'NO_COMMISSION_LINES' });
  }
  assertStoredLinesFitHeadroom(terms.lines, terms.amounts?.feeAmount ?? null, terms.amounts?.platformRetained ?? 0);

  // Conditional on "not locked yet", so two clicks lock once and notify once (Audit Nov 2026, P10).
  const lockClaim = await prisma.lead.updateMany({
    where: { id: leadId, OR: [{ commissionLockedAt: null }, { commissionLockedAt: { isSet: false } }] },
    data: { commissionLockedAt: new Date() },
  });
  if (!lockClaim.count) throw new ApiError(400, 'Terms are already locked', { code: 'COMMISSION_LOCKED' });
  const locked = await prisma.lead.findUnique({ where: { id: leadId } });

  await createAuditLog({
    adminId, action: 'COMMISSION_LOCKED', targetType: 'Lead', targetId: leadId,
    after: { version: locked.commissionVersion, feePct: locked.feePct }, ipAddress: ip,
  });

  // R32 — every named partner payee (LISTING_AGENT/CLOSING_AGENT/ADVISOR)
  // finds out what they're actually earning once it's locked, not only on
  // request. Fired here specifically, not on every prefill/revision before
  // this — terms can churn while still unlocked, and notifying on each
  // revision would be noise for a figure that isn't final yet.
  const amountsByPayee = new Map((terms.amounts?.byPayee || []).map((a) => [`${a.payeeRole}:${a.payeeUserId}`, a]));
  for (const line of terms.lines) {
    if (!PARTNER_ROLES.includes(line.payeeRole) || !line.payeeUserId) continue;
    const amt = amountsByPayee.get(`${line.payeeRole}:${line.payeeUserId}`);
    await createNotification({
      userId: line.payeeUserId,
      title: 'Commission locked',
      message: amt?.amount != null
        ? `Your commission for this deal is locked at ₹${amt.amount.toLocaleString('en-IN')}.`
        : `Your commission for this deal is locked at ${line.pct}% of the brokerage fee.`,
      type: 'COMMISSION_LOCKED',
      linkUrl: '/partners/finance',
    });
  }

  return getLeadTerms(leadId);
}

// ─── R26 — owner success-fee payment record + receipt ───────────────────────
// PENDING → INVOICED → COLLECTED, with DISPUTED as an off-ramp from either.
// A simple payment receipt (confirms the amount and whether it's paid) —
// deliberately not a GST tax invoice (no GSTIN/HSN/CGST-SGST split); see
// lib/pdfReceipt.js. "The owner" here is whoever is actually on the hook for
// the fee — property.partnerId, which is the real owner for an OWNER
// listing and, after R21, also correctly resolves to the self-listing agent
// rather than a third party that doesn't exist.
async function invoiceLeadCommission(leadId, adminId, ip) {
  const terms = await getLeadTerms(leadId);
  if (!terms.commissionLockedAt) {
    throw new ApiError(400, 'Lock the commission terms before invoicing', { code: 'COMMISSION_NOT_LOCKED' });
  }
  if (terms.commissionStatus !== 'PENDING') {
    throw new ApiError(400, `Cannot invoice from status ${terms.commissionStatus}`, { code: 'INVALID_COMMISSION_STATUS' });
  }

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      refCode: true,
      property: { select: { title: true, partnerId: true } },
    },
  });
  const invoicePayer = lead.property?.partnerId
    ? await prisma.user.findUnique({ where: { id: lead.property.partnerId }, select: { name: true, companyName: true } })
    : null;

  const invoicedAt = new Date();
  // Claim PENDING -> INVOICED before the PDF and the ledger entry, so two clicks raise one invoice (Audit Nov 2026, P10).
  // Put back if the PDF or the upload fails.
  const invoiceClaim = await prisma.lead.updateMany({
    where: { id: leadId, commissionStatus: 'PENDING' },
    data: { commissionStatus: 'INVOICED', invoicedAt },
  });
  if (!invoiceClaim.count) throw new ApiError(409, 'This commission was just invoiced by someone else.', { code: 'INVALID_COMMISSION_STATUS' });
  let url;
  try {
  const pdfBuffer = await buildCommissionReceiptPdf({
    refCode: lead.refCode,
    propertyTitle: lead.property?.title,
    payerName: invoicePayer?.companyName || invoicePayer?.name,
    feePct: terms.feePct,
    dealPrice: terms.dealPriceAtLock,
    feeAmount: terms.amounts?.feeAmount,
    invoicedAt,
    collectedAt: null,
  });
  ({ url } = await s3Upload(pdfBuffer, 'receipts', `receipt-${leadId}.pdf`, 'application/pdf'));
  await prisma.lead.update({ where: { id: leadId }, data: { invoiceUrl: url } });
  } catch (err) {
    await prisma.lead.updateMany({ where: { id: leadId, commissionStatus: 'INVOICED', invoicedAt }, data: { commissionStatus: 'PENDING', invoicedAt: null } }).catch(() => {});
    throw err;
  }

  if (lead.property?.partnerId) {
    await createNotification({
      userId: lead.property.partnerId,
      title: 'Success fee invoice issued',
      message: terms.amounts?.feeAmount != null
        ? `Your success fee of ₹${terms.amounts.feeAmount.toLocaleString('en-IN')} for "${lead.property.title}" is now due.`
        : `Your success fee for "${lead.property.title}" is now due.`,
      type: 'COMMISSION_INVOICED',
      // An in-app page, not the file: the bucket is private (Audit Nov 2026 A1, P12) and a raw link opens as "access denied".
      linkUrl: '/partners/finance',
    });
  }

  await createAuditLog({
    adminId, actorRole: 'ADMIN', action: 'COMMISSION_INVOICED', targetType: 'Lead', targetId: leadId,
    after: { invoiceUrl: url, invoicedAt }, ipAddress: ip,
  });
  await ledger.onBrokerageInvoiced({ id: leadId, sellerId: lead.property?.partnerId }, await sellerInvoiceFromTerms(terms), { adminId });

  return getLeadTerms(leadId);
}

// The TDS a seller held back from our fee is never negative and never more than the invoice it came out of.
function assertTdsWithinInvoice(tdsRupees, invoiceTotalPaise) {
  const tdsPaise = money.toPaise(tdsRupees || 0);
  if (!Number.isFinite(tdsPaise) || tdsPaise < 0) {
    throw new ApiError(400, 'The TDS deducted cannot be negative', { code: 'TDS_INVALID' });
  }
  if (tdsPaise > invoiceTotalPaise) {
    throw new ApiError(400, 'The TDS deducted cannot be more than the invoice total', { code: 'TDS_EXCEEDS_INVOICE' });
  }
}

async function collectLeadCommission(leadId, adminId, ip, { tdsDeductedRupees = 0 } = {}) {
  const terms = await getLeadTerms(leadId);
  if (terms.commissionStatus !== 'INVOICED') {
    throw new ApiError(400, `Cannot collect from status ${terms.commissionStatus}`, { code: 'INVALID_COMMISSION_STATUS' });
  }

  // The TDS a seller held back can never be more than the invoice it came out of. Checked before anything is marked collected.
  const invoice = await sellerInvoiceFromTerms(terms);
  assertTdsWithinInvoice(tdsDeductedRupees, invoice.totalPaise);

  const collectedAt = new Date();
  const collectClaim = await prisma.lead.updateMany({ where: { id: leadId, commissionStatus: 'INVOICED' }, data: { commissionStatus: 'COLLECTED', collectedAt } });
  if (!collectClaim.count) throw new ApiError(409, 'This commission was just marked collected or disputed by someone else.', { code: 'INVALID_COMMISSION_STATUS' });

  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { property: { select: { title: true, partnerId: true } } },
  });
  if (lead.property?.partnerId) {
    await createNotification({
      userId: lead.property.partnerId,
      title: 'Success fee payment confirmed',
      message: `Your success fee payment for "${lead.property.title}" has been confirmed. Thank you.`,
      type: 'COMMISSION_COLLECTED',
      linkUrl: '/partners/listings',
    });
  }

  await createAuditLog({
    adminId, actorRole: 'ADMIN', action: 'COMMISSION_COLLECTED', targetType: 'Lead', targetId: leadId,
    after: { collectedAt, tdsDeductedRupees }, ipAddress: ip,
  });
  const inv = invoice;
  const tdsPaise = money.toPaise(tdsDeductedRupees || 0);
  await ledger.onBrokerageReceived({ id: leadId, sellerId: lead.property?.partnerId }, inv, { adminId, tdsDeductedPaise: tdsPaise });
  if (tdsPaise > 0) {
    // The payer deducted TDS from our fee: it is a receivable, to claim with their certificate.
    await ledger.recordSafe({
      leadId, type: 'TDS_RECEIVABLE', direction: 'NONE', status: 'RECORDED', partyType: 'SELLER', partyId: lead.property?.partnerId || null,
      grossPaise: tdsPaise, netPaise: tdsPaise, note: 'TDS deducted by the payer on our brokerage; claim with the TDS certificate',
      idempotencyKey: `tdsReceivable:${leadId}`, createdByType: 'ADMIN', createdById: adminId,
    });
  }

  return getLeadTerms(leadId);
}

// The seller / developer invoice for the ledger: partner share + platform fee
// + GST on the whole (money model Rev 3). Falls back to the lead's fee when the
// terms carry no partner/platform split.
async function sellerInvoiceFromTerms(terms) {
  const settings = await getMoneySettings();
  const a = terms.amounts;
  const subtotal = money.toPaise(a?.feeAmount ?? 0);
  const partner = money.toPaise(a?.partnerTotal ?? 0);
  const gst = money.pctOf(subtotal, settings.commission.gstPct);
  return { partnerPaise: partner, platformPaise: subtotal - partner, subtotalPaise: subtotal, gstPaise: gst, totalPaise: subtotal + gst };
}

// A COLLECTED fee is already settled — disputing it needs a human to first
// decide whether to reverse that, not a status flip, so it's refused rather
// than silently reopening a closed payment. Re-disputing an already-DISPUTED
// one is refused too; the existing dispute is what gets updated/resolved,
// not replaced.
async function disputeLeadCommission(leadId, reason, adminId, ip) {
  const terms = await getLeadTerms(leadId);
  if (!['PENDING', 'INVOICED'].includes(terms.commissionStatus)) {
    throw new ApiError(400, `Cannot dispute from status ${terms.commissionStatus}`, { code: 'INVALID_COMMISSION_STATUS' });
  }

  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { adminNotes: true } });
  const disputeClaim = await prisma.lead.updateMany({
    where: { id: leadId, commissionStatus: terms.commissionStatus },
    data: {
      commissionStatus: 'DISPUTED',
      adminNotes: `${lead.adminNotes ? `${lead.adminNotes} | ` : ''}[Commission disputed] ${reason}`,
    },
  });
  if (!disputeClaim.count) throw new ApiError(409, 'The status of this commission just changed. Reload and try again.', { code: 'INVALID_COMMISSION_STATUS' });

  await createAuditLog({
    adminId, action: 'COMMISSION_DISPUTED', targetType: 'Lead', targetId: leadId,
    before: { status: terms.commissionStatus }, after: { status: 'DISPUTED', reason }, ipAddress: ip,
  });

  return getLeadTerms(leadId);
}

// backend-work-still-open.md #5 — the escrow fee-due page: owner success
// fees (R26) that have been INVOICED but not yet COLLECTED. Lives here
// (not escrow.service.js) since the underlying state is Lead.commissionStatus,
// not anything on EscrowTransaction — the admin route path is
// GET /admin/escrow/fees-due per the spec, but what it actually reads is
// this module's own data.
// Fee and GST due from the seller for one deal, in paise; null amounts when the deal carries no price or fee percentage (older success-fee rows).
function feeDueAmounts(row, gstPct) {
  if (!row.dealPriceAtLock || !row.feePct) return { feeDuePaise: null, gstDuePaise: null, amountDuePaise: null };
  const feeDuePaise = money.toPaise(round2((row.dealPriceAtLock * row.feePct) / 100));
  const gstDuePaise = money.pctOf(feeDuePaise, gstPct);
  return { feeDuePaise, gstDuePaise, amountDuePaise: feeDuePaise + gstDuePaise };
}

async function listFeesDue(skip, limit) {
  const where = { commissionStatus: 'INVOICED' };
  const [rows, total] = await Promise.all([
    prisma.lead.findMany({
      where, skip, take: limit, orderBy: { invoicedAt: 'asc' },
      select: {
        id: true, refCode: true, buyerName: true, commissionStatus: true,
        feePct: true, dealPriceAtLock: true, commissionAmountPaise: true,
        invoiceUrl: true, invoicedAt: true,
        // Not `partner: { select: {...} } }` nested here — Property.partner
        // is a required relation, so Prisma throws ("Field partner is
        // required to return data, got null instead") the moment one lead's
        // property belongs to a hard-deleted partner, instead of returning
        // null. Fetched separately below, same fix as fetchPropertyWithPartner
        // in admin.service.js / the safe partner fetch in properties.service.js.
        property: { select: { id: true, title: true, partnerId: true } },
        feeReminders: { orderBy: { createdAt: 'desc' }, select: { id: true, sentByAdminId: true, createdAt: true } },
      },
    }),
    prisma.lead.count({ where }),
  ]);

  const partnerIds = [...new Set(rows.map((r) => r.property?.partnerId).filter(Boolean))];
  const partners = partnerIds.length
    ? await prisma.user.findMany({ where: { id: { in: partnerIds } }, select: { id: true, name: true, companyName: true } })
    : [];
  const partnerById = new Map(partners.map((p) => [p.id, p]));

  // What the seller actually owes: the whole fee on the deal price (partner share + platform fee) plus GST, in paise.
  // commissionAmountPaise is only the platform's retained part, which is 0 on a custom-rate deal, so it is not the amount due.
  const { commission } = await getMoneySettings();
  const data = rows.map((r) => ({
    ...r,
    ...feeDueAmounts(r, commission.gstPct),
    property: r.property ? { ...r.property, partner: partnerById.get(r.property.partnerId) || null } : null,
  }));

  return { data, total };
}

async function sendFeeReminder(leadId, adminId, ip) {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { commissionStatus: true, invoiceUrl: true, property: { select: { title: true, partnerId: true } } },
  });
  if (!lead) throw new ApiError(404, 'Lead not found');
  if (lead.commissionStatus !== 'INVOICED') {
    throw new ApiError(400, `Cannot send a fee reminder for commission status ${lead.commissionStatus}, not INVOICED`, {
      code: 'INVALID_COMMISSION_STATUS',
    });
  }
  if (!lead.property?.partnerId) {
    throw new ApiError(400, 'No one to remind — this lead has no resolvable property owner');
  }

  const reminder = await prisma.feeReminder.create({ data: { leadId, sentByAdminId: adminId } });

  await createNotification({
    userId: lead.property.partnerId,
    title: 'Success fee payment reminder',
    message: `Your success fee for "${lead.property.title}" is still due.`,
    type: 'COMMISSION_FEE_REMINDER',
    linkUrl: '/partners/finance',
  });

  await createAuditLog({
    adminId, action: 'FEE_REMINDER_SENT', targetType: 'Lead', targetId: leadId,
    after: { reminderId: reminder.id }, ipAddress: ip,
  });

  return reminder;
}

// 3.13 — every version ever written, newest first.
async function getLeadTermsHistory(leadId) {
  const lines = await prisma.leadCommissionLine.findMany({
    where: { leadId },
    orderBy: [{ version: 'desc' }, { payeeRole: 'asc' }],
  });
  const byVersion = new Map();
  for (const l of lines) {
    if (!byVersion.has(l.version)) byVersion.set(l.version, []);
    byVersion.get(l.version).push(l);
  }
  return [...byVersion.entries()].map(([version, v]) => ({ version, lines: v, setAt: v[0].createdAt }));
}

// ─── Rate card CRUD (3.12) ───────────────────────────────────────────────────

async function listRateCards(filters, skip, limit) {
  const where = {};
  if (filters.sellerType) where.sellerType = filters.sellerType;
  if (filters.city) where.city = { equals: literal(filters.city), mode: 'insensitive' };
  if (filters.propertyId) where.propertyId = filters.propertyId;
  if (filters.isActive !== undefined) where.isActive = filters.isActive === 'true';

  const [data, total] = await Promise.all([
    prisma.rateCard.findMany({
      where, skip, take: limit, orderBy: { updatedAt: 'desc' },
      include: { lines: true, property: { select: { id: true, title: true, city: true } } },
    }),
    prisma.rateCard.count({ where }),
  ]);
  return { data, total };
}

async function createRateCard(data, adminId, ip) {
  const { lines, ...card } = data;
  const resolvedLines = resolveRateCardLines(lines);
  if (!card.propertyId && !card.city) {
    throw new ApiError(400, 'A rate card needs either a propertyId or a city', { code: 'RATE_CARD_NEEDS_SCOPE' });
  }

  const created = await prisma.rateCard.create({
    data: {
      ...card,
      lastChangedByAdminId: adminId,
      lines: { create: resolvedLines.map((l) => ({ payeeRole: l.payeeRole, pct: l.pct })) },
    },
    include: { lines: true },
  });

  await createAuditLog({
    adminId, action: 'RATE_CARD_CREATED', targetType: 'RateCard', targetId: created.id,
    after: { sellerType: created.sellerType, feePct: created.feePct, lines: resolvedLines }, ipAddress: ip,
  });
  return created;
}

async function updateRateCard(id, data, adminId, ip) {
  const card = await prisma.rateCard.findUnique({ where: { id }, include: { lines: true } });
  if (!card) throw new ApiError(404, 'Rate card not found');

  const { lines, ...rest } = data;
  const resolvedLines = lines ? resolveRateCardLines(lines) : null;
  // Audit Nov 2026 (P19). The stored partner % and platform % of the deal price win over the lines when a rate is read
  // (rateFromCard). After an edit to the fee or the lines they would be stale, so they are cleared and derived again.
  if (rest.feePct !== undefined || resolvedLines) Object.assign(rest, { partnerRatePct: null, platformFeePct: null });

  // Version bumps on every content edit, so a lead can record which version
  // it was pre-filled from. Already-locked leads are unaffected — they read
  // their own snapshot and never the card.
  const updated = await prisma.rateCard.update({
    where: { id },
    data: {
      ...rest,
      version: card.version + 1,
      lastChangedByAdminId: adminId,
      ...(resolvedLines ? { lines: { deleteMany: {}, create: resolvedLines.map((l) => ({ payeeRole: l.payeeRole, pct: l.pct })) } } : {}),
    },
    include: { lines: true },
  });

  await createAuditLog({
    adminId, action: 'RATE_CARD_UPDATED', targetType: 'RateCard', targetId: id,
    before: { version: card.version, feePct: card.feePct },
    after: { version: updated.version, feePct: updated.feePct },
    ipAddress: ip,
  });
  return updated;
}

async function deleteRateCard(id, adminId, ip) {
  const card = await prisma.rateCard.findUnique({ where: { id } });
  if (!card) throw new ApiError(404, 'Rate card not found');
  // Deactivated, not deleted: leads reference the version they were
  // pre-filled from and that history shouldn't dangle.
  const updated = await prisma.rateCard.update({ where: { id }, data: { isActive: false } });
  await createAuditLog({
    adminId, action: 'RATE_CARD_DEACTIVATED', targetType: 'RateCard', targetId: id, ipAddress: ip,
  });
  return updated;
}

// ─── Partner overrides (3.14) ────────────────────────────────────────────────

async function listOverrides(filters, skip, limit) {
  const where = {};
  if (filters.partnerId) where.partnerId = filters.partnerId;
  if (filters.isActive !== undefined) where.isActive = filters.isActive === 'true';

  const [rows, total] = await Promise.all([
    prisma.partnerCommissionOverride.findMany({ where, skip, take: limit, orderBy: { createdAt: 'desc' } }),
    prisma.partnerCommissionOverride.count({ where }),
  ]);

  // Fixed 2026-10-12 — partner fetched separately, not via `include`, which
  // throws for the WHOLE list the moment any single row's required partner
  // relation can't resolve (a hard-deleted partner — same bug found and
  // fixed across admin loans and property reads; confirmed live, one
  // PartnerCommissionOverride row currently has a dangling partnerId).
  const partnerIds = [...new Set(rows.map((r) => r.partnerId))];
  const partnersById = new Map((await prisma.user.findMany({
    where: { id: { in: partnerIds } }, select: { id: true, name: true, companyName: true },
  })).map((p) => [p.id, p]));
  const data = rows.map((r) => ({ ...r, partner: partnersById.get(r.partnerId) || null }));

  return { data, total };
}

async function createOverride(data, adminId, ip) {
  const partner = await prisma.user.findFirst({ where: { id: data.partnerId, role: 'PARTNER' }, select: { id: true } });
  if (!partner) throw new ApiError(404, 'Partner not found');
  if (data.scope === 'SELECTED' && !data.propertyIds?.length) {
    throw new ApiError(400, 'A SELECTED override needs at least one propertyId', { code: 'OVERRIDE_NEEDS_PROPERTIES' });
  }
  // Audit Nov 2026 (P19): an override that has already ended would be saved and silently never apply.
  if (data.validUntil && new Date(data.validUntil) <= new Date()) {
    throw new ApiError(400, 'The end date of an override must be in the future.', { code: 'OVERRIDE_ALREADY_ENDED' });
  }

  const created = await prisma.partnerCommissionOverride.create({
    data: { ...data, propertyIds: data.propertyIds ?? [], createdByAdminId: adminId },
  });
  await createAuditLog({
    adminId, action: 'COMMISSION_OVERRIDE_CREATED', targetType: 'PartnerCommissionOverride', targetId: created.id,
    after: { partnerId: created.partnerId, partnerSharePct: created.partnerSharePct, validUntil: created.validUntil },
    ipAddress: ip,
  });
  return created;
}

async function revokeOverride(id, adminId, ip) {
  const o = await prisma.partnerCommissionOverride.findUnique({ where: { id } });
  if (!o) throw new ApiError(404, 'Override not found');
  const updated = await prisma.partnerCommissionOverride.update({ where: { id }, data: { isActive: false } });
  await createAuditLog({
    adminId, action: 'COMMISSION_OVERRIDE_REVOKED', targetType: 'PartnerCommissionOverride', targetId: id, ipAddress: ip,
  });
  return updated;
}

// ─── B12.2 — the partner's view ──────────────────────────────────────────────
// Their effective default plus, per assigned lead, the agreed terms and
// whether they're locked. Only the partner's own slices: the platform's cut
// is not their business.
async function getPartnerRateCards(partnerId) {
  const [override, leads] = await Promise.all([
    prisma.partnerCommissionOverride.findFirst({
      // Same missing-vs-null handling as resolveOverride above.
      where: {
        partnerId,
        isActive: true,
        OR: [{ validUntil: { isSet: false } }, { validUntil: null }, { validUntil: { gt: new Date() } }],
      },
      orderBy: { createdAt: 'desc' },
      select: { partnerSharePct: true, scope: true, validUntil: true, reason: true },
    }),
    prisma.lead.findMany({
      where: { assignedPartnerId: partnerId },
      select: {
        id: true, refCode: true, feePct: true, dealPriceAtLock: true,
        commissionLockedAt: true, commissionVersion: true,
        partnerRatePct: true, commissionRateSource: true, commissionRateCustom: true, commissionRateReason: true,
        property: { select: { title: true, city: true, price: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
  ]);

  const lineRows = leads.length
    ? await prisma.leadCommissionLine.findMany({
        where: { leadId: { in: leads.map((l) => l.id) } },
        select: { leadId: true, payeeRole: true, payeeUserId: true, pct: true, version: true },
      })
    : [];

  const perLead = leads.map((l) => {
    // Filtered by payeeUserId, not just "any partner-role line on this lead"
    // — a lead can also carry a separate ADVISOR line for a different
    // person, which must never be counted as this partner's own share.
    const mine = lineRows.filter((r) =>
      r.leadId === l.id && r.version === l.commissionVersion && r.payeeUserId === partnerId
    );
    const partnerSharePct = mine.reduce((s, r) => s + r.pct, 0) || null;
    const feeAmount = l.dealPriceAtLock && l.feePct ? round2((l.dealPriceAtLock * l.feePct) / 100) : null;
    return {
      leadId: l.id, refCode: l.refCode, property: l.property,
      feePct: l.feePct,
      partnerSharePct,
      partnerAmount: feeAmount && partnerSharePct ? round2((feeAmount * partnerSharePct) / 100) : null,
      // Money model Rev 3 — the quote the partner sees BEFORE working the lead:
      // their % of the final deal price, where it came from, and a Custom flag
      // with the reason. Locked at assignment with the terms.
      commissionQuote: buildPartnerQuote(l),
      locked: !!l.commissionLockedAt,
      lines: mine.map((r) => ({ payeeRole: r.payeeRole, pct: r.pct })),
    };
  });

  return { override: override ?? null, leads: perLead };
}

// ─── Per-project negotiated rate (T58) ───────────────────────────────────────
// One active RateCard per Project holds the partner rate (e.g. 2, 2.5, 3 % of
// the deal price). Differing from the platform default makes it Custom: a
// reason is required, it is audited, shown to the partner, and frozen on each
// lead at assignment. Existing leads keep their locked terms.

async function listProjectRates(skip, limit) {
  const where = { projectId: { not: null } };
  const [cards, total] = await Promise.all([
    prisma.rateCard.findMany({ where, skip, take: limit, orderBy: { updatedAt: 'desc' }, include: { lines: true } }),
    prisma.rateCard.count({ where }),
  ]);
  const ids = [...new Set(cards.map((c) => c.projectId))];
  const projects = ids.length
    ? await prisma.project.findMany({ where: { id: { in: ids } }, select: { id: true, title: true, city: true, builderId: true } })
    : [];
  const byId = new Map(projects.map((p) => [p.id, p]));
  return { data: cards.map((c) => ({ ...c, project: byId.get(c.projectId) || null })), total };
}

async function getProjectRate(projectId) {
  const [project, card, settings] = await Promise.all([
    prisma.project.findUnique({ where: { id: projectId }, select: { id: true, title: true, city: true } }),
    prisma.rateCard.findFirst({ where: { projectId, isActive: true }, include: { lines: true }, orderBy: { updatedAt: 'desc' } }),
    getMoneySettings(),
  ]);
  if (!project) throw new ApiError(404, 'Project not found');
  const platformDefault = { partnerRatePct: settings.commission.partnerRatePct, platformFeePct: settings.commission.platformFeePct };
  const effective = money.resolveCommissionRate(card ? { PROJECT: rateFromCard(card) } : {}, platformDefault);
  return { project, card, platformDefault, effective };
}

async function setProjectRate(projectId, body, adminId, ip) {
  // One writer at a time per project, so two saves cannot both find "no card yet" and create two (Audit Nov 2026, P10).
  const locked = await withKeyLock(`project-rate:${projectId}`, () => setProjectRateLocked(projectId, body, adminId, ip));
  if (locked.busy) throw new ApiError(409, 'This project rate is being saved right now. Try again in a moment.', { code: 'RATE_SAVE_IN_PROGRESS' });
  return locked.value;
}

async function setProjectRateLocked(projectId, { partnerRatePct, platformFeePct, reason, sellerType }, adminId, ip) {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { id: true, title: true } });
  if (!project) throw new ApiError(404, 'Project not found');

  const settings = await getMoneySettings();
  const platformFee = platformFeePct ?? settings.commission.platformFeePct;
  const isCustom = partnerRatePct !== settings.commission.partnerRatePct || platformFee !== settings.commission.platformFeePct;
  if (isCustom && !reason?.trim()) {
    throw new ApiError(400,
      `A rate different from the platform default (${settings.commission.partnerRatePct}% + ${settings.commission.platformFeePct}%) needs a reason.`,
      { code: 'CUSTOM_RATE_REASON_REQUIRED' });
  }
  const totalFeePct = round6(partnerRatePct + platformFee);
  if (!(totalFeePct > 0 && totalFeePct <= 100)) throw new ApiError(400, 'The total fee must be between 0 and 100%');

  const data = {
    feePct: totalFeePct,
    partnerRatePct, platformFeePct: platformFee,
    isCustom, customReason: isCustom ? reason.trim() : null,
    sellerType: sellerType ?? 'BUILDER',
    isActive: true,
    lastChangedByAdminId: adminId,
  };
  const lineData = partnerRatePct > 0
    ? [{ payeeRole: 'CLOSING_AGENT', pct: (partnerRatePct / totalFeePct) * 100 }]
    : [];

  const existing = await prisma.rateCard.findFirst({ where: { projectId, isActive: true }, include: { lines: true } });
  let card;
  if (existing) {
    card = await prisma.rateCard.update({
      where: { id: existing.id },
      data: { ...data, version: existing.version + 1, lines: { deleteMany: {}, create: lineData } },
      include: { lines: true },
    });
  } else {
    card = await prisma.rateCard.create({
      data: { ...data, projectId, lines: { create: lineData } },
      include: { lines: true },
    });
  }

  await createAuditLog({
    adminId, action: 'PROJECT_COMMISSION_RATE_SET', targetType: 'Project', targetId: projectId,
    before: existing ? { partnerRatePct: existing.partnerRatePct, platformFeePct: existing.platformFeePct, version: existing.version } : undefined,
    after: { partnerRatePct, platformFeePct: platformFee, isCustom, reason: data.customReason, version: card.version, rateCardId: card.id },
    ipAddress: ip,
  });
  return card;
}

async function clearProjectRate(projectId, adminId, ip) {
  const existing = await prisma.rateCard.findFirst({ where: { projectId, isActive: true } });
  if (!existing) throw new ApiError(404, 'This project has no negotiated rate');
  const card = await prisma.rateCard.update({ where: { id: existing.id }, data: { isActive: false, lastChangedByAdminId: adminId } });
  await createAuditLog({
    adminId, action: 'PROJECT_COMMISSION_RATE_CLEARED', targetType: 'Project', targetId: projectId,
    before: { partnerRatePct: existing.partnerRatePct, platformFeePct: existing.platformFeePct }, ipAddress: ip,
  });
  return card;
}

module.exports = {
  feeDueAmounts,
  assertTdsWithinInvoice,
  listProjectRates, getProjectRate, setProjectRate, clearProjectRate, buildPartnerQuote, rateFromCard,
  listRateCards, createRateCard, updateRateCard, deleteRateCard,
  listOverrides, createOverride, revokeOverride, getPartnerRateCards,
  resolveRateCard, resolveOverride, previewTermsForLead,
  getLeadTerms, setLeadTerms, setDealRate, prefillLeadTerms, lockLeadTerms, getLeadTermsHistory,
  invoiceLeadCommission, collectLeadCommission, disputeLeadCommission,
  listFeesDue, sendFeeReminder,
  resolvePartnerLines, resolveRateCardLines, assertStoredLinesFitHeadroom,
  applyPartnerShareOverride, foldSelfListedPartnerLines, computeAmounts,
  getGatewayRates, computePlatformRetained,
  PAYEE_ROLES, PARTNER_ROLES, ASSIGNED_PARTNER_ROLES,
};
