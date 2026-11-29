'use strict';

// Phone calls on the company number (MCube). The call centre on our side:
//   - start a call from a lead (MCube rings the staff member's own phone first, then the buyer);
//   - keep a record of every call MCube reports (webhook, plus a catch-up job that reads MCube's call list);
//   - copy each answered call's recording into our private storage (kept one year, owner 28 Nov 2026);
//   - an inbound call from a number we do not know becomes a new lead in Lead Dispatch (owner, 28 Nov 2026);
//   - a missed inbound call becomes a "call back" task, closed by the next answered call to that number or by staff;
//   - the numbers for a manager: calls per agent, answered, talk time, missed.
// A call report never changes a lead's stage or owner: it adds a note and, for an answered call, the "last contacted" time.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const logger = require('../../lib/logger');
const { createAuditLog } = require('../../lib/auditLog');
const f = require('../../lib/leadSales');
const { isInPool } = require('../../lib/poolLeads');
const mcube = require('../../lib/mcube');
const leadSales = require('../leadSales/leadSales.service');

const who = (u) => u.name || u.email || 'Staff';
const RECENT = new Map(); // "staffId:leadId" -> time of the last call started; stops a double tap from ringing twice
const RECENT_MS = 30 * 1000;

// Office hours for call-backs, India time. A missed call inside them must be returned within CALLBACK_MINUTES; outside them, by
// the next opening time.
const OPEN_MIN = 9 * 60 + 30;   // 9:30
const CLOSE_MIN = 19 * 60 + 30; // 19:30
const CALLBACK_MINUTES = 15;
const IST_MS = 330 * 60 * 1000;

// MCube's dial statuses (its e-mail of 28 Nov 2026, and a real call record): CANCEL, ANSWER, BUSY, Agent/Executive Busy, No Answer.
const SAY = {
  ANSWER: 'answered',
  CANCEL: 'cancelled before it connected',
  NOANSWER: 'not answered',
  BUSY: 'the buyer was busy',
  AGENTBUSY: 'our phone was not answered or was busy',
  EXECUTIVEBUSY: 'our phone was not answered or was busy',
};
const sayStatus = (s) => SAY[String(s || '').toUpperCase().replace(/[\s_]+/g, '')] || 'did not connect';
const minutes = (sec) => (sec >= 60 ? `${Math.floor(sec / 60)} min ${sec % 60} s` : `${sec} s`);
const fmtTime = (d) => new Date(d).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

function noteText(e) {
  const head = e.direction === 'inbound' ? 'Phone call: the buyer called us' : 'Phone call: we called the buyer';
  const talk = mcube.wasAnswered(e) && e.answeredSeconds ? `, talked for ${minutes(e.answeredSeconds)}` : '';
  return `${head}, ${sayStatus(e.dialStatus)}${talk}.`;
}

/** When a missed call must be returned: 15 minutes later in office hours, else the next opening time (India time). */
function callbackDue(at = new Date()) {
  const ist = new Date(at.getTime() + IST_MS);
  const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  if (mins >= OPEN_MIN && mins + CALLBACK_MINUTES <= CLOSE_MIN) return new Date(at.getTime() + CALLBACK_MINUTES * 60000);
  const day = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() + (mins >= OPEN_MIN ? 1 : 0)));
  return new Date(day.getTime() + OPEN_MIN * 60000 - IST_MS);
}

// ─── Staff phone (the number MCube rings) ──────────────────────────────────────

const isUnrestrictedAdmin = (u) => !!u && u.role === 'ADMIN' && (u.staffRole == null || u.staffRole === 'SUPER_ADMIN');

