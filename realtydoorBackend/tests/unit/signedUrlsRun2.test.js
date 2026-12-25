// Security audit run-2 (28 Nov 2026):
// - realtydoorBackend:signedurls:late-json-after-timeout-unhandled-rejection: a handler answering after the read timeout's 503
//   made the signed-link wrapper reject (ERR_HTTP_HEADERS_SENT), and server.js stops the process on an unhandled rejection.
// - realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response: a private file link typed into a free-text or
//   free-link field came back signed, so an old or expired link could be renewed for ever.
process.env.AWS_S3_BUCKET = 'test-bucket';
process.env.AWS_REGION = 'ap-south-2';
process.env.AWS_ACCESS_KEY_ID = 'AKIATESTTESTTESTTEST';
process.env.AWS_SECRET_ACCESS_KEY = 'testsecrettestsecrettestsecret1234567890';

const mockWarn = jest.fn();
jest.mock('../../src/lib/logger', () => ({ warn: (...a) => mockWarn(...a), info: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const express = require('express');
const request = require('supertest');
const { signPrivateUrls, unsignRequestUrls, isPrivateFileLink } = require('../../src/lib/signedUrls');
const { requestTimeout } = require('../../src/middleware/requestTimeout');
const { success } = require('../../src/utils/ApiResponse');
const { updateProfileSchema } = require('../../src/modules/users/users.validator');
const { createPropertySchema, updatePropertySchema, constructionUpdateSchema } = require('../../src/modules/properties/properties.validator');
const { createProjectSchema, updateProjectSchema } = require('../../src/modules/projects/project.validator');

const host = 'https://test-bucket.s3.ap-south-2.amazonaws.com';
const plainKyc = `${host}/kyc/11111111-2222-3333-4444-555555555555.pdf`;
const expiredSigned = `${plainKyc}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20250101T000000Z&X-Amz-Expires=900&X-Amz-Signature=deadbeef&X-Amz-SignedHeaders=host`;
const recording = `${host}/call-recordings/2026-11/123456789.mp3`;
const projectDoc = `${host}/properties/documents/abc.pdf`;
const publicImage = `${host}/properties/a1.jpg`;
const flush = () => new Promise((r) => setTimeout(r, 20));
// Signing a private link is async. A fixed 20 ms is enough on a quiet machine but not on a loaded CI runner, so tests that expect
// an answer wait until it arrives (up to 2 s) instead of guessing.
const until = async (fn, ms = 2000) => { const end = Date.now() + ms; while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 5)); };

describe('signPrivateUrls never writes twice and never rejects', () => {
  let rejections;
  const onRejection = (e) => rejections.push(e);
  beforeEach(() => { rejections = []; mockWarn.mockClear(); process.on('unhandledRejection', onRejection); });
  afterEach(() => process.off('unhandledRejection', onRejection));

  const fakeRes = (json) => ({ headersSent: false, json });

  test('headers already sent: the original json is not called', async () => {
    const json = jest.fn();
    const res = fakeRes(json);
    signPrivateUrls({}, res, () => {});
    res.headersSent = true;
    res.json({ ok: true });
    await flush();
    expect(json).not.toHaveBeenCalled();
    expect(rejections).toEqual([]);
  });

  test('the original json throws: logged, nothing rejects', async () => {
    const res = fakeRes(() => { throw Object.assign(new Error('Cannot set headers after they are sent'), { code: 'ERR_HTTP_HEADERS_SENT' }); });
    signPrivateUrls({ originalUrl: '/api/x' }, res, () => {});
    res.json({ ok: true });
    await flush();
    expect(rejections).toEqual([]);
    expect(mockWarn).toHaveBeenCalledWith('[signedUrls] response not sent', expect.objectContaining({ error: expect.stringContaining('headers') }));
  });

  test('a handler answering after the read timeout gets dropped, the client keeps the 503', async () => {
    const app = express();
    const router = express.Router();
    router.use(signPrivateUrls, unsignRequestUrls);
    router.get('/slow', (req, res) => { setTimeout(() => success(res, { id: 'p1' }), 150); });
    app.use('/api', requestTimeout(50), router);
    const res = await request(app).get('/api/slow');
    expect(res.status).toBe(503);
    await new Promise((r) => setTimeout(r, 250));
    expect(rejections).toEqual([]);
  });

  test('control: an ordinary answer is sent once, with private links signed', async () => {
    const json = jest.fn();
    const res = fakeRes(json);
    signPrivateUrls({}, res, () => {});
    res.json({ doc: plainKyc, img: publicImage });
    await until(() => json.mock.calls.length > 0);
    await flush(); // then give a (wrong) second write a moment to show up, so "sent once" still means once
    expect(json).toHaveBeenCalledTimes(1);
    expect(json.mock.calls[0][0].doc).toContain('X-Amz-Signature=');
    expect(json.mock.calls[0][0].img).toBe(publicImage);
  });
});

describe('private file links are refused in typed-in fields', () => {
  test.each([plainKyc, expiredSigned, recording, projectDoc])('isPrivateFileLink(%s)', (u) => expect(isPrivateFileLink(u)).toBe(true));
  test.each([publicImage, 'https://example.com/plan.pdf', '12 MG Road, Bengaluru', null])('not private: %s', (u) => expect(isPrivateFileLink(u)).toBe(false));

  test.each([plainKyc, expiredSigned, recording])('profile address %s is refused', (u) => {
    expect(updateProfileSchema.safeParse({ address: u }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ name: u }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ city: u }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ budget: u }).success).toBe(false);
    expect(updateProfileSchema.safeParse({ bhk: [u] }).success).toBe(false);
  });
  test('control: an ordinary profile still saves', () => {
    expect(updateProfileSchema.safeParse({ name: 'Asha Rao', address: '12 MG Road, Bengaluru', city: 'Bengaluru', budget: '1-2 Cr', bhk: ['2'] }).success).toBe(true);
  });

  const base = {
    title: 'Two bedroom flat in Indiranagar', description: 'A bright flat close to the metro with two balconies.',
    propertyType: 'FLAT', listingType: 'SALE', price: 9000000, bhk: 2,
    address: '12 MG Road', locality: 'Indiranagar', city: 'Bengaluru', state: 'Karnataka', pincode: '560038',
  };
  test.each(['floorPlanUrl', 'virtualTourUrl', 'videoUrl', 'loanNocUrl', 'mapLink'])('listing %s refuses a private link (create and update)', (field) => {
    for (const u of [plainKyc, expiredSigned]) {
      expect(updatePropertySchema.safeParse({ [field]: u }).success).toBe(false);
      const c = createPropertySchema.safeParse({ ...base, [field]: u });
      expect(c.success).toBe(false);
      expect(c.error.issues.some((i) => i.path[0] === field)).toBe(true);
    }
  });
  test('control: ordinary listing links still save, and can be cleared', () => {
    expect(updatePropertySchema.safeParse({ floorPlanUrl: publicImage, virtualTourUrl: 'https://my.matterport.com/show/?m=abc', videoUrl: 'https://youtu.be/x', loanNocUrl: 'https://example.com/noc.pdf' }).success).toBe(true);
    expect(updatePropertySchema.safeParse({ floorPlanUrl: null, loanNocUrl: null }).success).toBe(true);
  });

  test('construction mediaUrls refuse a private link', () => {
    expect(constructionUpdateSchema.safeParse({ milestoneTitle: 'Slab 5', mediaUrls: [publicImage, plainKyc] }).success).toBe(false);
    expect(constructionUpdateSchema.safeParse({ milestoneTitle: 'Slab 5', mediaUrls: [publicImage] }).success).toBe(true);
  });

  const project = {
    title: 'Green Acres Phase 2', description: 'Sixty homes on a quiet road near the lake.', address: '1 Lake Road',
    locality: 'Whitefield', city: 'Bengaluru', state: 'Karnataka', pincode: '560066',
  };
  test.each(['approvedPlanUrl', 'commencementCertificateUrl', 'landTitleDocUrl'])('new project refuses a private %s', (field) => {
    expect(createProjectSchema.safeParse({ ...project, [field]: plainKyc }).success).toBe(false);
    expect(createProjectSchema.safeParse({ ...project, [field]: 'https://example.com/plan.pdf' }).success).toBe(true);
  });
  test('project edit drops a private approval link (stored one stays), keeps the rest', () => {
    const out = updateProjectSchema.parse({ ...project, title: 'Green Acres Phase Two', approvedPlanUrl: projectDoc, landTitleDocUrl: expiredSigned, commencementCertificateUrl: 'https://example.com/cc.pdf' });
    expect(out.title).toBe('Green Acres Phase Two');
    expect('approvedPlanUrl' in out).toBe(false);
    expect('landTitleDocUrl' in out).toBe(false);
    expect(out.commencementCertificateUrl).toBe('https://example.com/cc.pdf');
  });
  test('project edit with only a private link has nothing to save', () => {
    expect(updateProjectSchema.safeParse({ approvedPlanUrl: plainKyc }).success).toBe(false);
  });
});

