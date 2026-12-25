globalThis.__ALLOW_TEST_SENDS__ = true; // the transport is mocked in this file, so the send path may run (see lib/email.js, lib/wati.js)
// Security audit run-2 (28 Nov 2026), finding wati-log-persists-otp-parameters: one-time codes (sign-in, site visit, commission voucher)
// were stored in the WhatsApp delivery log and chat thread and returned to CONTENT / LEADS staff, who could then sign in as a buyer or
// partner. Codes must now be hidden when stored and when read; WATI itself still receives the real code.
jest.mock('../../src/lib/prisma', () => ({
  watiTemplate: { findUnique: jest.fn() },
  watiMessageLog: { create: jest.fn(), findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
  whatsAppMessage: { create: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  lead: { findFirst: jest.fn(), findUnique: jest.fn() },
}));
jest.mock('../../src/lib/notificationGate', () => ({ canSend: () => true, CATEGORIES: { TRANSACTIONAL: 'TRANSACTIONAL' } }));
const mockPost = jest.fn();
jest.mock('axios', () => ({ create: () => ({ post: (...a) => mockPost(...a) }) }));
jest.mock('../../src/modules/wati/watiImport.service', () => ({ liveMessages: jest.fn(), recentChats: jest.fn() }));
jest.mock('../../src/lib/notifications', () => ({ createNotification: jest.fn(), notifyAdmins: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const wati = require('../../src/lib/wati');
const watiService = require('../../src/modules/wati/wati.service');
const inbox = require('../../src/modules/wati/whatsappInbox.service');
const { liveMessages } = require('../../src/modules/wati/watiImport.service');
const { toRow } = jest.requireActual('../../src/modules/wati/watiImport.service');
const { isCodeTemplate, maskCodeDigits, HIDDEN } = require('../../src/lib/codeTemplates');

const CODE = '662875';
const containsCode = (v) => JSON.stringify(v).includes(CODE);

beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.WATI_ALLOWED_NUMBERS;
  mockPost.mockResolvedValue({ data: { id: 'wm-1' } });
  prisma.watiTemplate.findUnique.mockResolvedValue({ body: '{{1}} is your verification code. For your security, do not share this code.' });
  prisma.watiMessageLog.create.mockImplementation(async ({ data }) => ({ id: 'log1', ...data }));
  prisma.whatsAppMessage.create.mockResolvedValue({});
});

describe('code templates', () => {
  test('known and versioned code templates are recognised; ordinary ones are not', () => {
    for (const n of ['phone_verification_otp', 'site_visit_otp', 'commission_voucher_code', 'site_visit_otp_v2']) expect(isCodeTemplate(n)).toBe(true);
    for (const n of ['buyer_feedback_request_v3', 'visit_reminder_v3', 'lead_assigned_notice', null]) expect(isCodeTemplate(n)).toBe(false);
  });
  test('code wording hides the digits; a pincode in an ordinary chat is kept', () => {
    expect(maskCodeDigits(`${CODE} is your verification code.`)).toBe(`${HIDDEN} is your verification code.`);
    expect(maskCodeDigits('Your OTP is 4821')).toBe(`Your OTP is ${HIDDEN}`);
    expect(maskCodeDigits('My pin code is 560001')).toBe('My pin code is 560001');
  });
});

describe('storing a send', () => {
  test.each([
    ['sign-in code', () => wati.sendPhoneVerificationOtp('+919111111112', CODE)],
    ['site-visit code', () => wati.sendSiteVisitOtp('+919111111112', CODE)],
    ['voucher code', () => wati.sendVoucherOtp('+919111111112', CODE, 'V-1')],
  ])('%s: WATI gets the code, the log and the chat thread do not', async (_, send) => {
    await send();
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(containsCode(mockPost.mock.calls[0][1])).toBe(true); // the buyer still receives it
    expect(containsCode(prisma.watiMessageLog.create.mock.calls[0][0].data)).toBe(false);
    expect(containsCode(prisma.whatsAppMessage.create.mock.calls[0][0].data)).toBe(false);
  });

  test('a failed send is logged without the code too', async () => {
    mockPost.mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 500, data: {} } }));
    await wati.sendPhoneVerificationOtp('+919111111112', CODE).catch(() => null);
    expect(prisma.watiMessageLog.create).toHaveBeenCalled();
    expect(containsCode(prisma.watiMessageLog.create.mock.calls[0][0].data)).toBe(false);
  });

  test('an ordinary template keeps its values', async () => {
    await wati.sendBuyerFeedbackRequest('+919111111112', 'Ravi');
    expect(JSON.stringify(prisma.watiMessageLog.create.mock.calls[0][0].data)).toContain('Ravi');
  });
});

describe('reading rows stored before the fix', () => {
  const oldLog = { id: 'log1', templateName: 'phone_verification_otp', recipientPhone: '+919111111112', parameters: { 1: CODE }, renderedText: `${CODE} is your verification code.`, messageId: 'wm-1' };
  const oldMsg = { id: 'm1', templateName: 'phone_verification_otp', text: `${CODE} is your verification code.`, parameters: { 1: CODE }, watiMessageId: 'wm-1', leadId: null };

  test('delivery log list (GET /admin/wati/messages)', async () => {
    prisma.watiMessageLog.findMany.mockResolvedValue([oldLog]);
    prisma.watiMessageLog.count.mockResolvedValue(1);
    expect(containsCode(await watiService.listMessages({}, 0, 20))).toBe(false);
  });

  test('delivery log detail and chat message detail', async () => {
    prisma.watiMessageLog.findUnique.mockResolvedValue(oldLog);
    prisma.whatsAppMessage.findFirst.mockResolvedValue(oldMsg);
    expect(containsCode(await inbox.getLogDetail('log1'))).toBe(false);
    prisma.whatsAppMessage.findUnique.mockResolvedValue(oldMsg);
    prisma.watiMessageLog.findFirst.mockResolvedValue(oldLog);
    expect(containsCode(await inbox.getMessageDetail('m1'))).toBe(false);
  });

  test('chat thread, stored and live from WATI (no template name)', async () => {
    const env = { ...process.env };
    delete process.env.WATI_API_ENDPOINT; delete process.env.WATI_ACCESS_TOKEN;
    prisma.whatsAppMessage.findMany.mockResolvedValue([oldMsg]);
    expect(containsCode(await inbox.getThread('919111111112'))).toBe(false);

    process.env.WATI_API_ENDPOINT = 'https://wati.test'; process.env.WATI_ACCESS_TOKEN = 'dummy';
    liveMessages.mockResolvedValue([{ direction: 'OUT', kind: 'TEMPLATE', text: `${CODE} is your verification code.`, watiMessageId: 'wm-9', at: new Date() }]);
    prisma.whatsAppMessage.findMany.mockResolvedValue([]);
    expect(containsCode(await inbox.getThread('919111111112'))).toBe(false);
    Object.assign(process.env, env);
    if (!env.WATI_API_ENDPOINT) delete process.env.WATI_API_ENDPOINT;
    if (!env.WATI_ACCESS_TOKEN) delete process.env.WATI_ACCESS_TOKEN;
  });

  test('importing WATI history stores code messages with the digits hidden', () => {
    const row = toRow({ text: `${CODE} is your verification code.`, owner: true, id: 'w1', created: '2026-11-28T10:00:00Z' }, '+919111111112');
    expect(containsCode(row)).toBe(false);
  });
});
