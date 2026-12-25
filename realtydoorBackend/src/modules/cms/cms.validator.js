const { z } = require('zod');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');

// TESTIMONIAL and NRI_GUIDE are in the Prisma ContentBlock type list and in the admin CMS tabs, but were missing here, so
// creating them in admin and the public testimonials fetch (/blog?type=TESTIMONIAL) were both rejected with a 400.
const CONTENT_TYPES = ['BLOG_POST', 'FAQ', 'BANNER', 'ANNOUNCEMENT', 'PAGE', 'TESTIMONIAL', 'NRI_GUIDE'];

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. Every answer signs
// private file links, and CMS blocks are served publicly (/blog, /faq, banners), so a private link saved here (linkUrl, an image
// field, or a link inside the JSON "content" the FAQ page parses) came back to anyone as a fresh signed link. The schema lets
// undeclared fields through, so the whole body is checked, not only the declared fields. CMS uploads go to the public blog/ folder.
function findPrivateLink(value, path, depth) {
  if (depth > 12) return null;
  if (typeof value === 'string') {
    if (isPrivateFileLink(value)) return path;
    const t = value.trim();
    if (depth < 12 && (t.startsWith('{') || t.startsWith('['))) {
      let parsed;
      try { parsed = JSON.parse(t); } catch { return null; }
      return findPrivateLink(parsed, path, depth + 1);
    }
    return null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) { const p = findPrivateLink(value[i], [...path, i], depth + 1); if (p) return p; }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) { const p = findPrivateLink(v, [...path, k], depth + 1); if (p) return p; }
  }
  return null;
}
const refusePrivateLinks = (data, ctx) => {
  const path = findPrivateLink(data, [], 0);
  if (path) ctx.addIssue({ code: 'custom', path, message: PRIVATE_LINK_MESSAGE });
};

const contentFields = z.object({
  slug:        z.string().min(2).max(100).regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers and hyphens only'),
  type:        z.enum(CONTENT_TYPES, { errorMap: () => ({ message: `type must be one of: ${CONTENT_TYPES.join(', ')}` }) }),
  title:       z.string().min(2).max(200),
  body:        z.string().min(1).optional(),
  metaTitle:   z.string().max(200).optional(),
  metaDesc:    z.string().max(500).optional(),
  isPublished: z.boolean().optional().default(false),
  publishedAt: z.string().datetime().optional(),
}).passthrough();

const createContentSchema = contentFields.superRefine(refusePrivateLinks);
const updateContentSchema = contentFields.partial().refine(
  (d) => Object.keys(d).length > 0,
  { message: 'At least one field must be provided' }
).superRefine(refusePrivateLinks);

module.exports = { createContentSchema, updateContentSchema, CONTENT_TYPES };
