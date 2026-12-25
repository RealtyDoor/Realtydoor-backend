// AI qualification calls with Ringg ("Preeti"), phase 1: lead type and project, what Preeti is told, briefs, starting a call.
jest.mock('../../src/lib/prisma', () => ({
  lead: { findUnique: jest.fn() },
  aiCallBrief: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  aiCall: { findFirst: jest.fn(), create: jest.fn(), findMany: jest.fn() },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));

const prisma = require('../../src/lib/prisma');
const ringg = require('../../src/lib/ringg');
const svc = require('../../src/modules/aiCalls/aiCalls.service');
const { ALLOWED } = require('../../src/middleware/salesOnly');

const OID = (n) => String(n).padStart(24, '0');
const MANAGER = { id: OID(1), role: 'ADMIN', staffRole: 'CRM_MANAGER', adminPermissions: ['LEADS'] };
const BDE = { id: OID(2), role: 'ADMIN', staffRole: 'BDE', adminPermissions: ['SALES'] };
const FIN = { id: OID(3), role: 'ADMIN', staffRole: 'FINANCE', adminPermissions: ['FINANCE'] };
const FACTS = 'Plotted development in Hoskote, 1200 to 2400 sq ft plots, Rs 3,999 per sq ft, BMRDA approved, possession 2027.';
const VRUNDA = { id: OID(10), projectLabel: 'Vrunda City', aliases: [], area: 'Hoskote', facts: FACTS, locationQuestion: 'Is Hoskote a good location for you?', approvedAt: new Date('2026-12-01') };
const AD_LEAD = {
  id: OID(100), refCode: 'RD-L-000100', buyerName: 'Priya Sharma', buyerPhone: '+919876543210', campaign: 'Vrunda City', ownerStaffId: OID(2),
  intakeAnswers: { form_id: '2621572684967974', ad_id: '1', email: 'p@x.in', when_are_you_planning_for_a_site_visit: 'this_weekend', is_hoskote_location_good_for_you: 'yes' },
};
const OLD_LEAD = { id: OID(101), buyerName: 'Ravi', buyerPhone: '9876500000', propertyInterest: 'Aashrithaa Divine, Kings Dell', poolBatch: 'buildesk-2026-11', intakeAnswers: { buildesk_ref_no: 'B1', buildesk_remark: 'Asked for 30x40 east facing', buildesk_executive: 'Someone', buildesk_stage: 'Follow up' } };
const LIST_LEAD = { id: OID(102), buyerName: 'Anil', buyerPhone: '9000000001', poolBatch: 'sarjapur-road-2026-03', intakeAnswers: { list_location: 'Sarjapur Road', list_name: 'x' } };
const ENV = { RINGG_API_KEY: 'k', RINGG_AGENT_ID: 'agent-1', RINGG_FROM_NUMBER_ID: 'num-1' };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.aiCallBrief.findMany.mockResolvedValue([VRUNDA]);
  prisma.aiCall.findFirst.mockResolvedValue(null);
  prisma.aiCall.create.mockImplementation(async ({ data }) => ({ id: OID(500), ...data }));
  Object.assign(process.env, ENV);
});
afterAll(() => { for (const k of Object.keys(ENV)) delete process.env[k]; });

describe('which kind of lead and which project', () => {
  test('an ad lead, an old CRM lead and an area list are told apart', () => {
    expect(svc.leadType(AD_LEAD)).toBe('AD_LEAD');
    expect(svc.leadType(OLD_LEAD)).toBe('OLD_CRM_LEAD');
    expect(svc.leadType(LIST_LEAD)).toBe('AREA_LIST');
  });
  test('the project comes from the ad form, else the first project the buyer asked about; an area list has none', () => {
    expect(svc.projectOf(AD_LEAD)).toBe('Vrunda City');
    expect(svc.projectOf(OLD_LEAD)).toBe('Aashrithaa Divine');
    expect(svc.projectOf(LIST_LEAD)).toBeNull();
  });
  test('a brief is found by its name or an alias, whatever the case and spacing', () => {
    const b = { ...VRUNDA, aliases: ['Vrunda City Phase 2'] };
    expect(svc.findBrief([b], '  vrunda   city ')).toBe(b);
    expect(svc.findBrief([b], 'VRUNDA CITY PHASE 2')).toBe(b);
    expect(svc.findBrief([b], 'Greenpark')).toBeNull();
  });
});

