// Onboarding answers kept on a listing (owner, 10 Dec 2026). A listing has no field for these, so they are stored as
// { type, items: [{ key, value }] }: `type` is the onboarding form type whose labels the website uses, `value` is display text.
// Buyers see only `facts`; everything else, the legal answers included, goes to `adminFacts`, which is never in a public response.

// Buyer-visible answers. Anything not listed here is admin-only.
const PUBLIC_FACT_KEYS = [
  'approvingAuthority', 'approvalNumber', 'reraRegistered', 'khataType', 'converted', 'pricePerSqft', 'facings', 'cornerPlots',
  'roadWidth', 'siteWork', 'siteStatus', 'developmentDone', 'waterSource', 'electricity', 'buildingRules', 'plotKind',
];
// Never copied: about the sender, not the property (same idea as onboardingToListing USED), or already on the listing.
const NEVER = new Set(['contactName', 'contactPhone', 'contactEmail', 'contactRole', 'alternatePhone', 'bestTime', 'languages', 'listWhen', 'companyName']);

const MAX_ITEMS = 60;
const MAX_VALUE = 2000;

function display(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (Array.isArray(v)) return v.map(display).filter(Boolean).join(', ');
  if (typeof v === 'object') return '';
  const s = String(v).trim();
  if (/^yes$/i.test(s)) return 'Yes';
  if (/^no$/i.test(s)) return 'No';
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s.slice(0, 10);
  return s.slice(0, MAX_VALUE);
}

/** The facts a converted request gives its listing. `keys` are the answers no listing field took (buildListing notCopied). */
function factsFromAnswers(type, answers, keys) {
  const pub = [];
  const adm = [];
  for (const key of keys) {
    if (NEVER.has(key)) continue;
    const value = display(answers[key]);
    if (!value) continue;
    (PUBLIC_FACT_KEYS.includes(key) ? pub : adm).push({ key, value });
  }
  return {
    facts: pub.length ? { type, items: pub.slice(0, MAX_ITEMS) } : null,
    adminFacts: adm.length ? { type, items: adm.slice(0, MAX_ITEMS) } : null,
  };
}

module.exports = { PUBLIC_FACT_KEYS, factsFromAnswers, display, MAX_ITEMS, MAX_VALUE };
