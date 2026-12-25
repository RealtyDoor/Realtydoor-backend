'use strict';

// Project units for channel partners, read only (owner, 8 Dec 2026: units "should be visible for both admin and channel partner
// and also in reception"). Any KYC-verified partner sees the approved projects and their units so they can tell a buyer what is
// free and at what price. The same rule as buyers for which projects (approved only); more than buyers for units (every status, so
// the grid shows what is taken), but never the builder's side of a unit: no landowner/developer share, no customer, booking,
// payment or loan details, no status history. A unit's price is shown only while it is unsold: an agreed price on a booked or sold
// unit is the builder's business.

const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { BUYER_UNIT_SELECT } = require('./unitFields');
const { literal } = require('../../lib/searchText');
const { success } = require('../../utils/ApiResponse');

const LIST_MAX = 200;
const UNITS_MAX = 2000;
const PROJECT_SELECT = { id: true, title: true, locality: true, city: true, reraProjectNumber: true };
// Exactly what a partner may see of a unit (tests pin these keys).
const BROKER_UNIT_SELECT = { id: true, status: true, ...BUYER_UNIT_SELECT };

function counts(rows) {
  const c = { total: 0, AVAILABLE: 0, ON_HOLD: 0, BOOKED: 0, SOLD: 0, RENTED: 0 };
  for (const r of rows) { c.total += r._count?._all ?? 0; if (r.status in c) c[r.status] += r._count?._all ?? 0; }
  return c;
}

/** Approved projects that have at least one unit, newest first, with unit counts and the price range of the unsold units. */
async function listProjects({ q } = {}) {
  const where = { publishStatus: 'APPROVED' };
  const text = literal(q, 60);
  if (text) where.OR = [{ title: { contains: text, mode: 'insensitive' } }, { locality: { contains: text, mode: 'insensitive' } }];
  const projects = await prisma.project.findMany({ where, select: PROJECT_SELECT, orderBy: { updatedAt: 'desc' }, take: LIST_MAX });
  if (!projects.length) return [];
  const ids = projects.map((p) => p.id);
  const [byStatus, prices] = await Promise.all([
    prisma.projectUnit.groupBy({ by: ['projectId', 'status'], where: { projectId: { in: ids } }, _count: { _all: true } }),
    prisma.projectUnit.groupBy({ by: ['projectId'], where: { projectId: { in: ids }, status: 'AVAILABLE' }, _min: { price: true }, _max: { price: true } }),
  ]);
  return projects
    .map((p) => {
      const c = counts(byStatus.filter((r) => r.projectId === p.id));
      const pr = prices.find((r) => r.projectId === p.id);
      return { ...p, units: c, minPrice: pr?._min?.price ?? null, maxPrice: pr?._max?.price ?? null };
    })
    .filter((p) => p.units.total > 0);
}

/** One approved project and its units. 404 for anything not approved, so a partner cannot learn that a draft exists. */
async function getProject(id) {
  const project = await prisma.project.findFirst({ where: { id, publishStatus: 'APPROVED' }, select: PROJECT_SELECT });
  if (!project) throw new ApiError(404, 'Project not found', { code: 'PROJECT_NOT_FOUND' });
  return { ...project, units: await readUnits(id) };
}

async function readUnits(projectId) {
  const units = await prisma.projectUnit.findMany({
    where: { projectId }, select: BROKER_UNIT_SELECT,
    orderBy: [{ tower: 'asc' }, { floorNumber: 'desc' }, { unitNumber: 'asc' }], take: UNITS_MAX,
  });
  return units.map((u) => (u.status === 'AVAILABLE' ? u : { ...u, price: null }));
}

/**
 * The units of a listing's builder project, by the same rules, for the reception desk (8 Dec 2026). null when the listing has no
 * project or the project is not approved, so the page shows no grid.
 */
async function approvedUnits(projectId) {
  if (!projectId) return null;
  const project = await prisma.project.findFirst({ where: { id: projectId, publishStatus: 'APPROVED' }, select: { id: true } });
  return project ? readUnits(projectId) : null;
}

async function listCtrl(req, res, next) {
  try { success(res, await listProjects({ q: req.query.q })); } catch (err) { next(err); }
}
async function getCtrl(req, res, next) {
  try { success(res, await getProject(req.params.id)); } catch (err) { next(err); }
}

module.exports = { listProjects, getProject, approvedUnits, listCtrl, getCtrl, BROKER_UNIT_SELECT };
