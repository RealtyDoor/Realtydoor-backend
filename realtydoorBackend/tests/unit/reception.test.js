// Reception desk (23 Nov 2026): recording site visits.
jest.mock('../../src/lib/prisma', () => ({
  lead: { findMany: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn() },
  receptionVisit: { create: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  leadNote: { create: jest.fn() },
  project: { findMany: jest.fn() },
  property: { findMany: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn(() => Promise.resolve()) }));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn(() => Promise.resolve()), createNotification: jest.fn(() => Promise.resolve({})) }));
jest.mock('../../src/lib/wati', () => ({ notifyUser: jest.fn(() => Promise.resolve(null)) }));
jest.mock('../../src/modules/leads/leads.service', () => ({ completeVisitWithCode: jest.fn() }));
jest.mock('../../src/modules/admin/admin.service', () => ({ createLead: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const { createAuditLog } = require('../../src/lib/auditLog');
const { notifyAdmins, createNotification } = require('../../src/lib/notifications');
const wati = require('../../src/lib/wati');
const leads = require('../../src/modules/leads/leads.service');
const admin = require('../../src/modules/admin/admin.service');
const svc = require('../../src/modules/reception/reception.service');
const { recordVisitSchema } = require('../../src/modules/reception/reception.validator');

const ID = '6afca91c6717f382bd10fc4c';
const staff = { id: '6afca91c6717f382bd10aaaa', name: 'Asha Reception', role: 'ADMIN', staffRole: 'RECEPTION', adminPermissions: ['RECEPTION'] };
const lead = (over = {}) => ({
  id: ID, refCode: 'RD-L-000200', buyerName: 'Ravi', buyerPhone: '+919876543210', status: 'SITE_VISIT_SCHEDULED',
  siteVisitScheduledAt: new Date(), otpLockedUntil: null, assignedPartnerId: 'p1', propertyInterest: null, doNotContactAt: null,
  property: { title: 'Vrunda City' }, assignedPartner: { name: 'Anil', companyName: 'Anil Realty' }, ...over,
});
const base = { leadId: ID, hostedByType: 'ASSIGNED_PARTNER', photoConsent: true };
const PHOTO = ['https://bucket/visits/a.jpg'];

beforeEach(() => {
  jest.clearAllMocks();
  prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: 'rv1', ...data }));
  prisma.leadNote.create.mockResolvedValue({});
});

describe('search', () => {
  test('returns masked cards only: last 4 digits, never the phone or the code', async () => {
    prisma.lead.findMany.mockResolvedValue([lead({ siteVisitOTP: '123456' })]);
    const [card] = await svc.searchLeads('Ravi');
    expect(card).toMatchObject({ buyerName: 'Ravi', phoneHint: '•••• 3210', broker: 'Anil Realty', property: 'Vrunda City' });
    expect(JSON.stringify(card)).not.toContain('9876543210');
    expect(card).not.toHaveProperty('siteVisitOTP');
    expect(prisma.lead.findMany.mock.calls[0][0].select).not.toHaveProperty('siteVisitOTP');
  });
  test('only booked visits, and a do-not-contact buyer is left out', async () => {
    prisma.lead.findMany.mockResolvedValue([lead(), lead({ id: 'x', doNotContactAt: new Date() })]);
    expect(await svc.searchLeads('3210')).toHaveLength(1);
    const where = prisma.lead.findMany.mock.calls[0][0].where;
    expect(where.status).toBe('SITE_VISIT_SCHEDULED');
    expect(where.OR).toEqual(expect.arrayContaining([{ buyerPhone: { endsWith: '3210' } }]));
  });
});

