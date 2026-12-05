/**
 * Copies the locality reports (LocalityInsight) from the dev database to production, in two steps, because only the server can reach
 * the production database and only the Mac can reach dev.
 *
 * 1. Export (reads only; on the Mac, DATABASE_URL in .env = dev):
 *      node scripts/copyLocalityReports.js export                 # writes exports/locality-reports-<date>.json
 *      node scripts/copyLocalityReports.js export --out <file>
 * 2. Import (on the server; dry run unless --apply):
 *      TARGET_DATABASE_URL="mongodb+srv://..." node scripts/copyLocalityReports.js import --file <file>
 *      TARGET_DATABASE_URL="..." node scripts/copyLocalityReports.js import --file <file> --apply --confirm-host <host as printed>
 *    Optional: --cities "Bengaluru,Pune" to copy only those cities.
 *
 * Safety:
 *  - The target is ONLY TARGET_DATABASE_URL, never DATABASE_URL, and it may not be the host the file was exported from.
 *  - Nothing is written without --apply AND --confirm-host naming the target's host exactly.
 *  - Only adds. A report the target already has (same city and locality) is skipped, never overwritten. Safe to run twice.
 *  - Test-looking rows and rows linking to our own file bucket are left out (src/lib/localityTransfer.js).
 *  - --apply saves the ids it created to backups/locality-copy-<date>.json; --undo <that file> removes exactly those rows.
 * Take a mongodump of the target first. Atlas is production data.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const { FORMAT, whyNotCopied, toRecord, planCopy } = require('../src/lib/localityTransfer');

const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const hostOf = (url) => String(url || '').replace(/^[a-z+]+:\/\/[^@]*@/, '').split('/')[0];
const today = () => new Date().toISOString().slice(0, 10);

async function exportReports() {
  const prisma = new PrismaClient();
  const host = hostOf(process.env.DATABASE_URL);
  console.log(`Reading from ${host} (read only)`);
  try {
    const rows = await prisma.localityInsight.findMany({ orderBy: [{ city: 'asc' }, { locality: 'asc' }] });
    const records = [];
    const left = [];
    for (const r of rows) {
      const why = whyNotCopied(r);
      if (why) left.push(`${r.city} | ${r.locality}: ${why}`); else records.push(toRecord(r));
    }
    const byCity = records.reduce((a, r) => { a[r.city] = (a[r.city] || 0) + 1; return a; }, {});
    console.log(`${rows.length} reports; exporting ${records.length}:`);
    for (const [c, n] of Object.entries(byCity)) console.log(`  ${String(n).padStart(4)}  ${c}`);
    for (const l of left) console.log(`  left out: ${l}`);
    const out = path.resolve(arg('--out') || path.join(__dirname, '..', 'exports', `locality-reports-${today()}.json`));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify({ format: FORMAT, exportedAt: new Date().toISOString(), sourceHost: host, count: records.length, reports: records }, null, 1));
    console.log(`Wrote ${out}`);
  } finally {
    await prisma.$disconnect();
  }
}

function targetClient() {
  const url = process.env.TARGET_DATABASE_URL;
  if (!url) throw new Error('Set TARGET_DATABASE_URL to the database that should receive the reports.');
  return { host: hostOf(url), prisma: new PrismaClient({ datasources: { db: { url } } }) };
}

async function importReports() {
  const file = arg('--file');
  if (!file) throw new Error('Give the export file with --file.');
  const doc = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  if (doc.format !== FORMAT || !Array.isArray(doc.reports)) throw new Error(`Not a ${FORMAT} file.`);
  const apply = process.argv.includes('--apply');
  const { host, prisma } = targetClient();
  console.log(`Target: ${host}   File: ${doc.count} reports from ${doc.sourceHost}, exported ${doc.exportedAt}   Mode: ${apply ? 'APPLY' : 'dry run'}`);
  if (host === doc.sourceHost) throw new Error('The target is the database the file came from.');
  if (apply && arg('--confirm-host') !== host) throw new Error(`--apply needs --confirm-host ${host} (exactly as printed above).`);
  const cities = arg('--cities') ? arg('--cities').split(',') : undefined;
  try {
    const existing = await prisma.localityInsight.findMany({ select: { city: true, locality: true } });
    const plan = planCopy(doc.reports, { existing, cities });
    console.log(`Target already has ${existing.length} reports. Would add ${plan.toCreate.length}; skip ${plan.skipped.length}.`);
    const byCity = plan.toCreate.reduce((a, c) => { a[c.data.city] = (a[c.data.city] || 0) + 1; return a; }, {});
    for (const [c, n] of Object.entries(byCity)) console.log(`  add: ${String(n).padStart(4)}  ${c}`);
    for (const s of plan.skipped) console.log(`  skip: ${s.name} (${s.reason})`);
    if (!apply) { console.log('Dry run: nothing was written. Add --apply --confirm-host <host> to write.'); return; }

    const created = [];
    const undoFile = path.resolve(__dirname, '..', 'backups', `locality-copy-${today()}-${Date.now()}.json`);
    fs.mkdirSync(path.dirname(undoFile), { recursive: true });
    try {
      for (const { name, data } of plan.toCreate) {
        try {
          const row = await prisma.localityInsight.create({ data, select: { id: true } });
          created.push(row.id);
        } catch (e) {
          if (e.code === 'P2002') console.log(`  skipped ${name}: already exists`); else throw e;
        }
      }
    } finally {
      fs.writeFileSync(undoFile, JSON.stringify({ host, createdIds: created }, null, 1));
    }
    console.log(`Added ${created.length} reports. Undo with: node scripts/copyLocalityReports.js import --undo ${undoFile} --confirm-host ${host}`);
  } finally {
    await prisma.$disconnect();
  }
}

async function undo() {
  const saved = JSON.parse(fs.readFileSync(path.resolve(arg('--undo')), 'utf8'));
  const { host, prisma } = targetClient();
  if (saved.host !== host || arg('--confirm-host') !== host) throw new Error(`Undo file is for ${saved.host}; target is ${host}. Pass --confirm-host ${saved.host} with the matching TARGET_DATABASE_URL.`);
  try {
    const r = await prisma.localityInsight.deleteMany({ where: { id: { in: saved.createdIds } } });
    console.log(`Removed ${r.count} of ${saved.createdIds.length} copied reports from ${host}.`);
  } finally {
    await prisma.$disconnect();
  }
}

const cmd = process.argv[2];
const run = cmd === 'export' ? exportReports : cmd === 'import' ? (arg('--undo') ? undo : importReports) : null;
if (!run) { console.error('Usage: node scripts/copyLocalityReports.js export|import ... (see the top of this file)'); process.exitCode = 1; }
else run().catch((e) => { console.error(e.message); process.exitCode = 1; });
