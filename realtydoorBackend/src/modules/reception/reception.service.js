const { literal } = require('../../lib/searchText'); // text a person typed is searched as plain text, never a pattern (10 Dec 2026)
// Reception desk (23 Nov 2026). A receptionist (staff role RECEPTION, an ADMIN-role account locked to /api/reception by
// lib/staffLockdown.js) records each site visit: the buyer, when, who hosted them, a photo, and the buyer's visit code when they have it.
// A correct code completes the visit through the broker's own path (leads.service completeVisitWithCode), so every guard and the
// 3-try lock apply. No code, or a walk-in, is kept as an unverified record that changes nothing on the lead.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { createAuditLog } = require('../../lib/auditLog');
const { notifyAdmins, createNotification } = require('../../lib/notifications');
const { istDayRange } = require('../../lib/leadSales');

const OPEN = { notIn: ['CLOSED', 'DROPPED'] };
const LATE_ENTRY_MS = 48 * 60 * 60 * 1000; // a visit can be recorded up to two days late, never in the future
const IST_MS = 5.5 * 60 * 60 * 1000;

const who = (u) => u?.name || [u?.firstName, u?.lastName].filter(Boolean).join(' ') || u?.email || 'Reception';
const partnerName = (p) => (p ? p.companyName || p.name || null : null);
// Reception sees only the last 4 digits: enough to tell two buyers apart, not enough to call them.
const last4 = (phone) => (phone ? `•••• ${String(phone).replace(/\D/g, '').slice(-4)}` : null);

const LEAD_SELECT = {
  id: true, refCode: true, buyerName: true, buyerPhone: true, status: true, siteVisitScheduledAt: true, otpLockedUntil: true,
  assignedPartnerId: true, propertyInterest: true, doNotContactAt: true,
  property: { select: { title: true } },
  assignedPartner: { select: { name: true, companyName: true } },
};

function cardFor(lead) {
  return {
    id: lead.id,
    refCode: lead.refCode,
    buyerName: lead.buyerName,
    phoneHint: last4(lead.buyerPhone),
    property: lead.property?.title || lead.propertyInterest || null,
    visitAt: lead.siteVisitScheduledAt || null,
    status: lead.status,
    broker: partnerName(lead.assignedPartner),
    codeLocked: !!(lead.otpLockedUntil && new Date(lead.otpLockedUntil) > new Date()),
  };
}

/** Booked visits that match a ref code, a name, or the last digits of the phone. Never returns the phone or the code. */
async function searchLeads(q) {
  const text = q.trim();
  const digits = text.replace(/\D/g, '');
  const or = [{ buyerName: { contains: literal(text), mode: 'insensitive' } }];
  if (/^RD-?L/i.test(text) || /^\d{1,6}$/.test(digits)) or.push({ refCode: { contains: text.toUpperCase() } });
  if (digits.length >= 4) or.push({ buyerPhone: { endsWith: digits.slice(-10) } });
  const leads = await prisma.lead.findMany({
    where: { status: 'SITE_VISIT_SCHEDULED', OR: or },
    select: LEAD_SELECT,
    orderBy: { siteVisitScheduledAt: 'asc' },
    take: 20,
  });
  return leads.filter((l) => !l.doNotContactAt).map(cardFor);
}

/**
 * Today's expected visits (IST day, 6 Dec 2026, tablet phase B): every booked visit whose time falls today, earliest first, as masked
 * cards, each with when reception last recorded it today (any receptionist), so the desk can show who has already been seen.
 * A visit completed with the code leaves SITE_VISIT_SCHEDULED, so it drops off this list and shows in the recorded list instead.
 */
