// Escrow: creating the order (who may, how much, resume, races), verifying a payment (wrong order, not captured, tampered amount,
// someone else's order, already settled) and refunding (state gates, double refund, window, verified letter, gateway failure).
jest.mock('../../src/lib/prisma', () => ({
  lead: { findFirst: jest.fn(), findUnique: jest.fn() },
  user: { findUnique: jest.fn() },
  escrowTransaction: { findFirst: jest.fn(), findUnique: jest.fn(), create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../src/lib/razorpay', () => ({
  razorpay: { payments: { fetch: jest.fn() }, orders: { fetch: jest.fn(), fetchPayments: jest.fn() } },
  createEscrowOrder: jest.fn(), refundPayment: jest.fn(), findRecentRefund: jest.fn(),
  createPayoutContact: jest.fn(), createPayoutFundAccount: jest.fn(), createPayout: jest.fn(), validateFundAccountOrWarn: jest.fn(),
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/notifications', () => ({ createNotification: jest.fn().mockResolvedValue(), notifyAdmins: jest.fn() }));
jest.mock('../../src/lib/wati', () => ({ notifyUser: jest.fn() }));
jest.mock('../../src/lib/email', () => ({ sendEscrowRefunded: jest.fn().mockResolvedValue(), sendEscrowHeld: jest.fn().mockResolvedValue() }));
jest.mock('../../src/modules/config/config.service', () => ({ getConfigNumber: jest.fn() }));
jest.mock('../../src/modules/money/moneyConfig', () => ({ getMoneySettings: jest.fn() }));
jest.mock('../../src/modules/money/ledger.service', () => ({ onPaymentCaptured: jest.fn().mockResolvedValue(), onRefund: jest.fn().mockResolvedValue() }));

const prisma = require('../../src/lib/prisma');
const rz = require('../../src/lib/razorpay');
const { createAuditLog } = require('../../src/lib/auditLog');
const { notifyAdmins } = require('../../src/lib/notifications');
const { getConfigNumber } = require('../../src/modules/config/config.service');
const { getMoneySettings, parseSettings } = require('../../src/modules/money/moneyConfig');
const ledger = require('../../src/modules/money/ledger.service');
const svc = require('../../src/modules/escrow/escrow.service');

const SETTINGS = jest.requireActual('../../src/modules/money/moneyConfig').parseSettings([]);
const lead = (extra = {}) => ({ id: 'l1', buyerId: 'b1', status: 'SITE_VISIT_DONE', dealPriceAtLock: null, property: { price: 10_000_000 }, ...extra });

beforeEach(() => {
  jest.resetAllMocks();
  getMoneySettings.mockResolvedValue(SETTINGS);
  getConfigNumber.mockImplementation(async (key, dflt) => dflt);
  prisma.escrowTransaction.findFirst.mockResolvedValue(null);
});

describe('getCheckoutQuote', () => {
  test.each([[0], [-5], [NaN], [Infinity], [1e12], ['abc'], [null]])('refuses %p', async (v) => {
    await expect(svc.getCheckoutQuote(v)).rejects.toMatchObject({ statusCode: 400 });
  });
  test('a normal token returns the buyer-visible breakdown, total = token + the (GST-inclusive) fee', async () => {
    const q = await svc.getCheckoutQuote(50000);
    expect(q.tokenPaise).toBe(5_000_000);
    expect(q.totalPaise).toBe(q.tokenPaise + q.processingFeePaise);
    expect(q.refundWindowHours).toBe(48);
  });
});

describe('createOrder', () => {
  test('a lead the buyer does not own is a 404 (looked up by id AND buyer)', async () => {
    prisma.lead.findFirst.mockResolvedValue(null);
    await expect(svc.createOrder('l1', 'someone-else', 50000)).rejects.toMatchObject({ statusCode: 404 });
    expect(prisma.lead.findFirst.mock.calls[0][0].where).toEqual({ id: 'l1', buyerId: 'someone-else' });
    expect(rz.createEscrowOrder).not.toHaveBeenCalled();
  });

  test.each(['NEW', 'ASSIGNED', 'SITE_VISIT_SCHEDULED', 'CLOSED', 'DROPPED'])('a lead in status %s cannot be paid into', async (status) => {
    prisma.lead.findFirst.mockResolvedValue(lead({ status }));
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toMatchObject({ statusCode: 400 });
    expect(rz.createEscrowOrder).not.toHaveBeenCalled();
  });

  test('AMOUNT TAMPERING: above the cap (10% of the deal price) is refused with the maximum', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    await expect(svc.createOrder('l1', 'b1', 1_000_001)).rejects.toMatchObject({ statusCode: 400, data: { code: 'ESCROW_AMOUNT_ABOVE_MAX', max: 1_000_000 } });
  });

  test('the cap uses the locked deal price when there is one', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead({ dealPriceAtLock: 1_000_000 }));
    await expect(svc.createOrder('l1', 'b1', 100_001)).rejects.toMatchObject({ data: { code: 'ESCROW_AMOUNT_ABOVE_MAX', max: 100_000 } });
  });

  test('exactly at the cap is allowed', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_1' });
    prisma.escrowTransaction.create.mockResolvedValue({ id: 'e1' });
    await expect(svc.createOrder('l1', 'b1', 1_000_000)).resolves.toBeTruthy();
  });

  test('below the minimum is refused', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    await expect(svc.createOrder('l1', 'b1', 49_999)).rejects.toMatchObject({ data: { code: 'ESCROW_AMOUNT_BELOW_MIN', min: 50000 } });
  });

  test('with no known price there is no cap (nothing to compare with), but the minimum still applies', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead({ property: { price: null } }));
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_1' });
    prisma.escrowTransaction.create.mockResolvedValue({ id: 'e1' });
    await expect(svc.createOrder('l1', 'b1', 5_000_000)).resolves.toBeTruthy();
    await expect(svc.createOrder('l1', 'b1', 10)).rejects.toMatchObject({ statusCode: 400 });
  });

  // Customer Fee Bearer locked 20 Nov 2026: Realtydoor adds no fee for anyone; Razorpay adds its own charge at checkout.
  test.each([[false], [true]])('NRI=%p: the order is exactly the token, and the stored charge is what the gateway is asked for (not what the client sent)', async (isNRI) => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_1' });
    prisma.escrowTransaction.create.mockResolvedValue({ id: 'e1' });
    prisma.user.findUnique.mockResolvedValue({ isNRI });
    const out = await svc.createOrder('l1', 'b1', 50000);
    const [chargedPaise, receipt] = rz.createEscrowOrder.mock.calls[0];
    expect([chargedPaise, receipt]).toEqual([5_000_000, 'escrow_l1']);
    expect(prisma.escrowTransaction.create.mock.calls[0][0].data).toMatchObject({ leadId: 'l1', buyerId: 'b1', amount: 50000, amountPaise: 5_000_000, status: 'PAYMENT_PENDING', chargedPaise: 5_000_000, processingFeePaise: 0, razorpayOrderId: 'order_1' });
    expect(out.breakdown).toMatchObject({ totalPaise: 5_000_000, processingFeePaise: 0, feeBearer: 'CUSTOMER' });
  });

  test('a lead that already has a held escrow is a 409 with the existing id', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'e9', status: 'HELD' });
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toMatchObject({ statusCode: 409, data: { code: 'ESCROW_ALREADY_ACTIVE', escrowId: 'e9' } });
    expect(rz.createEscrowOrder).not.toHaveBeenCalled();
  });

  // 7 Nov 2026: a third order was accepted on a lead whose earlier token was part-refunded (money still held), and would have been accepted
  // while a token was FROZEN in a dispute. Any token that still holds money blocks a new order; only a settled one (released, refunded,
  // failed, cancelled) lets the buyer pay again.
  test.each(['HELD', 'HELD_PAYOUT_FAILED', 'FROZEN', 'PARTIALLY_REFUNDED'])('a lead with a %s token is a 409 and nothing is created at the gateway', async (status) => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockImplementation(async ({ where }) => (where.status.in.includes(status) ? { id: 'e9', status } : null));
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toMatchObject({ statusCode: 409, data: { code: 'ESCROW_ALREADY_ACTIVE', escrowId: 'e9' } });
    expect(rz.createEscrowOrder).not.toHaveBeenCalled();
    expect(prisma.escrowTransaction.create).not.toHaveBeenCalled();
  });
  test.each(['RELEASED', 'REFUNDED', 'FAILED', 'CANCELLED'])('a lead whose only token is %s can be paid into again', async (status) => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockImplementation(async ({ where }) => (where.status.in.includes(status) ? { id: 'e9', status } : null));
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_new' });
    prisma.escrowTransaction.create.mockResolvedValue({ id: 'e_new', razorpayOrderId: 'order_new' });
    await expect(svc.createOrder('l1', 'b1', 50000)).resolves.toBeDefined();
    expect(rz.createEscrowOrder).toHaveBeenCalledTimes(1);
  });

  test('an abandoned pending order is resumed, not duplicated, and it keeps its ORIGINAL amount whatever is asked now', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'e1', status: 'PAYMENT_PENDING', razorpayOrderId: 'order_old', amount: 60000 });
    rz.razorpay.orders.fetch.mockResolvedValue({ id: 'order_old', status: 'created' });
    const out = await svc.createOrder('l1', 'b1', 50000);
    expect(out.resumed).toBe(true);
    expect(out.breakdown.tokenPaise).toBe(6_000_000);
    expect(rz.createEscrowOrder).not.toHaveBeenCalled();
    expect(prisma.escrowTransaction.create).not.toHaveBeenCalled();
  });

  // Payment audit 20 Nov 2026: an order made under earlier fee settings is shown with ITS OWN amounts, never re-quoted.
  test('resumed order made with our fee, settings now Customer Fee Bearer: the screen shows the fee and total that order really charges', async () => {
    getMoneySettings.mockResolvedValue(jest.requireActual('../../src/modules/money/moneyConfig').parseSettings([{ key: 'processing_fee_bearer', value: 'CUSTOMER' }]));
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'e1', status: 'PAYMENT_PENDING', razorpayOrderId: 'order_old', amount: 50000, processingFeePaise: 120900, chargedPaise: 5_120_900 });
    rz.razorpay.orders.fetch.mockResolvedValue({ id: 'order_old', status: 'created', amount: 5_120_900 });
    const out = await svc.createOrder('l1', 'b1', 50000);
    expect(out.breakdown).toMatchObject({ tokenPaise: 5_000_000, processingFeePaise: 120900, totalPaise: 5_120_900, processingFeeEnabled: true, feeBearer: 'PLATFORM', madeUnderEarlierSettings: true });
  });
  test('resumed order whose amount matches today\'s settings: the normal quote, unchanged', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'e1', status: 'PAYMENT_PENDING', razorpayOrderId: 'order_new', amount: 50000, processingFeePaise: 0, chargedPaise: 5_000_000 });
    rz.razorpay.orders.fetch.mockResolvedValue({ id: 'order_new', status: 'created', amount: 5_000_000 });
    const out = await svc.createOrder('l1', 'b1', 50000);
    expect(out.breakdown.totalPaise).toBe(5_000_000);
    expect(out.breakdown.madeUnderEarlierSettings).toBeUndefined();
  });

  test('a pending order whose payment already went through is healed instead of reopened', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    const pending = { id: 'e1', status: 'PAYMENT_PENDING', razorpayOrderId: 'order_old', amount: 50000, buyerId: 'b1', chargedPaise: 5_100_000 };
    prisma.escrowTransaction.findFirst.mockResolvedValue(pending);
    rz.razorpay.orders.fetch.mockResolvedValue({ status: 'paid' });
    rz.razorpay.orders.fetchPayments.mockResolvedValue({ items: [{ id: 'pay_f', status: 'failed' }, { id: 'pay_ok', status: 'captured' }] });
    rz.razorpay.payments.fetch.mockResolvedValue({ order_id: 'order_old', status: 'captured', amount: 5_100_000, currency: 'INR' });
    prisma.escrowTransaction.findUnique.mockResolvedValueOnce(pending).mockResolvedValue({ ...pending, status: 'HELD', buyerId: 'b1', amount: 50000 });
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 1 });
    prisma.lead.findUnique.mockResolvedValue({});
    prisma.user.findUnique.mockResolvedValue(null);
    const out = await svc.createOrder('l1', 'b1', 50000);
    expect(out.alreadyPaid).toBe(true);
    expect(prisma.escrowTransaction.updateMany.mock.calls[0][0].data).toMatchObject({ razorpayPaymentId: 'pay_ok', status: 'HELD' });
  });

  test('a gateway failure is a 502, nothing is stored', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    rz.createEscrowOrder.mockRejectedValue({ statusCode: 401, error: { description: 'Authentication failed' } });
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toMatchObject({ statusCode: 502, data: { code: 'RAZORPAY_ERROR' } });
    expect(prisma.escrowTransaction.create).not.toHaveBeenCalled();
  });

  test('losing the one-active-escrow race gives the same 409 and code as the pre-check (audit F9)', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_2' });
    prisma.escrowTransaction.create.mockRejectedValue(Object.assign(new Error('Unique constraint'), { code: 'P2002', meta: { target: 'escrow_active_lead_unique' } }));
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'winner' });
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toMatchObject({ statusCode: 409, data: { code: 'ESCROW_ALREADY_ACTIVE', escrowId: 'winner' } });
  });

  test('any other database error while storing the order is not swallowed', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead());
    rz.createEscrowOrder.mockResolvedValue({ id: 'order_2' });
    prisma.escrowTransaction.create.mockRejectedValue(new Error('db down'));
    await expect(svc.createOrder('l1', 'b1', 50000)).rejects.toThrow('db down');
  });
});