describe("today's expected visits (6 Dec 2026)", () => {
  test('booked visits in the IST day, masked, earliest first, with when reception last recorded each', async () => {
    const seenAt = new Date('2026-12-06T05:00:00Z');
    prisma.lead.findMany.mockResolvedValue([lead({ siteVisitOTP: '123456' }), lead({ id: 'b2', buyerPhone: '+919000001111' }), lead({ id: 'c3' })]);
    prisma.receptionVisit.findMany.mockResolvedValue([
      { id: 'r1', leadId: ID, visitedAt: seenAt, hostedByType: 'ASSIGNED_PARTNER' },
      { id: 'r3', leadId: 'c3', visitedAt: seenAt, checkedInAt: seenAt }, // checked in, not recorded yet
    ]);
    const now = new Date('2026-12-06T10:00:00Z'); // 15:30 IST
    const cards = await svc.expectedToday(now);
    const q = prisma.lead.findMany.mock.calls[0][0];
    expect(q.where.status).toBe('SITE_VISIT_SCHEDULED');
    expect(q.where.siteVisitScheduledAt).toEqual({ gte: new Date('2026-12-05T18:30:00Z'), lt: new Date('2026-12-06T18:30:00Z') });
    expect(q.orderBy).toEqual({ siteVisitScheduledAt: 'asc' });
    expect(q.select).not.toHaveProperty('siteVisitOTP');
    expect(cards[0]).toMatchObject({ id: ID, phoneHint: '•••• 3210', recordedAt: seenAt, deskStage: 'RECORDED', deskVisitId: 'r1' });
    expect(cards[1]).toMatchObject({ id: 'b2', recordedAt: null, deskStage: null, deskVisitId: null });
    expect(cards[2]).toMatchObject({ id: 'c3', recordedAt: null, deskStage: 'WAITING', deskVisitId: 'r3', checkedInAt: seenAt });
    expect(JSON.stringify(cards)).not.toContain('9876543210');
    expect(JSON.stringify(cards)).not.toContain('123456');
  });
  test('a do-not-contact buyer is left out, and an empty day makes no second query', async () => {
    prisma.lead.findMany.mockResolvedValue([lead({ doNotContactAt: new Date() })]);
    expect(await svc.expectedToday()).toEqual([]);
    expect(prisma.receptionVisit.findMany).not.toHaveBeenCalled();
  });
});