async function expectedToday(now = new Date()) {
  const { start, end } = istDayRange(now);
  const leads = await prisma.lead.findMany({
    where: { status: 'SITE_VISIT_SCHEDULED', siteVisitScheduledAt: { gte: start, lt: end } },
    select: LEAD_SELECT,
    orderBy: { siteVisitScheduledAt: 'asc' },
    take: 100,
  });
  const open = leads.filter((l) => !l.doNotContactAt);
  if (!open.length) return [];
  const seen = await prisma.receptionVisit.findMany({
    where: { leadId: { in: open.map((l) => l.id) }, visitedAt: { gte: start, lt: end } },
    select: { id: true, leadId: true, visitedAt: true, hostedByType: true, checkedInAt: true, checkedOutAt: true },
    orderBy: { visitedAt: 'desc' },
  });
  const latest = new Map();
  for (const v of seen) if (!latest.has(v.leadId)) latest.set(v.leadId, v);
  return open.map((l) => {
    const v = latest.get(l.id);
    return {
      ...cardFor(l),
      // recordedAt: when the visit itself was recorded (photo, host). A check-in alone is not a recorded visit.
      recordedAt: v && v.hostedByType ? v.visitedAt : null,
      deskVisitId: v ? v.id : null,
      deskStage: v ? stageOf(v) : null,
      checkedInAt: v?.checkedInAt || null,
    };
  });
}

/** Where a desk row stands: WAITING (checked in, visit not recorded yet), RECORDED (visit recorded, still here), LEFT (checked out). */
function stageOf(v) {
  if (v.checkedOutAt) return 'LEFT';
  return v.hostedByType ? 'RECORDED' : 'WAITING';
}

// The fields any receptionist may see about any desk row today: no phone numbers, photos or IP addresses.
const DESK_SELECT = {
  id: true, leadId: true, leadRef: true, buyerName: true, propertyTitle: true, assignedPartnerName: true, visitedAt: true,
  checkedInAt: true, checkedOutAt: true, checkedOutByName: true, codeVerified: true, walkIn: true, hostedByType: true, hostedByName: true,
  recordedByName: true, brokerNotifiedAt: true,
};

/** Everyone at the desk today (IST), from every receptionist, newest first, each with its stage. Shifts change, so the whole desk is shared. */
async function deskToday(now = new Date()) {
  const { start, end } = istDayRange(now);
  const rows = await prisma.receptionVisit.findMany({
    where: { visitedAt: { gte: start, lt: end } },
    // Opening an entry (phase G) shows its note, when it was recorded and how many photos it has: the count only, never the photos.
    select: { ...DESK_SELECT, note: true, recordedAt: true, photoUrls: true },
    orderBy: { visitedAt: 'desc' },
    take: 300,
  });
  return rows.map(({ photoUrls, ...r }) => ({ ...r, photoCount: (photoUrls || []).length, stage: stageOf(r) }));
}

const MAX_VISIT_PHOTOS = 6; // up to 3 when recorded, more added the same day
const MAX_NOTE = 2000;

/**
 * Fix an entry the same day (6 Dec 2026, tablet phase G): add a photo the receptionist missed, or a note. Only for a visit already
 * recorded (a waiting check-in is completed with "Record visit"), only on the IST day of the visit, by any receptionist (shifts change).
 * Nothing is replaced: photos are added, a note is added under the earlier one with who and when. Audited, and noted on the lead.
 */
async function addToVisit(staff, visitId, data, photoUrls, ip, now = new Date()) {
  const urls = photoUrls || [];
  if (!urls.length && !data.note) throw new ApiError(400, 'Add a photo or a note.', { code: 'NOTHING_TO_ADD' });
  const row = await prisma.receptionVisit.findUnique({ where: { id: visitId }, select: { id: true, leadId: true, visitedAt: true, hostedByType: true, photoUrls: true, note: true } });
  if (!row) throw new ApiError(404, 'Visit not found');
  if (!row.hostedByType) throw new ApiError(409, 'Record this visit first.', { code: 'NOT_RECORDED' });
  const { start, end } = istDayRange(now);
  const t = new Date(row.visitedAt).getTime();
  if (t < start.getTime() || t >= end.getTime()) {
    throw new ApiError(400, 'Only today\'s entries can be changed at the desk. Ask an admin for older ones.', { code: 'NOT_TODAY' });
  }
  if (urls.length && !data.photoConsent) throw new ApiError(400, 'The buyer must agree to the photo', { code: 'PHOTO_CONSENT_REQUIRED' });
  const have = (row.photoUrls || []).length;
  if (have + urls.length > MAX_VISIT_PHOTOS) {
    throw new ApiError(400, `A visit keeps up to ${MAX_VISIT_PHOTOS} photos; this one has ${have}.`, { code: 'TOO_MANY_PHOTOS' });
  }
  const line = data.note ? `${istClock(now)}, ${who(staff)}: ${data.note}` : null;
  const note = line ? (row.note ? `${row.note}\n${line}` : line) : row.note;
  if (note && note.length > MAX_NOTE) throw new ApiError(400, 'The notes on this visit are full. Ask an admin.', { code: 'NOTE_FULL' });

  const updated = await prisma.receptionVisit.update({
    where: { id: row.id },
    data: { ...(urls.length ? { photoUrls: [...(row.photoUrls || []), ...urls], photoConsentAt: now } : {}), ...(line ? { note } : {}) },
    select: { ...DESK_SELECT, note: true, recordedAt: true, photoUrls: true },
  });
  const what = [urls.length && `${urls.length} photo${urls.length === 1 ? '' : 's'}`, line && 'a note'].filter(Boolean).join(' and ');
  await prisma.leadNote.create({
    data: { leadId: row.leadId, authorId: staff.id, authorName: who(staff), kind: 'SYSTEM', text: `Reception added ${what} to today's visit.${data.note ? ` Note: ${data.note}` : ''}` },
  }).catch(() => null);
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'VISIT_RECEPTION_ADDED', targetType: 'Lead', targetId: row.leadId,
    after: { receptionVisitId: row.id, photosAdded: urls.length, noteAdded: !!line }, ipAddress: ip || null,
  }).catch(() => null);
  const { photoUrls: all, ...rest } = updated;
  return { ...rest, photoCount: (all || []).length, stage: stageOf(rest) };
}