/** Set or clear the number MCube rings for this staff member. 10-digit Indian mobile; never two staff on one number. */
async function setCallPhone(targetId, raw, actor, ip) {
  const target = await prisma.user.findUnique({ where: { id: targetId }, select: { id: true, role: true, staffRole: true, callPhone: true } });
  if (!target || target.role !== 'ADMIN') throw new ApiError(404, 'Staff member not found');
  // Same rank rule as assertCanTouchAdmin in admin.service.js: a limited staff admin cannot re-point an unrestricted admin's
  // number (their calls would ring the wrong phone). `actor` is req.user from the route. Security audit run-2 (28 Nov 2026),
  // telephony-setcallphone-missing-admin-rank-check.
  if (!isUnrestrictedAdmin(actor) && isUnrestrictedAdmin(target)) {
    throw new ApiError(403, 'Only an unrestricted admin can change an unrestricted admin', { code: 'ADMIN_OUTRANKS_YOU' });
  }
  const clear = raw === null || raw === undefined || String(raw).trim() === '';
  const callPhone = clear ? null : mcube.last10(raw);
  if (!clear && !/^[6-9]\d{9}$/.test(callPhone || '')) throw new ApiError(400, 'Enter a 10-digit Indian mobile number.', { code: 'CALL_PHONE_INVALID' });
  if (callPhone) {
    const taken = await prisma.user.findFirst({ where: { role: 'ADMIN', callPhone, id: { not: targetId } }, select: { id: true } });
    if (taken) throw new ApiError(409, 'Another staff member already calls from this number.', { code: 'CALL_PHONE_TAKEN' });
  }
  await prisma.user.update({ where: { id: targetId }, data: { callPhone } });
  createAuditLog({ adminId: actor.id, action: 'STAFF_CALL_PHONE_SET', targetType: 'User', targetId, before: { callPhone: target.callPhone || null }, after: { callPhone }, ipAddress: ip }).catch(() => null);
  return { callPhone };
}

// ─── Start a call ──────────────────────────────────────────────────────────────

/** Start a call from a lead: MCube rings the staff member's own phone first, then the buyer. */
async function startCall(user, leadId, ip, now = Date.now()) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const lead = await leadSales.loadLead(user, leadId); // a BDE gets a 404 for a lead that is not theirs
  if (lead.doNotContactAt) throw new ApiError(409, 'This buyer asked not to be contacted. Do not call.', { code: 'DO_NOT_CONTACT' });
  const key = `${user.id}:${leadId}`;
  if (now - (RECENT.get(key) || 0) < RECENT_MS) throw new ApiError(429, 'A call to this buyer was just started. Answer your phone, or wait a moment.', { code: 'CALL_JUST_STARTED' });
  const me = await prisma.user.findUnique({ where: { id: user.id }, select: { phone: true, callPhone: true } });
  const out = await mcube.startOutboundCall({ agentPhone: me?.callPhone || me?.phone, customerPhone: lead.buyerPhone, refId: leadId });
  RECENT.set(key, now);
  createAuditLog({ adminId: user.id, action: 'LEAD_CALL_STARTED', targetType: 'Lead', targetId: leadId, metadata: { callId: out.callId }, ipAddress: ip }).catch(() => null);
  return { started: true, message: 'Your phone will ring first. Answer it and the buyer is called.' };
}

const CALL_SELECT = { id: true, direction: true, dialStatus: true, startedAt: true, endedAt: true, answeredSeconds: true, agentName: true, recordingUrl: true, callbackDueAt: true, callbackDoneAt: true };

/** The calls on a lead: matched to it, or made to or from the same number. Newest first. */
async function listCalls(user, leadId) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const lead = await leadSales.loadLead(user, leadId);
  const phone = mcube.last10(lead.buyerPhone);
  const calls = await prisma.callLog.findMany({
    where: { OR: [{ leadId }, ...(phone ? [{ customerPhone: phone }] : [])] },
    orderBy: { startedAt: 'desc' }, take: 50, select: CALL_SELECT,
  });
  return { calls };
}

// ─── Recording a reported call ─────────────────────────────────────────────────

/** Which lead and which staff member a reported call belongs to. Unmatched is fine: the call is still kept. */
async function matchCall(e) {
  const variants = e.agentPhone ? mcube.phoneVariants(e.agentPhone) : [];
  const agentWhere = [
    ...(e.agentEmail ? [{ email: e.agentEmail }] : []),
    ...(e.agentPhone ? [{ callPhone: e.agentPhone }, { phone: { in: variants } }] : []),
  ];
  const [agent, leads] = await Promise.all([
    agentWhere.length ? prisma.user.findFirst({ where: { role: 'ADMIN', OR: agentWhere }, select: { id: true, name: true, email: true } }) : null,
    // The pool is meant to be seen here: a call to a pool lead is exactly what the calling list is for (reviewed in tests/unit/poolVisibility.test.js).
    prisma.lead.findMany({ where: { buyerPhone: { in: mcube.phoneVariants(e.customerPhone) } }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, ownerStaffId: true, poolBatch: true, poolReleasedAt: true } }),
  ]);
  // The lead id we sent when starting the call comes back as refid: that is the surest match. Otherwise match by number.
  const sent = e.refId ? await prisma.lead.findUnique({ where: { id: e.refId }, select: { id: true, ownerStaffId: true, poolBatch: true, poolReleasedAt: true } }).catch(() => null) : null;
  const lead = sent || (agent && leads.find((l) => l.ownerStaffId === agent.id)) || leads.find((l) => !isInPool(l)) || leads[0] || null;
  return { agent: agent || null, lead };
}

