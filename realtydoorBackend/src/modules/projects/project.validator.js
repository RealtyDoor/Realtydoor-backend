const { z } = require('zod');
const { phoneField } = require('../../lib/phoneUtils');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. The three approval
// links are typed in, and every answer signs private file links, so a private link pasted here became a fresh signed link. A new
// project refuses one. An edit drops one instead (the stored link stays): projects made from an onboarding request already hold
// private links to their copied papers, and the edit form sends every field back, so refusing would block every edit of them.
const DOC_LINK_FIELDS = ['approvedPlanUrl', 'commencementCertificateUrl', 'landTitleDocUrl'];
const docLink = z.string().url().refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

const createProjectSchema = z.object({
  title: z.string().min(5).max(200),
  description: z.string().min(20),
  address: z.string().min(5),
  locality: z.string().min(2),
  city: z.string().min(2),
  state: z.string().min(2),
  pincode: z.string().regex(/^\d{6}$/),
  latitude: z.number().optional(),
  longitude: z.number().optional(),
  reraProjectNumber: z.string().max(100).optional(),
  approvedPlanUrl: docLink.optional(),
  commencementCertificateUrl: docLink.optional(),
  landTitleDocUrl: docLink.optional(),
  designatedAccountBankName: z.string().max(100).optional(),
  designatedAccountNumber: z.string().max(30).optional(),
  designatedAccountIfsc: z.string().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Invalid IFSC code').optional(),
});

const dropPrivateDocLinks = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const out = { ...body };
  for (const k of DOC_LINK_FIELDS) if (isPrivateFileLink(out[k])) delete out[k];
  return out;
};
const updateProjectSchema = z.preprocess(dropPrivateDocLinks, createProjectSchema.partial()).refine(
  (d) => Object.keys(d).length > 0,
  { message: 'At least one field must be provided' },
);

// Every kind of property a unit can be (owner, 6 Dec 2026: "all types of property"): the PropertyType list minus NEW_PROJECT, which is a
// whole project, not a unit.
const UNIT_TYPES = ['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP', 'INDUSTRIAL', 'WAREHOUSE', 'AGRICULTURAL'];
const UNIT_SHARES = ['LANDOWNER', 'DEVELOPER'];
const UNIT_STATUSES = ['AVAILABLE', 'ON_HOLD', 'BOOKED', 'SOLD', 'RENTED'];
const FACINGS = ['North', 'South', 'East', 'West', 'North-East', 'North-West', 'South-East', 'South-West'];

// Upper limits (break test, 8 Dec 2026): a price of Rs 10 lakh crore or floor 100,000 was accepted. Generous, never in the way of real data.
const UNIT_MAX_PRICE = 1e11;   // Rs 10,000 crore
const UNIT_MAX_AREA = 1e8;     // square feet
const unitSchema = z.object({
  // Trimmed: "  " was accepted as a unit number, and " A-101 " made a second A-101.
  unitNumber: z.string().trim().min(1, 'Enter the unit number').max(50),
  unitType: z.enum(UNIT_TYPES).optional(),
  // null clears it when a unit is edited (a tower typed by mistake can be removed).
  tower: z.string().trim().min(1).max(40).nullable().optional(),
  facing: z.enum(FACINGS).nullable().optional(),
  // Plotted / phased projects (6 Dec 2026). null clears each one on an edit.
  phase: z.string().trim().min(1).max(40).nullable().optional(),
  share: z.enum(UNIT_SHARES).nullable().optional(),
  cornerSite: z.boolean().nullable().optional(),
  plotDimensions: z.string().trim().min(1).max(30).nullable().optional(),
  plotArea: z.number().positive().max(UNIT_MAX_AREA).nullable().optional(),
  roadWidth: z.number().positive().max(500).nullable().optional(),
  bhk: z.number().int().min(1).max(10).optional(),
  carpetArea: z.number().positive().max(UNIT_MAX_AREA).optional(),
  builtUpArea: z.number().positive().max(UNIT_MAX_AREA).optional(),
  price: z.number().positive().max(UNIT_MAX_PRICE, 'That price is too high').optional(),
  // Basements count down from -1.
  floorNumber: z.number().int().min(-10).max(300, 'Floor must be 300 or lower').optional(),
});

// Unit info sheet (6 Dec 2026): booking, payment and loan. Every field can be cleared with null. Builder and admin only.
const LOAN_STATUSES = ['NOT_APPLIED', 'APPLIED', 'SANCTIONED', 'PART_DISBURSED', 'DISBURSED', 'REJECTED'];
const money = z.number().min(0).max(1e11).nullable().optional();
const text = (max) => z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), z.string().trim().max(max).nullable().optional());
const unitInfoSchema = z.object({
  customerName: text(100),
  customerPhone: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), phoneField.nullable().optional()),
  customerEmail: z.preprocess((v) => (typeof v === 'string' && v.trim() === '' ? null : v), z.string().trim().toLowerCase().email('Enter a valid email').max(200).nullable().optional()),
  bookingNumber: text(50),
  bookingDate: z.preprocess((v) => (v === '' ? null : v), z.coerce.date().nullable().optional())
    .refine((d) => d == null || (d.getTime() <= Date.now() + 24 * 60 * 60 * 1000 && d.getFullYear() >= 2000), 'The booking date cannot be in the future'),
  agreementAmount: money,
  agreementGst: money,
  otherCharges: money,
  otherChargesGst: money,
  totalPaid: money,
  dueAsPerWork: money,
  loanNumber: text(60),
  loanBank: text(100),
  loanStatus: z.enum(LOAN_STATUSES).nullable().optional(),
  loanSubStatus: text(100),
  loanAmount: money,
  disbursedAmount: money,
}).strict().refine((d) => d.disbursedAmount == null || d.loanAmount == null || d.disbursedAmount <= d.loanAmount, {
  message: 'The disbursed amount cannot be more than the loan amount', path: ['disbursedAmount'],
});

// Each row is checked on its own by the import code (one bad row must not refuse the whole file), so rows are not validated here.
const bulkAddUnitsSchema = z.object({
  units: z.array(z.any()).min(1).max(500),
  dryRun: z.boolean().optional(),
});

const adminStatusSchema = z.object({
  status: z.enum(UNIT_STATUSES),
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters').max(300),
});
const adminBulkStatusSchema = adminStatusSchema.extend({
  unitIds: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ID')).min(1).max(200),
});

const setUnitStatusSchema = z.object({
  status: z.enum(UNIT_STATUSES),
});

const rejectProjectSchema = z.object({
  note: z.string().min(5).max(500),
});

const requestProjectChangesSchema = z.object({
  items: z.array(z.string().min(3).max(300)).min(1).max(20),
  note: z.string().max(1000).optional(),
});

const setApprovalItemSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED']),
});

// R28
const setBrokerageSchema = z.object({
  brokeragePct: z.number().min(0).max(100),
});

module.exports = {
  createProjectSchema, updateProjectSchema, unitSchema, bulkAddUnitsSchema, setUnitStatusSchema, UNIT_TYPES, FACINGS, UNIT_SHARES, UNIT_STATUSES, unitInfoSchema, LOAN_STATUSES,
  rejectProjectSchema, requestProjectChangesSchema, setApprovalItemSchema, setBrokerageSchema, adminStatusSchema, adminBulkStatusSchema,
};
