// Our own knowledge base: project pages (Q&A, objections, links), call scripts, team guides, unanswered questions, project help on a lead.
jest.mock('../../src/lib/prisma', () => ({
  lead: { findUnique: jest.fn() },
  aiCallBrief: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  knowledgeScript: { findMany: jest.fn(), findUnique: jest.fn(), upsert: jest.fn(), update: jest.fn() },
  knowledgeGuide: { findMany: jest.fn(), create: jest.fn(), update: jest.fn() },
  knowledgeQuestion: { create: jest.fn(), findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));

const prisma = require('../../src/lib/prisma');
const ai = require('../../src/modules/aiCalls/aiCalls.service');
const k = require('../../src/modules/knowledge/knowledge.service');

const OID = (n) => String(n).padStart(24, '0');
const MANAGER = { id: OID(1), role: 'ADMIN', staffRole: 'CRM_MANAGER', adminPermissions: ['LEADS'] };
const BDE = { id: OID(2), role: 'ADMIN', staffRole: 'BDE', adminPermissions: ['SALES'] };
const CONTENT = { id: OID(3), role: 'ADMIN', staffRole: 'CONTENT', adminPermissions: ['CONTENT'] };
const FIN = { id: OID(4), role: 'ADMIN', staffRole: 'FINANCE', adminPermissions: ['FINANCE'] };
const FACTS = 'Plotted development in Hoskote, 1200 to 2400 sq ft plots, Rs 3,999 per sq ft, BMRDA approved, possession 2027.';
const PAGE = { id: OID(10), projectLabel: 'Vrunda City', aliases: [], area: 'Hoskote', facts: FACTS, qa: [{ q: 'Loan?', a: 'Yes, SBI and HDFC.' }], objections: [{ objection: 'Too far', reply: '25 minutes to the airport.' }], brochureUrl: 'https://x.in/b.pdf', mapUrl: null, approvedAt: new Date() };
const LEAD = { id: OID(100), buyerName: 'Priya', buyerPhone: '9876543210', campaign: 'Vrunda City', ownerStaffId: OID(2), intakeAnswers: { when_are_you_planning_to_buy: 'within_3_months' } };
const SCRIPT = { leadType: 'AD_LEAD', opening: 'Hi', questions: 'Budget?', visitOffer: 'Come Saturday', closing: 'Thanks', approvedAt: new Date() };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.aiCallBrief.findMany.mockResolvedValue([PAGE]);
  prisma.lead.findUnique.mockResolvedValue(LEAD);
  prisma.knowledgeScript.findUnique.mockResolvedValue(SCRIPT);
});

describe('project pages carry Q&A, objections and links', () => {
  test('both halves of every row are needed; empty rows are dropped', () => {
    expect(ai.pairs([{ q: 'Loan?', a: 'Yes' }, { q: '', a: '' }], 'q', 'a', 'question and answer')).toEqual([{ q: 'Loan?', a: 'Yes' }]);
    expect(() => ai.pairs([{ q: 'Loan?', a: '' }], 'q', 'a', 'question and answer')).toThrow(/both parts/);
  });
  test('only https links are kept', () => {
    expect(ai.httpsUrl('https://x.in/b.pdf', 'brochure')).toBe('https://x.in/b.pdf');
    expect(ai.httpsUrl('', 'brochure')).toBeNull();
    expect(() => ai.httpsUrl('javascript:alert(1)', 'brochure')).toThrow(/https/);
    expect(() => ai.httpsUrl('http://x.in', 'map')).toThrow(/https/);
  });
  test('Preeti gets the facts, the Q&A and the objection replies as one text', () => {
    const t = ai.projectText(PAGE);
    expect(t).toContain(FACTS);
    expect(t).toContain('Q: Loan?\nA: Yes, SBI and HDFC.');
    expect(t).toContain('"Too far": 25 minutes to the airport.');
  });
});

