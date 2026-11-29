// Security audit run-2 (28 Nov 2026), users.tickets.photo-links-not-own-uploads. Buyer ticket photos accepted any link on our
// bucket, and every answer signs private bucket links, so a buyer could attach someone's KYC file and read it back signed.
process.env.AWS_S3_BUCKET = 'test-bucket';
process.env.AWS_REGION = 'ap-south-2';

jest.mock('../../src/lib/prisma', () => {
  const models = {};
  return new Proxy({}, {
    get(_t, model) {
      if (typeof model !== 'string' || model === '__esModule' || model === 'then') return undefined;
      if (model.startsWith('$')) { models[model] = models[model] || jest.fn(); return models[model]; }
      models[model] = models[model] || new Proxy({}, { get(m, fn) { if (typeof fn !== 'string') return undefined; m[fn] = m[fn] || jest.fn(); return m[fn]; } });
      return models[model];
    },
  });
});
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn(), createNotification: jest.fn(), broadcastNotification: jest.fn() }));
jest.mock('../../src/lib/wati', () => ({ sendWelcomeWhatsApp: jest.fn(), notifyUser: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const notifications = require('../../src/lib/notifications');
const users = require('../../src/modules/users/users.service');
const { raiseTicketSchema, ticketCommentSchema } = require('../../src/modules/users/users.validator');

const host = 'https://test-bucket.s3.ap-south-2.amazonaws.com';
const ticketUpload = `${host}/tickets/11111111-2222-3333-4444-555555555555.jpg`;
const publicImage = `${host}/properties/a1.jpg`;
const others = [
  `${host}/kyc/aaaa.pdf`,
  `${host}/documents/bbbb.pdf`,
  `${host}/visits/cccc.jpg`,
  `${host}/partners/tax-invoices/dddd.pdf`,
  `${host}/properties/documents/eeee.pdf`,
  `${host}/onboarding/ffff.pdf`,
  `${host}/tickets/../kyc/aaaa.pdf`,
  `${host}/tickets%2F..%2Fkyc%2Faaaa.pdf`,
  `${host}/tickets/sub/aaaa.pdf`,
  `${host}/kyc/aaaa.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=deadbeef`,
];
const ticketBody = (photos) => ({ subject: 'Leaking tap', description: 'Kitchen tap leaks at night', photos });

beforeEach(() => {
  jest.resetAllMocks();
  notifications.notifyAdmins.mockResolvedValue({});
  prisma.serviceTicket.findFirst.mockResolvedValue({ id: 't1', subject: 's' });
  prisma.serviceTicket.create.mockImplementation(({ data }) => Promise.resolve({ id: 't1', priority: 'NORMAL', ...data }));
  prisma.ticketComment.count.mockResolvedValue(0);
  prisma.ticketComment.create.mockImplementation(({ data }) => Promise.resolve({ id: 'c1', ...data }));
});

describe('users.tickets.photo-links-not-own-uploads', () => {
  test.each(others)('raiseTicket refuses a private link outside tickets/: %s', async (link) => {
    await expect(users.raiseTicket('u1', undefined, ticketBody([link]))).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.serviceTicket.create).not.toHaveBeenCalled();
  });

  test.each(others)('addTicketComment refuses a private link outside tickets/: %s', async (link) => {
    await expect(users.addTicketComment('u1', 't1', { text: 'see photo', photos: [ticketUpload, link] })).rejects.toMatchObject({ statusCode: 400 });
    expect(prisma.ticketComment.create).not.toHaveBeenCalled();
  });

  test.each(others)('the validators refuse it too: %s', (link) => {
    expect(raiseTicketSchema.safeParse(ticketBody([link])).success).toBe(false);
    expect(ticketCommentSchema.safeParse({ text: 'see photo', photos: [link] }).success).toBe(false);
  });

  test('control: a ticket upload and a public listing image still work', async () => {
    const photos = [ticketUpload, publicImage];
    expect(raiseTicketSchema.safeParse(ticketBody(photos)).success).toBe(true);
    expect(ticketCommentSchema.safeParse({ text: 'see photo', photos }).success).toBe(true);
    await expect(users.raiseTicket('u1', undefined, ticketBody(photos))).resolves.toMatchObject({ photos });
    await expect(users.addTicketComment('u1', 't1', { text: 'see photo', photos })).resolves.toMatchObject({ photos });
    await expect(users.addTicketComment('u1', 't1', { text: 'no photo' })).resolves.toMatchObject({ photos: [] });
  });

  test('control: links from another website are still refused', async () => {
    await expect(users.raiseTicket('u1', undefined, ticketBody(['https://evil.example/tickets/x.jpg']))).rejects.toMatchObject({ statusCode: 400 });
  });
});