/** A number that belongs to our own staff (a test call, or an agent calling the company number) never becomes a lead. */
async function isStaffNumber(phone) {
  const hit = await prisma.user.findFirst({ where: { role: 'ADMIN', OR: [{ callPhone: phone }, { phone: { in: mcube.phoneVariants(phone) } }] }, select: { id: true } });
  return !!hit;
}

/** An inbound call from a number we do not know: a new lead, straight into Lead Dispatch (owner, 28 Nov 2026). */
async function leadFromCall(e) {
  const { nextRefCode } = require('../../lib/refCode');
  const { doNotContactSince } = require('../../lib/doNotContact');
  const buyerPhone = `+91${e.customerPhone}`;
  const dncSince = await doNotContactSince(buyerPhone).catch(() => null);
  const lead = await prisma.lead.create({
    data: {
      refCode: await nextRefCode('lead'), buyerName: 'Caller (name not known yet)', buyerPhone, buyerEmail: '',
      source: 'PHONE', sourceDetail: 'Called the company number', status: 'UNASSIGNED',
      ...(dncSince && { doNotContactAt: dncSince }),
    },
  });
  createAuditLog({ adminId: null, actorRole: 'SYSTEM', action: 'LEAD_CREATED', targetType: 'Lead', targetId: lead.id, after: { refCode: lead.refCode, source: 'PHONE', via: 'inbound call' } }).catch(() => null);
  require('../../lib/notifications').notifyAdmins({
    title: 'New lead from a phone call',
    message: `${lead.refCode}: a new caller rang the company number${mcube.wasAnswered(e) ? '' : ' and nobody answered. Call them back'}.`,
    type: 'LEAD', linkUrl: `/admin/leads/${lead.id}`,
  }).catch(() => null);
  return lead;
}

const PRIVATE_FOLDER = 'call-recordings';
const RECORDING_HOSTS = /(^|\.)mcube\.com$|\.amazonaws\.com$/i;
const MAX_RECORDING_BYTES = 200 * 1024 * 1024;

