'use strict';
// Sales manager team view (role split, 12 Dec 2026): per telecaller (BDE), per day, calls made, connects (answered) and visits booked.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const f = require('../../lib/leadSales');

const DAY = 24 * 3600 * 1000;
const IST_MS = 330 * 60 * 1000;
/** The IST calendar day of a date, as YYYY-MM-DD. */
const istDay = (d) => new Date(new Date(d).getTime() + IST_MS).toISOString().slice(0, 10);

/** Pure: fold call rows and visit rows into one row per BDE per day. Exported for tests. */
function buildTeam(bdes, calls, visits, days) {
  const rows = {};
  const key = (id, day) => `${id}|${day}`;
  const row = (id, day) => (rows[key(id, day)] = rows[key(id, day)] || { staffId: id, day, calls: 0, connects: 0, visitsBooked: 0 });
  const ids = new Set(bdes.map((b) => b.id));
  for (const c of calls) {
    if (!ids.has(c.agentUserId) || c.direction !== 'outbound' || !c.startedAt) continue;
    const r = row(c.agentUserId, istDay(c.startedAt));
    r.calls += 1;
    if (String(c.dialStatus || '').toUpperCase() === 'ANSWER') r.connects += 1;
  }
  for (const v of visits) {
    if (!ids.has(v.ownerStaffId) || !v.salesVisitBookedAt) continue;
    row(v.ownerStaffId, istDay(v.salesVisitBookedAt)).visitsBooked += 1;
  }
  const names = Object.fromEntries(bdes.map((b) => [b.id, b.name || b.email]));
  const list = Object.values(rows).map((r) => ({ ...r, name: names[r.staffId] }));
  list.sort((a, b) => (a.day === b.day ? a.name.localeCompare(b.name) : b.day.localeCompare(a.day)));
  const totals = bdes.map((b) => {
    const mine = list.filter((r) => r.staffId === b.id);
    return { staffId: b.id, name: names[b.id], calls: mine.reduce((s, r) => s + r.calls, 0), connects: mine.reduce((s, r) => s + r.connects, 0), visitsBooked: mine.reduce((s, r) => s + r.visitsBooked, 0) };
  });
  return { days, rows: list, totals };
}

async function teamView(user, daysParam, now = new Date()) {
  if (!f.salesAccess(user).manager) throw new ApiError(403, 'Only a sales manager sees the team numbers.');
  const days = Math.min(Math.max(parseInt(daysParam, 10) || 7, 1), 31);
  const { start } = f.istDayRange(now);
  const since = new Date(start.getTime() - (days - 1) * DAY);
  const bdes = await prisma.user.findMany({ where: { role: 'ADMIN', adminPermissions: { has: 'SALES' }, NOT: { adminPermissions: { has: 'SALES_TEAM' } }, OR: [{ deletedAt: { isSet: false } }, { deletedAt: null }] }, select: { id: true, name: true, email: true }, take: 500 });
  const ids = bdes.map((b) => b.id);
  const [calls, visits] = ids.length ? await Promise.all([
    prisma.callLog.findMany({ where: { agentUserId: { in: ids }, startedAt: { gte: since } }, select: { agentUserId: true, direction: true, dialStatus: true, startedAt: true }, take: 50000 }),
    prisma.lead.findMany({ where: { ownerStaffId: { in: ids }, salesVisitBookedAt: { gte: since } }, select: { ownerStaffId: true, salesVisitBookedAt: true }, take: 50000 }),
  ]) : [[], []];
  return { since, ...buildTeam(bdes, calls, visits, days) };
}

module.exports = { teamView, buildTeam, istDay };
