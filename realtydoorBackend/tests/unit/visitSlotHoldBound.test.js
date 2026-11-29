// Security audit run-2 (28 Nov 2026), leads.scheduleVisit.unbounded-future-slot-extends-buyer-hold.
// A partner booked a visit for 2099 over the API, and that future slot kept the 30-day hold on the buyer alive for ever.
const { scheduleVisitSchema, MAX_VISIT_AHEAD_DAYS } = require('../../src/modules/leads/leads.validator');
const { lastActivity, decideBuyerOwnership } = require('../../src/lib/leadOwnership');
const t = require('../../src/lib/leadTimers');

const DAY = 86_400_000;
const NOW = new Date('2026-11-28T06:00:00.000Z');
const ago = (n) => new Date(NOW.getTime() - n * DAY);
const ahead = (n) => new Date(NOW.getTime() + n * DAY);
const iso = (ms) => new Date(ms).toISOString();

describe('scheduleVisitSchema bounds the slot', () => {
  const parse = (scheduledAt) => scheduleVisitSchema.safeParse({ scheduledAt }).success;
  test('the limit is 7 days, matching the partner screen', () => expect(MAX_VISIT_AHEAD_DAYS).toBe(7));
  test('rejects 2099, 8 days and 400 days ahead', () => {
    expect(parse('2099-01-01T10:00:00.000Z')).toBe(false);
    expect(parse(iso(Date.now() + 8 * DAY))).toBe(false);
    expect(parse(iso(Date.now() + 400 * DAY))).toBe(false);
  });
  test('still rejects a past slot', () => expect(parse(iso(Date.now() - 60_000))).toBe(false));
  test('control: tomorrow and 6 days ahead are accepted', () => {
    expect(parse(iso(Date.now() + DAY))).toBe(true);
    expect(parse(iso(Date.now() + 6 * DAY + 23 * 3_600_000))).toBe(true);
  });
});

describe('lastActivity ignores timestamps later than now', () => {
  // A registration made 40 days ago, booked 35 days ago for a far-future slot (otpGeneratedAt = the booking moment).
  const held = { id: 'x', addedByPartnerId: 'A', assignedPartnerId: 'A', status: 'SITE_VISIT_SCHEDULED', createdAt: ago(40), assignedAt: ago(38), otpGeneratedAt: ago(35), siteVisitScheduledAt: new Date('2099-01-01T10:00:00.000Z'), escrowTransactions: [] };

  test('a future slot does not count; the booking moment does', () => {
    expect(lastActivity(held, NOW)).toBe(ago(35).getTime());
  });
  test('the hold lapses 30 days after the last past activity', () => {
    expect(t.holdAction(held, NOW, 30)).toBe('lapse');
    expect(t.holdInfo(held, NOW, 30).endsAt.getTime()).toBe(ago(5).getTime());
  });
  test('another partner is credited once the hold is over', () => {
    expect(decideBuyerOwnership({ priorLeads: [held], partnerId: 'B', windowDays: 30, asOf: NOW })).toMatchObject({ credited: true, reason: 'NEW_BUYER' });
  });
  test('control: a booking made 3 days ago for a slot next week still holds the buyer', () => {
    const fresh = { ...held, otpGeneratedAt: ago(3), siteVisitScheduledAt: ahead(4) };
    expect(lastActivity(fresh, NOW)).toBe(ago(3).getTime());
    expect(t.holdAction(fresh, NOW, 30)).toBe('none');
    expect(decideBuyerOwnership({ priorLeads: [fresh], partnerId: 'B', windowDays: 30, asOf: NOW })).toMatchObject({ credited: false, reason: 'OTHER_PARTNER' });
  });
  test('control: a past slot still counts until a no-show is confirmed', () => {
    expect(lastActivity({ createdAt: ago(40), siteVisitScheduledAt: ago(12) }, NOW)).toBe(ago(12).getTime());
  });
});
