const { z } = require('zod');
const { objectId } = require('../../utils/validators');
const { phoneField } = require('../../lib/phoneUtils');

// Multipart form fields arrive as strings; "true"/"on" from a checkbox count as yes.
const yes = z.preprocess((v) => v === true || v === 'true' || v === 'on', z.literal(true, { error: 'The buyer must agree to the photo' }));
const blankToUndefined = (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

const searchSchema = z.object({
  q: z.string().trim().min(2, 'Type at least 2 characters').max(60),
});

const recordVisitSchema = z.object({
  leadId:        z.preprocess(blankToUndefined, objectId.optional()),
  // Completing a check-in (6 Dec 2026): the waiting row to fill in instead of making a new one. Booked visits only.
  visitId:       z.preprocess(blankToUndefined, objectId.optional()),
  code:          z.preprocess(blankToUndefined, z.string().trim().regex(/^\d{6}$/, 'The visit code has 6 digits').optional()),
  // A walk-in: the buyer has no booking. Name and phone are required then.
  walkIn:        z.preprocess((v) => v === true || v === 'true', z.boolean()).default(false),
  buyerName:     z.preprocess(blankToUndefined, z.string().trim().min(2).max(100).optional()),
  buyerPhone:    z.preprocess(blankToUndefined, phoneField.optional()),
  interest:      z.preprocess(blankToUndefined, z.string().trim().max(200).optional()),
  hostedByType:  z.enum(['ASSIGNED_PARTNER', 'OTHER_PERSON']),
  hostedByName:  z.preprocess(blankToUndefined, z.string().trim().min(2).max(100).optional()),
  hostedByPhone: z.preprocess(blankToUndefined, phoneField.optional()),
  note:          z.preprocess(blankToUndefined, z.string().trim().max(500).optional()),
  visitedAt:     z.preprocess(blankToUndefined, z.coerce.date().optional()),
  // The tablet's id for this save (offline queue, phase F): a repeat send with the same id returns the row already made.
  clientRef:     z.preprocess(blankToUndefined, z.string().trim().regex(/^[A-Za-z0-9-]{8,64}$/, 'Bad save id').optional()),
  photoConsent:  yes,
}).superRefine((d, ctx) => {
  if (d.walkIn) {
    if (!d.buyerName) ctx.addIssue({ code: 'custom', path: ['buyerName'], message: "Enter the buyer's name" });
    if (!d.buyerPhone) ctx.addIssue({ code: 'custom', path: ['buyerPhone'], message: "Enter the buyer's phone" });
    if (d.code) ctx.addIssue({ code: 'custom', path: ['code'], message: 'A walk-in has no visit code' });
    if (d.visitId) ctx.addIssue({ code: 'custom', path: ['visitId'], message: 'A walk-in is recorded in one go' });
  } else if (!d.leadId) {
    ctx.addIssue({ code: 'custom', path: ['leadId'], message: 'Choose the buyer first' });
  }
  if (d.hostedByType === 'OTHER_PERSON' && !d.hostedByName) {
    ctx.addIssue({ code: 'custom', path: ['hostedByName'], message: 'Enter who hosted the visit' });
  }
});

// Check-in / check-out (6 Dec 2026).
const checkInSchema = z.object({ leadId: objectId });
const visitIdParam = z.object({ id: objectId });

// Fix an entry the same day (phase G): a note and/or photos (the photos come as files). Consent again when a photo is added.
const addToVisitSchema = z.object({
  note:         z.preprocess(blankToUndefined, z.string().trim().max(500).optional()),
  photoConsent: z.preprocess((v) => v === true || v === 'true' || v === 'on', z.boolean()).default(false),
});

const myVisitsSchema = z.object({
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

// Walk-in phone check (6 Dec 2026). Sent in the body, never in the URL, so the number is not kept in access logs.
const walkInCheckSchema = z.object({ buyerPhone: phoneField });

const adminListSchema = z.object({
  from:     z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to:       z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  staffId:  objectId.optional(),
  partnerId: objectId.optional(),
  verified: z.enum(['yes', 'no']).optional(),
  leadId:   objectId.optional(),
  page:     z.coerce.number().int().min(1).default(1),
  limit:    z.coerce.number().int().min(1).max(50).default(50),
});

module.exports = { searchSchema, recordVisitSchema, addToVisitSchema, checkInSchema, visitIdParam, myVisitsSchema, adminListSchema, walkInCheckSchema };
