// Point stored links of PUBLIC site pictures at CloudFront (docs PROD_PHOTOS_FIX.md, Option B, 11 Dec 2026).
// Dry run by default: prints what would change. `--apply` writes. Needs MEDIA_CDN_HOST, AWS_S3_BUCKET, AWS_REGION, DATABASE_URL.
// Private files (properties/documents/, KYC, recordings...) are never touched: urlForKey keeps the bucket address for them.
// Undo: run with --undo (CloudFront links of ours back to the bucket address), also dry run first.
require('dotenv').config();
const prisma = require('../src/lib/prisma');
const { keyOfOwnUrl, urlForKey, bucketHost, cdnHost } = require('../src/lib/mediaHost');

const APPLY = process.argv.includes('--apply');
const UNDO = process.argv.includes('--undo');

function fix(url) {
  if (typeof url !== 'string') return url;
  const key = keyOfOwnUrl(url);
  if (!key) return url;
  return UNDO ? `https://${bucketHost()}/${key}` : urlForKey(key);
}
// Walks any JSON value and rewrites strings that are our own links.
function deep(v) {
  if (typeof v === 'string') return fix(v);
  if (Array.isArray(v)) return v.map(deep);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]));
  return v;
}

// model -> fields that hold picture links (string, string[] or JSON).
// Private links in these fields keep the bucket address anyway (urlForKey), so a mixed field is safe.
const TARGETS = {
  property: ['images', 'floorPlanUrl', 'documents'],
  user: ['profileImageUrl'],
  contentBlock: ['imageUrl'],
  service: ['imageUrl'],
  teamMember: ['avatarUrl'],
  constructionUpdate: ['mediaUrls'],
};

async function main() {
  if (!cdnHost()) throw new Error('MEDIA_CDN_HOST is not set');
  let rows = 0, links = 0;
  for (const [model, fields] of Object.entries(TARGETS)) {
    if (!prisma[model]) { console.log(`skip ${model}: no such model`); continue; }
    const fieldsHere = fields;
    let list;
    try { list = await prisma[model].findMany({ select: Object.fromEntries([['id', true], ...fieldsHere.map((f) => [f, true])]) }); }
    catch (e) { console.log(`skip ${model}: ${e.message.split('\n').pop()}`); continue; }
    for (const row of list) {
      const data = {};
      for (const f of fieldsHere) {
        const before = row[f];
        if (before == null) continue;
        const after = deep(before);
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          data[f] = after;
          links += (JSON.stringify(before).match(/https:\/\//g) || []).length;
        }
      }
      if (!Object.keys(data).length) continue;
      rows++;
      if (rows <= 5) console.log(model, row.id, JSON.stringify(data).slice(0, 300));
      if (APPLY) await prisma[model].update({ where: { id: row.id }, data });
    }
  }
  console.log(`${APPLY ? 'Changed' : 'Would change'} ${rows} rows (about ${links} links). ${APPLY ? '' : 'Dry run: add --apply to write.'}`);
}
main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
