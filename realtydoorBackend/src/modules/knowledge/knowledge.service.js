'use strict';

// Our own knowledge base (3 Dec 2026; plan: admin-nextjs/docs/AI_CALLING_PLAN.md, "Our own knowledge base"):
//   - project pages are the Preeti briefs (AiCallBrief: facts, Q&A, objections, brochure, map), approved before use;
//   - call scripts per kind of lead (KnowledgeScript), approved before use;
//   - team guides (KnowledgeGuide), internal how-we-work notes;
//   - questions nobody could answer on a call (KnowledgeQuestion), answered by a manager and then added to the project's Q&A;
//   - "project help" for one lead: the approved page and script a BDE reads while calling.
// Only approved project pages and scripts are ever shown on a lead or sent to Preeti.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { literal } = require('../../lib/searchText');
const { createAuditLog } = require('../../lib/auditLog');
const f = require('../../lib/leadSales');
const leadSales = require('../leadSales/leadSales.service');
const ai = require('../aiCalls/aiCalls.service');

const LEAD_TYPES = ['AD_LEAD', 'OLD_CRM_LEAD', 'AREA_LIST'];
const held = (u) => u?.adminPermissions || [];
const isFull = (u) => u?.staffRole == null || u?.staffRole === 'SUPER_ADMIN';

function canRead(user) {
  if (!(f.salesAccess(user).canWork || isFull(user) || held(user).includes('CONTENT'))) throw new ApiError(403, 'You do not have access to the knowledge base.');
}
function managerOnly(user) {
  if (!f.salesAccess(user).manager) throw new ApiError(403, 'Only a manager can change this.');
}
function guideEditor(user) {
  if (!(f.salesAccess(user).manager || held(user).includes('CONTENT'))) throw new ApiError(403, 'Only a manager or content staff can change team guides.');
}
const text = (v, max, what, min = 1) => {
  const t = String(v || '').trim();
  if (t.length < min) throw new ApiError(400, `Fill in ${what}.`);
  if (t.length > max) throw new ApiError(400, `${what[0].toUpperCase()}${what.slice(1)} is too long (up to ${max.toLocaleString('en-IN')} letters).`);
  return t;
};

// ─── Call scripts ───────────────────────────────────────────────────────────────

async function listScripts(user) {
  canRead(user);
  return { scripts: await prisma.knowledgeScript.findMany({ orderBy: { leadType: 'asc' } }) };
}

/** Create or change the script for one kind of lead. Any change clears the approval. */
async function saveScript(user, leadType, body = {}, ip) {
  managerOnly(user);
  if (!LEAD_TYPES.includes(leadType)) throw new ApiError(400, 'Unknown kind of lead.');
  const data = {
    opening: text(body.opening, 1500, 'the opening'),
    questions: text(body.questions, 3000, 'the questions'),
    visitOffer: text(body.visitOffer, 1500, 'how to offer a site visit'),
    closing: text(body.closing, 1500, 'the closing'),
    approvedAt: null, approvedBy: null, updatedBy: user.id,
  };
  const script = await prisma.knowledgeScript.upsert({ where: { leadType }, create: { leadType, ...data }, update: data });
  createAuditLog({ adminId: user.id, action: 'KNOWLEDGE_SCRIPT_SAVED', targetType: 'KnowledgeScript', targetId: script.id, after: { leadType }, ipAddress: ip }).catch(() => null);
  return { script };
}

async function approveScript(user, leadType, ip) {
  managerOnly(user);
  const found = await prisma.knowledgeScript.findUnique({ where: { leadType } });
  if (!found) throw new ApiError(404, 'There is no script for this kind of lead yet.');
  const script = await prisma.knowledgeScript.update({ where: { leadType }, data: { approvedAt: new Date(), approvedBy: user.id } });
  createAuditLog({ adminId: user.id, action: 'KNOWLEDGE_SCRIPT_APPROVED', targetType: 'KnowledgeScript', targetId: script.id, after: { leadType }, ipAddress: ip }).catch(() => null);
  return { script };
}

// ─── Team guides ────────────────────────────────────────────────────────────────

async function listGuides(user, q) {
  canRead(user);
  const term = literal(q, 80); // "(" in a search was a 500 (break test, 10 Dec 2026)
  const where = term ? { OR: [{ title: { contains: term, mode: 'insensitive' } }, { body: { contains: term, mode: 'insensitive' } }] } : {};
  const guides = await prisma.knowledgeGuide.findMany({ where, orderBy: [{ category: 'asc' }, { title: 'asc' }], take: 200 });
  return { guides };
}

