// Privacy spec, 2026-10-10 — single rule consulted by every email, WhatsApp,
// push and in-app sender, so the Settings screen's toggles actually do
// something. Three tiers:
//   TRANSACTIONAL — receipts, OTPs, security/legal notices. Always sent,
//     regardless of any toggle (the spec's explicit carve-out).
//   MARKETING     — requires the consolidated marketingOptIn to be true.
//   OPERATIONAL   — default. Respects the per-channel toggle
//     (notifEmail/notifWhatsapp/notifPush).
//
// `user` is whatever the caller already has in scope (full User row, or a
// select with just the relevant boolean fields). Many senders target a
// free-text lead's buyerEmail/buyerPhone, which has no User row at all —
// there is no account to check preferences against, so canSend fails open
// (same behaviour as before this gate existed) rather than guessing.
const CATEGORIES = { TRANSACTIONAL: 'TRANSACTIONAL', OPERATIONAL: 'OPERATIONAL', MARKETING: 'MARKETING' };

const CHANNEL_FIELD = { EMAIL: 'notifEmail', WHATSAPP: 'notifWhatsapp', PUSH: 'notifPush' };

function canSend({ user, channel, category = CATEGORIES.OPERATIONAL }) {
  if (category === CATEGORIES.TRANSACTIONAL) return true;
  if (!user) return true;
  // Security audit run-2 (28 Nov 2026), users/consent-withdrawal-all-not-enforced: a buyer who withdrew all consent or asked for
  // deletion gets only transactional and legal notices from here on, whatever their toggles still say. Callers that select only
  // the toggle fields are still covered, because withdrawConsent (scope ALL) also turns those toggles off.
  if (user.consentWithdrawnAt || user.deletionRequestedAt || user.deletedAt) return false;
  if (category === CATEGORIES.MARKETING) return user.marketingOptIn === true;
  const field = CHANNEL_FIELD[channel];
  return field ? user[field] !== false : true;
}

module.exports = { canSend, CATEGORIES };
