'use strict';

// AI qualification calls with Ringg ("Preeti"), phase 1 (3 Dec 2026; plan: admin-nextjs/docs/AI_CALLING_PLAN.md):
//   - project briefs: what Preeti may say about a project, used only once approved (an edit clears the approval);
//   - what Preeti would be told about a lead (a preview anyone can read before calling);
//   - start one AI call from a lead, by hand.
// Phase 2 (the Ringg webhook) fills the result into AiCall and sorts the lead. Nothing here changes a lead's stage or owner.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { createAuditLog } = require('../../lib/auditLog');
const f = require('../../lib/leadSales');
const ringg = require('../../lib/ringg');
const leadSales = require('../leadSales/leadSales.service');

const AGAIN_AFTER_MS = 24 * 60 * 60 * 1000; // one AI call per lead per day: the buyer is never rung twice in a row by a machine

const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

// ─── Which kind of lead, which project ──────────────────────────────────────────

/** AD_LEAD (filled a form or enquired), OLD_CRM_LEAD (from the old Buildesk CRM) or AREA_LIST (a bought list: only an area is known). */
function leadType(lead) {
  const a = answersOf(lead);
  if (a.buildesk_ref_no || a.buildesk_lead_number) return 'OLD_CRM_LEAD';
  if (a.list_location || a.list_name) return 'AREA_LIST';
  return 'AD_LEAD';
}

function answersOf(lead) {
  const a = lead?.intakeAnswers;
  return a && typeof a === 'object' && !Array.isArray(a) ? a : {};
}

/** The project the lead is about, as written on the lead: the ad-form's project, else the first project they asked about. */
function projectOf(lead) {
  if (leadType(lead) === 'AREA_LIST') return null;
  if (lead.campaign && String(lead.campaign).trim()) return String(lead.campaign).trim();
  const first = String(lead.propertyInterest || '').split(',').map((s) => s.trim()).find(Boolean);
  return first || null;
}

function findBrief(briefs, label) {
  const want = norm(label);
  if (!want) return null;
  return briefs.find((b) => norm(b.projectLabel) === want || (b.aliases || []).some((x) => norm(x) === want)) || null;
}

// What the buyer already told us, in plain words, so Preeti does not ask it again. Only these keys are passed on (never ids, emails or
// staff names); anything else on the lead stays private.
const KNOWN = {
  when_are_you_planning_for_a_site_visit: 'When they plan a site visit',
  when_are_you_planning_to_buy: 'When they plan to buy',
  is_hoskote_location_good_for_you: 'Is Hoskote a good location for them',
  city: 'City',
  buildesk_stage: 'Stage with our earlier team',
  buildesk_site_visits_done: 'Site visits already done',
  buildesk_last_activity: 'Last thing done with them',
};
const tidy = (v) => String(v).replace(/_/g, ' ').trim().slice(0, 120);

function knownAnswers(lead) {
  const a = answersOf(lead);
  const lines = Object.entries(KNOWN)
    .filter(([k]) => a[k] !== undefined && a[k] !== null && String(a[k]).trim() !== '')
    .map(([k, label]) => `${label}: ${tidy(a[k])}`);
  if (lead.budget) lines.push(`Budget they gave: ${tidy(lead.budget)}`);
  return lines.join('. ');
}

