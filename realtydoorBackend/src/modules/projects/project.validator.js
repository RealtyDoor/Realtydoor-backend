const { z } = require('zod');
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

const unitSchema = z.object({
  unitNumber: z.string().min(1).max(50),
  unitType: z.enum(['FLAT', 'INDEPENDENT_HOUSE', 'VILLA', 'PLOT', 'COMMERCIAL_OFFICE', 'RETAIL_SHOP']).optional(),
  bhk: z.number().int().min(1).max(10).optional(),
  carpetArea: z.number().positive().optional(),
  builtUpArea: z.number().positive().optional(),
  price: z.number().positive().optional(),
  floorNumber: z.number().int().optional(),
});

// Each row is checked on its own by the import code (one bad row must not refuse the whole file), so rows are not validated here.
const bulkAddUnitsSchema = z.object({
  units: z.array(z.any()).min(1).max(500),
  dryRun: z.boolean().optional(),
});

const adminStatusSchema = z.object({
  status: z.enum(['AVAILABLE', 'BOOKED', 'SOLD', 'ON_HOLD']),
  reason: z.string().trim().min(5, 'Give a reason of at least 5 characters').max(300),
});
const adminBulkStatusSchema = adminStatusSchema.extend({
  unitIds: z.array(z.string().regex(/^[a-f\d]{24}$/i, 'Invalid ID')).min(1).max(200),
});

const setUnitStatusSchema = z.object({
  status: z.enum(['AVAILABLE', 'BOOKED', 'SOLD', 'ON_HOLD']),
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
  createProjectSchema, updateProjectSchema, unitSchema, bulkAddUnitsSchema, setUnitStatusSchema,
  rejectProjectSchema, requestProjectChangesSchema, setApprovalItemSchema, setBrokerageSchema, adminStatusSchema, adminBulkStatusSchema,
};
