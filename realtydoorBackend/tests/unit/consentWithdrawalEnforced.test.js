// Security audit run-2 (28 Nov 2026), users/consent-withdrawal-all-not-enforced.
// After "withdraw consent" with scope ALL, no non-transactional WhatsApp or email may go to that buyer; transactional still goes.
jest.mock('../../src/lib/prisma', () => ({
  user: { findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  lead: { findMany: jest.fn(), updateMany: jest.fn() },
}));
jest.mock('../../src/lib/wati', () => ({ sendBuyerFeedbackRequest: jest.fn(), sendWelcomeWhatsApp: jest.fn(), notifyUser: jest.fn() }));
jest.mock('../../src/lib/privacyAuditLog', () => ({ createPrivacyAuditLog: jest.fn() }));
jest.mock('../../src/lib/accountDeletion', () => ({ getMoneyInFlightReasons: jest.fn(async () => []), revokeAllSessions: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const wati = require('../../src/lib/wati');
const { canSend, CATEGORIES } = require('../../src/lib/notificationGate');

function capture(modulePath) {
  let cb;
  jest.isolateModules(() => {
    jest.doMock('node-cron', () => ({ schedule: (_e, fn) => { cb = fn; } }));
    require(modulePath).start();
  });
  return cb;
}

describe('canSend', () => {
  const on = { notifWhatsapp: true, notifEmail: true, marketingOptIn: true };
  test.each(['consentWithdrawnAt', 'deletionRequestedAt', 'deletedAt'])('refuses non-transactional sends once %s is set', (f) => {
    const user = { ...on, [f]: new Date() };
    expect(canSend({ user, channel: 'WHATSAPP' })).toBe(false);
    expect(canSend({ user, channel: 'EMAIL', category: CATEGORIES.OPERATIONAL })).toBe(false);
    expect(canSend({ user, channel: 'WHATSAPP', category: CATEGORIES.MARKETING })).toBe(false);
    expect(canSend({ user, channel: 'EMAIL', category: CATEGORIES.TRANSACTIONAL })).toBe(true);
  });
  test('control: an ordinary buyer with switches on still gets messages', () => {
    expect(canSend({ user: { ...on, consentWithdrawnAt: null, deletionRequestedAt: null }, channel: 'WHATSAPP' })).toBe(true);
    expect(canSend({ user: { ...on, marketingOptIn: true }, channel: 'WHATSAPP', category: CATEGORIES.MARKETING })).toBe(true);
  });
});

describe('withdrawConsent scope ALL', () => {
  beforeEach(() => jest.clearAllMocks());
  test('turns off marketing, WhatsApp and email switches', async () => {
    const { withdrawConsent } = require('../../src/modules/users/users.service');
    prisma.user.findUnique.mockResolvedValue({ id: 'u1', clerkId: null, deletedAt: null });
    prisma.user.update.mockImplementation(async ({ data }) => ({ id: 'u1', ...data }));
    await withdrawConsent('u1', 'ALL');
    const first = prisma.user.update.mock.calls[0][0].data;
    expect(first).toMatchObject({ marketingOptIn: false, marketingOptInAt: null, notifWhatsapp: false, notifEmail: false });
    expect(first.consentWithdrawnAt).toBeInstanceOf(Date);
  });
});

describe.each([
  ['../../src/jobs/whatsappFeedback'],
  ['../../src/jobs/stillDecidingFollowup'],
])('%s skips buyers who withdrew or asked for deletion', (mod) => {
  beforeEach(() => {
    jest.clearAllMocks();
    prisma.lead.updateMany.mockResolvedValue({ count: 1 });
    wati.sendBuyerFeedbackRequest.mockResolvedValue({});
  });
  const leads = [
    { id: 'L1', buyerId: 'u1', buyerPhone: '+919800000001', assignedPartner: { name: 'P' } }, // withdrawn, by buyerId
    { id: 'L2', buyerId: null, buyerPhone: '+919800000002', assignedPartner: { name: 'P' } }, // typed-in lead, withdrawn by phone
    { id: 'L3', buyerId: 'u3', buyerPhone: '+919800000003', assignedPartner: { name: 'P' } }, // control: ordinary buyer
  ];
  test('only the ordinary buyer is messaged', async () => {
    const run = capture(mod);
    prisma.lead.findMany.mockResolvedValue(leads);
    prisma.user.findMany.mockResolvedValue([{ id: 'u1', phone: '+919800000001' }, { id: 'u2', phone: '+919800000002' }]);
    await run();
    expect(wati.sendBuyerFeedbackRequest).toHaveBeenCalledTimes(1);
    expect(wati.sendBuyerFeedbackRequest.mock.calls[0][0]).toBe('+919800000003');
    // the claim is only written for the lead that is sent
    expect(prisma.lead.updateMany.mock.calls.map((c) => JSON.stringify(c[0].where))).toEqual([expect.stringContaining('L3')]);
    const where = JSON.stringify(prisma.user.findMany.mock.calls[0][0].where);
    expect(where).toMatch(/consentWithdrawnAt/);
    expect(where).toMatch(/deletionRequestedAt/);
  });
  test('if the check fails nothing is sent', async () => {
    const run = capture(mod);
    prisma.lead.findMany.mockResolvedValue(leads);
    prisma.user.findMany.mockRejectedValue(new Error('db down'));
    await run();
    expect(wati.sendBuyerFeedbackRequest).not.toHaveBeenCalled();
  });
});