describe('call scripts', () => {
  test('only a manager saves or approves; saving clears the approval', async () => {
    await expect(k.saveScript(BDE, 'AD_LEAD', {}, 'ip')).rejects.toMatchObject({ statusCode: 403 });
    await expect(k.approveScript(CONTENT, 'AD_LEAD', 'ip')).rejects.toMatchObject({ statusCode: 403 });
    prisma.knowledgeScript.upsert.mockImplementation(async ({ update }) => ({ id: OID(20), ...update }));
    const { script } = await k.saveScript(MANAGER, 'AD_LEAD', { opening: 'Hi', questions: 'Budget?', visitOffer: 'Visit', closing: 'Bye' }, 'ip');
    expect(script).toMatchObject({ approvedAt: null, approvedBy: null });
  });
  test('an unknown kind of lead or an empty part is refused', async () => {
    await expect(k.saveScript(MANAGER, 'NOPE', {}, 'ip')).rejects.toMatchObject({ statusCode: 400 });
    await expect(k.saveScript(MANAGER, 'AD_LEAD', { opening: 'Hi' }, 'ip')).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('team guides', () => {
  test('a manager or content staff can write; a BDE reads only; finance cannot even read', async () => {
    prisma.knowledgeGuide.create.mockImplementation(async ({ data }) => ({ id: OID(30), ...data }));
    await expect(k.saveGuide(CONTENT, null, { title: 'Visit codes', body: 'How the six-digit visit code works, step by step.' }, 'ip')).resolves.toBeTruthy();
    await expect(k.saveGuide(BDE, null, { title: 'x', body: 'y'.repeat(30) }, 'ip')).rejects.toMatchObject({ statusCode: 403 });
    prisma.knowledgeGuide.findMany.mockResolvedValue([]);
    await expect(k.listGuides(BDE, 'visit')).resolves.toEqual({ guides: [] });
    expect(prisma.knowledgeGuide.findMany.mock.calls[0][0].where.OR[0].title).toMatchObject({ contains: 'visit', mode: 'insensitive' });
    await expect(k.listGuides(FIN)).rejects.toMatchObject({ statusCode: 403 });
    // A search is plain text: "(" used to reach the database as a broken pattern (a 500).
    await k.listGuides(BDE, 'rate (per sqft)');
    expect(prisma.knowledgeGuide.findMany.mock.calls.at(-1)[0].where.OR[0].title.contains).toBe('rate \\(per sqft\\)');
  });
});

describe('questions nobody could answer', () => {
  test('a BDE notes one on their own lead, linked to the lead\'s project; not on someone else\'s lead', async () => {
    prisma.knowledgeQuestion.create.mockImplementation(async ({ data }) => ({ id: OID(40), ...data }));
    const { question } = await k.askQuestion(BDE, OID(100), { question: 'Is there a club house?' }, 'ip');
    expect(question).toMatchObject({ projectLabel: 'Vrunda City', askedBy: OID(2), leadId: OID(100) });
    prisma.lead.findUnique.mockResolvedValue({ ...LEAD, ownerStaffId: OID(9) });
    await expect(k.askQuestion(BDE, OID(100), { question: 'Is there a club house?' }, 'ip')).rejects.toMatchObject({ statusCode: 404 });
  });
  test('a manager\'s answer added to the Q&A sends the project page back for approval', async () => {
    prisma.knowledgeQuestion.findUnique.mockResolvedValue({ id: OID(40), question: 'Club house?', projectLabel: 'Vrunda City' });
    prisma.knowledgeQuestion.update.mockImplementation(async ({ data }) => ({ id: OID(40), ...data }));
    const out = await k.answerQuestion(MANAGER, OID(40), { answer: 'Yes, 10,000 sq ft.', addToQa: true }, 'ip');
    expect(out.addedTo).toBe('Vrunda City');
    const upd = prisma.aiCallBrief.update.mock.calls[0][0].data;
    expect(upd.qa.at(-1)).toEqual({ q: 'Club house?', a: 'Yes, 10,000 sq ft.' });
    expect(upd).toMatchObject({ approvedAt: null, approvedBy: null });
  });
  test('a BDE cannot answer', async () => {
    await expect(k.answerQuestion(BDE, OID(40), { answer: 'x' }, 'ip')).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('project help on a lead', () => {
  test('shows the approved page and script, and what the buyer already said', async () => {
    const h = await k.leadHelp(BDE, OID(100));
    expect(h).toMatchObject({ leadType: 'AD_LEAD', projectLabel: 'Vrunda City', projectMissing: null });
    expect(h.project).toMatchObject({ facts: FACTS, brochureUrl: 'https://x.in/b.pdf' });
    expect(h.script).toMatchObject({ opening: 'Hi' });
    expect(h.knownAnswers).toContain('When they plan to buy: within 3 months');
  });
  test('an unapproved page or script is never shown; the reason is', async () => {
    prisma.aiCallBrief.findMany.mockResolvedValue([{ ...PAGE, approvedAt: null }]);
    prisma.knowledgeScript.findUnique.mockResolvedValue({ ...SCRIPT, approvedAt: null });
    const h = await k.leadHelp(MANAGER, OID(100));
    expect(h.project).toBeNull();
    expect(h.script).toBeNull();
    expect(h.projectMissing).toMatch(/waiting for approval/);
  });
});