describe('what Preeti is told', () => {
  test('an ad lead gets the approved facts and what the buyer already answered, never ids, emails or staff names', () => {
    const c = svc.buildCall(AD_LEAD, [VRUNDA]);
    expect(c.canCall).toBe(true);
    expect(c.variables).toMatchObject({ lead_type: 'AD_LEAD', project: 'Vrunda City', area: 'Hoskote', project_facts: FACTS, lead_ref: 'RD-L-000100' });
    expect(c.variables.known_answers).toContain('When they plan a site visit: this weekend');
    expect(c.variables.known_answers).toContain('Is Hoskote a good location for them: yes');
    const all = JSON.stringify(c.variables);
    expect(all).not.toMatch(/p@x\.in|2621572684967974|form_id/);
  });
  test('an old CRM lead carries the earlier remark and stage, but not the old executive', () => {
    const c = svc.buildCall(OLD_LEAD, [{ ...VRUNDA, projectLabel: 'Aashrithaa Divine', area: 'Bagalur' }]);
    expect(c.variables.last_remark).toBe('Asked for 30x40 east facing');
    expect(c.variables.known_answers).toContain('Stage with our earlier team: Follow up');
    expect(JSON.stringify(c.variables)).not.toContain('Someone');
  });
  test('an area list needs no brief and carries the area', () => {
    const c = svc.buildCall(LIST_LEAD, []);
    expect(c.canCall).toBe(true);
    expect(c.variables).toMatchObject({ lead_type: 'AREA_LIST', area: 'Sarjapur Road', project: '', project_facts: '' });
  });
  test('no brief, an unapproved brief, no project or do-not-contact: no call, with the reason in plain words', () => {
    expect(svc.buildCall({ ...AD_LEAD, campaign: 'Greenpark' }, [VRUNDA])).toMatchObject({ canCall: false, reason: expect.stringContaining('no brief for "Greenpark"') });
    const draft = svc.buildCall(AD_LEAD, [{ ...VRUNDA, approvedAt: null }]);
    expect(draft).toMatchObject({ canCall: false, reason: expect.stringContaining('not approved') });
    expect(draft.variables.project_facts).toBe(''); // unapproved facts are never sent
    expect(svc.buildCall({ ...AD_LEAD, campaign: null, intakeAnswers: {} }, [VRUNDA]).canCall).toBe(false);
    expect(svc.buildCall({ ...AD_LEAD, doNotContactAt: new Date() }, [VRUNDA])).toMatchObject({ canCall: false, reason: expect.stringContaining('not to be contacted') });
  });
});

describe('briefs', () => {
  test('only a manager changes briefs; a BDE and finance staff are refused', async () => {
    await expect(svc.saveBrief(BDE, null, { projectLabel: 'X', facts: FACTS }, 'ip')).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.approveBrief(BDE, OID(10), 'ip')).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.listBriefs(FIN)).rejects.toMatchObject({ statusCode: 403 });
  });
  test('any edit clears the approval, so changed facts are never used before a manager approves them again', async () => {
    prisma.aiCallBrief.update.mockImplementation(async ({ data }) => ({ id: OID(10), ...data }));
    const { brief } = await svc.saveBrief(MANAGER, OID(10), { projectLabel: 'Vrunda City', facts: `${FACTS} New price.`, area: 'Hoskote' }, 'ip');
    expect(brief).toMatchObject({ approvedAt: null, approvedBy: null, updatedBy: OID(1) });
  });
  test('a name already used by another brief (or its alias) is refused; a too-short brief is refused', async () => {
    prisma.aiCallBrief.findMany.mockResolvedValue([{ id: OID(10), projectLabel: 'Vrunda City', aliases: ['VC'] }]);
    await expect(svc.saveBrief(MANAGER, null, { projectLabel: 'vc', facts: FACTS }, 'ip')).rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.saveBrief(MANAGER, null, { projectLabel: 'New', facts: 'short' }, 'ip')).rejects.toMatchObject({ statusCode: 400 });
  });
  test('approving records who and when', async () => {
    prisma.aiCallBrief.findUnique.mockResolvedValue({ ...VRUNDA, approvedAt: null });
    prisma.aiCallBrief.update.mockImplementation(async ({ data }) => ({ ...VRUNDA, ...data }));
    const { brief } = await svc.approveBrief(MANAGER, OID(10), 'ip');
    expect(brief.approvedBy).toBe(OID(1));
    expect(brief.approvedAt).toBeInstanceOf(Date);
  });
});