describe('check-in and check-out (6 Dec 2026)', () => {
  const VID = '6afca91c6717f382bd10bbbb';
  const now = new Date('2026-12-06T08:00:00Z'); // 13:30 IST

  test('check-in makes a waiting row with no host, photo or consent, notes the arrival, and alerts no admin', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findMany.mockResolvedValue([]);
    prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: VID, ...data }));
    const r = await svc.checkIn(staff, ID, '1.2.3.4', now);
    const data = prisma.receptionVisit.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ leadId: ID, checkedInAt: now, visitedAt: now, photoUrls: [], codeVerified: false, walkIn: false });
    expect(data).not.toHaveProperty('hostedByType');
    expect(data).not.toHaveProperty('photoConsentAt');
    expect(prisma.receptionVisit.create.mock.calls[0][0].select).not.toHaveProperty('ipAddress');
    expect(r).toMatchObject({ existing: false, visit: { stage: 'WAITING' } });
    expect(prisma.leadNote.create.mock.calls[0][0].data.text).toMatch(/arrived at reception at 1:30/);
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'VISIT_RECEPTION_CHECKIN' }));
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  test('check-in tells the assigned broker in the app (WhatsApp copy only once its template is live) and records when', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findMany.mockResolvedValue([]);
    prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: VID, ...data }));
    prisma.receptionVisit.update.mockResolvedValue({});
    const r = await svc.checkIn(staff, ID, null, now);
    expect(createNotification).toHaveBeenCalledWith(expect.objectContaining({ userId: 'p1', type: 'BUYER_ARRIVED', linkUrl: `/partners/leads/${ID}` }));
    expect(createNotification.mock.calls[0][0].message).toMatch(/Ravi \(RD-L-000200\) checked in at reception at 1:30/);
    expect(wati.notifyUser).toHaveBeenCalledWith('p1', 'partner_buyer_arrived', expect.objectContaining({ buyer_name: 'Ravi' }), expect.anything());
    expect(prisma.receptionVisit.update).toHaveBeenCalledWith({ where: { id: VID }, data: { brokerNotifiedAt: now } });
    expect(r.visit.brokerNotifiedAt).toEqual(now);
    expect(notifyAdmins).not.toHaveBeenCalled();
  });

  test('no broker assigned: nobody is told, the check-in still works', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead({ assignedPartnerId: null, assignedPartner: null }));
    prisma.receptionVisit.findMany.mockResolvedValue([]);
    prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: VID, ...data }));
    const r = await svc.checkIn(staff, ID, null, now);
    expect(createNotification).not.toHaveBeenCalled();
    expect(r.existing).toBe(false);
  });

  test('a failed alert does not undo the check-in', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findMany.mockResolvedValue([]);
    prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: VID, ...data }));
    createNotification.mockRejectedValueOnce(new Error('db down'));
    const r = await svc.checkIn(staff, ID, null, now);
    expect(r.existing).toBe(false);
    expect(r.visit.brokerNotifiedAt).toBeUndefined();
  });

  test('remind broker: only for a waiting buyer with a broker, at most every five minutes', async () => {
    const waiting = { id: VID, leadId: ID, buyerName: 'Ravi', visitedAt: now, checkedInAt: now, assignedPartnerId: 'p1', brokerNotifiedAt: now };
    prisma.receptionVisit.update.mockResolvedValue({});
    prisma.receptionVisit.findUnique.mockResolvedValue(waiting);
    await expect(svc.remindBroker(staff, VID, new Date(now.getTime() + 2 * 60_000))).rejects.toMatchObject({ data: { code: 'TOO_SOON' } });
    const later = new Date(now.getTime() + 6 * 60_000);
    const r = await svc.remindBroker(staff, VID, later);
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ brokerNotifiedAt: later, stage: 'WAITING' });
    expect(r).not.toHaveProperty('assignedPartnerId');
    prisma.receptionVisit.findUnique.mockResolvedValue({ ...waiting, assignedPartnerId: null });
    await expect(svc.remindBroker(staff, VID, later)).rejects.toMatchObject({ data: { code: 'NO_ASSIGNED_BROKER' } });
    prisma.receptionVisit.findUnique.mockResolvedValue({ ...waiting, hostedByType: 'ASSIGNED_PARTNER' });
    await expect(svc.remindBroker(staff, VID, later)).rejects.toMatchObject({ data: { code: 'NOT_WAITING' } });
    prisma.receptionVisit.findUnique.mockResolvedValue({ ...waiting, checkedOutAt: later });
    await expect(svc.remindBroker(staff, VID, later)).rejects.toMatchObject({ data: { code: 'NOT_WAITING' } });
  });

  test('a second tap while the buyer is still here returns the same row', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findMany.mockResolvedValue([{ id: VID, leadId: ID, visitedAt: now, checkedInAt: now }]);
    const r = await svc.checkIn(staff, ID, null, now);
    expect(r).toMatchObject({ existing: true, visit: { id: VID, stage: 'WAITING' } });
    expect(prisma.receptionVisit.create).not.toHaveBeenCalled();
  });

  test('after the buyer left, coming back the same day is a new check-in', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findMany.mockResolvedValue([{ id: VID, leadId: ID, visitedAt: now, checkedInAt: now, checkedOutAt: now }]);
    prisma.receptionVisit.create.mockImplementation(({ data }) => Promise.resolve({ id: 'new', ...data }));
    expect(await svc.checkIn(staff, ID, null, now)).toMatchObject({ existing: false });
  });

  test('only a booked, contactable buyer can be checked in', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead({ status: 'ASSIGNED' }));
    await expect(svc.checkIn(staff, ID, null, now)).rejects.toMatchObject({ statusCode: 409, data: { code: 'NOT_BOOKED' } });
    prisma.lead.findUnique.mockResolvedValue(lead({ doNotContactAt: new Date() }));
    await expect(svc.checkIn(staff, ID, null, now)).rejects.toMatchObject({ statusCode: 404 });
    prisma.lead.findUnique.mockResolvedValue(null);
    await expect(svc.checkIn(staff, ID, null, now)).rejects.toMatchObject({ statusCode: 404 });
  });

  test('recording the visit fills in the checked-in row (same code path and lock) instead of making a new one', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: new Date(Date.now() - 60_000), checkedInAt: new Date() });
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.update.mockImplementation(({ data }) => Promise.resolve({ id: VID, ...data }));
    const r = await svc.recordVisit(staff, { ...base, visitId: VID, code: '123456' }, PHOTO);
    expect(leads.completeVisitWithCode).toHaveBeenCalledTimes(1);
    expect(prisma.receptionVisit.create).not.toHaveBeenCalled();
    const upd = prisma.receptionVisit.update.mock.calls[0][0];
    expect(upd.where).toEqual({ id: VID });
    expect(upd.data).toMatchObject({ codeVerified: true, hostedByType: 'ASSIGNED_PARTNER', photoUrls: PHOTO });
    expect(upd.data.photoConsentAt).toBeInstanceOf(Date);
    expect(r.codeVerified).toBe(true);
  });

  test('a wrong code on a checked-in row saves nothing (the 3-try lock lives in completeVisitWithCode)', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: new Date(), checkedInAt: new Date() });
    prisma.lead.findUnique.mockResolvedValue(lead());
    leads.completeVisitWithCode.mockRejectedValueOnce(Object.assign(new Error('Incorrect OTP. 2 attempt(s) remaining.'), { statusCode: 400 }));
    await expect(svc.recordVisit(staff, { ...base, visitId: VID, code: '000000' }, PHOTO)).rejects.toThrow('Incorrect OTP');
    expect(prisma.receptionVisit.update).not.toHaveBeenCalled();
  });

  test('a checked-in row cannot be recorded twice, for another buyer, or when too old', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: new Date(), hostedByType: 'OTHER_PERSON' });
    await expect(svc.recordVisit(staff, { ...base, visitId: VID }, PHOTO)).rejects.toMatchObject({ statusCode: 409, data: { code: 'ALREADY_RECORDED' } });
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: 'aaaaaaaaaaaaaaaaaaaaaaaa', visitedAt: new Date() });
    await expect(svc.recordVisit(staff, { ...base, visitId: VID }, PHOTO)).rejects.toMatchObject({ data: { code: 'VISIT_MISMATCH' } });
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: new Date(Date.now() - 3 * 86_400_000) });
    await expect(svc.recordVisit(staff, { ...base, visitId: VID }, PHOTO)).rejects.toMatchObject({ data: { code: 'VISIT_TOO_OLD' } });
    prisma.receptionVisit.findUnique.mockResolvedValue(null);
    await expect(svc.recordVisit(staff, { ...base, visitId: VID }, PHOTO)).rejects.toMatchObject({ statusCode: 404 });
    expect(leads.completeVisitWithCode).not.toHaveBeenCalled();
  });

  test('check-out: once, guarded, by any receptionist; leaving unrecorded is noted on the lead', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: now, checkedInAt: now });
    prisma.receptionVisit.updateMany.mockResolvedValue({ count: 1 });
    const later = new Date(now.getTime() + 40 * 60_000);
    const r = await svc.checkOut({ ...staff, id: 'other', name: 'Bina' }, VID, null, later);
    expect(prisma.receptionVisit.updateMany.mock.calls[0][0].where).toMatchObject({ id: VID });
    expect(prisma.receptionVisit.updateMany.mock.calls[0][0].data).toEqual({ checkedOutAt: later, checkedOutByName: 'Bina' });
    expect(r).toMatchObject({ stage: 'LEFT', checkedOutByName: 'Bina' });
    expect(prisma.leadNote.create.mock.calls[0][0].data.text).toMatch(/without the visit being recorded/);
    prisma.receptionVisit.updateMany.mockResolvedValue({ count: 0 }); // someone else got there first
    await expect(svc.checkOut(staff, VID, null, later)).rejects.toMatchObject({ statusCode: 409 });
  });

  test('check-out is refused when already out or older than two days', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: now, checkedOutAt: now });
    await expect(svc.checkOut(staff, VID, null, now)).rejects.toMatchObject({ data: { code: 'ALREADY_LEFT' } });
    prisma.receptionVisit.findUnique.mockResolvedValue({ id: VID, leadId: ID, visitedAt: new Date(now.getTime() - 3 * 86_400_000) });
    await expect(svc.checkOut(staff, VID, null, now)).rejects.toMatchObject({ data: { code: 'VISIT_TOO_OLD' } });
    expect(prisma.receptionVisit.updateMany).not.toHaveBeenCalled();
  });

  test('the shared desk list hides phones, photos and IPs and gives each row a stage', async () => {
    prisma.receptionVisit.findMany.mockResolvedValue([
      { id: 'a', checkedInAt: now }, { id: 'b', hostedByType: 'ASSIGNED_PARTNER' }, { id: 'c', hostedByType: 'OTHER_PERSON', checkedOutAt: now },
    ]);
    const rows = await svc.deskToday(now);
    const sel = prisma.receptionVisit.findMany.mock.calls[0][0].select;
    for (const k of ['hostedByPhone', 'ipAddress']) expect(sel).not.toHaveProperty(k);
    // Phase G: photo links are read only to count them, and never sent; the note (written by reception) is shown on the entry.
    for (const r of rows) expect(r).not.toHaveProperty('photoUrls');
    expect(prisma.receptionVisit.findMany.mock.calls[0][0].where).not.toHaveProperty('recordedByStaffId');
    expect(rows.map((r) => r.stage)).toEqual(['WAITING', 'RECORDED', 'LEFT']);
  });

  test('form rules: a walk-in cannot complete a check-in', () => {
    const r = recordVisitSchema.safeParse({ walkIn: 'true', visitId: VID, buyerName: 'Meena', buyerPhone: '+919111111111', hostedByType: 'OTHER_PERSON', hostedByName: 'Desk', photoConsent: 'true' });
    expect(r.success).toBe(false);
  });
});

