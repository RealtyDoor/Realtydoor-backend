const Razorpay = require('razorpay');
const crypto = require('crypto');
const logger = require('./logger');

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// RazorpayX (payouts) has its own live key pair, separate from the payment gateway's (12 Dec 2026). Contacts, fund accounts,
// validations and payouts go through this client; with no RAZORPAYX_* keys set it is the payment client (test mode shares one pair).
const razorpayX = process.env.RAZORPAYX_KEY_ID && process.env.RAZORPAYX_KEY_SECRET
  ? new Razorpay({ key_id: process.env.RAZORPAYX_KEY_ID, key_secret: process.env.RAZORPAYX_KEY_SECRET })
  : razorpay;
const payoutKeyId = () => process.env.RAZORPAYX_KEY_ID || process.env.RAZORPAY_KEY_ID || '';

// Audit Nov 2026 (F16). No Razorpay call waits for ever: after this a call fails as an unknown answer, which the payout code already
// treats as "do not roll back, look it up". RAZORPAY_TIMEOUT_MS changes it.
for (const c of [razorpay, razorpayX]) if (c.api?.rq?.defaults) c.api.rq.defaults.timeout = Number(process.env.RAZORPAY_TIMEOUT_MS) || 30000;
// Payment endpoints (refund lists) use the payment key; everything else raw here is RazorpayX.
const clientFor = (url) => (String(url).startsWith('/v1/payments') ? razorpay : razorpayX);

// razorpay@2.9.x has no `contacts`, `payouts`, or fund-account-validation
// resource wrappers, and its own `api.post()` helper doesn't forward custom
// headers (needed below for the payout idempotency header) — so these go
// straight through the underlying axios instance the SDK already configures
// with the right baseURL and basic-auth credentials, mirroring the error
// shape (`{statusCode, error}`) the SDK's own resources throw.
function normalizeRawApiError(err) {
  if (err.response) throw { statusCode: err.response.status, error: err.response.data.error };
  throw err;
}

async function rawPost(url, data, headers) {
  try {
    const res = await clientFor(url).api.rq.post(url, data, headers ? { headers } : undefined);
    return res.data;
  } catch (err) {
    normalizeRawApiError(err);
  }
}

async function rawGet(url) {
  try {
    const res = await clientFor(url).api.rq.get(url);
    return res.data;
  } catch (err) {
    normalizeRawApiError(err);
  }
}

async function createOrder(amountInPaise, receipt, notes = {}) {
  return razorpay.orders.create({
    amount: amountInPaise,
    currency: 'INR',
    receipt,
    notes,
  });
}

async function createEscrowOrder(amountInPaise, receipt) {
  return razorpay.orders.create({
    amount: amountInPaise,
    currency: 'INR',
    receipt,
    notes: { type: 'escrow' },
  });
}

// RazorpayX Payouts — escrow release pays the seller's bank account directly
// from the RAZORPAYX_ACCOUNT_NUMBER current account (IFSC + account number),
// so sellers never need to be onboarded as a Razorpay Route linked account.
async function createPayoutContact(name, email, phone) {
  return rawPost('/v1/contacts', { name, email, contact: phone, type: 'vendor' });
}

async function createPayoutFundAccount(contactId, name, ifsc, accountNumber) {
  return razorpayX.fundAccount.create({
    contact_id: contactId,
    account_type: 'bank_account',
    bank_account: { name, ifsc, account_number: accountNumber },
  });
}

// referenceId is just a human-readable label RazorpayX stores on the payout
// (capped at 40 chars by Razorpay itself) — it is NOT an idempotency
// mechanism (confirmed against current Razorpay docs). Real idempotency
// requires the `X-Payout-Idempotency` header (mandatory on every payout
// since March 2025): a retried request with the same header value returns
// the original payout's state instead of paying out twice.
//
// BE-1/BE-1-followup — idempotencyKeyInput is a SEPARATE string from
// referenceId, not derived from it: the real key needs
// `${leg}:${escrowId}:${fundAccountId}:${amountPaise}:${attempt}` to
// actually distinguish a changed fund account (e.g. a corrected bank
// account on retry) from the original attempt, but that full string would
// blow past referenceId's 40-char cap. Callers that don't pass one get the
// old behavior (hash of referenceId itself) for backward compatibility.
async function createPayout(fundAccountId, amountInPaise, referenceId, idempotencyKeyInput) {
  // RazorpayX caps X-Payout-Idempotency at 36 characters; a full sha256 hex digest is 64.
  const idempotencyKey = crypto.createHash('sha256').update(idempotencyKeyInput || referenceId).digest('hex').slice(0, 36);
  return rawPost('/v1/payouts', {
    account_number: process.env.RAZORPAYX_ACCOUNT_NUMBER,
    fund_account_id: fundAccountId,
    amount: amountInPaise,
    currency: 'INR',
    mode: 'NEFT',
    purpose: 'payout',
    reference_id: referenceId,
  }, { 'X-Payout-Idempotency': idempotencyKey });
}