describe('other typed text in users.validator refuses a whole private link', () => {
  const v = require('../../src/modules/users/users.validator');
  test.each([
    ['raiseTicketSchema', { subject: plainKyc, description: 'Tap is leaking' }],
    ['raiseTicketSchema', { subject: 'Leaking tap', description: plainKyc }],
    ['ticketCommentSchema', { text: expiredSigned }],
    ['reopenTicketSchema', { reason: recording }],
    ['verifyTicketSchema', { vendorRatingComment: plainKyc }],
    ['requestVideoTourSchema', { propertyId: '507f1f77bcf86cd799439011', userNote: plainKyc }],
    ['raiseDisputeSchema', { type: 'LEAD', referenceId: '507f1f77bcf86cd799439011', reason: 'Wrong charge', description: plainKyc }],
    ['rateLeadSchema', { rating: 4, comment: plainKyc }],
    ['cancelLeadSchema', { reason: plainKyc, reasonLabel: 'Other' }],
    ['requestDeletionSchema', { confirm: true, reason: plainKyc }],
  ])('%s refuses %j', (name, body) => expect(v[name].safeParse(body).success).toBe(false));
  test('control: ordinary text still passes, and ticket photos are left alone', () => {
    expect(v.raiseTicketSchema.safeParse({ subject: 'Leaking tap', description: 'Kitchen tap leaks at night', photos: [`${host}/tickets/aaaaaaaaaaaaaaaaaaaaaaaa/a.png`] }).success).toBe(true);
    expect(v.ticketCommentSchema.safeParse({ text: 'See https://example.com/a for the plumber' }).success).toBe(true);
  });
});
