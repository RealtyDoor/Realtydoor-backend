const rateLimit = require('express-rate-limit');

// BE-16 — express-rate-limit sends its `message` body directly, bypassing
// ApiError/errorHandler.js entirely, so none of these 429s ever carried a
// `data.code` the FE could branch on — indistinguishable from any other 429
// (e.g. a domain-specific lock like OTP_LOCKED/LEAD_OTP_LOCKED, which DO go
// through ApiError with their own codes and are untouched by this).
function rateLimitMessage(message) {
  return { success: false, message, data: { code: 'RATE_LIMITED' } };
}

const BASE = {
  standardHeaders: true,  // Return rate limit info in RateLimit-* headers
  legacyHeaders: false,   // Disable X-RateLimit-* headers
  skip: () => process.env.NODE_ENV === 'test',
};

// A header/polling-style endpoint the frontend hits on effectively every page
// load to render a badge count — never worth rate-limiting on its own, at
// either the IP or the per-user layer below.
const skipUnreadCount = (req) => process.env.NODE_ENV === 'test' || req.path.endsWith('/unread-count');

// IP-keyed, app-wide outer safety net (app.js mounts this on all of /api).
// Raised substantially from the old max: 100 — behind a proxy/SSR layer that
// forwards every browser's request through one outbound IP (e.g. a Next.js
// server making server-side calls to this API), every real visitor shared
// that single IP's budget, so a handful of active users could 429 each other
// on routine polling (unread-count was the one actually observed in the
// browser). Authenticated routes get the real, meaningful limit from
// perUserLimiter below instead — this is just the outer DDoS/scrape backstop.
const defaultLimiter = rateLimit({
  ...BASE,
  skip: skipUnreadCount,
  windowMs: 15 * 60 * 1000,
  // RATE_LIMIT_IP_MAX raises it for a test deployment, where every visitor's request reaches us from the website's server.
  max: Number(process.env.RATE_LIMIT_IP_MAX) || 1000,
  message: rateLimitMessage('Too many requests, please try again later.'),
});

// Keyed by the authenticated user, not the connecting IP — apply this *after*
// `authenticate` in a router (req.user must already be set). Mounted on the
// big authenticated routers (admin/users/partners/disputes/notifications)
// so many real users behind the same proxy IP each get their own budget,
// instead of all sharing defaultLimiter's one IP-keyed bucket.
const perUserLimiter = rateLimit({
  ...BASE,
  skip: skipUnreadCount,
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_USER_MAX) || 300, // an admin dashboard alone can make a few hundred calls in 15 minutes
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many requests, please try again later.'),
});

// Keyed by the signed-in user (every route that uses it runs `authenticate` first), falling back to the IP,
// so two people on one network (an office, or the website's own server) do not use up each other's 5 tries.
const otpLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many OTP requests. Try again in 1 hour.'),
});

// Reception desk (23 Nov 2026). A receptionist records many visits an hour, so the 5-an-hour otpLimiter would stop the desk. Only
// FAILED entries count here (a wrong code, a refusal): the per-lead 3-try lock is what stops code guessing, and this caps a run of
// failures across leads.
const receptionVisitLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 20,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many failed entries in the last hour. Try again later or ask an admin.'),
});

// Walk-in phone check at the reception desk (6 Dec 2026). Every check counts, found or not: a full phone number answers with a name,
// so this caps how many numbers one receptionist can try (a busy desk sees a few dozen walk-ins a day, not 60 an hour).
const receptionPhoneCheckLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 60,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many phone checks in the last hour. Record the walk-in without checking, or ask an admin.'),
});

// Audit Nov 2026 (L5). Booking a visit sends the buyer a WhatsApp code. A busy partner books many visits, so this is wider than
// otpLimiter; the one-a-minute gap per lead (leads.service assertVisitAction) is what protects a single buyer.
const visitBookingLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many visits booked in the last hour. Try again later.'),
});

// Audit Nov 2026 (P1, P8). Registering or changing a payout bank account creates a RazorpayX fund account and a bank
// check each time; a partner needs it once or twice, never in a loop.
const payoutAccountLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many bank account attempts. Try again in 1 hour.'),
});

// A new support ticket notifies every admin. Replies inside a ticket are capped per ticket in the service.
const supportTicketLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many support tickets in the last hour. Reply on an open ticket instead.'),
});

// One review per buyer per listing is enforced by a unique index; this stops a script walking every listing.
const reviewLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 10,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many reviews in the last hour. Try again later.'),
});

const authLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: rateLimitMessage('Too many auth attempts.'),
});

const uploadLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 50,
  message: rateLimitMessage('Upload limit reached. Try again later.'),
});