describe('recording a visit', () => {
  test('a photo is required', async () => {
    await expect(svc.recordVisit(staff, base, [], '1.2.3.4')).rejects.toMatchObject({ statusCode: 400, data: { code: 'PHOTO_REQUIRED' } });
  });

  test('with the right code: the visit is completed through the broker path and recorded as verified', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    const r = await svc.recordVisit(staff, { ...base, code: '123456' }, PHOTO, '1.2.3.4');
    expect(leads.completeVisitWithCode).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), '123456', expect.objectContaining({ ip: '1.2.3.4', actor: { adminId: staff.id, role: 'ADMIN' } }));
    expect(r.codeVerified).toBe(true);
    expect(prisma.receptionVisit.create.mock.calls[0][0].data).toMatchObject({ codeVerified: true, recordedByStaffId: staff.id, recordedByName: 'Asha Reception', hostedByName: 'Anil Realty', photoUrls: PHOTO });
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'VISIT_RECEPTION_LOGGED', adminId: staff.id, targetId: ID }));
    expect(notifyAdmins).not.toHaveBeenCalled(); // assigned broker + verified: nothing for admins to check
  });

  test('a wrong code (or a locked lead) saves nothing', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    leads.completeVisitWithCode.mockRejectedValueOnce(Object.assign(new Error('Incorrect OTP'), { statusCode: 400 }));
    await expect(svc.recordVisit(staff, { ...base, code: '000000' }, PHOTO)).rejects.toThrow('Incorrect OTP');
    expect(prisma.receptionVisit.create).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
  });

  test('without a code: kept as unverified, the lead is not touched, admins are told', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    const r = await svc.recordVisit(staff, base, PHOTO);
    expect(leads.completeVisitWithCode).not.toHaveBeenCalled();
    expect(r.codeVerified).toBe(false);
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('without the code') }));
  });

  test('hosted by someone else: their name and phone are kept and admins are told', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    await svc.recordVisit(staff, { ...base, code: '123456', hostedByType: 'OTHER_PERSON', hostedByName: 'Suresh', hostedByPhone: '+919000000001' }, PHOTO);
    expect(prisma.receptionVisit.create.mock.calls[0][0].data).toMatchObject({ hostedByType: 'OTHER_PERSON', hostedByName: 'Suresh', hostedByPhone: '+919000000001' });
    expect(notifyAdmins).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('not the assigned broker') }));
  });

  test('"assigned broker" is refused when nobody is assigned', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead({ assignedPartnerId: null, assignedPartner: null }));
    await expect(svc.recordVisit(staff, base, PHOTO)).rejects.toMatchObject({ data: { code: 'NO_ASSIGNED_BROKER' } });
  });

  test('walk-in with no open lead: a WALK_IN lead is created, the entry is unverified', async () => {
    prisma.lead.findFirst.mockResolvedValue(null);
    admin.createLead.mockResolvedValue({ id: 'new1' });
    prisma.lead.findUnique.mockResolvedValue(lead({ id: 'new1', status: 'UNASSIGNED', assignedPartnerId: null, assignedPartner: null }));
    const r = await svc.recordVisit(staff, { walkIn: true, buyerName: 'Meena', buyerPhone: '+919111111111', hostedByType: 'OTHER_PERSON', hostedByName: 'Front desk', photoConsent: true }, PHOTO, '1.2.3.4');
    expect(admin.createLead).toHaveBeenCalledWith(expect.objectContaining({ source: 'WALK_IN', buyerPhone: '+919111111111' }), staff.id, '1.2.3.4');
    expect(r).toMatchObject({ codeVerified: false, walkInLeadCreated: true });
    expect(leads.completeVisitWithCode).not.toHaveBeenCalled();
  });

  test('walk-in with an open lead reuses it, no duplicate lead', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead({ status: 'ASSIGNED' }));
    const r = await svc.recordVisit(staff, { walkIn: true, buyerName: 'Ravi', buyerPhone: '+919876543210', hostedByType: 'ASSIGNED_PARTNER', photoConsent: true }, PHOTO);
    expect(admin.createLead).not.toHaveBeenCalled();
    expect(r.walkInLeadCreated).toBe(false);
  });

  test('visit time: up to two days late, never in the future', () => {
    const now = Date.now();
    expect(svc.visitTime(undefined, now).getTime()).toBe(now);
    expect(() => svc.visitTime(new Date(now + 60 * 60 * 1000), now)).toThrow(/future/);
    expect(() => svc.visitTime(new Date(now - 3 * 24 * 60 * 60 * 1000), now)).toThrow(/two days/);
    expect(svc.visitTime(new Date(now - 24 * 60 * 60 * 1000), now)).toBeInstanceOf(Date);
  });
});

