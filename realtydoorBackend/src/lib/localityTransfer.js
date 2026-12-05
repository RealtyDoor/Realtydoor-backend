'use strict';

// Copying the locality reports (LocalityInsight) from one database to another (dev to production at go-live). Pure logic only, so it is
// tested without a database; scripts/copyLocalityReports.js does the reading and writing.
//
// A report is copied unless it looks like test data or points at our own file bucket (those links would be dev files). It is never
// copied over a report the target already has for the same city and locality: the target's own edits win.

const FORMAT = 'realtydoor-locality-reports/1';
const TEST_WORDS = /\bqa\b|mock|test|dummy|sample|demo|e2e|seed/i;
// Links into our own storage (the dev bucket and its CloudFront). Reports today link only to public sources, so any of these is a surprise.
const OWN_FILES = /realtydoor-production\.s3|s3[.-][a-z0-9-]*\.amazonaws\.com|\.cloudfront\.net/i;

// Columns the target sets itself, or that point at rows of the source database.
const DROP_FIELDS = ['id', 'createdAt', 'updatedAt', 'updatedByAdminId'];

const key = (r) => `${String(r.city || '').trim().toLowerCase()}|${String(r.locality || '').trim().toLowerCase()}`;

function whyNotCopied(report) {
  if (!report.city || !report.locality) return 'no city or locality';
  if (TEST_WORDS.test(report.city) || TEST_WORDS.test(report.locality)) return 'test-looking name';
  if (OWN_FILES.test(JSON.stringify(report))) return 'links to our own file bucket';
  return null;
}

function toRecord(report) {
  const rec = { ...report };
  for (const f of DROP_FIELDS) delete rec[f];
  if (rec.dataAsOfDate instanceof Date) rec.dataAsOfDate = rec.dataAsOfDate.toISOString();
  return rec;
}

// Turns a file record back into Prisma create data.
function toCreateData(rec) {
  const data = { ...rec };
  for (const f of DROP_FIELDS) delete data[f];
  data.dataAsOfDate = new Date(rec.dataAsOfDate);
  if (Number.isNaN(data.dataAsOfDate.getTime())) throw new Error(`Bad dataAsOfDate on ${rec.city} | ${rec.locality}`);
  return data;
}

// records: from the export file. existing: [{city, locality}] already in the target. cities: optional list to limit the copy.
function planCopy(records, { existing = [], cities } = {}) {
  const have = new Set(existing.map(key));
  const only = cities && cities.length ? new Set(cities.map((c) => c.trim().toLowerCase())) : null;
  const toCreate = [];
  const skipped = [];
  const seen = new Set();
  for (const rec of records) {
    const name = `${rec.city} | ${rec.locality}`;
    const why = whyNotCopied(rec)
      || (only && !only.has(String(rec.city).trim().toLowerCase()) ? 'city not chosen' : null)
      || (have.has(key(rec)) ? 'already in target' : null)
      || (seen.has(key(rec)) ? 'duplicate in file' : null);
    if (why) { skipped.push({ name, reason: why }); continue; }
    seen.add(key(rec));
    toCreate.push({ name, data: toCreateData(rec) });
  }
  return { toCreate, skipped };
}

module.exports = { FORMAT, whyNotCopied, toRecord, toCreateData, planCopy };