async function saveGuide(user, id, body = {}, ip) {
  guideEditor(user);
  const data = {
    title: text(body.title, 150, 'the title'),
    category: String(body.category || 'General').trim().slice(0, 40) || 'General',
    body: text(body.body, 20000, 'the guide', 20),
    updatedBy: user.id,
  };
  const guide = id
    ? await prisma.knowledgeGuide.update({ where: { id }, data }).catch((e) => { if (e?.code === 'P2025') throw new ApiError(404, 'Guide not found'); throw e; })
    : await prisma.knowledgeGuide.create({ data });
  createAuditLog({ adminId: user.id, action: id ? 'KNOWLEDGE_GUIDE_UPDATED' : 'KNOWLEDGE_GUIDE_CREATED', targetType: 'KnowledgeGuide', targetId: guide.id, after: { title: guide.title }, ipAddress: ip }).catch(() => null);
  return { guide };
}

// ─── Questions nobody could answer ──────────────────────────────────────────────

/** A BDE (on their own lead) or a manager notes a buyer's question nobody could answer. */
async function askQuestion(user, leadId, body = {}, ip) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const lead = await leadSales.loadLead(user, leadId);
  const question = text(body.question, 500, 'the question', 5);
  const row = await prisma.knowledgeQuestion.create({ data: { question, leadId, projectLabel: ai.projectOf(lead), askedBy: user.id } });
  createAuditLog({ adminId: user.id, action: 'KNOWLEDGE_QUESTION_ASKED', targetType: 'Lead', targetId: leadId, metadata: { questionId: row.id }, ipAddress: ip }).catch(() => null);
  return { question: row, message: 'Saved. A manager will answer it, and the answer will show for everyone.' };
}

async function listQuestions(user, state) {
  canRead(user);
  const where = state === 'answered' ? { answeredAt: { not: null } } : { OR: [{ answeredAt: null }, { answeredAt: { isSet: false } }] };
  return { questions: await prisma.knowledgeQuestion.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200 }) };
}

/** A manager answers. With addToQa the pair joins the project's Q&A, which (like any change to a page) needs approving again. */
async function answerQuestion(user, id, body = {}, ip) {
  managerOnly(user);
  const q = await prisma.knowledgeQuestion.findUnique({ where: { id } });
  if (!q) throw new ApiError(404, 'Question not found');
  const answer = text(body.answer, 1500, 'the answer', 2);
  let addedTo = null;
  if (body.addToQa) {
    const briefs = await prisma.aiCallBrief.findMany();
    const brief = ai.findBrief(briefs, body.projectLabel || q.projectLabel);
    if (!brief) throw new ApiError(409, 'This question is not linked to a project page. Pick the project first.', { code: 'NO_PROJECT_PAGE' });
    const qa = [...(Array.isArray(brief.qa) ? brief.qa : []), { q: q.question, a: answer }].slice(-60);
    await prisma.aiCallBrief.update({ where: { id: brief.id }, data: { qa, approvedAt: null, approvedBy: null, updatedBy: user.id } });
    addedTo = brief.projectLabel;
  }
  const row = await prisma.knowledgeQuestion.update({
    where: { id },
    data: { answer, answeredAt: new Date(), answeredBy: user.id, ...(addedTo && { addedToQaAt: new Date(), projectLabel: addedTo }) },
  });
  createAuditLog({ adminId: user.id, action: 'KNOWLEDGE_QUESTION_ANSWERED', targetType: 'KnowledgeQuestion', targetId: id, after: { addedTo }, ipAddress: ip }).catch(() => null);
  return { question: row, addedTo };
}

// ─── Project help on a lead ─────────────────────────────────────────────────────

/** What a BDE reads while calling this lead: the approved project page and script, and what the buyer already told us. */
async function leadHelp(user, leadId) {
  if (!f.salesAccess(user).canWork) throw new ApiError(403, 'You do not have access to calling.');
  const lead = await leadSales.loadLead(user, leadId);
  const type = ai.leadType(lead);
  const label = ai.projectOf(lead);
  const [briefs, script] = await Promise.all([prisma.aiCallBrief.findMany(), prisma.knowledgeScript.findUnique({ where: { leadType: type } })]);
  const brief = label ? ai.findBrief(briefs, label) : null;
  const page = brief?.approvedAt ? {
    projectLabel: brief.projectLabel, area: brief.area, facts: brief.facts, qa: brief.qa || [], objections: brief.objections || [],
    brochureUrl: brief.brochureUrl, mapUrl: brief.mapUrl, locationQuestion: brief.locationQuestion,
  } : null;
  const a = ai.answersOf(lead);
  return {
    leadType: type,
    projectLabel: brief?.projectLabel || label,
    project: page,
    projectMissing: !page ? (label ? (brief ? 'The project page is waiting for approval.' : `There is no project page for "${label}" yet.`) : 'This lead does not say which project it is about.') : null,
    script: script?.approvedAt ? { opening: script.opening, questions: script.questions, visitOffer: script.visitOffer, closing: script.closing } : null,
    knownAnswers: ai.knownAnswers(lead),
    lastRemark: type === 'OLD_CRM_LEAD' ? String(a.buildesk_remark || '').slice(0, 300) : '',
  };
}

module.exports = { LEAD_TYPES, listScripts, saveScript, approveScript, listGuides, saveGuide, askQuestion, listQuestions, answerQuestion, leadHelp };