const REMIND_GAP_MS = 5 * 60 * 1000; // "Remind broker" at most every five minutes

/**
 * Tell the assigned broker their buyer is at reception (6 Dec 2026, phase D): an in-app notification now, and a WhatsApp copy once the
 * `partner_buyer_arrived` template is approved in WATI (lib/wati.js notifyUser skips templates that are not live). Returns when it was sent,
 * or null when there is no broker. Never throws: a failed alert must not undo the check-in.
 */
async function tellBroker(row, when = new Date()) {
  if (!row.assignedPartnerId) return null;
  try {
    const place = row.propertyTitle ? ` for ${row.propertyTitle}` : '';
    await createNotification({
      userId: row.assignedPartnerId,
      title: 'Your buyer is at reception',
      message: `${row.buyerName}${row.leadRef ? ` (${row.leadRef})` : ''} checked in at reception at ${istClock(row.checkedInAt || when)}${place}. Please meet them for the visit.`,
      type: 'BUYER_ARRIVED',
      linkUrl: `/partners/leads/${row.leadId}`,
    });
    const { notifyUser } = require('../../lib/wati');
    Promise.resolve(notifyUser?.(row.assignedPartnerId, 'partner_buyer_arrived', {
      partner_name: '$userName', buyer_name: row.buyerName, lead_ref: row.leadRef || '', property_title: row.propertyTitle || 'the property',
    }, { leadId: row.leadId })).catch(() => null);
    await prisma.receptionVisit.update({ where: { id: row.id }, data: { brokerNotifiedAt: when } });
    return when;
  } catch {
    return null;
  }
}

/** "Remind broker": tell the assigned broker again that a waiting buyer is still here. At most every five minutes. */
async function remindBroker(staff, visitId, now = new Date()) {
  const row = await prisma.receptionVisit.findUnique({ where: { id: visitId }, select: { ...DESK_SELECT, assignedPartnerId: true } });
  if (!row) throw new ApiError(404, 'Visit not found');
  if (row.checkedOutAt || row.hostedByType) throw new ApiError(409, 'This buyer is no longer waiting.', { code: 'NOT_WAITING' });
  if (!row.assignedPartnerId) throw new ApiError(409, 'No broker is assigned to this buyer. Ask the admin team.', { code: 'NO_ASSIGNED_BROKER' });
  if (row.brokerNotifiedAt && now.getTime() - new Date(row.brokerNotifiedAt).getTime() < REMIND_GAP_MS) {
    throw new ApiError(409, `The broker was told at ${istClock(row.brokerNotifiedAt)}. Wait a few minutes before reminding again.`, { code: 'TOO_SOON' });
  }
  const sent = await tellBroker(row, now);
  if (!sent) throw new ApiError(502, 'Could not send the reminder. Try again.', { code: 'NOT_SENT' });
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'VISIT_RECEPTION_BROKER_REMINDED', targetType: 'Lead', targetId: row.leadId,
    after: { receptionVisitId: row.id }, ipAddress: null,
  }).catch(() => null);
  const out = { ...row, brokerNotifiedAt: now };
  delete out.assignedPartnerId;
  return { ...out, stage: stageOf(out) };
}