/** The approved project page as one text: facts, then the Q&A and objection replies (the same text BDEs read). */
function projectText(brief) {
  const qa = Array.isArray(brief.qa) ? brief.qa : [];
  const ob = Array.isArray(brief.objections) ? brief.objections : [];
  return [
    brief.facts,
    qa.length ? `Questions buyers ask:\n${qa.map((r) => `Q: ${r.q}\nA: ${r.a}`).join('\n')}` : '',
    ob.length ? `If the buyer says:\n${ob.map((r) => `"${r.objection}": ${r.reply}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n').slice(0, 2000);
}

/** Everything Preeti is told about this lead, and whether a call may be placed. Never throws for a missing brief: it says why. */
function buildCall(lead, briefs) {
  const type = leadType(lead);
  const project = projectOf(lead);
  const brief = project ? findBrief(briefs, project) : null;
  const a = answersOf(lead);
  const area = brief?.area || (type === 'AREA_LIST' ? tidy(a.list_location || a.list_city_as_written || '') : '') || '';

  let reason = null;
  if (lead.doNotContactAt) reason = 'This buyer asked not to be contacted.';
  else if (type !== 'AREA_LIST' && !project) reason = 'This lead does not say which project it is about, so Preeti has nothing to talk about.';
  else if (type !== 'AREA_LIST' && !brief) reason = `There is no brief for "${project}" yet. Add one under Preeti briefs.`;
  else if (brief && !brief.approvedAt) reason = `The brief for "${brief.projectLabel}" is not approved yet.`;

  const variables = {
    lead_type: type,
    project: brief?.projectLabel || project || '',
    area,
    project_facts: brief?.approvedAt ? projectText(brief) : '',
    location_question: brief?.approvedAt ? (brief.locationQuestion || '') : '',
    known_answers: knownAnswers(lead),
    last_remark: type === 'OLD_CRM_LEAD' ? tidy(a.buildesk_remark || '').slice(0, 300) : '',
    lead_ref: lead.refCode || lead.id,
  };
  return { leadType: type, projectLabel: variables.project || null, briefId: brief?.id || null, canCall: !reason, reason, variables };
}

// ─── Briefs ─────────────────────────────────────────────────────────────────────

function managerOnly(user) {
  if (!f.salesAccess(user).manager) throw new ApiError(403, 'Only a manager can change Preeti\'s briefs.');
}

async function listBriefs(user) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const briefs = await prisma.aiCallBrief.findMany({ orderBy: { projectLabel: 'asc' } });
  return { briefs };
}

/** [{ q, a }] style lists from the form: both halves required, short, at most 60 rows. Empty rows are dropped. */
function pairs(list, k1, k2, what) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new ApiError(400, `The ${what} list is not readable.`);
  const rows = list.map((r) => ({ [k1]: String(r?.[k1] || '').trim(), [k2]: String(r?.[k2] || '').trim() })).filter((r) => r[k1] || r[k2]);
  if (rows.some((r) => !r[k1] || !r[k2])) throw new ApiError(400, `Every ${what} needs both parts filled in.`);
  if (rows.length > 60 || rows.some((r) => r[k1].length > 300 || r[k2].length > 1500)) throw new ApiError(400, `Keep each ${what} short (up to 60 of them).`);
  return rows;
}

/** An optional https link (brochure, map). Anything else is refused: it is shown to staff as a link to click. */
function httpsUrl(v, what) {
  const t = String(v || '').trim();
  if (!t) return null;
  try { const u = new URL(t); if (u.protocol === 'https:' && t.length <= 1000) return u.toString(); } catch { /* fall through */ }
  throw new ApiError(400, `The ${what} link must start with https://`);
}

function readBrief(body = {}) {
  const projectLabel = String(body.projectLabel || '').trim().replace(/\s+/g, ' ');
  const facts = String(body.facts || '').trim();
  if (!projectLabel || projectLabel.length > 120) throw new ApiError(400, 'Give the project name (up to 120 letters).');
  if (facts.length < 40) throw new ApiError(400, 'Write the facts Preeti may share: location, sizes, price range, possession, features (at least a few lines).');
  if (facts.length > 8000) throw new ApiError(400, 'The brief is too long. Keep it under 8,000 letters.');
  const aliases = [...new Set((Array.isArray(body.aliases) ? body.aliases : String(body.aliases || '').split(','))
    .map((s) => String(s).trim().replace(/\s+/g, ' ')).filter((s) => s && norm(s) !== norm(projectLabel)))].slice(0, 20);
  const area = String(body.area || '').trim().slice(0, 120) || null;
  const locationQuestion = String(body.locationQuestion || '').trim().slice(0, 200) || null;
  const qa = pairs(body.qa, 'q', 'a', 'question and answer');
  const objections = pairs(body.objections, 'objection', 'reply', 'objection and reply');
  return { projectLabel, facts, aliases, area, locationQuestion, qa, objections, brochureUrl: httpsUrl(body.brochureUrl, 'brochure'), mapUrl: httpsUrl(body.mapUrl, 'map') };
}