describe('confirmPayment on the buyer verify path', () => {
  const pending = (extra = {}) => ({ id: 'e1', buyerId: 'b1', leadId: 'l1', razorpayOrderId: 'order_1', status: 'PAYMENT_PENDING', amount: 50000, chargedPaise: 5_120_900, processingFeePaise: 120_900, ...extra });
  const pay = (extra = {}) => ({ order_id: 'order_1', status: 'captured', amount: 5_120_900, currency: 'INR', ...extra });

  test('an unknown order is a 404', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(null);
    await expect(svc.confirmPayment('nope', 'pay_1', 'b1')).rejects.toMatchObject({ statusCode: 404 });
  });

  test("another buyer cannot confirm someone else's order (404, and the gateway is not even asked)", async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    await expect(svc.confirmPayment('order_1', 'pay_1', 'intruder')).rejects.toMatchObject({ statusCode: 404 });
    expect(rz.razorpay.payments.fetch).not.toHaveBeenCalled();
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
  });

  test.each(['HELD', 'RELEASED', 'REFUNDED', 'FROZEN', 'HELD_PAYOUT_FAILED'])('REPLAY: an escrow already %s is returned untouched', async (status) => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending({ status }));
    const out = await svc.confirmPayment('order_1', 'pay_1', 'b1');
    expect(out.status).toBe(status);
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
    expect(ledger.onPaymentCaptured).not.toHaveBeenCalled();
  });

  test('a payment that belongs to a different order is refused', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockResolvedValue(pay({ order_id: 'order_other' }));
    await expect(svc.confirmPayment('order_1', 'pay_1', 'b1')).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
  });

  test.each(['authorized', 'created', 'failed', 'refunded'])('a payment that is %s (not captured) is a 409 PAYMENT_NOT_CAPTURED', async (status) => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockResolvedValue(pay({ status }));
    await expect(svc.confirmPayment('order_1', 'pay_1', 'b1')).rejects.toMatchObject({ statusCode: 409, data: { code: 'PAYMENT_NOT_CAPTURED' } });
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
  });

  // Customer Fee Bearer (locked 20 Nov 2026): Razorpay may add its charge on top, so the band is order..order+6%. Below it, above it, or another currency: refused.
  test.each([[5_000_000, 'INR'], [1, 'INR'], [5_120_900 + 307_254 + 1, 'INR'], [5_120_900 * 2, 'INR'], [5_120_900, 'USD']])('AMOUNT TAMPERING: a payment of %p %s for an order of 5120900 INR is refused', async (amount, currency) => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockResolvedValue(pay({ amount, currency }));
    await expect(svc.confirmPayment('order_1', 'pay_1', 'b1')).rejects.toMatchObject({ statusCode: 400, data: { code: 'AMOUNT_MISMATCH' } });
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
  });

  test('the gateway being down is a 502 and leaves the order pending', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockRejectedValue(new Error('timeout'));
    await expect(svc.confirmPayment('order_1', 'pay_1', 'b1')).rejects.toMatchObject({ statusCode: 502 });
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
  });

  test('a good payment claims PAYMENT_PENDING/FAILED only, writes HELD once and books the ledger once', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockResolvedValue(pay());
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 1 });
    prisma.lead.findUnique.mockResolvedValue({});
    prisma.user.findUnique.mockResolvedValue(null);
    await svc.confirmPayment('order_1', 'pay_1', 'b1');
    expect(prisma.escrowTransaction.updateMany.mock.calls[0][0]).toMatchObject({
      where: { razorpayOrderId: 'order_1', status: { in: ['PAYMENT_PENDING', 'FAILED'] } },
      data: { razorpayPaymentId: 'pay_1', status: 'HELD' },
    });
    expect(ledger.onPaymentCaptured).toHaveBeenCalledTimes(1);
  });

  test('RACE: the loser of the claim books nothing', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    rz.razorpay.payments.fetch.mockResolvedValue(pay());
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 0 });
    await svc.confirmPayment('order_1', 'pay_1', 'b1');
    expect(ledger.onPaymentCaptured).not.toHaveBeenCalled();
  });

  test('the webhook path (no buyer id) does not call the gateway but still claims atomically', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(pending());
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 0 });
    await svc.confirmPayment('order_1', 'pay_1');
    expect(rz.razorpay.payments.fetch).not.toHaveBeenCalled();
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalled();
  });
});