const istClock = (d) => new Date(d).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

/**
 * Check in a buyer with a booked visit (6 Dec 2026): they have arrived and are waiting. Creates a row with no host, photo or consent; the
 * visit is recorded later on the same row (recordVisit with visitId). A second tap for the same buyer while they are still here returns
 * the same row (a tablet double-tap must not make two). Walk-ins are not checked in: they are recorded in one go, as before.
 * Admins are not alerted at check-in; they hear about the visit when it is recorded, as before.
 */
async function checkIn(staff, leadId, ip, now = new Date()) {
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: LEAD_SELECT });
  if (!lead || lead.doNotContactAt) throw new ApiError(404, 'Buyer not found');
  if (lead.status !== 'SITE_VISIT_SCHEDULED') {
    throw new ApiError(409, 'This buyer has no booked visit now. Record a walk-in instead.', { code: 'NOT_BOOKED' });
  }
  const { start, end } = istDayRange(now);
  const today = await prisma.receptionVisit.findMany({
    where: { leadId: lead.id, visitedAt: { gte: start, lt: end } },
    select: DESK_SELECT,
    orderBy: { visitedAt: 'desc' },
  });
  const here = today.find((r) => !r.checkedOutAt);
  if (here) return { visit: { ...here, stage: stageOf(here) }, existing: true };

  const row = await prisma.receptionVisit.create({
    data: {
      leadId: lead.id,
      leadRef: lead.refCode || null,
      buyerName: lead.buyerName,
      propertyTitle: lead.property?.title || lead.propertyInterest || null,
      assignedPartnerId: lead.assignedPartnerId || null,
      assignedPartnerName: partnerName(lead.assignedPartner),
      recordedByStaffId: staff.id,
      recordedByName: who(staff),
      visitedAt: now,
      checkedInAt: now,
      codeVerified: false,
      walkIn: false,
      photoUrls: [],
      ipAddress: ip || null,
    },
    select: DESK_SELECT,
  });
  // Tell the broker now (phase D); the desk shows when, and offers "Remind broker" after five minutes.
  const toldAt = await tellBroker({ ...row, assignedPartnerId: lead.assignedPartnerId }, now);
  if (toldAt) row.brokerNotifiedAt = toldAt;
  await prisma.leadNote.create({
    data: { leadId: lead.id, authorId: staff.id, authorName: who(staff), kind: 'SYSTEM', text: `Buyer arrived at reception at ${istClock(now)} (checked in by ${who(staff)}).${toldAt ? ' The assigned broker was told in the app.' : ''}` },
  }).catch(() => null);
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'VISIT_RECEPTION_CHECKIN', targetType: 'Lead', targetId: lead.id,
    after: { receptionVisitId: row.id, checkedInAt: now }, ipAddress: ip || null,
  }).catch(() => null);
  return { visit: { ...row, stage: stageOf(row) }, existing: false };
}

/** Check a buyer out: they have left. Any receptionist may do it, once, for a row from the last two days. */
async function checkOut(staff, visitId, ip, now = new Date()) {
  const row = await prisma.receptionVisit.findUnique({ where: { id: visitId }, select: DESK_SELECT });
  if (!row) throw new ApiError(404, 'Visit not found');
  if (row.checkedOutAt) throw new ApiError(409, `Already checked out at ${istClock(row.checkedOutAt)}.`, { code: 'ALREADY_LEFT' });
  if (now.getTime() - new Date(row.visitedAt).getTime() > LATE_ENTRY_MS) {
    throw new ApiError(400, 'This visit is more than two days old. Ask an admin.', { code: 'VISIT_TOO_OLD' });
  }
  // Guarded write: two taps at once (or two receptionists) check out only once.
  const { count } = await prisma.receptionVisit.updateMany({
    where: { id: row.id, OR: [{ checkedOutAt: null }, { checkedOutAt: { isSet: false } }] },
    data: { checkedOutAt: now, checkedOutByName: who(staff) },
  });
  if (!count) throw new ApiError(409, 'Already checked out.', { code: 'ALREADY_LEFT' });
  const unrecorded = !row.hostedByType;
  await prisma.leadNote.create({
    data: { leadId: row.leadId, authorId: staff.id, authorName: who(staff), kind: 'SYSTEM', text: `Buyer left reception at ${istClock(now)}${unrecorded ? ' without the visit being recorded (no photo or code)' : ''}.` },
  }).catch(() => null);
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'VISIT_RECEPTION_CHECKOUT', targetType: 'Lead', targetId: row.leadId,
    after: { receptionVisitId: row.id, checkedOutAt: now, unrecorded }, ipAddress: ip || null,
  }).catch(() => null);
  const out = { ...row, checkedOutAt: now, checkedOutByName: who(staff) };
  return { ...out, stage: stageOf(out) };
}

