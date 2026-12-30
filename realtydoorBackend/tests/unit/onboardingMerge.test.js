// Dec 2026: two people can have one build-out form open. The sender's page used to save its whole copy of the answers, so a price and unit
// counts an admin had saved since were wiped. These run against a tiny stored row (not per-call mocks), so a stale save really is stale.
const mockDb = { row: null, locks: new Map() };
const mockTick = () => new Promise((r) => { setImmediate(r); });
const mockCopy = (v) => structuredClone(v);
jest.mock('../../src/lib/prisma', () => ({
  onboardingRequest: {
    findFirst: jest.fn(async () => { await mockTick(); return mockCopy(mockDb.row); }),
    findUnique: jest.fn(async () => { await mockTick(); return mockCopy(mockDb.row); }),
    update: jest.fn(async ({ data }) => { await mockTick(); Object.assign(mockDb.row, mockCopy(data)); return mockCopy(mockDb.row); }),
  },
  counter: {
    create: jest.fn(async ({ data }) => { if (mockDb.locks.has(data.id)) throw Object.assign(new Error('taken'), { code: 'P2002' }); mockDb.locks.set(data.id, data.seq); }),
    findUnique: jest.fn(async ({ where }) => (mockDb.locks.has(where.id) ? { id: where.id, seq: mockDb.locks.get(where.id) } : null)),
    updateMany: jest.fn(async () => ({ count: 0 })),
    deleteMany: jest.fn(async ({ where }) => { mockDb.locks.delete(where.id); }),
  },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/fileUpload', () => ({ deleteFile: jest.fn().mockResolvedValue() }));

const f = require('../../src/lib/onboardingForm');
const service = require('../../src/modules/onboarding/onboarding.service');
const { updateSchema } = require('../../src/modules/onboarding/onboarding.controller');

const token = f.newToken();
const UNITS = [{ config: '2 BHK', count: 40, priceFrom: 7500000 }];
const answers = () => mockDb.row.data;
const adminSave = (body) => service.adminUpdate('a1', 'r1', updateSchema.parse(body), 'ip'); // through the schema, as the route does

beforeEach(() => {
  mockDb.locks.clear();
  mockDb.row = {
    id: 'r1', tokenHash: f.hashToken(token), propertyType: 'NEW_PROJECT', title: 'Green Park', contactName: 'Asha', status: 'SENT',
    data: { projectName: 'Green Park', city: 'Mysuru' }, documents: [], adminNotes: [], expiresAt: new Date(Date.now() + 864e5), revokedAt: null,
  };
});

describe('a sender page that was opened before an admin saved', () => {
  let stale;
  beforeEach(async () => {
    stale = (await service.senderGet(token)).data;
    await adminSave({ data: { ...stale, priceMin: 7500000, unitTypes: UNITS, city: 'Bengaluru' }, changed: ['priceMin', 'unitTypes', 'city'] });
  });

  test('autosave changes only what the sender edited, and hands back the admin\'s answers', async () => {
    const out = await service.senderSave(token, { data: { ...stale, projectName: 'Green Park II' }, changed: ['projectName'] });
    expect(answers()).toEqual({ projectName: 'Green Park II', city: 'Bengaluru', priceMin: 7500000, unitTypes: UNITS });
    expect(out.data).toEqual(answers());
  });

  test('an old page that sends everything cannot remove fields it never knew about', async () => {
    await service.senderSave(token, { data: { ...stale, projectName: 'Green Park II' } });
    expect(answers()).toMatchObject({ projectName: 'Green Park II', priceMin: 7500000, unitTypes: UNITS });
  });

  test('submit keeps the admin\'s answers, with or without the list of edited fields', async () => {
    await service.senderSubmit(token, { data: { ...stale, projectName: 'Last words' }, changed: ['projectName'] });
    expect(mockDb.row.status).toBe('RECEIVED');
    expect(answers()).toEqual({ projectName: 'Last words', city: 'Bengaluru', priceMin: 7500000, unitTypes: UNITS });
    await service.senderSubmit(token, { data: stale });
    expect(answers()).toMatchObject({ priceMin: 7500000, unitTypes: UNITS });
  });

  test('when both changed the same field the latest save wins', async () => {
    await service.senderSave(token, { data: { ...stale, city: 'Hubli' }, changed: ['city'] });
    expect(answers().city).toBe('Hubli');
  });
});

describe('clearing a field', () => {
  test.each([
    ['sent empty', { data: { city: '' }, changed: ['city'] }],
    ['listed but absent', { data: {}, changed: ['city'] }],
    ['sent empty by an old page', { data: { projectName: 'Green Park', city: '' } }],
  ])('%s: removes that field and nothing else', async (_n, body) => {
    await service.senderSave(token, body);
    expect(answers()).toEqual({ projectName: 'Green Park' });
  });
  test('a save that says nothing changes nothing', async () => {
    for (const body of [undefined, {}, { data: {} }, { data: { city: 'Hubli' }, changed: [] }]) await service.senderSave(token, body);
    expect(answers()).toEqual({ projectName: 'Green Park', city: 'Mysuru' });
  });
  test('sending a form whose last answer was just cleared is still an empty form', async () => {
    mockDb.row.data = { city: 'Mysuru' };
    await expect(service.senderSubmit(token, { data: { city: '' }, changed: ['city'] })).rejects.toMatchObject({ data: { code: 'EMPTY_FORM' } });
    expect(mockDb.row.status).toBe('SENT');
  });
});

describe('the admin editor saving after a sender edit', () => {
  test('keeps what the sender added or cleared, and returns it', async () => {
    const stale = (await service.adminGet('r1')).data;
    await service.senderSave(token, { data: { reraNumber: 'PRM/KA/1' }, changed: ['reraNumber', 'city'] });
    const out = await adminSave({ data: { ...stale, priceMin: 1 }, changed: ['priceMin'] });
    expect(answers()).toEqual({ projectName: 'Green Park', reraNumber: 'PRM/KA/1', priceMin: 1 });
    expect(out.data).toEqual(answers());
  });
  test('an old admin page that sends everything keeps the sender\'s new fields', async () => {
    await service.senderSave(token, { data: { reraNumber: 'PRM/KA/1' }, changed: ['reraNumber'] });
    await adminSave({ data: { projectName: 'Green Park', city: 'Mysuru', priceMin: 1 } });
    expect(answers()).toMatchObject({ reraNumber: 'PRM/KA/1', priceMin: 1 });
  });
  test('a status change leaves the answers alone', async () => {
    await adminSave({ status: 'IN_DISCUSSION' });
    expect(answers()).toEqual({ projectName: 'Green Park', city: 'Mysuru' });
  });
});

describe('saves at the same moment take turns', () => {
  test('a sender save and an admin save both survive', async () => {
    await Promise.all([
      service.senderSave(token, { data: { projectName: 'From sender' }, changed: ['projectName'] }),
      adminSave({ data: { priceMin: 5 }, changed: ['priceMin'] }),
    ]);
    expect(answers()).toEqual({ projectName: 'From sender', city: 'Mysuru', priceMin: 5 });
    expect(mockDb.locks.size).toBe(0);
  });
  test('a sender save that waited while the team locked the form is refused', async () => {
    const [admin, sender] = await Promise.allSettled([
      adminSave({ status: 'IN_DISCUSSION', data: { priceMin: 5 }, changed: ['priceMin'] }),
      service.senderSave(token, { data: { projectName: 'Late' }, changed: ['projectName'] }),
    ]);
    expect(admin.status).toBe('fulfilled');
    expect(sender.reason).toMatchObject({ statusCode: 409, data: { code: 'LINK_LOCKED' } });
    expect(answers()).toEqual({ projectName: 'Green Park', city: 'Mysuru', priceMin: 5 });
  });
});

describe('mergeAnswers refuses what the form would never send', () => {
  test.each([[{ data: [] }], [{ data: 'x' }], [{ data: {}, changed: 'city' }], [{ data: {}, changed: ['__proto__'] }], [{ data: {}, changed: [1] }], [{ data: { 'a.b': 1 } }]])('%j', (body) => {
    expect(() => f.mergeAnswers({ city: 'Mysuru' }, body)).toThrow(/could not be saved/);
  });
  test('the size limit is on the merged form', () => {
    const half = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`a${i}`, 'x'.repeat(2900)]));
    const other = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`b${i}`, 'x'.repeat(2900)]));
    expect(() => f.mergeAnswers({}, { data: half })).not.toThrow();
    expect(() => f.mergeAnswers(half, { data: other })).toThrow(/too much/);
  });
});
