/**
 * Hides one-time codes still stored in old WhatsApp rows (security audit run-2, 28 Nov 2026). Since the 29 Nov code, new rows never hold
 * a code; rows written before it may: WatiMessageLog.parameters / renderedText and WhatsAppMessage.text / parameters / raw.
 * Uses the same rules as the live read paths (src/lib/codeTemplates.js), so the stored rows end up exactly as staff already see them.
 *
 *   node scripts/scrubOtpCodesFromLogs.js           # dry run: counts what would change, writes nothing
 *   node scripts/scrubOtpCodesFromLogs.js --apply   # writes
 *
 * Not reversible by design (the point is that the codes are gone). Atlas is production: take a mongodump before --apply.
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');
const { redactRow, maskCodeDigits, redactParamObject, redactParamList } = require('../src/lib/codeTemplates');

const APPLY = process.argv.includes('--apply');
const BATCH = 500;
const prisma = new PrismaClient();
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

async function scan(model, select, clean) {
  let cursor = null; let seen = 0; let changed = 0;
  for (;;) {
    const rows = await prisma[model].findMany({ select, orderBy: { id: 'asc' }, take: BATCH, ...(cursor && { skip: 1, cursor: { id: cursor } }) });
    if (!rows.length) break;
    for (const row of rows) {
      seen += 1;
      const data = clean(row);
      if (!Object.keys(data).length) continue;
      changed += 1;
      if (APPLY) await prisma[model].update({ where: { id: row.id }, data });
    }
    cursor = rows[rows.length - 1].id;
  }
  console.log(`${model}: ${seen} rows read, ${changed} ${APPLY ? 'scrubbed' : 'would be scrubbed'}`);
}

// Parameters are stored either as a list ([{name, value}]) or as an object ({name: value}).
const cleanParams = (t, p) => (Array.isArray(p) ? redactParamList(t, p) : redactParamObject(t, p));

function diff(row, safe, fields) {
  const data = {};
  for (const f of fields) if (!same(row[f], safe[f])) data[f] = safe[f];
  return data;
}

async function main() {
  console.log(APPLY ? 'APPLY' : 'dry run (add --apply to write)');
  await scan('watiMessageLog', { id: true, templateName: true, parameters: true, renderedText: true }, (row) => {
    const safe = redactRow(row);
    safe.parameters = cleanParams(row.templateName, row.parameters);
    return diff(row, safe, ['parameters', 'renderedText']);
  });
  await scan('whatsAppMessage', { id: true, templateName: true, parameters: true, text: true, raw: true }, (row) => {
    const safe = redactRow(row);
    safe.parameters = cleanParams(row.templateName, row.parameters);
    if (row.raw) { try { safe.raw = JSON.parse(maskCodeDigits(JSON.stringify(row.raw))); } catch { safe.raw = null; } }
    return diff(row, safe, ['text', 'parameters', 'raw']);
  });
}

main().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => prisma.$disconnect());