// Audit Nov 2026, F1: see isClearRefusal in lib/refundFailure.js for when a failed create call means "we do not know".
// Finds a payout by the reference id we sent with it (esc_s_<escrowId>_a<attempt> / esc_p_...). This is how a payout whose
// create call got no answer is found again. Returns the payout, or null when RazorpayX has none. Throws when RazorpayX
// cannot be asked, so the caller can refuse to guess.
async function findPayoutByReference(referenceId) {
  const account = encodeURIComponent(process.env.RAZORPAYX_ACCOUNT_NUMBER || '');
  const res = await rawGet(`/v1/payouts?account_number=${account}&reference_id=${encodeURIComponent(referenceId)}&count=10`);
  const items = Array.isArray(res?.items) ? res.items : [];
  // Filtered here too, so a list endpoint that ignored the filter can never hand back someone else's payout.
  const matches = items.filter((p) => p.reference_id === referenceId);
  // Fail safe: rows with another reference mean the filter was not applied, so "not in this page" proves nothing.
  // Throwing makes every caller treat it as "could not check" and refuse to move money.
  if (!matches.length && items.length) throw new Error('RazorpayX did not filter payouts by reference id; cannot tell whether the payout exists');
  if (!matches.length) return null;
  const rank = (p) => (['processed', 'processing', 'queued', 'pending'].includes(p.status) ? 0 : 1);
  return matches.sort((a, b) => rank(a) - rank(b))[0];
}

const FUND_ACCOUNT_VALIDATION_POLL_ATTEMPTS = 3;
const FUND_ACCOUNT_VALIDATION_POLL_DELAY_MS = 1500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Penny-drop check before sending real money to a bank account for the first
// time (e.g. a typo'd-but-valid account number belonging to someone else).
// Account Validation is unavailable in Razorpay test mode and is itself
// async, so this is deliberately soft-fail: anything that isn't a definite
// "this account is inactive" (an unsupported/test-mode error, or the
// validation not completing within a few seconds) is logged and the payout
// proceeds anyway, rather than blocking release on a check that can't always
// run. label is 'seller' or 'partner', used only for logging.
async function validateFundAccountOrWarn(fundAccountId, label) {
  if (payoutKeyId().startsWith('rzp_test_')) return;

  let validation;
  try {
    validation = await rawPost('/v1/fund_accounts/validations', {
      account_number: process.env.RAZORPAYX_ACCOUNT_NUMBER,
      fund_account: { id: fundAccountId },
      amount: 100,
      currency: 'INR',
    });
  } catch (err) {
    logger.warn('[RazorpayX] Fund account validation unavailable — proceeding without it', {
      fundAccountId, label, error: err?.error?.description || err.message,
    });
    return;
  }

  for (let attempt = 0; attempt < FUND_ACCOUNT_VALIDATION_POLL_ATTEMPTS && validation.status === 'created'; attempt++) {
    await sleep(FUND_ACCOUNT_VALIDATION_POLL_DELAY_MS);
    try {
      validation = await rawGet(`/v1/fund_accounts/validations/${validation.id}`);
    } catch (err) {
      break;
    }
  }

  if (validation.status === 'completed' && validation.results?.account_status === 'inactive') {
    throw new Error(`Fund account validation flagged the ${label}'s account as inactive — refusing to pay out`);
  }
  if (validation.status !== 'completed') {
    logger.warn('[RazorpayX] Fund account validation did not complete in time — proceeding without confirmation', {
      fundAccountId, label, status: validation.status,
    });
  }
}

async function refundPayment(paymentId, amountInPaise) {
  return razorpay.payments.refund(paymentId, { amount: amountInPaise });
}

// Security audit run-2 (28 Nov 2026, escrow.refund-rollback-on-unknown-outcome). After a refund call gets no answer, ask Razorpay
// whether the refund was made anyway: the newest refund on this payment for exactly this amount, created since `sinceMs`, that we
// have not recorded. Returns it, or null when none is listed. Throws when Razorpay cannot be asked (the caller then treats the
// outcome as unknown).
async function findRecentRefund(paymentId, amountInPaise, sinceMs, knownIds = []) {
  const res = await rawGet(`/v1/payments/${encodeURIComponent(paymentId)}/refunds?count=100`);
  const items = Array.isArray(res?.items) ? res.items : [];
  const sinceSec = Math.floor((sinceMs - 60 * 1000) / 1000); // a minute of clock slack
  return items
    .filter((r) => r && r.amount === amountInPaise && !knownIds.includes(r.id) && (r.created_at || 0) >= sinceSec && r.status !== 'failed')
    .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0] || null;
}

// Both signature checks below must NEVER throw — a missing or wrong-length
// `signature` (fully attacker/caller-controlled: a webhook header or request
// body field) previously reached crypto.timingSafeEqual with mismatched
// buffer lengths, which throws a RangeError instead of returning false. In
// the webhook controller that throw escaped as an unhandled promise
// rejection and crashed the entire process — a single unauthenticated
// request to a necessarily-public endpoint. Same guard pattern as
// otpAuth.js's codeMatches.
function verifyWebhookSignature(rawBody, signature) {
  if (typeof signature !== 'string' || !signature) return false;
  // An empty or missing secret verifies nothing: HMAC with an empty key can be computed by anyone.
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) return false;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex');
  const expectedBuf = Buffer.from(expected);
  const signatureBuf = Buffer.from(signature);
  if (expectedBuf.length !== signatureBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, signatureBuf);
}

function verifyPaymentSignature(orderId, paymentId, signature) {
  if (typeof signature !== 'string' || !signature) return false;
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) return false;
  const body = `${orderId}|${paymentId}`;
  const expected = crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');
  const expectedBuf = Buffer.from(expected);
  const signatureBuf = Buffer.from(signature);
  if (expectedBuf.length !== signatureBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, signatureBuf);
}

module.exports = {
  razorpay,
  createOrder,
  createEscrowOrder,
  createPayoutContact,
  createPayoutFundAccount,
  createPayout,
  findPayoutByReference,
  validateFundAccountOrWarn,
  refundPayment,
  findRecentRefund,
  verifyWebhookSignature,
  verifyPaymentSignature,
  // BE-2 — exported so escrowPayout.service.js can live-fetch a payout's
  // current status (GET /v1/payouts/:id) without duplicating rawGet's
  // auth/error-shape handling.
  rawGet,
  razorpayX,
};
