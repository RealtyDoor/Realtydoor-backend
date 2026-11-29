// Who owns a buyer when a partner adds a lead for a phone number. One mobile number is one person, and that is the hard rule.
// Pure: the caller loads the earlier leads and the buyer account for the number, so this is easy to test.
//
//   NEW_BUYER           nobody has this number: the adding partner is credited.
//   OWN_REGISTRATION    the same partner registered it earlier and it is still valid: the partner is credited.
//   OTHER_PARTNER       another partner registered it first and it is still valid: not credited to the adder.
//   EXISTING_BUYER      the platform knew the number first (own enquiry, admin-added lead, registered account): our buyer.
//
// A partner registration stays valid while there was real activity on it (a lead, site visit, token or close) within
// `windowDays`. After that the buyer is free again, so a fresh registration is credited like a new buyer.
const DAY_MS = 86_400_000;
// The hold for one lead: the platform window plus any admin-approved extension (at most 10 days). Same rule as lib/leadTimers.js.
const holdWindowDays = (lead, windowDays) => windowDays + (lead && lead.holdExtensionApproved ? Math.min(Math.max(Number(lead.holdExtensionDays) || 0, 0), 10) : 0);

// A booked visit nobody attends is flagged to admin this many days after its slot. It keeps counting as a sign of life until an admin confirms the no-show.
const NO_SHOW_GRACE_DAYS = 7;

// Only what has already happened counts, and nothing counts as later than `now`. Security audit run-2 (28 Nov 2026),
// leads.scheduleVisit.unbounded-future-slot-extends-buyer-hold: a future siteVisitScheduledAt used to win Math.max, so the
// 30-day clock ran from a date the partner picked (2099 held the buyer for ever).
// - siteVisitScheduledAt is the one date the partner chooses. While it is still ahead it is left out (clamping it to now
//   would keep the clock at zero until the slot). The booking itself still counts through visitBookedAt (below).
// - Every other stamp is written by the server when the event happens, so one a little ahead of `now` is clock skew: it is
//   clamped to `now` and still counts as recent.
// Follow-up (rebooking variant): otpGeneratedAt is reset by every move of the visit and every resent code, so moving the visit
// every few days kept the buyer held with no real visit. The booking now counts through visitBookedAt, set once when the visit is
// first booked and kept when it is moved (otpGeneratedAt only for older rows that have no visitBookedAt). A slot that has passed
// counts at most VISIT_SLOT_COUNTS_DAYS after that booking, so letting a slot pass and moving it again does not restart the clock either.
const VISIT_SLOT_COUNTS_DAYS = 7; // = MAX_VISIT_AHEAD_DAYS in leads.validator: the latest slot a first booking can have
function lastActivity(lead, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const attended = !!(lead.otpVerifiedAt || lead.visitOutcomeAt);
  const bookedCounts = attended || !lead.visitNoShowConfirmedAt;
  const bookedAt = lead.visitBookedAt || lead.otpGeneratedAt || null;
  const slot = bookedCounts && lead.siteVisitScheduledAt ? new Date(lead.siteVisitScheduledAt).getTime() : null;
  const stamps = [
    lead.createdAt, lead.assignedAt, bookedCounts ? bookedAt : null,
    lead.otpVerifiedAt, lead.visitOutcomeAt, lead.closedAt, lead.buyerSignedUpAt,
    ...(lead.escrowTransactions || []).flatMap((e) => [e.createdAt, e.heldAt, e.releasedAt]),
  ].filter(Boolean).map((d) => Math.min(new Date(d).getTime(), nowMs));
  // Only a slot that has really passed counts, and then no later than a week after the booking.
  if (slot !== null && slot <= nowMs) stamps.push(bookedAt ? Math.min(slot, new Date(bookedAt).getTime() + VISIT_SLOT_COUNTS_DAYS * DAY_MS) : slot);
  // createdAt is always set for a real lead, so this is never empty; fall back to now rather than -Infinity.
  return stamps.length ? Math.max(...stamps) : nowMs;
}

function decideBuyerOwnership({ priorLeads = [], accountCreatedAt = null, partnerId, windowDays, asOf = new Date() }) {
  const now = new Date(asOf).getTime();
  // A registration that lapsed (no sign of life in time) is as if it had never been made: it neither holds the buyer for the partner nor counts as ours.
  priorLeads = priorLeads.filter((l) => !l.registrationLapsedAt);
  const partnerRegs = priorLeads
    .filter((l) => l.addedByPartnerId)
    .filter((l) => now - lastActivity(l, asOf) <= holdWindowDays(l, windowDays) * DAY_MS)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const platformTimes = [
    ...priorLeads.filter((l) => !l.addedByPartnerId).map((l) => new Date(l.createdAt).getTime()),
    ...(accountCreatedAt ? [new Date(accountCreatedAt).getTime()] : []),
  ];

  const holder = partnerRegs[0];
  const platformFirst = holder
    ? platformTimes.some((t) => t < new Date(holder.createdAt).getTime())
    : platformTimes.length > 0;

  if (holder && !platformFirst) {
    const same = String(holder.addedByPartnerId) === String(partnerId);
    return { credited: same, reason: same ? 'OWN_REGISTRATION' : 'OTHER_PARTNER', holderPartnerId: holder.addedByPartnerId };
  }
  if (platformTimes.length) return { credited: false, reason: 'EXISTING_BUYER', holderPartnerId: null };
  return { credited: true, reason: 'NEW_BUYER', holderPartnerId: null };
}

const OWNERSHIP_TEXT = {
  NEW_BUYER: 'New buyer, credited to the partner.',
  OWN_REGISTRATION: 'Registered earlier by the same partner, credited to the partner.',
  OTHER_PARTNER: 'Already registered by another partner, not credited.',
  EXISTING_BUYER: 'Already a RealtyDoor buyer, counted as our lead and not credited.',
};

module.exports = { decideBuyerOwnership, OWNERSHIP_TEXT, lastActivity, NO_SHOW_GRACE_DAYS };