describe('form rules', () => {
  test('consent is required, and multipart strings are understood', () => {
    expect(recordVisitSchema.safeParse({ ...base, photoConsent: 'false' }).success).toBe(false);
    expect(recordVisitSchema.safeParse({ ...base, photoConsent: 'true' }).success).toBe(true);
  });
  test('the code has 6 digits; a walk-in has none', () => {
    expect(recordVisitSchema.safeParse({ ...base, code: '12345' }).success).toBe(false);
    expect(recordVisitSchema.safeParse({ walkIn: 'true', buyerName: 'Meena', buyerPhone: '9111111111', code: '123456', hostedByType: 'ASSIGNED_PARTNER', photoConsent: 'true' }).success).toBe(false);
  });
  test('someone else needs a name; a booked visit needs the lead', () => {
    expect(recordVisitSchema.safeParse({ ...base, hostedByType: 'OTHER_PERSON' }).success).toBe(false);
    expect(recordVisitSchema.safeParse({ hostedByType: 'ASSIGNED_PARTNER', photoConsent: true }).success).toBe(false);
  });
});

describe('admin list', () => {
  test('filters and caps', async () => {
    prisma.receptionVisit.findMany.mockResolvedValue([]);
    prisma.receptionVisit.count.mockResolvedValue(0);
    await svc.adminList({ from: '2026-11-23', to: '2026-11-23', verified: 'no', page: 2, limit: 50 });
    const args = prisma.receptionVisit.findMany.mock.calls[0][0];
    expect(args.where.codeVerified).toBe(false);
    expect(args.where.visitedAt.gte.toISOString()).toBe('2026-11-22T18:30:00.000Z');
    expect(args.where.visitedAt.lt.toISOString()).toBe('2026-11-23T18:30:00.000Z');
    expect(args).toMatchObject({ skip: 50, take: 50 });
  });
});