/** Copy an answered call's recording from MCube into our private storage. Best effort: on failure MCube's link stays and the job retries. */
async function copyRecording(row, { fetchImpl = fetch, put = require('../../lib/fileUpload').putBuffer } = {}) {
  const src = row.sourceRecordingUrl;
  if (!src || row.recordingCopiedAt) return false;
  let host;
  try { host = new URL(src).hostname; } catch { return false; }
  if (!RECORDING_HOSTS.test(host)) return false; // only MCube's own storage
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60000);
  try {
    const res = await fetchImpl(src, { signal: ctl.signal });
    if (!res.ok) throw new Error(`http ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MAX_RECORDING_BYTES) throw new Error(`size ${buf.length}`);
    const ext = (/\.(wav|mp3)(\?|$)/i.exec(src)?.[1] || 'wav').toLowerCase();
    const day = (row.startedAt || new Date()).toISOString().slice(0, 7);
    const { url } = await put(`${PRIVATE_FOLDER}/${day}/${row.callId.replace(/[^\w-]/g, '')}.${ext}`, buf, ext === 'mp3' ? 'audio/mpeg' : 'audio/wav');
    await prisma.callLog.update({ where: { id: row.id }, data: { recordingUrl: url, recordingCopiedAt: new Date() } });
    return true;
  } catch (err) {
    logger.warn('[telephony] recording copy failed, will retry', { callId: row.callId, error: err.message });
    return false;
  } finally { clearTimeout(timer); }
}

/** One report from MCube ("On Call" or "On Hangup"), or one row of its call list. Safe to receive any number of times. */
async function recordCall(e, { copy = copyRecording } = {}) {
  const existing = await prisma.callLog.findUnique({ where: { callId: e.callId }, select: { id: true, leadId: true, agentUserId: true, noteWrittenAt: true, recordingCopiedAt: true } });
  const found = existing?.leadId && existing?.agentUserId ? { agent: null, lead: null } : await matchCall(e);
  // A later report fills in what the first did not have; it never blanks something already known. Our recording copy is never
  // replaced by MCube's link again.
  const fields = Object.fromEntries(Object.entries({
    direction: e.direction, customerPhone: e.customerPhone, agentPhone: e.agentPhone, agentName: e.agentName, did: e.did, dialStatus: e.dialStatus,
    startedAt: e.startedAt, endedAt: e.endedAt, answeredSeconds: e.answeredSeconds, totalSeconds: e.totalSeconds, disconnectedBy: e.disconnectedBy,
    groupName: e.groupName, refId: e.refId,
    sourceRecordingUrl: e.recordingUrl, ...(!existing?.recordingCopiedAt && { recordingUrl: e.recordingUrl }),
    leadId: existing?.leadId || found.lead?.id || null, agentUserId: existing?.agentUserId || found.agent?.id || null,
  }).filter(([, v]) => v !== null && v !== undefined));
  let row = await prisma.callLog.upsert({ where: { callId: e.callId }, create: { callId: e.callId, ...fields }, update: fields });

  if (!mcube.isHangup(e) || row.noteWrittenAt) return row;
  // Claim the right to act on the finished call: two reports arriving together act once.
  const claim = await prisma.callLog.updateMany({ where: { id: row.id, noteWrittenAt: { isSet: false } }, data: { noteWrittenAt: new Date() } });
  if (!claim.count) return row;

  const answered = mcube.wasAnswered(e);
  const inbound = e.direction === 'inbound';
  if (!row.leadId && inbound && !(await isStaffNumber(e.customerPhone))) {
    const lead = await leadFromCall(e);
    row = await prisma.callLog.update({ where: { id: row.id }, data: { leadId: lead.id } });
  }
  const extra = {};
  if (inbound && !answered) extra.callbackDueAt = callbackDue(e.endedAt || new Date());
  if (Object.keys(extra).length) row = await prisma.callLog.update({ where: { id: row.id }, data: extra });

  if (row.leadId) {
    const agent = found.agent || (row.agentUserId ? await prisma.user.findUnique({ where: { id: row.agentUserId }, select: { id: true, name: true, email: true } }) : null);
    const due = extra.callbackDueAt ? ` Call back by ${fmtTime(extra.callbackDueAt)}.` : '';
    await prisma.leadNote.create({ data: { leadId: row.leadId, authorId: agent?.id || null, authorName: agent ? who(agent) : e.agentName || 'Phone call', kind: 'CALL', text: noteText(e) + due } });
    if (answered) await prisma.lead.update({ where: { id: row.leadId }, data: { lastContactedAt: e.endedAt || new Date() } }).catch((err) => logger.warn('[telephony] lastContactedAt failed', { error: err.message }));
  }
  // An answered call with this buyer (either way) settles any missed call still waiting to be returned.
  if (answered) {
    await prisma.callLog.updateMany({
      where: { customerPhone: e.customerPhone, callbackDueAt: { not: null }, callbackDoneAt: { isSet: false }, id: { not: row.id } },
      data: { callbackDoneAt: new Date(), ...(row.agentUserId && { callbackDoneBy: row.agentUserId }) },
    }).catch(() => null);
  }
  if (answered && row.sourceRecordingUrl && !row.recordingCopiedAt) {
    Promise.resolve().then(() => copy(row)).catch(() => null); // not awaited: MCube must get its answer quickly
  }
  return row;
}

// ─── Missed calls and the manager's numbers ────────────────────────────────────

/** Missed inbound calls not yet returned. A BDE sees those on their own leads; a manager sees all. */
async function missedCalls(user) {
  const access = f.salesAccess(user);
  if (!access.canWork) throw new ApiError(403, 'You do not have access to calling.');
  const open = { callbackDueAt: { not: null }, OR: [{ callbackDoneAt: { isSet: false } }, { callbackDoneAt: null }] };
  let where = open;
  if (!access.manager) {
    const mine = await prisma.lead.findMany({ where: { ownerStaffId: user.id }, select: { id: true }, take: 5000 });
    where = { ...open, leadId: { in: mine.map((l) => l.id) } };
  }
  const rows = await prisma.callLog.findMany({ where, orderBy: { callbackDueAt: 'asc' }, take: 200, select: { ...CALL_SELECT, customerPhone: true, leadId: true } });
  const leadIds = [...new Set(rows.map((r) => r.leadId).filter(Boolean))];
  const leads = leadIds.length ? await prisma.lead.findMany({ where: { id: { in: leadIds } }, select: { id: true, refCode: true, buyerName: true, ownerStaffId: true } }) : [];
  const byId = Object.fromEntries(leads.map((l) => [l.id, l]));
  return { calls: rows.map((r) => ({ ...r, lead: r.leadId ? byId[r.leadId] || null : null })) };
}

/** Staff mark a missed call as returned (for example they rang back from another phone). */
async function markCalledBack(user, callLogId, ip) {
  const access = f.salesAccess(user);
  if (!access.canWork) throw new ApiError(403, 'You do not have access to calling.');
  const row = await prisma.callLog.findUnique({ where: { id: callLogId }, select: { id: true, leadId: true, callbackDueAt: true, callbackDoneAt: true } });
  if (!row || !row.callbackDueAt) throw new ApiError(404, 'Missed call not found');
  if (!access.manager) await leadSales.loadLead(user, row.leadId || '000000000000000000000000'); // a BDE only for their own leads
  if (row.callbackDoneAt) return { done: true };
  await prisma.callLog.update({ where: { id: row.id }, data: { callbackDoneAt: new Date(), callbackDoneBy: user.id } });
  createAuditLog({ adminId: user.id, action: 'CALL_CALLBACK_DONE', targetType: 'CallLog', targetId: row.id, ipAddress: ip }).catch(() => null);
  return { done: true };
}

/** A manager's view of the phones: per agent, calls made and answered, calls taken, talk time, missed. Today or the last 7 days. */
async function callSummary(user, range = 'today', now = new Date()) {
  if (!f.salesAccess(user).manager) throw new ApiError(403, 'Only managers see the call numbers.');
  const { start } = f.istDayRange(now);
  const since = range === 'week' ? new Date(start.getTime() - 6 * 24 * 3600 * 1000) : start;
  const rows = await prisma.callLog.findMany({
    where: { startedAt: { gte: since } },
    select: { direction: true, dialStatus: true, answeredSeconds: true, agentUserId: true, agentName: true, agentPhone: true, callbackDueAt: true, callbackDoneAt: true },
    take: 20000,
  });
  const ids = [...new Set(rows.map((r) => r.agentUserId).filter(Boolean))];
  const staff = ids.length ? await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } }) : [];
  const names = Object.fromEntries(staff.map((s) => [s.id, who(s)]));
  const agents = {};
  const total = { made: 0, madeAnswered: 0, taken: 0, missed: 0, talkSeconds: 0, waitingCallback: 0 };
  for (const r of rows) {
    const key = r.agentUserId || r.agentPhone || 'none';
    const a = agents[key] = agents[key] || { name: (r.agentUserId && names[r.agentUserId]) || r.agentName || 'Not matched to staff', made: 0, madeAnswered: 0, taken: 0, talkSeconds: 0 };
    const answered = String(r.dialStatus || '').toUpperCase() === 'ANSWER';
    if (r.direction === 'inbound') {
      if (answered) { a.taken += 1; total.taken += 1; } else total.missed += 1;
    } else {
      a.made += 1; total.made += 1;
      if (answered) { a.madeAnswered += 1; total.madeAnswered += 1; }
    }
    if (answered) { a.talkSeconds += r.answeredSeconds || 0; total.talkSeconds += r.answeredSeconds || 0; }
    if (r.callbackDueAt && !r.callbackDoneAt) total.waitingCallback += 1;
  }
  return { range: range === 'week' ? 'week' : 'today', since, total, agents: Object.values(agents).filter((a) => a.name !== 'Not matched to staff' || a.made + a.taken).sort((x, y) => y.talkSeconds - x.talkSeconds) };
}

// ─── Catch-up from MCube's call list ───────────────────────────────────────────

/** Read MCube's call list for the last two hours and record anything a webhook missed; retry recording copies. */
async function catchUp(now = new Date(), { fetchList = mcube.fetchCallList, copy = copyRecording } = {}) {
  const list = await fetchList({ from: new Date(now.getTime() - 2 * 3600 * 1000), to: now });
  let recorded = 0;
  for (const raw of list) {
    const e = mcube.parseCallEvent(raw);
    if (!e || !mcube.isOurNumber(e)) continue;
    try { await recordCall(e, { copy }); recorded += 1; } catch (err) { logger.warn('[telephony] catch-up record failed', { callId: e.callId, error: err.message }); }
  }
  const pending = await prisma.callLog.findMany({
    where: { recordingCopiedAt: { isSet: false }, sourceRecordingUrl: { not: null }, dialStatus: 'ANSWER', startedAt: { gte: new Date(now.getTime() - 2 * 24 * 3600 * 1000) } },
    take: 50,
  });
  let copied = 0;
  for (const row of pending) if (await copy(row)) copied += 1;
  return { seen: list.length, recorded, copied };
}

module.exports = {
  startCall, listCalls, recordCall, matchCall, noteText, setCallPhone, missedCalls, markCalledBack, callSummary, catchUp, copyRecording,
  callbackDue, leadFromCall,
};
