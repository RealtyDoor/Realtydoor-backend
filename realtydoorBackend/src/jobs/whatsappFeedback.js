const cron = require('node-cron');
const prisma = require('../lib/prisma');
const { sendBuyerFeedbackRequest } = require('../lib/wati');
const logger = require('../lib/logger');

// Runs every hour.
// Fires WhatsApp buyer feedback bot 24h after site visit OTP verified (PRD §5 Leakage 1).
// If buyer says "Yes" but partner marked "Dropped", Admin gets a discrepancy alert.
//
// Audit Nov 2026 (L1). The filter was `whatsappSentAt: null`. In MongoDB a field that was never written is not null, so it matched
// nothing and no buyer was ever asked. NOT_YET covers both. A visit older than MAX_AGE_DAYS is left alone: asking a buyer about a
// visit from weeks ago (everything that piled up while the job found nothing) would only confuse them.
const notYet = (field) => ({ OR: [{ [field]: null }, { [field]: { isSet: false } }] });
const MAX_AGE_DAYS = 7;
const dueWhere = (now = Date.now()) => ({
  isOtpVerified: true,
  otpVerifiedAt: { lte: new Date(now - 24 * 60 * 60 * 1000), gte: new Date(now - MAX_AGE_DAYS * 24 * 60 * 60 * 1000) },
  status: { not: 'DROPPED' },
  AND: [notYet('whatsappSentAt'), notYet('doNotContactAt')], // L3: a buyer who asked not to be contacted is not asked
});

// Security audit run-2 (28 Nov 2026), users/consent-withdrawal-all-not-enforced. These jobs message lead.buyerPhone with no user,
// so notificationGate fails open. A buyer who withdrew all consent or asked for account deletion must not get the feedback bot or
// the follow-up nudge. Matched by the lead's buyerId and, for a lead typed in without one, by the same mobile number. Nothing is
// written to the lead, so cancelling the deletion lets the messages resume inside their usual windows.
// Returns the ids of leads to skip, or null when the check itself failed (the caller then sends nothing this run).
async function leadsOfWithdrawnBuyers(leads) {
  const ids = [...new Set(leads.map((l) => l.buyerId).filter(Boolean))];
  const phones = [...new Set(leads.map((l) => l.buyerPhone).filter(Boolean))];
  if (!ids.length && !phones.length) return new Set();
  let users;
  try {
    users = (await prisma.user.findMany({
      where: {
        AND: [
          { OR: [...(ids.length ? [{ id: { in: ids } }] : []), ...(phones.length ? [{ phone: { in: phones } }] : [])] },
          { OR: [{ consentWithdrawnAt: { not: null } }, { deletionRequestedAt: { not: null } }, { deletedAt: { not: null } }] },
        ],
      },
      select: { id: true, phone: true },
    })) || [];
  } catch (err) {
    logger.error('[Jobs] withdrawn-buyer check failed; sending nothing this run', { error: err.message });
    return null;
  }
  const badIds = new Set(users.map((u) => u.id));
  const badPhones = new Set(users.map((u) => u.phone).filter(Boolean));
  return new Set(leads.filter((l) => (l.buyerId && badIds.has(l.buyerId)) || badPhones.has(l.buyerPhone)).map((l) => l.id));
}

function start() {
  cron.schedule('0 * * * *', async () => {
    let leads;
    try {
      leads = await prisma.lead.findMany({
        where: dueWhere(),
        include: { assignedPartner: { select: { name: true, companyName: true } } },
        orderBy: { otpVerifiedAt: 'asc' },
      });
    } catch (err) {
      logger.error('[WhatsAppFeedbackJob] DB query failed', { error: err.message, stack: err.stack });
      return;
    }

    if (!leads.length) return;

    const skip = await leadsOfWithdrawnBuyers(leads);
    if (!skip) return;

    logger.info(`[WhatsAppFeedbackJob] Processing ${leads.length} lead(s)`);

    for (const lead of leads) {
      if (skip.has(lead.id)) continue; // buyer withdrew consent or asked for deletion
      try {
        const partnerName = lead.assignedPartner?.companyName
          || lead.assignedPartner?.name
          || 'your agent';

        // Audit Nov 2026 (O5). Claim first, send second: the claim is a conditional write, so an overlapping run (or a second server)
        // cannot send the same buyer the same message. If the send fails the claim is undone and the next run tries again.
        const claim = await prisma.lead.updateMany({
          where: { AND: [{ id: lead.id }, notYet('whatsappSentAt')] },
          data: { whatsappSentAt: new Date(), buyerFeedbackStatus: 'PENDING' },
        });
        if (claim.count === 0) continue;
        try {
          await sendBuyerFeedbackRequest(lead.buyerPhone, partnerName);
        } catch (err) {
          await prisma.lead.updateMany({ where: { id: lead.id }, data: { whatsappSentAt: null, buyerFeedbackStatus: null } }).catch(() => null);
          throw err;
        }
        logger.info('[WhatsAppFeedbackJob] Feedback sent', { leadId: lead.id });
      } catch (err) {
        logger.error('[WhatsAppFeedbackJob] Failed for lead', {
          leadId: lead.id,
          error: err.message,
        });
      }
    }
  });

  logger.info('[Jobs] WhatsApp feedback job scheduled (every hour)');
}

module.exports = { start, dueWhere, notYet, leadsOfWithdrawnBuyers };