/**
 * Walk-in, phone first (6 Dec 2026, tablet phase E). Before a walk-in is recorded the desk checks the number: an open lead with this
 * phone is the lead the walk-in will be saved on (leadForWalkIn uses the same rule), so the receptionist sees it first. A booked visit
 * goes to check-in instead. The answer is a masked card like search (no phone, no code); every check is audited with the last 4 digits.
 */
async function walkInCheck(staff, buyerPhone, ip) {
  const open = await prisma.lead.findFirst({ where: { buyerPhone, status: OPEN }, orderBy: { createdAt: 'desc' }, select: LEAD_SELECT });
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'RECEPTION_WALKIN_PHONE_CHECK', targetType: 'Lead', targetId: open?.id || 'none',
    after: { phone: last4(buyerPhone), found: !!open }, ipAddress: ip || null,
  }).catch(() => null);
  if (!open) return { match: null };
  return { match: { ...cardFor(open), booked: open.status === 'SITE_VISIT_SCHEDULED' } };
}

/**
 * What a walk-in can say they are interested in: our live projects for the pick list. Free text stays possible.
 * Projects live in two places: builder projects (Project, approved) and project listings (Property approved with isFeaturedProject,
 * e.g. Aashrithaa Brindavan). A listing title's tagline after a dash is dropped ("Aashrithaa Divine – Where Happiness Begins" →
 * "Aashrithaa Divine"). Only names and areas, nothing about the builder or the units.
 */
