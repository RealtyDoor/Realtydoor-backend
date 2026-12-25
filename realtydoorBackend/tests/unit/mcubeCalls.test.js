// Phone calls on the company number (MCube): the report parser, click to call, the webhook and the lead's call record.
jest.mock('../../src/lib/prisma', () => ({
  callLog: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  lead: { findMany: jest.fn(), findUnique: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue({}), create: jest.fn() },
  leadNote: { create: jest.fn().mockResolvedValue({}) },
  user: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../src/lib/refCode', () => ({ nextRefCode: jest.fn().mockResolvedValue('RD-L-009999') }));
jest.mock('../../src/lib/doNotContact', () => ({ doNotContactSince: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn().mockResolvedValue(null) }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));

const prisma = require('../../src/lib/prisma');
const mcube = require('../../src/lib/mcube');
const svc = require('../../src/modules/telephony/telephony.service');
const { mcubeWebhook } = require('../../src/modules/webhooks/mcube.handler');

const OID = (n) => String(n).padStart(24, '0');
const BDE = { id: OID(1), name: 'Bhavya', role: 'ADMIN', staffRole: 'BDE', adminPermissions: ['SALES'] };
const SAMPLE = { // the example MCube gave us, with an outbound call
  starttime: '2026-11-25 11:49:57', callid: '80889767291697091597', emp_phone: '8767316316', clicktocalldid: '9844412345', callto: '7816999444',
  dialstatus: 'ANSWER', filename: 'https://s3.ap-south-1.amazonaws.com/app.mcube.com/recordings/2026/11/a.wav', direction: 'outbound',
  endtime: '2026-11-25 11:50:28', disconnectedby: 'Customer', answeredtime: '00:00:04', groupname: 'Integration', agentname: 'Test',
};
const res = () => { const r = {}; r.status = jest.fn(() => r); r.json = jest.fn(() => r); return r; };

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.MCUBE_WEBHOOK_TOKEN;
  prisma.callLog.findUnique.mockResolvedValue(null);
  prisma.callLog.upsert.mockImplementation(async ({ create }) => ({ id: OID(50), noteWrittenAt: null, ...create }));
  prisma.callLog.updateMany.mockResolvedValue({ count: 1 });
  let saved = { id: OID(50), noteWrittenAt: new Date(), customerPhone: '7816999444' }; // like the database: each update keeps what is already there
  prisma.callLog.update.mockImplementation(async ({ data }) => (saved = { ...saved, ...data }));
  prisma.lead.create.mockResolvedValue({ id: OID(400), refCode: 'RD-L-009999' });
  prisma.user.findFirst.mockResolvedValue({ id: OID(1), name: 'Bhavya', email: 'b@x.in' });
  prisma.lead.findMany.mockResolvedValue([{ id: OID(100), ownerStaffId: OID(1), poolBatch: 'b1', poolReleasedAt: null }]);
});

describe('reading a call report', () => {
  test('MCube\'s own example becomes one clean call, with India time and seconds', () => {
    const e = mcube.parseCallEvent(SAMPLE);
    expect(e).toMatchObject({ callId: '80889767291697091597', direction: 'outbound', customerPhone: '7816999444', agentPhone: '8767316316', did: '9844412345', dialStatus: 'ANSWER', answeredSeconds: 4, disconnectedBy: 'Customer' });
    expect(e.startedAt.toISOString()).toBe('2026-11-25T06:19:57.000Z');
    expect(mcube.isHangup(e)).toBe(true);
    expect(mcube.isHangup(mcube.parseCallEvent({ ...SAMPLE, endtime: '' }))).toBe(false);
  });
  test('numbers match whichever way they were stored, and a report without a call id or buyer is ignored', () => {
    expect(mcube.phoneVariants('+91 78169 99444')).toEqual(['+917816999444', '917816999444', '7816999444', '07816999444']);
    expect(mcube.parseCallEvent({ ...SAMPLE, callid: '' })).toBeNull();
    expect(mcube.parseCallEvent({ ...SAMPLE, callto: 'abc' })).toBeNull();
  });
  test('only an https recording link is kept', () => {
    expect(mcube.parseCallEvent({ ...SAMPLE, filename: 'javascript:alert(1)' }).recordingUrl).toBeNull();
    expect(mcube.parseCallEvent({ ...SAMPLE, filename: 'http://x.in/a.wav' }).recordingUrl).toBeNull();
    expect(mcube.parseCallEvent(SAMPLE).recordingUrl).toMatch(/^https:/);
  });
});

describe('what MCube told us in writing (28 Nov 2026)', () => {
  test('both spellings of the number fields are read, and the agent e-mail and our own reference are kept', () => {
    const e = mcube.parseCallEvent({ callid: 'c1', call_to: '7816999444', emp_number: '8767316316', agentemail: 'Bhavya@Realtydoor.com', refid: OID(100), dialstatus: 'Agent Busy', direction: 'outbound' });
    expect(e).toMatchObject({ customerPhone: '7816999444', agentPhone: '8767316316', agentEmail: 'bhavya@realtydoor.com', refId: OID(100) });
    expect(mcube.parseCallEvent({ callid: 'c1', callto: '7816999444', refid: 'not-a-lead-id' }).refId).toBeNull();
    expect(mcube.parseDuration('70')).toBe(70); // talk time arrives in seconds
  });
  test('every dial status MCube lists reads in plain words', () => {
    const base = mcube.parseCallEvent(SAMPLE);
    expect(svc.noteText({ ...base, dialStatus: 'Agent Busy' })).toBe('Phone call: we called the buyer, our phone was not answered or was busy.');
    expect(svc.noteText({ ...base, dialStatus: 'No Answer', direction: 'inbound' })).toBe('Phone call: the buyer called us, not answered.');
    expect(svc.noteText({ ...base, dialStatus: 'CANCEL', direction: 'inbound' })).toBe('Phone call: the buyer called us, cancelled before it connected.');
  });
  test('the lead id we sent comes back as refid and is the surest match; the agent is found by e-mail', async () => {
    prisma.lead.findUnique.mockResolvedValue({ id: OID(300), ownerStaffId: null, poolBatch: 'b1', poolReleasedAt: null });
    const out = await svc.matchCall(mcube.parseCallEvent({ ...SAMPLE, refid: OID(300), agentemail: 'b@x.in' }));
    expect(out.lead.id).toBe(OID(300));
    expect(JSON.stringify(prisma.user.findFirst.mock.calls[0][0].where)).toContain('b@x.in');
  });
});

describe('the webhook', () => {
  test('production refuses everything while no token is set; with one, a wrong token is refused', async () => {
    process.env.NODE_ENV = 'production';
    let r = res(); await mcubeWebhook({ headers: {}, query: {}, body: SAMPLE }, r);
    expect(r.status).toHaveBeenCalledWith(503);
    process.env.MCUBE_WEBHOOK_TOKEN = 'right-token-value';
    r = res(); await mcubeWebhook({ headers: {}, query: { token: 'wrong-token-value' }, body: SAMPLE }, r);
    expect(r.status).toHaveBeenCalledWith(401);
    expect(prisma.callLog.upsert).not.toHaveBeenCalled();
    process.env.NODE_ENV = 'test';
  });
  test('only calls on the company number are recorded; the account\'s other number is ignored', async () => {
    process.env.MCUBE_WEBHOOK_TOKEN = 'right-token-value';
    let r = res(); await mcubeWebhook({ headers: {}, query: { token: 'right-token-value' }, body: { ...SAMPLE, clicktocalldid: '7676889999' } }, r);
    expect(r.json).toHaveBeenCalledWith({ status: 'ignored', reason: 'other number' });
    expect(prisma.callLog.upsert).not.toHaveBeenCalled();
    r = res(); await mcubeWebhook({ headers: {}, query: { token: 'right-token-value' }, body: { ...SAMPLE, clicktocalldid: '9844412345' } }, r);
    expect(r.json).toHaveBeenCalledWith({ status: 'ok' });
  });
  test('a good report is recorded; a report with no call id is ignored', async () => {
    process.env.MCUBE_WEBHOOK_TOKEN = 'right-token-value';
    let r = res(); await mcubeWebhook({ headers: {}, query: { token: 'right-token-value' }, body: SAMPLE }, r);
    expect(r.json).toHaveBeenCalledWith({ status: 'ok' });
    r = res(); await mcubeWebhook({ headers: {}, query: { token: 'right-token-value' }, body: { ...SAMPLE, callid: '' } }, r);
    expect(r.json).toHaveBeenCalledWith({ status: 'ignored' });
  });
});

describe('recording a call', () => {
  test('a finished call is matched to the staff member and their lead, and adds ONE call note', async () => {
    const e = mcube.parseCallEvent({ ...SAMPLE, answeredtime: '00:01:20' });
    await svc.recordCall(e);
    expect(prisma.callLog.upsert.mock.calls[0][0].create).toMatchObject({ leadId: OID(100), agentUserId: OID(1), recordingUrl: expect.stringMatching(/^https/) });
    const note = prisma.leadNote.create.mock.calls[0][0].data;
    expect(note).toMatchObject({ leadId: OID(100), authorId: OID(1), kind: 'CALL', text: 'Phone call: we called the buyer, answered, talked for 1 min 20 s.' });
    expect(prisma.lead.update.mock.calls[0][0].data).toHaveProperty('lastContactedAt');
    expect(JSON.stringify(prisma.lead.update.mock.calls[0][0].data)).not.toMatch(/salesStage|contactAttempts|ownerStaffId/); // it never changes a stage, a count or an owner
  });
  test('the same report twice writes the note once', async () => {
    prisma.callLog.updateMany.mockResolvedValue({ count: 0 }); // someone else already claimed the note
    await svc.recordCall(mcube.parseCallEvent(SAMPLE));
    expect(prisma.leadNote.create).not.toHaveBeenCalled();
  });
  test('the "call started" report only creates the record: no note yet', async () => {
    await svc.recordCall(mcube.parseCallEvent({ ...SAMPLE, endtime: '', dialstatus: '', filename: '' }));
    expect(prisma.callLog.upsert).toHaveBeenCalled();
    expect(prisma.leadNote.create).not.toHaveBeenCalled();
  });
  test('a call from a number with no lead is still kept, with no note', async () => {
    prisma.lead.findMany.mockResolvedValue([]);
    await svc.recordCall(mcube.parseCallEvent({ ...SAMPLE, direction: 'inbound' }));
    expect(prisma.callLog.upsert.mock.calls[0][0].create.leadId).toBeUndefined();
    expect(prisma.leadNote.create).not.toHaveBeenCalled();
  });
  test('the staff member\'s own lead wins over another lead with the same number; a live lead wins over a pool one', async () => {
    prisma.lead.findMany.mockResolvedValue([
      { id: OID(1), ownerStaffId: null, poolBatch: 'b1', poolReleasedAt: null },
      { id: OID(2), ownerStaffId: null, poolBatch: null, poolReleasedAt: null },
      { id: OID(3), ownerStaffId: OID(1), poolBatch: 'b1', poolReleasedAt: null },
    ]);
    expect((await svc.matchCall(mcube.parseCallEvent(SAMPLE))).lead.id).toBe(OID(3));
    prisma.user.findFirst.mockResolvedValue(null);
    expect((await svc.matchCall(mcube.parseCallEvent(SAMPLE))).lead.id).toBe(OID(2));
  });
  test('words for the outcomes', () => {
    const base = mcube.parseCallEvent(SAMPLE);
    expect(svc.noteText({ ...base, dialStatus: 'NoAnswer', direction: 'inbound' })).toBe('Phone call: the buyer called us, not answered.');
    expect(svc.noteText({ ...base, dialStatus: 'Busy' })).toBe('Phone call: we called the buyer, the buyer was busy.');
  });
});

describe('start a call from a lead', () => {
  const fetchOk = (body = { status: 'succ', callid: 'c1' }) => jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
  test('sends MCube the staff number and the buyer number, in the documented body', async () => {
    const f = fetchOk();
    const out = await mcube.startOutboundCall({ agentPhone: '+918767316316', customerPhone: '+917816999444', refId: OID(100) }, { fetchImpl: f, env: { MCUBE_API_TOKEN: 'tok' } });
    expect(out).toEqual({ callId: 'c1' });
    expect(f.mock.calls[0][0]).toBe('https://api.mcube.com/Restmcube-api/outbound-calls');
    expect(JSON.parse(f.mock.calls[0][1].body)).toEqual({ HTTP_AUTHORIZATION: 'tok', exenumber: '8767316316', custnumber: '7816999444', refurl: 1, refid: OID(100) });
  });
  test('reads MCube\'s real answer: status "succ", msg "Call Initiated Sucessfully", callid (seen in the owner\'s test, 25 Nov 2026)', async () => {
    const f = fetchOk({ status: 'succ', msg: 'Call Initiated Sucessfully', callid: '62059193111709118101' });
    expect(await mcube.startOutboundCall({ agentPhone: '6205919311', customerPhone: '7674864289' }, { fetchImpl: f, env: { MCUBE_API_TOKEN: 'tok' } })).toEqual({ callId: '62059193111709118101' });
  });
  test('says plainly what is missing, and never leaks the key in an error', async () => {
    await expect(mcube.startOutboundCall({ agentPhone: '8767316316', customerPhone: '7816999444' }, { env: {} })).rejects.toMatchObject({ statusCode: 503 });
    await expect(mcube.startOutboundCall({ agentPhone: '', customerPhone: '7816999444' }, { env: { MCUBE_API_TOKEN: 'tok' } })).rejects.toMatchObject({ statusCode: 400 });
    const bad = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: 'fail', msg: 'invalid token tok' }) });
    const err = await mcube.startOutboundCall({ agentPhone: '8767316316', customerPhone: '7816999444' }, { fetchImpl: bad, env: { MCUBE_API_TOKEN: 'tok' } }).catch((x) => x);
    expect(err.statusCode).toBe(502);
    expect(err.message).not.toMatch(/tok/);
  });
  test('tells a staff member whose phone is busy or not set up at MCube, in plain words', async () => {
    const busy = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ status: false, msg: 'Invalid Request or Executive is not opted for Outbound Calls or agent is in oncall' }) });
    const err = await mcube.startOutboundCall({ agentPhone: '6205919311', customerPhone: '7760698948' }, { fetchImpl: busy, env: { MCUBE_API_TOKEN: 'tok' } }).catch((x) => x);
    expect(err.statusCode).toBe(409);
    expect(err.data?.code ?? err.code).toBe('AGENT_UNAVAILABLE');
  });
  test('a lead that asked not to be contacted is never called, and a BDE cannot call a lead that is not theirs', async () => {
    prisma.lead.findUnique.mockResolvedValue({ id: OID(100), ownerStaffId: OID(1), buyerPhone: '+917816999444', doNotContactAt: new Date() });
    await expect(svc.startCall(BDE, OID(100), '1.1.1.1')).rejects.toMatchObject({ statusCode: 409 });
    prisma.lead.findUnique.mockResolvedValue({ id: OID(101), ownerStaffId: OID(9), buyerPhone: '+917816999444' });
    await expect(svc.startCall(BDE, OID(101), '1.1.1.1')).rejects.toMatchObject({ statusCode: 404 });
  });
  test('only people with access to leads may call or list calls', async () => {
    const FIN = { id: OID(7), role: 'ADMIN', staffRole: 'FINANCE_STAFF', adminPermissions: ['FINANCE'] };
    await expect(svc.startCall(FIN, OID(100), 'ip')).rejects.toMatchObject({ statusCode: 403 });
    await expect(svc.listCalls(FIN, OID(100))).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe('the call centre on our side (28 Nov 2026)', () => {
  const NOW = new Date('2026-11-28T06:00:00Z'); // 11:30 India time
  test('a missed call must be returned 15 minutes later in office hours, else at 9:30 next opening', () => {
    expect(svc.callbackDue(NOW).toISOString()).toBe('2026-11-28T06:15:00.000Z');
    expect(svc.callbackDue(new Date('2026-11-28T15:00:00Z')).toISOString()).toBe('2026-11-29T04:00:00.000Z'); // 20:30 -> 9:30 next day
    expect(svc.callbackDue(new Date('2026-11-28T01:00:00Z')).toISOString()).toBe('2026-11-28T04:00:00.000Z'); // 6:30 -> 9:30 same day
  });
  test('an unknown caller becomes a new lead in Lead Dispatch, and a missed call gets a call-back time', async () => {
    prisma.lead.findMany.mockResolvedValue([]);
    prisma.user.findFirst.mockResolvedValue(null); // not a staff number, no agent matched
    await svc.recordCall(mcube.parseCallEvent({ ...SAMPLE, direction: 'inbound', dialstatus: 'No Answer', answeredtime: '0' }), { copy: jest.fn() });
    const created = prisma.lead.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ buyerPhone: '+917816999444', source: 'PHONE', status: 'UNASSIGNED' });
    expect(created).not.toHaveProperty('poolBatch'); // straight to Lead Dispatch, not the pool
    expect(prisma.callLog.update.mock.calls.some(([a]) => a.data.callbackDueAt instanceof Date)).toBe(true);
    expect(prisma.leadNote.create.mock.calls[0][0].data.text).toMatch(/not answered\. Call back by/);
  });
  test('a call from one of our own staff numbers never becomes a lead', async () => {
    prisma.lead.findMany.mockResolvedValue([]);
    prisma.user.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: OID(1) });
    await svc.recordCall(mcube.parseCallEvent({ ...SAMPLE, direction: 'inbound' }), { copy: jest.fn() });
    expect(prisma.lead.create).not.toHaveBeenCalled();
  });
  test('an answered call settles waiting call-backs for that number and starts the recording copy', async () => {
    const copy = jest.fn().mockResolvedValue(true);
    await svc.recordCall(mcube.parseCallEvent(SAMPLE), { copy });
    const settle = prisma.callLog.updateMany.mock.calls.find(([a]) => a.data.callbackDoneAt);
    expect(settle[0].where).toMatchObject({ customerPhone: '7816999444' });
    expect(copy).toHaveBeenCalled();
  });
  test('a recording is copied only from MCube storage into our private folder', async () => {
    const put = jest.fn().mockResolvedValue({ url: 'https://bucket.s3.ap-south-2.amazonaws.com/call-recordings/2026-11/c1.wav' });
    const fetchImpl = jest.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });
    const ok = await svc.copyRecording({ id: OID(50), callId: 'c1', startedAt: NOW, sourceRecordingUrl: 'https://recordings.mcube.com/x/c1.wav' }, { fetchImpl, put });
    expect(ok).toBe(true);
    expect(put.mock.calls[0][0]).toBe('call-recordings/2026-11/c1.wav');
    expect(prisma.callLog.update.mock.calls[0][0].data).toMatchObject({ recordingUrl: expect.stringContaining('call-recordings/'), recordingCopiedAt: expect.any(Date) });
    expect(await svc.copyRecording({ id: OID(51), callId: 'c2', sourceRecordingUrl: 'https://evil.example.com/a.wav' }, { fetchImpl, put })).toBe(false);
  });
  test('a staff calling number must be a 10-digit Indian mobile and not used by someone else', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: OID(2), role: 'ADMIN', callPhone: null });
    prisma.user.findFirst.mockResolvedValue(null);
    await expect(svc.setCallPhone(OID(2), '+91 96635 17799', { id: OID(9), role: 'ADMIN' }, 'ip')).resolves.toEqual({ callPhone: '9663517799' });
    await expect(svc.setCallPhone(OID(2), '12345', { id: OID(9), role: 'ADMIN' }, 'ip')).rejects.toMatchObject({ statusCode: 400 });
    prisma.user.findFirst.mockResolvedValue({ id: OID(3) });
    await expect(svc.setCallPhone(OID(2), '9663517799', { id: OID(9), role: 'ADMIN' }, 'ip')).rejects.toMatchObject({ statusCode: 409 });
    await expect(svc.setCallPhone(OID(2), '', { id: OID(9), role: 'ADMIN' }, 'ip')).resolves.toEqual({ callPhone: null });
  });
  test('the catch-up records calls on the company number only', async () => {
    prisma.callLog.findMany.mockResolvedValue([]);
    const fetchList = jest.fn().mockResolvedValue([{ ...SAMPLE, clicktocalldid: undefined, landingnumber: '9844412345' }, { ...SAMPLE, callid: 'other', clicktocalldid: undefined, landingnumber: '7676889999' }]);
    const out = await svc.catchUp(NOW, { fetchList, copy: jest.fn() });
    expect(out).toMatchObject({ seen: 2, recorded: 1 });
    expect(mcube.isOurNumber({ did: '00918062739817' })).toBe(true); // the line Click-to-Call goes out on
    expect(mcube.isOurNumber({ did: '7676889999' })).toBe(false);
  });
  test('only managers see the call numbers; a BDE does not', async () => {
    await expect(svc.callSummary(BDE)).rejects.toMatchObject({ statusCode: 403 });
  });
});
