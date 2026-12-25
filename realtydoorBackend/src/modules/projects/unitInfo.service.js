// Unit info sheet (owner, 6 Dec 2026): the builder's booking, payment and loan record for one unit, like the builder CRMs they use.
// The builder fills it for their own units, our admin team can correct it. It never reaches a buyer or a public page (unitFields.js).
// Totals and the balance are worked out here from the figures, never stored, so they cannot disagree.
const prisma = require('../../lib/prisma');
const ApiError = require('../../utils/ApiError');
const { createAuditLog } = require('../../lib/auditLog');

const INFO_FIELDS = [
  'customerName', 'customerPhone', 'customerEmail', 'bookingNumber', 'bookingDate',
  'agreementAmount', 'agreementGst', 'otherCharges', 'otherChargesGst', 'totalPaid', 'dueAsPerWork',
  'loanNumber', 'loanBank', 'loanStatus', 'loanSubStatus', 'loanAmount', 'disbursedAmount',
];
// Personal details: the audit log says they changed, never what they are.
const PERSONAL = new Set(['customerName', 'customerPhone', 'customerEmail']);

const n = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const anySet = (u, keys) => keys.some((k) => u[k] != null);

/** The worked-out figures of the sheet. null where none of the figures behind it were entered. */
function infoTotals(u) {
  const totalWithGst = anySet(u, ['agreementAmount', 'agreementGst']) ? n(u.agreementAmount) + n(u.agreementGst) : null;
  const totalOtherCharge = anySet(u, ['otherCharges', 'otherChargesGst']) ? n(u.otherCharges) + n(u.otherChargesGst) : null;
  const owed = totalWithGst == null && totalOtherCharge == null ? null : n(totalWithGst) + n(totalOtherCharge);
  const balance = owed == null ? null : owed - n(u.totalPaid);
  // Due as per work, less what is paid: what the buyer is behind on right now (0 when they are not behind).
  const overdue = u.dueAsPerWork == null ? null : Math.max(0, n(u.dueAsPerWork) - n(u.totalPaid));
  return { totalWithGst, totalOtherCharge, balance, overdue };
}

function pickInfo(data) {
  return Object.fromEntries(Object.entries(data).filter(([k, v]) => INFO_FIELDS.includes(k) && v !== undefined));
}

async function save(unit, data, actor, ip) {
  const fields = pickInfo(data);
  if (!Object.keys(fields).length) throw new ApiError(400, 'Nothing to save.', { code: 'NOTHING_TO_SAVE' });
  const changed = Object.keys(fields).filter((k) => String(fields[k] ?? '') !== String(unit[k] ?? ''));
  const updated = await prisma.projectUnit.update({
    where: { id: unit.id },
    data: { ...fields, infoUpdatedAt: new Date(), infoUpdatedByName: actor.name || (actor.role === 'ADMIN' ? 'Realtydoor team' : 'Builder') },
  });
  await createAuditLog({
    adminId: actor.id, actorRole: actor.role === 'ADMIN' ? 'ADMIN' : 'PARTNER', action: 'PROJECT_UNIT_INFO_UPDATED', targetType: 'ProjectUnit', targetId: unit.id,
    before: Object.fromEntries(changed.filter((k) => !PERSONAL.has(k)).map((k) => [k, unit[k] ?? null])),
    after: Object.fromEntries(changed.map((k) => [k, PERSONAL.has(k) ? 'changed' : fields[k] ?? null])),
    ipAddress: ip || null, metadata: { projectId: unit.projectId, unitNumber: unit.unitNumber },
  }).catch(() => null);
  return { ...updated, totals: infoTotals(updated) };
}

/** The builder, for a unit in their own project. */
async function setByBuilder(projectId, unitId, builder, data, ip) {
  const project = await prisma.project.findUnique({ where: { id: projectId }, select: { builderId: true } });
  if (!project) throw new ApiError(404, 'Project not found');
  if (project.builderId !== builder.id) throw new ApiError(403, 'Not your project');
  const unit = await prisma.projectUnit.findFirst({ where: { id: unitId, projectId } });
  if (!unit) throw new ApiError(404, 'Unit not found in this project');
  return save(unit, data, builder, ip);
}

/** Our admin team, for any unit. */
async function setByAdmin(unitId, admin, data, ip) {
  const unit = await prisma.projectUnit.findUnique({ where: { id: unitId } });
  if (!unit) throw new ApiError(404, 'Unit not found');
  return save(unit, data, { ...admin, role: 'ADMIN' }, ip);
}

module.exports = { INFO_FIELDS, infoTotals, setByBuilder, setByAdmin };