describe('refund', () => {
  const held = (extra = {}) => ({ id: 'e1', status: 'HELD', buyerId: 'b1', leadId: 'l1', amount: 50000, processingFeePaise: 120_900, razorpayPaymentId: 'pay_1', heldAt: new Date(), ...extra });
  beforeEach(() => {
    prisma.lead.findUnique.mockResolvedValue({ allocationLetterUrl: null, allocationLetterVerifiedAt: null });
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 1 });
    prisma.escrowTransaction.update.mockImplementation(async ({ data }) => ({ id: 'e1', ...data }));
    prisma.user.findUnique.mockResolvedValue(null);
    rz.refundPayment.mockResolvedValue({ id: 'rfnd_1' });
  });

  test('an unknown escrow is a 404', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(null);
    await expect(svc.refund('x', 'a1', '1.1.1.1')).rejects.toMatchObject({ statusCode: 404 });
  });

  test.each(['PAYMENT_PENDING', 'RELEASED', 'REFUNDED', 'FROZEN', 'PARTIALLY_REFUNDED', 'FAILED', 'HELD_PAYOUT_FAILED'])('DOUBLE REFUND/RELEASE: an escrow in %s cannot be refunded', async (status) => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held({ status }));
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 400 });
    expect(rz.refundPayment).not.toHaveBeenCalled();
  });

  test('no captured payment id means nothing to refund', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held({ razorpayPaymentId: null }));
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 400 });
  });

  test.each([['razorpayPayoutId'], ['razorpayPartnerPayoutId']])('an escrow with a payout on file (%s) is never plain-refunded', async (field) => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held({ [field]: 'pout_1' }));
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 409, data: { code: 'ESCROW_HAS_PAYOUTS' } });
    expect(rz.refundPayment).not.toHaveBeenCalled();
  });

  test('an admin token-only refund returns exactly the token (fee kept), claims HELD->REFUNDED first, then pays out once', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    const out = await svc.refund('e1', 'a1', 'ip');
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', status: 'HELD' }, data: expect.objectContaining({ status: 'REFUNDED' }) });
    expect(rz.refundPayment).toHaveBeenCalledTimes(1);
    expect(rz.refundPayment).toHaveBeenCalledWith('pay_1', 5_000_000);
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', NOT: { refundIds: { has: 'rfnd_1' } } }, data: { refundIds: { push: 'rfnd_1' } } });
    expect(out.razorpayRefundId).toBe('rfnd_1');
    expect(ledger.onRefund).toHaveBeenCalledTimes(1);
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'ESCROW_REFUNDED', targetId: 'e1' }));
  });

  test('RACE: if another refund won the claim, no money is sent', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 0 });
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 400 });
    expect(rz.refundPayment).not.toHaveBeenCalled();
  });

  test('a gateway failure puts the escrow back to HELD and is a 502', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 400, error: { description: 'insufficient balance' } });
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 502 });
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', status: 'REFUNDED', refundIds: { isEmpty: true } }, data: { status: 'HELD', refundedAt: null } });
    expect(ledger.onRefund).not.toHaveBeenCalled();
  });

  test('LOW BALANCE, admin refund: clear message, the failure is in the audit trail, and no extra admin notice (the admin is looking at it)', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 400, error: { description: 'invalid request sent' } });
    await expect(svc.refund('e1', 'a1', '9.9.9.9')).rejects.toMatchObject({
      statusCode: 502, message: expect.stringMatching(/not enough balance.*top up.*try again/i), data: { code: 'RAZORPAY_BALANCE_LOW' },
    });
    expect(createAuditLog).toHaveBeenCalledTimes(1);
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({
      adminId: 'a1', actorRole: 'ADMIN', action: 'ESCROW_REFUND_FAILED', targetId: 'e1', ipAddress: '9.9.9.9',
      after: expect.objectContaining({ route: 'refund', amountPaise: 5_000_000, paymentId: 'pay_1', code: 'RAZORPAY_BALANCE_LOW', providerMessage: 'invalid request sent' }),
    }));
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  test('LOW BALANCE, buyer cancel: the buyer is not shown our Razorpay balance, and admins are told so they can top up', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 400, error: { description: 'Your account does not have enough balance to carry out the refund operation.' } });
    const err = await svc.refund('e1', 'b1', null, { reason: 'BUYER_CANCEL', actorType: 'BUYER' }).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 502, data: { code: 'REFUND_NOT_SENT' } });
    expect(err.message).not.toMatch(/razorpay|balance|top up/i);
    expect(err.message).toMatch(/token is safe/i);
    expect(JSON.stringify(err.data)).not.toMatch(/balance/i);
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', status: 'REFUNDED', refundIds: { isEmpty: true } }, data: { status: 'HELD', refundedAt: null } });
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ adminId: 'b1', actorRole: 'USER', action: 'ESCROW_REFUND_FAILED', after: expect.objectContaining({ code: 'RAZORPAY_BALANCE_LOW' }) }));
    expect(notifyAdmins).toHaveBeenCalledTimes(1);
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringMatching(/refund failed.*balance too low/i), message: expect.stringMatching(/buyer.*cancel.*50,000.*top up/i), linkUrl: '/admin/escrow',
    }));
  });

  test('LOW BALANCE, automatic refund job: nobody is on screen, so admins are told', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 400, error: { description: 'invalid request sent' } });
    await expect(svc.refund('e1', null, null, { reason: 'ADMIN_TOKEN_ONLY', actorType: 'SYSTEM', autoReason: 'Held 30 days' })).rejects.toMatchObject({ data: { code: 'RAZORPAY_BALANCE_LOW' } });
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ adminId: null, actorRole: 'SYSTEM', action: 'ESCROW_REFUND_FAILED' }));
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/refund failed.*balance too low/i), message: expect.stringMatching(/automatic refund/i) }));
  });

  test('NO ANSWER (5xx, timeout): the escrow is NOT put back to HELD, so it cannot also be released; admins are told to check (audit run-2)', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 500, error: { description: 'Gateway down' } });
    rz.findRecentRefund.mockResolvedValue(null);
    const err = await svc.refund('e1', 'b1', null, { reason: 'BUYER_CANCEL', actorType: 'BUYER' }).catch((e) => e);
    expect(err).toMatchObject({ statusCode: 502, data: { code: 'REFUND_UNCONFIRMED' } });
    expect(err.message).not.toMatch(/gateway down|razorpay/i);
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'HELD' }) }));
    expect(prisma.escrowTransaction.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'HELD' }) }));
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'ESCROW_REFUND_UNCONFIRMED', targetId: 'e1' }));
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({ title: 'Refund not confirmed by Razorpay', message: expect.stringMatching(/cannot be released/i) }));
    expect(ledger.onRefund).not.toHaveBeenCalled();
  });

  test('a network error with no status code is also an unknown outcome, never a rollback', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue(new Error('ETIMEDOUT'));
    rz.findRecentRefund.mockRejectedValue(new Error('still down'));
    await expect(svc.refund('e1', 'a1', 'ip')).rejects.toMatchObject({ statusCode: 502, data: { code: 'REFUND_UNCONFIRMED' } });
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'HELD' }) }));
  });

  test('NO ANSWER but Razorpay lists the refund: it is recorded as a normal refund', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue(new Error('ETIMEDOUT'));
    rz.findRecentRefund.mockResolvedValue({ id: 'rfnd_lost', amount: 5_000_000 });
    const out = await svc.refund('e1', 'a1', 'ip');
    expect(rz.findRecentRefund).toHaveBeenCalledWith('pay_1', 5_000_000, expect.any(Number), []);
    expect(out.razorpayRefundId).toBe('rfnd_lost');
    expect(ledger.onRefund).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ refundId: 'rfnd_lost' }));
  });

  test('the audit trail or the notice being down never hides the refund error or the rollback', async () => {
    createAuditLog.mockRejectedValue(new Error('db down'));
    notifyAdmins.mockImplementation(() => { throw new Error('boom'); });
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    rz.refundPayment.mockRejectedValue({ statusCode: 400, error: { description: 'invalid request sent' } });
    await expect(svc.refund('e1', null, null, { actorType: 'SYSTEM' })).rejects.toMatchObject({ data: { code: 'RAZORPAY_BALANCE_LOW' } });
    expect(prisma.escrowTransaction.updateMany).toHaveBeenCalledWith({ where: { id: 'e1', status: 'REFUNDED', refundIds: { isEmpty: true } }, data: { status: 'HELD', refundedAt: null } });
  });

  test('a buyer cancel after the free window keeps the cancellation charge', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held({ heldAt: new Date(Date.now() - 49 * 3600 * 1000) }));
    const out = await svc.refund('e1', 'b1', 'ip', { reason: 'BUYER_CANCEL', actorType: 'BUYER' });
    expect(rz.refundPayment).toHaveBeenCalledWith('pay_1', 5_000_000 - 299_900);
    expect(out.cancellationChargePaise).toBe(299_900);
  });

  test('a buyer cancel inside the free window returns the whole token', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held({ heldAt: new Date(Date.now() - 3600 * 1000) }));
    await svc.refund('e1', 'b1', 'ip', { reason: 'BUYER_CANCEL', actorType: 'BUYER' });
    expect(rz.refundPayment).toHaveBeenCalledWith('pay_1', 5_000_000);
  });

  test('once the allocation letter is verified a buyer cancel is refused, even inside the window', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    prisma.lead.findUnique.mockResolvedValue({ allocationLetterUrl: 'u', allocationLetterVerifiedAt: new Date() });
    await expect(svc.refund('e1', 'b1', 'ip', { reason: 'BUYER_CANCEL', actorType: 'BUYER' })).rejects.toMatchObject({ statusCode: 409, data: { code: 'NOT_REFUNDABLE_AFTER_VERIFICATION' } });
    expect(rz.refundPayment).not.toHaveBeenCalled();
  });

  test('a dry run quotes and moves nothing', async () => {
    prisma.escrowTransaction.findUnique.mockResolvedValue(held());
    const q = await svc.refund('e1', 'a1', 'ip', { dryRun: true });
    expect(q.refundPaise).toBe(5_000_000);
    expect(prisma.escrowTransaction.updateMany).not.toHaveBeenCalled();
    expect(rz.refundPayment).not.toHaveBeenCalled();
  });
});