// Property search runs an unindexed regex scan on `q`/`locality` — cap it
// tighter than the global default so typeahead-style hammering can't drown
// out the DB for everyone else.
const searchLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 1000,
  max: 30,
  message: rateLimitMessage('Too many search requests, please slow down.'),
});

// Per-IP guard on the new phone-OTP auth endpoints (signup/login/Google-complete).
// The per-phone limit (resend cooldown + hourly cap) is enforced separately in
// lib/otpAuth.js against the PhoneOtp row itself — that's what actually stops
// someone spamming a stranger's WhatsApp; this just slows distributed abuse
// across many phone numbers from one IP.
const otpSendLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: rateLimitMessage('Too many requests. Try again later.'),
});

const otpVerifyLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: rateLimitMessage('Too many attempts. Try again later.'),
});

// Per-user guard on the Google-onboarding phone-completion endpoints. Unlike
// signup/login (public, keyed by IP is all we have), these routes run behind
// `authenticate`, so any signed-in user could otherwise target a different
// phone number on every request — bounded only by per-IP and per-phone caps,
// neither of which stops one account from working through many numbers.
// Keyed by req.user.id, so this must sit after `authenticate` in the chain.
const perUserPhoneOtpLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many phone-verification requests. Try again later.'),
});

// Backend gaps handoff, 2026-10-10 (#4) — withdraw and account-deletion
// requests are idempotent (re-calling just re-stamps the same state), so
// this is purely abuse/mistake protection, not a correctness requirement.
// Keyed by user, same pattern as perUserPhoneOtpLimiter.
const privacyActionLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many requests. Try again later.'),
});

// Money-adjacent PDFs (receipt, fee tax invoice) are generated on demand; a buyer needs a handful, not hundreds.
// Keyed by the signed-in buyer, so it must sit after `authenticate`.
const documentLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many document downloads. Try again in a few minutes.'),
});

// Adding a new locality from the listing form: a partner adds one now and then, never dozens.
const localitySuggestLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many new localities added. Try again later.'),
});

// Public forms (contact, NRI lead, service request, report a listing): anyone can post these, and each one creates a row and tells the admins.
// 10 an hour per client address is far more than a real visitor needs. It only works if the real client address reaches the API (see
// TRUST_PROXY_HOPS in app.js). FORM_RATE_LIMIT_MAX raises it for a test deployment where every visitor shares one address.
function makePublicFormLimiter({ max = Number(process.env.FORM_RATE_LIMIT_MAX) || 10, enabledInTest = false } = {}) {
  return rateLimit({
    ...BASE,
    skip: () => process.env.NODE_ENV === 'test' && !enabledInTest,
    windowMs: 60 * 60 * 1000,
    max,
    message: rateLimitMessage('Too many submissions from your connection. Please try again later, or call us.'),
  });
}
const publicFormLimiter = makePublicFormLimiter();

// Audit Nov 2026 (A4). File uploads by a signed-in person, counted per account (uploadLimiter above is per IP, for routes
// that run before sign-in is known). Must sit after `authenticate` and before the multer uploader, so a blocked request stores nothing.
const userUploadLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 60 * 1000,
  max: Number(process.env.UPLOAD_RATE_LIMIT_USER_MAX) || 120,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Upload limit reached. Try again later.'),
});

// Audit Nov 2026 (A4, F19). Starting and confirming a payment: each start creates a Razorpay order, so cap it per buyer.
const paymentStartLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many payment attempts. Try again in a few minutes.'),
});
const paymentVerifyLimiter = rateLimit({
  ...BASE,
  windowMs: 15 * 60 * 1000,
  max: 40,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: rateLimitMessage('Too many payment attempts. Try again in a few minutes.'),
});

// Audit Nov 2026 (A5). Webhooks are mounted before the app-wide limiter, so they get their own. Per sender IP; generous,
// because Razorpay and WATI send bursts, but a flood of forged calls no longer reaches signature checks without limit.
const webhookLimiter = rateLimit({
  ...BASE,
  windowMs: 60 * 1000,
  max: Number(process.env.WEBHOOK_RATE_LIMIT_MAX) || 300,
  message: rateLimitMessage('Too many requests.'),
});

module.exports = {
  userUploadLimiter, receptionVisitLimiter, receptionPhoneCheckLimiter, paymentStartLimiter, paymentVerifyLimiter, webhookLimiter,
  makePublicFormLimiter, publicFormLimiter,
  documentLimiter, localitySuggestLimiter,
  defaultLimiter, perUserLimiter, otpLimiter, visitBookingLimiter, authLimiter, uploadLimiter, searchLimiter,
  otpSendLimiter, otpVerifyLimiter, perUserPhoneOtpLimiter, privacyActionLimiter,
  payoutAccountLimiter, supportTicketLimiter, reviewLimiter,
};
