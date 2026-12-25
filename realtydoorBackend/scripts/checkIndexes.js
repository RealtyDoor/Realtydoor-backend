/**
 * Read-only: reports whether the three safety indexes that `prisma db push` does NOT create exist on the database in DATABASE_URL.
 * Audit Nov 2026 (O2). Run it against every new database (a fresh production Atlas has none of them) and after a restore.
 *
 *   node scripts/checkIndexes.js
 *
 * A missing one is created with its own script (dry run first, then --apply):
 *   escrow_active_lead_unique   -> node scripts/createEscrowLeadUniqueIndex.js
 *   phone_unique_partial        -> node scripts/createPhoneUniqueIndex.js
 *   email_unique_active_partial -> node scripts/createEmailUniqueIndex.js
 * Exit code 1 when any is missing or differs (unique, key, partial filter), so a deploy step can stop on it.
 */
require('dotenv').config();

// Security audit run-2: a name alone is not enough. An old escrow index with the same name but only two statuses passed this check
// while three money-holding states were unguarded. Each index is now compared on unique, key and the exact partial filter.
const REQUIRED = [
  { collection: 'EscrowTransaction', name: 'escrow_active_lead_unique', why: 'one active token per inquiry',
    key: { leadId: 1 }, partialFilterExpression: { status: { $in: ['HELD', 'PAYMENT_PENDING', 'HELD_PAYOUT_FAILED', 'FROZEN', 'PARTIALLY_REFUNDED'] } } },
  { collection: 'User', name: 'phone_unique_partial', why: 'one account per phone number',
    key: { phone: 1 }, partialFilterExpression: { phone: { $type: 'string' } } },
  { collection: 'User', name: 'email_unique_active_partial', why: 'one active account per email',
    key: { email: 1 }, partialFilterExpression: { deletedAt: null } },
];

/** 'OK', 'MISSING', or 'WRONG: <what differs>' for one required index against the list MongoDB returns. */
function judgeIndex(indexes, r) {
  const found = (indexes || []).find((i) => i.name === r.name);
  if (!found) return 'MISSING';
  const diffs = [];
  if (found.unique !== true) diffs.push('not unique');
  if (JSON.stringify(found.key) !== JSON.stringify(r.key)) diffs.push(`key ${JSON.stringify(found.key)}`);
  if (JSON.stringify(found.partialFilterExpression ?? null) !== JSON.stringify(r.partialFilterExpression)) {
    diffs.push(`filter ${JSON.stringify(found.partialFilterExpression ?? null)}`);
  }
  return diffs.length ? `WRONG: ${diffs.join(', ')}` : 'OK';
}

async function main() {
  const { PrismaClient } = require('@prisma/client');
  const prisma = new PrismaClient();
  let bad = 0;
  try {
    for (const r of REQUIRED) {
      const out = await prisma.$runCommandRaw({ listIndexes: r.collection });
      const verdict = judgeIndex(out?.cursor?.firstBatch, r);
      console.log(`${verdict === 'OK' ? 'OK     ' : verdict.startsWith('WRONG') ? 'WRONG  ' : 'MISSING'} ${r.collection}.${r.name} (${r.why})${verdict.startsWith('WRONG') ? ` ${verdict.slice(7)}` : ''}`);
      if (verdict !== 'OK') bad += 1;
    }
    if (bad) { console.error(`${bad} index(es) missing or wrong: run their scripts before launch.`); process.exitCode = 1; }
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exitCode = 1; });

module.exports = { REQUIRED, judgeIndex };