/** Create or change a brief. Any change clears the approval: an unapproved brief is never used on a call. */
async function saveBrief(user, id, body, ip) {
  managerOnly(user);
  const data = readBrief(body);
  const clash = (await prisma.aiCallBrief.findMany({ select: { id: true, projectLabel: true, aliases: true } }))
    .filter((b) => b.id !== id)
    .find((b) => [b.projectLabel, ...(b.aliases || [])].some((n) => [data.projectLabel, ...data.aliases].some((m) => norm(m) === norm(n))));
  if (clash) throw new ApiError(409, `"${clash.projectLabel}" already uses that name. Edit that brief instead.`, { code: 'BRIEF_NAME_TAKEN' });

  const fields = { ...data, approvedAt: null, approvedBy: null, updatedBy: user.id };
  const brief = id
    ? await prisma.aiCallBrief.update({ where: { id }, data: fields }).catch((e) => { if (e?.code === 'P2025') throw new ApiError(404, 'Brief not found'); throw e; })
    : await prisma.aiCallBrief.create({ data: fields });
  createAuditLog({ adminId: user.id, action: id ? 'AI_BRIEF_UPDATED' : 'AI_BRIEF_CREATED', targetType: 'AiCallBrief', targetId: brief.id, after: { projectLabel: brief.projectLabel }, ipAddress: ip }).catch(() => null);
  return { brief };
}

async function approveBrief(user, id, ip) {
  managerOnly(user);
  const found = await prisma.aiCallBrief.findUnique({ where: { id } });
  if (!found) throw new ApiError(404, 'Brief not found');
  const brief = await prisma.aiCallBrief.update({ where: { id }, data: { approvedAt: new Date(), approvedBy: user.id } });
  createAuditLog({ adminId: user.id, action: 'AI_BRIEF_APPROVED', targetType: 'AiCallBrief', targetId: id, after: { projectLabel: brief.projectLabel }, ipAddress: ip }).catch(() => null);
  return { brief };
}

// ─── Calls ──────────────────────────────────────────────────────────────────────

async function lastAiCall(leadId) {
  return prisma.aiCall.findFirst({ where: { leadId }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
}

/** What Preeti would be told, and whether she may call now. Read-only. */
async function preview(user, leadId, now = Date.now()) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const lead = await leadSales.loadLead(user, leadId);
  const briefs = await prisma.aiCallBrief.findMany();
  const call = buildCall(lead, briefs);
  const last = await lastAiCall(leadId);
  if (call.canCall && last && now - new Date(last.startedAt).getTime() < AGAIN_AFTER_MS) {
    call.canCall = false; call.reason = 'Preeti already called this buyer in the last 24 hours.';
  }
  return { ...call, missingSettings: ringg.missingSettings() };
}

async function startAiCall(user, leadId, ip, now = Date.now()) {
  const p = await preview(user, leadId, now);
  if (!p.canCall) throw new ApiError(409, p.reason, { code: 'AI_CALL_NOT_ALLOWED' });
  const lead = await leadSales.loadLead(user, leadId);
  const out = await ringg.startCall({ name: lead.buyerName, phone: lead.buyerPhone, variables: p.variables });
  const row = await prisma.aiCall.create({
    data: { ringgCallId: out.callId, leadId, startedBy: user.id, leadType: p.leadType, projectLabel: p.projectLabel, status: 'REGISTERED', variables: p.variables },
  });
  createAuditLog({ adminId: user.id, action: 'LEAD_AI_CALL_STARTED', targetType: 'Lead', targetId: leadId, metadata: { aiCallId: row.id, ringgCallId: out.callId }, ipAddress: ip }).catch(() => null);
  return { started: true, aiCallId: row.id, message: 'Preeti is calling the buyer now. The result will show on this lead when the call ends.' };
}

async function listAiCalls(user, leadId) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  await leadSales.loadLead(user, leadId);
  const calls = await prisma.aiCall.findMany({
    where: { leadId }, orderBy: { startedAt: 'desc' }, take: 20,
    select: { id: true, status: true, startedAt: true, endedAt: true, durationSeconds: true, summary: true, projectLabel: true, recordingUrl: true },
  });
  return { calls };
}

module.exports = { projectText, pairs, httpsUrl, answersOf, leadType, projectOf, findBrief, knownAnswers, buildCall, listBriefs, saveBrief, approveBrief, preview, startAiCall, listAiCalls, AGAIN_AFTER_MS };
