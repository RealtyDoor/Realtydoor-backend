// Security audit run-2, gaps found by the independent review of the first fixes (29 Nov 2026).
jest.mock('../../src/lib/prisma', () => ({
  lead: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  user: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  userDocument: { findUnique: jest.fn(), update: jest.fn() },
  escrowTransaction: { findFirst: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  userSubscription: { findFirst: jest.fn() },
  webhookEvent: { create: jest.fn(), findUnique: jest.fn(), updateMany: jest.fn() },
  whatsAppMessage: { findFirst: jest.fn(), create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
  watiMessageLog: { findFirst: jest.fn() },
  leadNote: { create: jest.fn() },
  notification: { findFirst: jest.fn() },
}));
jest.mock('../../src/lib/razorpay', () => ({ verifyWebhookSignature: jest.fn(() => true) }));
jest.mock('../../src/modules/escrow/escrow.service', () => ({ confirmPayment: jest.fn() }));
jest.mock('../../src/modules/services/services.service', () => ({ activateSubscription: jest.fn() }));
jest.mock('../../src/lib/notifications', () => ({ createNotification: jest.fn().mockResolvedValue(), broadcastNotification: jest.fn().mockResolvedValue(), notifyAdmins: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue() }));
jest.mock('../../src/modules/money/ledger.service', () => ({ onRefund: jest.fn().mockResolvedValue(), onPayoutStatus: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/wati', () => ({ notifyUser: jest.fn() }));
jest.mock('../../src/lib/email', () => ({}));

const prisma = require('../../src/lib/prisma');
const ledger = require('../../src/modules/money/ledger.service');

beforeEach(() => jest.clearAllMocks());

describe('a partial refund whose answer was lost is counted once', () => {
  const { razorpay } = require('../../src/modules/webhooks/webhooks.controller');
  const call = (body) => {
    const req = { headers: { 'x-razorpay-signature': 's', 'x-razorpay-event-id': 'evt' }, rawBody: Buffer.from('{}'), body };
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
    return razorpay(req, res).then(() => res);
  };
  test('refund.created for the marked amount records the id only, without adding the amount again', async () => {
    prisma.webhookEvent.create.mockResolvedValue({});
    prisma.webhookEvent.updateMany.mockResolvedValue({ count: 1 });
    prisma.userSubscription.findFirst.mockResolvedValue(null);
    prisma.escrowTransaction.findFirst.mockResolvedValue({ id: 'e1', status: 'PARTIALLY_REFUNDED', amount: 100000, buyerId: 'b1', leadId: 'l1', refundIds: [], refundedAmountPaise: 3_000_000, unconfirmedRefundPaise: 3_000_000, refundReason: 'ADMIN_PARTIAL' });
    prisma.escrowTransaction.updateMany.mockResolvedValue({ count: 1 });
    const res = await call({ event: 'refund.created', payload: { refund: { entity: { id: 'rfnd_A', payment_id: 'pay_1', amount: 3_000_000 } } } });
    expect(res.statusCode).toBe(200);
    const writes = prisma.escrowTransaction.updateMany.mock.calls.map((c) => c[0]);
    expect(writes).toHaveLength(1);
    expect(writes[0].data).toEqual({ refundIds: { push: 'rfnd_A' }, razorpayRefundId: 'rfnd_A', unconfirmedRefundPaise: null });
    expect(JSON.stringify(writes)).not.toContain('increment');
    expect(ledger.onRefund).toHaveBeenCalledTimes(1);
  });
});

describe('the live site-visit code', () => {
  const admin = require('../../src/modules/admin/admin.service');
  const lead = { id: 'l1', siteVisitOTP: '482913', ownerStaffId: null, buyerId: null, escrowTransactions: [] };
  test('only an unrestricted admin sees it on the lead page', async () => {
    prisma.lead.findUnique.mockResolvedValue({ ...lead });
    const full = await admin.getLeadById('l1', { role: 'ADMIN', staffRole: null });
    expect(full.siteVisitOTP).toBe('482913');
    prisma.lead.findUnique.mockResolvedValue({ ...lead });
    const limited = await admin.getLeadById('l1', { role: 'ADMIN', staffRole: 'SUPPORT', adminPermissions: ['LEADS'] });
    expect(limited.siteVisitOTP).toBeNull();
    expect(limited.visitCodeHidden).toBe(true);
  });
});

describe('reviewing a document of a deleted account', () => {
  const admin = require('../../src/modules/admin/admin.service');
  test('is refused and hands out no file link', async () => {
    prisma.userDocument.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', status: 'PENDING_REVIEW', fileUrl: 'https://x/documents/a.pdf' });
    prisma.user.findUnique.mockResolvedValue({ deletedAt: new Date() });
    await expect(admin.adminVerifyDocument('d1', 'APPROVE', null, 'a1')).rejects.toMatchObject({ statusCode: 409, data: { code: 'OWNER_DELETED' } });
    expect(prisma.userDocument.update).not.toHaveBeenCalled();
  });
  test('a live account still gets reviewed (control)', async () => {
    prisma.userDocument.findUnique.mockResolvedValue({ id: 'd1', userId: 'u1', status: 'PENDING_REVIEW', documentType: 'PAN_CARD' });
    prisma.user.findUnique.mockResolvedValue({ deletedAt: null });
    prisma.userDocument.update.mockResolvedValue({ id: 'd1', status: 'APPROVED' });
    await expect(admin.adminVerifyDocument('d1', 'APPROVE', null, 'a1')).resolves.toMatchObject({ status: 'APPROVED' });
  });
});

describe('video tour link on admin edit (audit run-2)', () => {
  const admin = require('../../src/modules/admin/admin.service');
  const host = 'https://dummy-bucket.s3.ap-south-1.amazonaws.com';
  beforeAll(() => { process.env.AWS_S3_BUCKET = 'dummy-bucket'; process.env.AWS_REGION = 'ap-south-1'; });
  beforeEach(() => {
    prisma.videoTourRequest = { findUnique: jest.fn(), update: jest.fn(async ({ data }) => ({ id: 'v1', ...data })) };
    prisma.property = { ...(prisma.property || {}), findUnique: jest.fn(async () => ({ title: 'Flat' })) };
  });
  test('sending back the stored video link changes nothing (no re-sign path, no re-completion)', async () => {
    prisma.videoTourRequest.findUnique.mockResolvedValue({ id: 'v1', userId: 'u1', status: 'COMPLETED', videoUrl: `${host}/video-tours/a.mp4` });
    await admin.updateVideoTour('v1', { videoUrl: `${host}/video-tours/a.mp4?X-Amz-Signature=x&X-Amz-Date=1`, adminNote: 'note' });
    expect(prisma.videoTourRequest.update.mock.calls[0][0].data).toEqual({ adminNote: 'note' });
  });
  test('another private file link is refused; a new video-tours upload is accepted', async () => {
    prisma.videoTourRequest.findUnique.mockResolvedValue({ id: 'v1', userId: 'u1', status: 'ASSIGNED', videoUrl: null });
    await expect(admin.updateVideoTour('v1', { videoUrl: `${host}/kyc/x.pdf` })).rejects.toMatchObject({ statusCode: 400 });
    await expect(admin.updateVideoTour('v1', { videoUrl: `${host}/video-tours/b.mp4` })).resolves.toMatchObject({ videoUrl: `${host}/video-tours/b.mp4` });
  });
});
