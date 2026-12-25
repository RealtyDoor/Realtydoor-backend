// Security audit run-2 (28 Nov 2026), finding escrowPayout.retryPayout-claim-does-not-exclude-refundRemaining: a payout retry and a
// refund-remaining (or resolve) on the same stuck escrow could both run and pay the token out twice. Only one of these actions may run
// on one escrow at a time, and a retry never overwrites an escrow another action took.
const mockLocks = new Map();
jest.mock('../../src/lib/prisma', () => ({
  counter: {
    create: jest.fn(async ({ data }) => {
      if (mockLocks.has(data.id)) throw Object.assign(new Error('dup'), { code: 'P2002' });
      mockLocks.set(data.id, data.seq);
      return data;
    }),
    findUnique: jest.fn(async ({ where }) => (mockLocks.has(where.id) ? { id: where.id, seq: mockLocks.get(where.id) } : null)),
    updateMany: jest.fn(async () => ({ count: 0 })),
    deleteMany: jest.fn(async ({ where }) => { mockLocks.delete(where.id); return { count: 1 }; }),
  },
}));
jest.mock('../../src/modules/escrow/escrowPayout.service', () => ({ retryPayout: jest.fn(), resolvePayout: jest.fn(), refundRemaining: jest.fn(), getPayouts: jest.fn() }));
jest.mock('../../src/modules/escrow/escrow.service', () => ({}));
jest.mock('../../src/lib/razorpay', () => ({ verifyPaymentSignature: jest.fn() }));

const payouts = require('../../src/modules/escrow/escrowPayout.service');
const ctrl = require('../../src/modules/escrow/escrow.controller');

const ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const reqFor = (body) => ({ params: { id: ID }, body, user: { id: 'admin1' }, ip: '::1' });
const resp = () => ({ statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } });
const run = (handler, body) => new Promise((resolve) => {
  const res = resp();
  const done = (err) => resolve({ err, res });
  const origJson = res.json.bind(res);
  res.json = (b) => { origJson(b); resolve({ res }); return res; };
  handler(reqFor(body), res, done);
});

beforeEach(() => { jest.clearAllMocks(); mockLocks.clear(); });

test('while a retry is running on an escrow, refund-remaining and resolve on it are refused with 409 and move no money', async () => {
  let release;
  payouts.retryPayout.mockImplementation(() => new Promise((r) => { release = () => r({ id: ID, status: 'RELEASED' }); }));
  payouts.refundRemaining.mockResolvedValue({ id: ID, status: 'REFUNDED' });
  payouts.resolvePayout.mockResolvedValue({ id: ID, status: 'RELEASED' });

  const retrying = run(ctrl.retryPayout, { leg: 'seller', sellerDetails: { name: 'Dummy Seller', phone: '+919000000000', ifsc: 'ABCD0123456', accountNumber: '123456789' } });
  await new Promise((r) => setImmediate(r));
  const early = await Promise.race([retrying, new Promise((r) => setTimeout(() => r('pending'), 20))]);
  if (early !== 'pending') throw new Error('retry ended early: ' + JSON.stringify(early.err || early.res.body));

  const refund = await run(ctrl.refundRemaining, { note: 'refund the rest' });
  expect(refund.err).toMatchObject({ statusCode: 409, data: { code: 'ESCROW_ACTION_IN_PROGRESS' } });
  const resolve = await run(ctrl.resolvePayout, { resolution: 'PAID_OUTSIDE', note: 'paid by bank transfer' });
  expect(resolve.err).toMatchObject({ statusCode: 409, data: { code: 'ESCROW_ACTION_IN_PROGRESS' } });
  expect(payouts.refundRemaining).not.toHaveBeenCalled();
  expect(payouts.resolvePayout).not.toHaveBeenCalled();

  release();
  const first = await retrying;
  expect(first.err).toBeUndefined();
  expect(first.res.body.data).toMatchObject({ status: 'RELEASED' });

  // Once the retry is over, the escrow is free again.
  const after = await run(ctrl.refundRemaining, { note: 'refund the rest' });
  expect(after.err).toBeUndefined();
  expect(payouts.refundRemaining).toHaveBeenCalledTimes(1);
});

test('the lock is per escrow: another escrow is not blocked', async () => {
  let release;
  payouts.retryPayout.mockImplementation(() => new Promise((r) => { release = () => r({ id: ID }); }));
  payouts.refundRemaining.mockResolvedValue({ id: 'other' });
  const retrying = run(ctrl.retryPayout, { leg: 'seller', sellerDetails: { name: 'Dummy Seller', phone: '+919000000000', ifsc: 'ABCD0123456', accountNumber: '123456789' } });
  await new Promise((r) => setImmediate(r));
  const other = await new Promise((resolve) => {
    const res = resp();
    res.json = (b) => { res.body = b; resolve({ res }); return res; };
    ctrl.refundRemaining({ params: { id: 'bbbbbbbbbbbbbbbbbbbbbbbb' }, body: { note: 'refund the rest' }, user: { id: 'admin1' }, ip: '::1' }, res, (err) => resolve({ err }));
  });
  expect(other.err).toBeUndefined();
  release();
  await retrying;
});