describe('walk-in, phone first (phase E, 6 Dec 2026)', () => {
  const fs = require('fs');
  const path = require('path');
  const { walkInCheckSchema } = require('../../src/modules/reception/reception.validator');

  test('an open lead with the phone comes back as a masked card; a booked one says so; the check is audited with the last 4 only', async () => {
    prisma.lead.findFirst.mockResolvedValueOnce(lead({ status: 'CONTACTED' }));
    const out = await svc.walkInCheck(staff, '+919876543210', '1.2.3.4');
    expect(out.match).toMatchObject({ id: ID, buyerName: 'Ravi', phoneHint: '•••• 3210', broker: 'Anil Realty', booked: false });
    expect(JSON.stringify(out)).not.toContain('9876543210');
    expect(prisma.lead.findFirst.mock.calls[0][0].where).toEqual({ buyerPhone: '+919876543210', status: { notIn: ['CLOSED', 'DROPPED'] } });
    const audit = createAuditLog.mock.calls[0][0];
    expect(audit).toMatchObject({ action: 'RECEPTION_WALKIN_PHONE_CHECK', targetId: ID, after: { phone: '•••• 3210', found: true } });
    expect(JSON.stringify(audit)).not.toContain('9876543210');

    prisma.lead.findFirst.mockResolvedValueOnce(lead());
    expect((await svc.walkInCheck(staff, '+919876543210')).match.booked).toBe(true);
  });
  test('no open lead: no match, still audited', async () => {
    prisma.lead.findFirst.mockResolvedValueOnce(null);
    expect(await svc.walkInCheck(staff, '+919000000001')).toEqual({ match: null });
    expect(createAuditLog.mock.calls[0][0]).toMatchObject({ targetId: 'none', after: { found: false } });
  });
  test('the phone must be a real number, sent in the body', () => {
    expect(walkInCheckSchema.safeParse({ buyerPhone: '12' }).success).toBe(false);
    expect(walkInCheckSchema.parse({ buyerPhone: '9876543210' }).buyerPhone).toBe('+919876543210');
    const routes = fs.readFileSync(path.join(__dirname, '../../src/modules/reception/reception.routes.js'), 'utf8');
    expect(routes).toMatch(/router\.post\('\/walk-in\/check', receptionPhoneCheckLimiter, ctrl\.walkInCheck\)/);
    const limiter = fs.readFileSync(path.join(__dirname, '../../src/middleware/rateLimiter.js'), 'utf8');
    const block = limiter.slice(limiter.indexOf('const receptionPhoneCheckLimiter'), limiter.indexOf('});', limiter.indexOf('const receptionPhoneCheckLimiter')));
    expect(block).not.toMatch(/skipSuccessfulRequests/); // every check counts, found or not
  });
  test('the pick list is live project names with their area, no repeats', async () => {
    prisma.project.findMany.mockResolvedValueOnce([{ title: 'Lake Towers', locality: 'Hebbal' }, { title: 'Lake Towers', locality: 'hebbal' }, { title: 'Green Plots', locality: null }, { title: '', locality: '' }]);
    expect(await svc.interestOptions()).toEqual(['Green Plots', 'Lake Towers, Hebbal']);
    expect(prisma.project.findMany.mock.calls[0][0]).toMatchObject({ where: { publishStatus: 'APPROVED' }, select: { title: true, locality: true } });
  });
  test('project listings count too, without their tagline, sorted', async () => {
    prisma.project.findMany.mockResolvedValueOnce([]);
    prisma.property.findMany.mockResolvedValueOnce([
      { title: 'Aashrithaa Divine – Where Happiness Begins', locality: 'Jigani' }, { title: 'Vrunda City - Capitalize on Hoskote', locality: 'Hoskote' }, { title: 'Hayath', locality: 'Bommasandra' },
    ]);
    expect(await svc.interestOptions()).toEqual(['Aashrithaa Divine, Jigani', 'Hayath, Bommasandra', 'Vrunda City, Hoskote']);
    expect(prisma.property.findMany.mock.calls.at(-1)[0]).toMatchObject({ where: { publishStatus: 'APPROVED', isFeaturedProject: true } });
  });
});