async function interestOptions() {
  const [projects, listings] = await Promise.all([
    prisma.project.findMany({ where: { publishStatus: 'APPROVED' }, select: { title: true, locality: true }, orderBy: { title: 'asc' }, take: 200 }),
    prisma.property.findMany({ where: { publishStatus: 'APPROVED', isFeaturedProject: true }, select: { title: true, locality: true }, orderBy: { title: 'asc' }, take: 200 }),
  ]);
  const seen = new Set();
  const out = [];
  for (const p of [...projects, ...listings]) {
    const name = String(p.title || '').split(/\s[–—-]\s/)[0].trim();
    const label = [name, p.locality].filter(Boolean).join(', ').trim();
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

// A walk-in buyer: reuse their open lead if there is one, otherwise log a new WALK_IN lead the way admin does (no partner; the admin
// team assigns it under the usual ownership rules).
async function leadForWalkIn(data, staff, ip) {
  const open = await prisma.lead.findFirst({
    where: { buyerPhone: data.buyerPhone, status: OPEN },
    orderBy: { createdAt: 'desc' },
    select: LEAD_SELECT,
  });
  if (open) return { lead: open, created: false };
  const { createLead } = require('../admin/admin.service');
  const made = await createLead({
    buyerName: data.buyerName,
    buyerPhone: data.buyerPhone,
    source: 'WALK_IN',
    propertyInterest: data.interest || 'Walk-in at reception',
    city: 'Bengaluru',
    note: data.note,
  }, staff.id, ip);
  const lead = await prisma.lead.findUnique({ where: { id: made.id }, select: LEAD_SELECT });
  return { lead, created: true };
}

function visitTime(visitedAt, now = Date.now()) {
  if (!visitedAt) return new Date(now);
  const t = new Date(visitedAt).getTime();
  if (t > now + 5 * 60 * 1000) throw new ApiError(400, 'The visit time cannot be in the future.', { code: 'VISIT_IN_FUTURE' });
  if (t < now - LATE_ENTRY_MS) throw new ApiError(400, 'A visit can be recorded up to two days late. Ask an admin for anything older.', { code: 'VISIT_TOO_OLD' });
  return new Date(t);
}

/** Record one visit. `photoUrls` are the uploaded photos (at least one). Returns the saved record and whether the visit is now done. */
async function recordVisit(staff, data, photoUrls, ip) {
  if (!photoUrls?.length) throw new ApiError(400, 'Add a photo of the visit.', { code: 'PHOTO_REQUIRED' });

  // A repeat of a save this receptionist already made (the tablet sent it, lost the answer, and sent it again from its queue):
  // answer with that row, and do nothing else (no second lead note, alert or code try).
  if (data.clientRef) {
    const same = await prisma.receptionVisit.findFirst({ where: { clientRef: data.clientRef, recordedByStaffId: staff.id } });
    if (same) return { visit: same, codeVerified: same.codeVerified, walkInLeadCreated: false, leadRef: same.leadRef || null, repeat: true };
  }

  // Completing a check-in (6 Dec 2026): the row already exists, waiting for its host, photo and code. Its time is the arrival time.
  let checkedIn = null;
  if (data.visitId) {
    checkedIn = await prisma.receptionVisit.findUnique({ where: { id: data.visitId } });
    if (!checkedIn) throw new ApiError(404, 'Visit not found');
    if (data.walkIn || checkedIn.leadId !== data.leadId) throw new ApiError(400, 'This check-in is for another buyer.', { code: 'VISIT_MISMATCH' });
    if (checkedIn.hostedByType) throw new ApiError(409, 'This visit is already recorded.', { code: 'ALREADY_RECORDED' });
    if (Date.now() - new Date(checkedIn.visitedAt).getTime() > LATE_ENTRY_MS) {
      throw new ApiError(400, 'A visit can be recorded up to two days late. Ask an admin for anything older.', { code: 'VISIT_TOO_OLD' });
    }
  }
  const visitedAt = checkedIn ? new Date(checkedIn.visitedAt) : visitTime(data.visitedAt);

  let lead;
  let walkInCreated = false;
  if (data.walkIn) {
    ({ lead, created: walkInCreated } = await leadForWalkIn(data, staff, ip));
  } else {
    lead = await prisma.lead.findUnique({ where: { id: data.leadId }, select: LEAD_SELECT });
    if (!lead) throw new ApiError(404, 'Buyer not found');
  }
  if (data.hostedByType === 'ASSIGNED_PARTNER' && !lead.assignedPartnerId) {
    throw new ApiError(400, 'No broker is assigned to this buyer yet. Choose "Someone else" and type who hosted.', { code: 'NO_ASSIGNED_BROKER' });
  }

  // The code check marks the visit done (or throws: wrong code, locked, too early, expired, not open). Nothing is saved on a failure.
  let codeVerified = false;
  if (data.code) {
    const leads = require('../leads/leads.service');
    const full = await prisma.lead.findUnique({ where: { id: lead.id } });
    await leads.completeVisitWithCode(full, data.code, { ip, by: `reception (${who(staff)})`, actor: { adminId: staff.id, role: 'ADMIN' } });
    codeVerified = true;
  }

  const visitFields = {
    codeVerified,
    hostedByType: data.hostedByType,
    hostedByName: data.hostedByType === 'OTHER_PERSON' ? data.hostedByName : partnerName(lead.assignedPartner),
    hostedByPhone: data.hostedByType === 'OTHER_PERSON' ? data.hostedByPhone || null : null,
    photoUrls,
    photoConsentAt: new Date(),
    note: data.note || null,
  };
  const record = checkedIn
    ? await prisma.receptionVisit.update({ where: { id: checkedIn.id }, data: { ...visitFields, recordedAt: new Date(), clientRef: data.clientRef || null } })
    : await prisma.receptionVisit.create({
    data: {
      leadId: lead.id,
      leadRef: lead.refCode || null,
      buyerName: lead.buyerName,
      propertyTitle: lead.property?.title || lead.propertyInterest || null,
      assignedPartnerId: lead.assignedPartnerId || null,
      assignedPartnerName: partnerName(lead.assignedPartner),
      recordedByStaffId: staff.id,
      recordedByName: who(staff),
      visitedAt,
      codeVerified,
      walkIn: !!data.walkIn,
      hostedByType: data.hostedByType,
      hostedByName: data.hostedByType === 'OTHER_PERSON' ? data.hostedByName : partnerName(lead.assignedPartner),
      hostedByPhone: data.hostedByType === 'OTHER_PERSON' ? data.hostedByPhone || null : null,
      photoUrls,
      photoConsentAt: new Date(),
      note: data.note || null,
      ipAddress: ip || null,
      clientRef: data.clientRef || null,
    },
  });

  const hostText = data.hostedByType === 'OTHER_PERSON' ? `${data.hostedByName} (not the assigned broker)` : partnerName(lead.assignedPartner) || 'the assigned broker';
  const state = codeVerified ? 'visit code verified, visit marked done' : data.walkIn ? 'walk-in, no code' : 'no code, not verified';
  await prisma.leadNote.create({
    data: { leadId: lead.id, authorId: staff.id, authorName: who(staff), kind: 'SYSTEM', text: `Reception recorded a site visit (${state}). Hosted by ${hostText}.${data.note ? ` Note: ${data.note}` : ''}` },
  }).catch(() => null);
  await createAuditLog({
    adminId: staff.id, actorRole: 'ADMIN', action: 'VISIT_RECEPTION_LOGGED', targetType: 'Lead', targetId: lead.id,
    after: { receptionVisitId: record.id, codeVerified, walkIn: !!data.walkIn, walkInLeadCreated: walkInCreated, hostedByType: data.hostedByType, visitedAt },
    ipAddress: ip || null,
  }).catch(() => null);

  // Admins hear about anything they may need to act on: someone other than the assigned broker hosted, an unverified visit, a walk-in.
  if (data.hostedByType === 'OTHER_PERSON' || !codeVerified) {
    const why = data.walkIn ? (walkInCreated ? 'Walk-in buyer, new lead created' : 'Walk-in buyer with an open lead')
      : !codeVerified ? 'Visit recorded without the code' : 'Visit hosted by someone other than the assigned broker';
    await notifyAdmins({
      title: 'Reception: check this visit',
      message: `${lead.refCode || 'A lead'} · ${lead.buyerName}: ${why}. Hosted by ${hostText}. Recorded by ${who(staff)}.`,
      type: 'VISIT_LOGGED',
      linkUrl: `/admin/reception-visits?leadId=${lead.id}`,
    }).catch(() => null);
  }

  return { visit: record, codeVerified, walkInLeadCreated: walkInCreated, leadRef: lead.refCode || null };
}

function dayRange(day) {
  if (!day) return istDayRange();
  const [y, m, d] = day.split('-').map(Number);
  const start = new Date(Date.UTC(y, m - 1, d) - IST_MS);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

/** The signed-in receptionist's own entries for a day (IST), newest first. */
async function myVisits(staffId, day) {
  const { start, end } = dayRange(day);
  return prisma.receptionVisit.findMany({
    where: { recordedByStaffId: staffId, visitedAt: { gte: start, lt: end } },
    orderBy: { visitedAt: 'desc' },
    take: 200,
  });
}

/** Admin list: every entry, newest first, with filters. */
async function adminList(f) {
  const where = {};
  if (f.from || f.to) {
    where.visitedAt = {};
    if (f.from) where.visitedAt.gte = dayRange(f.from).start;
    if (f.to) where.visitedAt.lt = dayRange(f.to).end;
  }
  if (f.staffId) where.recordedByStaffId = f.staffId;
  if (f.partnerId) where.assignedPartnerId = f.partnerId;
  if (f.leadId) where.leadId = f.leadId;
  if (f.verified) where.codeVerified = f.verified === 'yes';
  const [items, total] = await Promise.all([
    prisma.receptionVisit.findMany({ where, orderBy: { visitedAt: 'desc' }, skip: (f.page - 1) * f.limit, take: f.limit }),
    prisma.receptionVisit.count({ where }),
  ]);
  return { data: items, pagination: { total, page: f.page, limit: f.limit, totalPages: Math.ceil(total / f.limit), hasNext: f.page * f.limit < total, hasPrev: f.page > 1 } };
}

module.exports = { searchLeads, walkInCheck, interestOptions, expectedToday, deskToday, addToVisit, MAX_VISIT_PHOTOS, checkIn, checkOut, remindBroker, stageOf, recordVisit, myVisits, adminList, cardFor, visitTime, last4 };
