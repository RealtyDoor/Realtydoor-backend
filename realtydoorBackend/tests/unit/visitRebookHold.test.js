// Security audit run-2 (28 Nov 2026), leads.scheduleVisit.unbounded-future-slot-extends-buyer-hold (rebooking variant).
// Moving a booked visit reset otpGeneratedAt, and the hold counted otpGeneratedAt, so a partner could keep a buyer held for ever by
// moving the visit every few days with no real visit. The hold now counts visitBookedAt, set once at the first booking.
jest.mock('../../src/lib/prisma', () => ({ lead: { findFirst: jest.fn(), update: jest.fn() }, user: { findMany: jest.fn(), findUnique: jest.fn() } }));
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn().mockResolvedValue(), createNotification: jest.fn().mockResolvedValue(), broadcastNotification: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/wati', () => ({ sendSiteVisitOtp: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/accountDeletion', () => ({ assertLeadNotPaused: jest.fn().mockResolvedValue() }));
jest.mock('../../src/modules/config/config.service', () => ({ getConfigNumber: jest.fn().mockResolvedValue(2), getConfigBool: jest.fn(), getConfig: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const leads = require('../../src/modules/leads/leads.service');
const { lastActivity, decideBuyerOwnership } = require('../../src/lib/leadOwnership');
const t = require('../../src/lib/leadTimers');

const DAY = 86_400_000;
const ago = (n, from = Date.now()) => new Date(from - n * DAY);
const ahead = (n, from = Date.now()) => new Date(from + n * DAY);
const lead = (over = {}) => ({
  id: 'l1', refCode: 'RD-L-1', assignedPartnerId: 'p1', addedByPartnerId: 'p1', buyerId: null, buyerName: 'Buyer', buyerPhone: '+919000000001',
  status: 'SITE_VISIT_SCHEDULED', otpAttempts: 0, otpLockedUntil: null, createdAt: ago(40), assignedAt: ago(38), escrowTransactions: [], ...over,
});
const sentData = () => prisma.lead.update.mock.calls[0][0].data;

beforeEach(() => {
  jest.clearAllMocks();
  prisma.lead.update.mockImplementation(async ({ data }) => ({ ...lead(), ...data }));
});

describe('scheduleVisit sets visitBookedAt only on the first booking', () => {
  test('control: the first booking from ASSIGNED stamps it now', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead({ status: 'ASSIGNED' }));
    const before = Date.now();
    await leads.scheduleVisit('l1', 'p1', ahead(2));
    expect(sentData().visitBookedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(sentData().visitBookedAt.getTime()).toBe(sentData().otpGeneratedAt.getTime());
  });
  test('moving a booked visit keeps the original booking moment (otpGeneratedAt still resets for the new code)', async () => {
    const booked = ago(20);
    prisma.lead.findFirst.mockResolvedValue(lead({ visitBookedAt: booked, otpGeneratedAt: ago(2), siteVisitScheduledAt: ahead(1) }));
    await leads.scheduleVisit('l1', 'p1', ahead(6));
    expect(sentData().visitBookedAt).toEqual(booked);
    expect(sentData().otpGeneratedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
  });
  test('an older row with no visitBookedAt keeps its last booking moment when moved', async () => {
    const lastSend = ago(15);
    prisma.lead.findFirst.mockResolvedValue(lead({ otpGeneratedAt: lastSend, siteVisitScheduledAt: ahead(1) }));
    await leads.scheduleVisit('l1', 'p1', ahead(6));
    expect(sentData().visitBookedAt).toEqual(lastSend);
  });
});

describe('resendOtp never moves visitBookedAt', () => {
  test('an older row is backfilled from the earlier send before otpGeneratedAt is reset', async () => {
    const lastSend = ago(15);
    prisma.lead.findFirst.mockResolvedValue(lead({ otpGeneratedAt: lastSend, siteVisitScheduledAt: ahead(1) }));
    await leads.resendOtp('l1', 'p1');
    expect(sentData().visitBookedAt).toEqual(lastSend);
  });
  test('a row that has visitBookedAt is left alone', async () => {
    prisma.lead.findFirst.mockResolvedValue(lead({ visitBookedAt: ago(20), otpGeneratedAt: ago(2), siteVisitScheduledAt: ahead(1) }));
    await leads.resendOtp('l1', 'p1');
    expect(sentData()).not.toHaveProperty('visitBookedAt');
  });
});

describe('lastActivity counts the booking, not the last code sent', () => {
  const NOW = new Date('2026-11-28T06:00:00.000Z');
  const n = NOW.getTime();
  // Registered 40 days ago, booked 35 days ago, and moved every few days since (last move 2 days ago, slot still ahead).
  const moved = lead({ createdAt: ago(40, n), assignedAt: ago(38, n), visitBookedAt: ago(35, n), otpGeneratedAt: ago(2, n), siteVisitScheduledAt: ahead(5, n) });

  test('a fresh otpGeneratedAt from a move does not restart the clock', () => {
    expect(lastActivity(moved, NOW)).toBe(ago(35, n).getTime());
    expect(t.holdAction(moved, NOW, 30)).toBe('lapse');
    expect(decideBuyerOwnership({ priorLeads: [moved], partnerId: 'p2', windowDays: 30, asOf: NOW })).toMatchObject({ credited: true, reason: 'NEW_BUYER' });
  });
  test('a slot left to pass and moved again counts at most 7 days after the booking', () => {
    const passed = { ...moved, siteVisitScheduledAt: ago(1, n) };
    expect(lastActivity(passed, NOW)).toBe(ago(28, n).getTime());
    expect(t.holdAction(passed, NOW, 30)).toBe('none'); // 28 days: still inside the window, but it no longer moves
    expect(t.holdAction(passed, ahead(3, n), 30)).toBe('lapse');
  });
  test('a confirmed no-show drops the booking stamp too', () => {
    expect(lastActivity({ ...moved, visitNoShowConfirmedAt: ago(1, n) }, NOW)).toBe(ago(38, n).getTime());
  });
  test('an older row with no visitBookedAt still counts otpGeneratedAt', () => {
    expect(lastActivity({ ...moved, visitBookedAt: undefined }, NOW)).toBe(ago(2, n).getTime());
  });
  test('control: a booking made 3 days ago, slot next week, holds the buyer', () => {
    const fresh = { ...moved, visitBookedAt: ago(3, n), otpGeneratedAt: ago(3, n), siteVisitScheduledAt: ahead(4, n) };
    expect(lastActivity(fresh, NOW)).toBe(ago(3, n).getTime());
    expect(decideBuyerOwnership({ priorLeads: [fresh], partnerId: 'p2', windowDays: 30, asOf: NOW })).toMatchObject({ credited: false, reason: 'OTHER_PARTNER' });
  });
  test('control: a real visit (OTP verified) counts from the day it happened', () => {
    expect(lastActivity({ ...moved, siteVisitScheduledAt: ago(1, n), otpVerifiedAt: ago(1, n) }, NOW)).toBe(ago(1, n).getTime());
  });
});