describe('starting an AI call', () => {
  const ok = () => jest.fn().mockResolvedValue({ ok: true, json: async () => ({ status: 'success', data: { call_id: 'c-1', call_status: 'registered' } }) });

  test('a BDE starts Preeti on their own lead: Ringg gets +91 number, agent, caller number, variables and office hours', async () => {
    prisma.lead.findUnique.mockResolvedValue(AD_LEAD);
    const fetchImpl = ok();
    const realStart = ringg.startCall;
    const spy = jest.spyOn(ringg, 'startCall').mockImplementation((args) => realStart(args, { fetchImpl, env: ENV }));
    const out = await svc.startAiCall(BDE, OID(100), 'ip');
    expect(out).toMatchObject({ started: true, aiCallId: OID(500) });
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://prod-api.ringg.ai/ca/api/v0/calling/outbound/individual');
    expect(init.headers).toMatchObject({ 'X-API-KEY': 'k' });
    expect(init.headers.Authorization).toBeUndefined();
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({ mobile_number: '+919876543210', agent_id: 'agent-1', from_number_id: 'num-1' });
    expect(body.call_config.call_time).toMatchObject({ call_start_time: '09:30', call_end_time: '19:30', timezone: 'Asia/Kolkata' });
    expect(body.custom_args_values).toMatchObject({ callee_name: 'Priya Sharma', project: 'Vrunda City' });
    expect(Object.values(body.custom_args_values).every((v) => typeof v === 'string')).toBe(true);
    expect(prisma.aiCall.create.mock.calls[0][0].data).toMatchObject({ ringgCallId: 'c-1', leadId: OID(100), startedBy: OID(2), leadType: 'AD_LEAD' });
    spy.mockRestore();
  });
  test('a BDE cannot start Preeti on someone else\'s lead; finance staff cannot at all', async () => {
    prisma.lead.findUnique.mockResolvedValue({ ...AD_LEAD, ownerStaffId: OID(9) });
    await expect(svc.startAiCall(BDE, OID(100), 'ip')).rejects.toMatchObject({ statusCode: 404 });
    await expect(svc.startAiCall(FIN, OID(100), 'ip')).rejects.toMatchObject({ statusCode: 403 });
  });
  test('not twice within 24 hours, and nothing is sent to Ringg when refused', async () => {
    prisma.lead.findUnique.mockResolvedValue(AD_LEAD);
    prisma.aiCall.findFirst.mockResolvedValue({ startedAt: new Date(Date.now() - 60 * 60 * 1000) });
    const spy = jest.spyOn(ringg, 'startCall');
    await expect(svc.startAiCall(MANAGER, OID(100), 'ip')).rejects.toMatchObject({ statusCode: 409 });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('the Ringg client', () => {
  test('missing settings are named, and no request is made', async () => {
    const fetchImpl = jest.fn();
    await expect(ringg.startCall({ name: 'A', phone: '9876543210' }, { fetchImpl, env: { RINGG_API_KEY: 'k' } }))
      .rejects.toMatchObject({ statusCode: 503, data: { code: 'AI_CALLING_NOT_CONFIGURED', missing: ['RINGG_AGENT_ID', 'RINGG_FROM_NUMBER_ID'] } });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  test.each([
    [402, { message: 'Insufficient balance' }, 'AI_CALLING_NO_BALANCE'],
    [401, { message: 'Invalid credentials' }, 'AI_CALLING_KEY_REFUSED'],
    [400, { message: 'Number is in DND' }, 'DND_NUMBER'],
    [400, { message: 'Cannot use test number' }, 'AI_CALLING_TEST_NUMBER'],
    [500, {}, 'AI_CALL_REFUSED'],
  ])('Ringg %s becomes plain words (%s)', async (status, json, code) => {
    const fetchImpl = jest.fn().mockResolvedValue({ ok: false, status, json: async () => json });
    await expect(ringg.startCall({ name: 'A', phone: '9876543210' }, { fetchImpl, env: ENV })).rejects.toMatchObject({ data: { code } });
  });
  test('a bad phone number is refused before calling Ringg', async () => {
    const fetchImpl = jest.fn();
    await expect(ringg.startCall({ name: 'A', phone: '123' }, { fetchImpl, env: ENV })).rejects.toMatchObject({ statusCode: 400 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('limited sales staff', () => {
  const allowed = (method, path) => ALLOWED.some(([m, re]) => m === method && re.test(path));
  test('a BDE may preview, start and list AI calls and read briefs, but not change or approve a brief', () => {
    expect(allowed('GET', `/leads/${OID(1)}/ai-call/preview`)).toBe(true);
    expect(allowed('POST', `/leads/${OID(1)}/ai-call`)).toBe(true);
    expect(allowed('GET', `/leads/${OID(1)}/ai-calls`)).toBe(true);
    expect(allowed('GET', '/ai-calls/briefs')).toBe(true);
    expect(allowed('POST', '/ai-calls/briefs')).toBe(false);
    expect(allowed('PATCH', `/ai-calls/briefs/${OID(1)}`)).toBe(false);
    expect(allowed('POST', `/ai-calls/briefs/${OID(1)}/approve`)).toBe(false);
  });
});