describe('offline queue: a repeated save (phase F, 6 Dec 2026)', () => {
  const REF = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  test('the same save id twice makes one row: the repeat returns it and does nothing else', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    prisma.receptionVisit.findFirst.mockResolvedValueOnce(null);
    const first = await svc.recordVisit(staff, { ...base, code: '123456', clientRef: REF }, PHOTO, '1.2.3.4');
    expect(prisma.receptionVisit.create.mock.calls[0][0].data.clientRef).toBe(REF);
    jest.clearAllMocks();
    prisma.receptionVisit.findFirst.mockResolvedValueOnce({ ...first.visit, id: 'rv1' });
    const again = await svc.recordVisit(staff, { ...base, code: '123456', clientRef: REF }, PHOTO, '1.2.3.4');
    expect(prisma.receptionVisit.findFirst).toHaveBeenCalledWith({ where: { clientRef: REF, recordedByStaffId: staff.id } });
    expect(again).toMatchObject({ repeat: true, codeVerified: true, visit: { id: 'rv1' } });
    expect(prisma.receptionVisit.create).not.toHaveBeenCalled();
    expect(leads.completeVisitWithCode).not.toHaveBeenCalled(); // no second code try
    expect(prisma.leadNote.create).not.toHaveBeenCalled();
    expect(createAuditLog).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
  });
  test('without a save id nothing is looked up (the desk before phase F)', async () => {
    prisma.lead.findUnique.mockResolvedValue(lead());
    await svc.recordVisit(staff, base, PHOTO);
    expect(prisma.receptionVisit.findFirst).not.toHaveBeenCalled();
  });
  test('the save id and the desk time pass the form rules; a bad id does not', () => {
    const ok = recordVisitSchema.safeParse({ ...base, clientRef: REF, visitedAt: new Date().toISOString() });
    expect(ok.success).toBe(true);
    expect(ok.data.visitedAt).toBeInstanceOf(Date);
    expect(recordVisitSchema.safeParse({ ...base, clientRef: '$where' }).success).toBe(false);
  });
});

