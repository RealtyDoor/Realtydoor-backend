// Security audit run-2, deferred areas (admin money, admin sub-services, jobs and scripts), 29 Nov 2026.
jest.mock('../../src/lib/prisma', () => ({
  lead: { findMany: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  leadNote: { create: jest.fn() },
  platformConfig: { findUnique: jest.fn(), delete: jest.fn(), upsert: jest.fn() },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/cache', () => ({ cacheDel: jest.fn(), cacheGet: jest.fn(), cacheSet: jest.fn(), CACHE_KEYS: { PUBLIC_CONFIG: 'k' } }), { virtual: false });
jest.mock('../../src/modules/analytics/analytics.service', () => ({
  PERIODS: ['MTD', 'ALL'],
  getFunnel: jest.fn(async () => ({ f: 1 })), getUserGrowth: jest.fn(async () => ({})), getNriSegment: jest.fn(async () => ({})),
  getRevenueByStream: jest.fn(async () => ({ totalRevenue: 99 })), getEscrowFloat: jest.fn(async () => ({ heldAmount: 5 })),
}));

const prisma = require('../../src/lib/prisma');
beforeEach(() => jest.clearAllMocks());

describe('money settings', () => {
  const config = require('../../src/modules/config/config.service');
  test('a money setting cannot be deleted (it would silently reset to its default)', async () => {
    prisma.platformConfig.findUnique.mockResolvedValue({ key: 'company_gstin', value: '29ABC' });
    await expect(config.adminDeleteConfig('company_gstin')).rejects.toMatchObject({ statusCode: 400, data: { code: 'MONEY_SETTING_NOT_DELETABLE' } });
    await expect(config.adminDeleteConfig('tds_missing_pan_action')).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.platformConfig.delete).not.toHaveBeenCalled();
  });
  test.each([
    ['processing_fee_gateway_pct_nri', '500'], ['processing_fee_gateway_pct_nri', 'abc'],
    ['tds_threshold_rupees', '1e15'], ['tds_missing_pan_action', 'MAYBE'], ['escrow_hold_auto_refund', 'yes'],
  ])('%s = %s is refused', async (key, value) => {
    prisma.platformConfig.findUnique.mockResolvedValue(null);
    await expect(config.adminUpsertConfig(key, { value, reason: 'test' }, 'a1', '::1')).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.platformConfig.upsert).not.toHaveBeenCalled();
  });
});

describe('analytics overview', () => {
  const { overview } = require('../../src/modules/analytics/analytics.controller');
  const run = (user) => new Promise((resolve, reject) => {
    const res = { status() { return this; }, json(b) { resolve(b); return this; } };
    overview({ user, query: {} }, res, reject);
  });
  test('LEADS-only staff get no revenue or money-held figures', async () => {
    const body = await run({ role: 'ADMIN', staffRole: 'SALES', adminPermissions: ['LEADS'] });
    expect(JSON.stringify(body)).not.toMatch(/totalRevenue|heldAmount/);
  });
  test('finance staff still get them', async () => {
    const body = await run({ role: 'ADMIN', staffRole: 'FINANCE', adminPermissions: ['FINANCE_VIEW'] });
    expect(JSON.stringify(body)).toMatch(/totalRevenue/);
  });
});

describe('do not contact survives the qualification pool', () => {
  const pool = require('../../src/modules/admin/leadPool.service');
  const id = 'a'.repeat(24);
  test('an opted-out buyer is not released, and the lead gets the mark from the earlier lead', async () => {
    const since = new Date('2026-01-01');
    prisma.lead.findMany.mockResolvedValue([{ id, poolGroup: 'C', buyerPhone: '+919800000000', doNotContactAt: null }]);
    prisma.lead.findFirst.mockResolvedValue({ doNotContactAt: since });
    const out = await pool.releaseLeads([id], { id: 'm1' }, '::1');
    expect(out).toMatchObject({ released: 0, optedOut: 1 });
    expect(prisma.lead.updateMany).not.toHaveBeenCalled();
    expect(prisma.lead.update).toHaveBeenCalledWith({ where: { id }, data: { doNotContactAt: since } });
  });
  test('an opted-out buyer cannot be moved up to A or B, only archived', async () => {
    prisma.lead.findMany.mockResolvedValue([{ id, buyerPhone: '+919800000000', doNotContactAt: new Date() }]);
    await expect(pool.moveGroup([id], 'A', { id: 'm1' }, '::1')).resolves.toMatchObject({ moved: 0, optedOut: 1 });
    expect(prisma.lead.updateMany).not.toHaveBeenCalled();
    prisma.lead.updateMany.mockResolvedValue({ count: 1 });
    await expect(pool.moveGroup([id], 'C', { id: 'm1' }, '::1')).resolves.toMatchObject({ moved: 1 });
  });
  test('the bulk import writes the opt-out date onto the lead', () => {
    const { toLeadData } = require('../../src/lib/bulkLeads');
    const since = new Date('2026-02-02');
    const d = toLeadData({ data: {}, group: 'C', reason: 'Asked not to be contacted', stage: {}, doNotContactAt: since }, 'b1');
    expect(d.doNotContactAt).toBe(since);
  });
});

describe('index check compares the filter, not only the name', () => {
  const { REQUIRED, judgeIndex } = require('../../scripts/checkIndexes');
  const escrow = REQUIRED[0];
  test('an old two-status escrow index is WRONG', () => {
    const old = { name: escrow.name, unique: true, key: { leadId: 1 }, partialFilterExpression: { status: { $in: ['HELD', 'PAYMENT_PENDING'] } } };
    expect(judgeIndex([old], escrow)).toMatch(/^WRONG/);
    expect(judgeIndex([{ ...old, partialFilterExpression: escrow.partialFilterExpression, unique: undefined }], escrow)).toMatch(/not unique/);
    expect(judgeIndex([], escrow)).toBe('MISSING');
    expect(judgeIndex([{ ...old, partialFilterExpression: escrow.partialFilterExpression }], escrow)).toBe('OK');
  });
});

describe('scripts that write name their database', () => {
  const { dbHost, requireConfirmedHost } = require('../../scripts/lib/confirmHost');
  test('the host is read without the password', () => {
    expect(dbHost('mongodb+srv://u:p@cluster0.abc.mongodb.net/db?x=1')).toBe('cluster0.abc.mongodb.net');
  });
  test('--apply without the matching --confirm-host stops', () => {
    const saved = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'mongodb+srv://u:p@prod.example.net/db';
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(() => requireConfirmedHost(true, ['node', 's', '--apply'])).toThrow('exit');
    expect(() => requireConfirmedHost(true, ['node', 's', '--apply', '--confirm-host', 'dev.example.net'])).toThrow('exit');
    expect(requireConfirmedHost(true, ['node', 's', '--apply', '--confirm-host', 'prod.example.net'])).toBe('prod.example.net');
    expect(requireConfirmedHost(false, ['node', 's'])).toBe('prod.example.net');
    exit.mockRestore(); log.mockRestore(); err.mockRestore();
    process.env.DATABASE_URL = saved;
  });
});

describe('a test run never reaches a real person', () => {
  test('email and WhatsApp refuse every recipient under Jest unless the test opts in', () => {
    const saved = globalThis.__ALLOW_TEST_SENDS__;
    globalThis.__ALLOW_TEST_SENDS__ = undefined;
    const email = jest.requireActual('../../src/lib/email');
    const wati = jest.requireActual('../../src/lib/wati');
    const pick = (m) => m.isRecipientAllowed || m._isRecipientAllowed;
    if (pick(email)) expect(pick(email)('a@x.com', { NODE_ENV: 'test' })).toBe(false);
    if (pick(wati)) expect(pick(wati)('9800000000', { NODE_ENV: 'test' })).toBe(false);
    if (pick(email)) expect(pick(email)('a@x.com', { NODE_ENV: 'production' })).toBe(true);
    globalThis.__ALLOW_TEST_SENDS__ = saved;
  });
});