describe('fix an entry the same day (phase G, 6 Dec 2026)', () => {
  const { addToVisitSchema } = require('../../src/modules/reception/reception.validator');
  const now = new Date('2026-12-06T09:00:00Z'); // 2:30 pm IST
  const row = (over = {}) => ({ id: 'rv1', leadId: ID, visitedAt: new Date('2026-12-06T07:00:00Z'), hostedByType: 'ASSIGNED_PARTNER', photoUrls: ['p1'], note: null, ...over });
  beforeEach(() => {
    prisma.receptionVisit.update.mockImplementation(({ data }) => Promise.resolve({ id: 'rv1', leadId: ID, hostedByType: 'ASSIGNED_PARTNER', photoUrls: ['p1'], ...data }));
  });

  test('adds photos (with consent) and a note under the earlier one, with who and when; audited and noted on the lead', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue(row({ note: 'Came with family' }));
    const r = await svc.addToVisit(staff, 'rv1', { note: 'Liked the corner plot', photoConsent: true }, ['p2'], '1.2.3.4', now);
    const data = prisma.receptionVisit.update.mock.calls[0][0].data;
    expect(data.photoUrls).toEqual(['p1', 'p2']);
    expect(data.photoConsentAt).toEqual(now);
    expect(data.note).toBe('Came with family\n2:30 pm, Asha Reception: Liked the corner plot');
    expect(r).toMatchObject({ photoCount: 2, stage: 'RECORDED' });
    expect(r.photoUrls).toBeUndefined(); // the desk gets the count, never the photos
    expect(createAuditLog).toHaveBeenCalledWith(expect.objectContaining({ action: 'VISIT_RECEPTION_ADDED', after: expect.objectContaining({ photosAdded: 1, noteAdded: true }) }));
    expect(prisma.leadNote.create.mock.calls[0][0].data.text).toMatch(/added 1 photo and a note/);
  });

  test('a note alone leaves the photos as they are', async () => {
    prisma.receptionVisit.findUnique.mockResolvedValue(row());
    await svc.addToVisit(staff, 'rv1', { note: 'x' }, [], null, now);
    expect(prisma.receptionVisit.update.mock.calls[0][0].data).toEqual({ note: '2:30 pm, Asha Reception: x' });
  });

  test('refused: nothing to add, a waiting check-in, yesterday, no consent for a photo, more than 6 photos, notes full', async () => {
    await expect(svc.addToVisit(staff, 'rv1', {}, [], null, now)).rejects.toMatchObject({ data: { code: 'NOTHING_TO_ADD' } });
    prisma.receptionVisit.findUnique.mockResolvedValueOnce(row({ hostedByType: null }));
    await expect(svc.addToVisit(staff, 'rv1', { note: 'x' }, [], null, now)).rejects.toMatchObject({ data: { code: 'NOT_RECORDED' } });
    prisma.receptionVisit.findUnique.mockResolvedValueOnce(row({ visitedAt: new Date('2026-12-05T10:00:00Z') }));
    await expect(svc.addToVisit(staff, 'rv1', { note: 'x' }, [], null, now)).rejects.toMatchObject({ data: { code: 'NOT_TODAY' } });
    prisma.receptionVisit.findUnique.mockResolvedValueOnce(row());
    await expect(svc.addToVisit(staff, 'rv1', {}, ['p2'], null, now)).rejects.toMatchObject({ data: { code: 'PHOTO_CONSENT_REQUIRED' } });
    prisma.receptionVisit.findUnique.mockResolvedValueOnce(row({ photoUrls: ['a', 'b', 'c', 'd', 'e'] }));
    await expect(svc.addToVisit(staff, 'rv1', { photoConsent: true }, ['f', 'g'], null, now)).rejects.toMatchObject({ data: { code: 'TOO_MANY_PHOTOS' } });
    prisma.receptionVisit.findUnique.mockResolvedValueOnce(row({ note: 'n'.repeat(1990) }));
    await expect(svc.addToVisit(staff, 'rv1', { note: 'more words' }, [], null, now)).rejects.toMatchObject({ data: { code: 'NOTE_FULL' } });
    expect(prisma.receptionVisit.update).not.toHaveBeenCalled();
  });

  test('the desk list carries the note and a photo count, never photo links', async () => {
    prisma.receptionVisit.findMany.mockResolvedValue([{ id: 'rv1', visitedAt: now, hostedByType: 'OTHER_PERSON', note: 'n', photoUrls: ['a', 'b'] }]);
    const [r] = await svc.deskToday(now);
    expect(r).toMatchObject({ photoCount: 2, note: 'n', stage: 'RECORDED' });
    expect(r.photoUrls).toBeUndefined();
  });

  test('form rules: a note of up to 500 characters; consent from a multipart string', () => {
    expect(addToVisitSchema.parse({ note: ' hi ', photoConsent: 'true' })).toEqual({ note: 'hi', photoConsent: true });
    expect(addToVisitSchema.safeParse({ note: 'x'.repeat(501) }).success).toBe(false);
  });
});
