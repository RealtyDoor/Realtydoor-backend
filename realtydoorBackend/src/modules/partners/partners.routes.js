const router = require('express').Router();
const ctrl = require('./partners.controller');
const leadsCtrl = require('../leads/leads.controller');
const commissionCtrl = require('../commission/commission.controller');
const analyticsCtrl = require('../analytics/analytics.controller');
const listingCtrl = require('../listings/listings.partner.controller');
const dataAckCtrl = require('./dataAck.controller');
const projectCtrl = require('../projects/project.controller');
const referralCtrl = require('../referrals/referral.controller');
const builderInvoiceCtrl = require('../projects/builderInvoice.controller');
const brokerInventory = require('../projects/brokerInventory');
const { authenticate } = require('../../middleware/auth');
const { validateObjectId } = require('../../middleware/validateObjectId');
const { requirePartner } = require('../../middleware/requireRole');
const { requireKyc } = require('../../middleware/requireKyc');
const { kycDocUploader, dealDocUploader, partnerProfilePhotoUploader, taxInvoiceUploader } = require('../../lib/fileUpload');
const moneyCtrl = require('../money/money.controller');
const { uploadLimiter, userUploadLimiter, otpLimiter, perUserLimiter, visitBookingLimiter, payoutAccountLimiter, supportTicketLimiter } = require('../../middleware/rateLimiter');

router.use(authenticate, requirePartner, perUserLimiter);

// KYC submission (no KYC required to submit it)
router.post('/kyc/consent', ctrl.recordKycConsent);
// Role split (12 Dec 2026): the partner's dedicated Realtydoor manager (name and number), for the call / WhatsApp card.
router.get('/my-manager', async (req, res, next) => {
  try { require('../../utils/ApiResponse').success(res, await require('../partnerManager/partnerManager.service').myManager(req.user)); } catch (err) { next(err); }
});
// B12.3 — accept a versioned commission/terms agreement.
router.post('/terms/accept', ctrl.acceptTerms);
// R34 / R35 — lead-data-handling and post-OTP restricted-use consent.
router.get('/data-acknowledgments',  dataAckCtrl.getStatus);
router.post('/data-acknowledgments', dataAckCtrl.record);
// B12.2 — the partner's effective default plus their agreed per-lead terms.
router.get('/rate-cards', commissionCtrl.myRateCards);
router.post('/kyc', uploadLimiter, kycDocUploader.array('documents', 5), ctrl.submitKyc);

// Leads (KYC required)
router.post('/leads',                       requireKyc, leadsCtrl.partnerAddLead);
router.get('/leads',                        requireKyc, leadsCtrl.getMyLeads);
router.get('/leads/:id',                    requireKyc, leadsCtrl.getLeadById);
// Same limiter as the /leads/partner/:id/schedule-visit twin (Audit Nov 2026 L5, P8): booking sends the buyer a WhatsApp code.
router.post('/leads/:id/schedule-visit',    requireKyc, visitBookingLimiter, leadsCtrl.scheduleVisit);
router.post('/leads/:id/resend-otp',        requireKyc, otpLimiter, leadsCtrl.resendOtp);
router.post('/leads/:id/request-otp-override', requireKyc, leadsCtrl.requestOtpOverride);
router.post('/leads/:id/verify-otp',        requireKyc, otpLimiter, leadsCtrl.verifyOtp);
router.patch('/leads/:id/document',         requireKyc, userUploadLimiter,
  dealDocUploader.fields([
    { name: 'visitPhotos', maxCount: 10 }, { name: 'closureDocs', maxCount: 5 },
    // B5.3/B5.4 — one each per deal; closeLead gates on allocationLetter.
    { name: 'allocationLetter', maxCount: 1 }, { name: 'tokenReceipt', maxCount: 1 },
  ]),
  leadsCtrl.uploadDocs
);
router.patch('/leads/:id/status',           requireKyc, leadsCtrl.updateVisitOutcome);
router.patch('/leads/:id/close',            requireKyc, leadsCtrl.closeLead);
router.patch('/leads/:id/request-drop',     requireKyc, leadsCtrl.requestDrop);

// Money model phase 2 — commission paperwork and statements.
// GST-registered partner: tax invoice per deal (no payout until admin accepts it).
router.post('/tax-invoices',  requireKyc, uploadLimiter, taxInvoiceUploader.single('invoice'), moneyCtrl.uploadInvoice);
router.get('/tax-invoices',   moneyCtrl.myInvoices);
// Unregistered partner: commission voucher accepted by OTP.
router.get('/vouchers',                    moneyCtrl.myVouchers);
router.post('/vouchers/:id/request-otp',   otpLimiter, moneyCtrl.voucherOtp);
router.post('/vouchers/:id/accept',        otpLimiter, moneyCtrl.voucherAccept);
router.get('/statements',                  moneyCtrl.myStatements);
router.get('/statements/:escrowId',        moneyCtrl.myStatement);
router.get('/statements/:escrowId/pdf',    moneyCtrl.myStatementPdf);

// Profile
router.get('/profile', ctrl.getProfile);
router.patch('/profile', ctrl.updateProfile);
router.post('/profile/photo', userUploadLimiter, partnerProfilePhotoUploader.single('photo'), ctrl.uploadProfilePhoto);

// Listings (KYC required)
router.get('/listings',    requireKyc, ctrl.getMyListings);
// 4.8 — status of my edits to live listings. Above /listings/:id, or the
// param route would capture "change-requests" as a listing id.
router.get('/listings/change-requests',              requireKyc, listingCtrl.myChangeRequests);
router.patch('/listings/change-requests/:id/withdraw', requireKyc, listingCtrl.withdrawChangeRequest);
router.get('/listings/:id', requireKyc, ctrl.getListing);
// Inventory: mark my live listing available, on hold, sold or rented.
router.patch('/listings/:id/availability', requireKyc, validateObjectId('id'), require('../properties/availability.controller').set);

// 4.10 / 4.11 — builder's own projects and unit inventory (KYC required).
// Static segments above /projects/:id for the same reason as /listings above.
router.post('/projects',                     requireKyc, projectCtrl.create);
router.get('/projects',                      requireKyc, projectCtrl.listMine);
router.get('/projects/:id',                  requireKyc, projectCtrl.getMine);
router.patch('/projects/:id',                requireKyc, projectCtrl.update);
router.post('/projects/:id/units',           requireKyc, projectCtrl.addUnit);
router.post('/projects/:id/units/bulk',      requireKyc, projectCtrl.bulkAddUnits);
router.patch('/projects/:id/units/:unitId',          requireKyc, projectCtrl.updateUnit);
router.patch('/projects/:id/units/:unitId/status',   requireKyc, projectCtrl.setUnitStatus);
router.patch('/projects/:id/units/:unitId/info',     requireKyc, projectCtrl.setUnitInfo); // unit info sheet (6 Dec 2026)
router.delete('/projects/:id/units/:unitId',         requireKyc, projectCtrl.deleteUnit);
// R28 — builder's own brokerage invoices (admin creates; builder views).
// Approved projects and their units, read only, for every verified partner (owner, 8 Dec 2026).
router.get('/project-inventory',     requireKyc, brokerInventory.listCtrl);
router.get('/project-inventory/:id', requireKyc, validateObjectId('id'), brokerInventory.getCtrl);

router.get('/builder-invoices', requireKyc, builderInvoiceCtrl.listMine);

// Finance/escrow summary (KYC required)
router.get('/finance',    requireKyc, ctrl.getFinanceSummary);
// R31 — per-deal payout status/UTR (Released screen, B12.6).
router.get('/payouts',    requireKyc, ctrl.listMyPayouts);
// Ratings from buyers, aggregated from Lead.buyerRating (KYC required)
router.get('/ratings',    requireKyc, ctrl.getRatings);
// Analytics dashboard (KYC required)
// B9.4-B9.6 — my funnel and response times vs the platform median.
router.get('/analytics/benchmark', requireKyc, analyticsCtrl.myBenchmark);
router.get('/analytics',  requireKyc, ctrl.getAnalytics);

// Settings (visit availability, notifications, lead preferences)
router.get('/settings',   ctrl.getSettings);
router.patch('/settings', ctrl.updateSettings);

// Bank account
router.get('/bank-account',   requireKyc, ctrl.getBankAccount);
// B12.1/B12.4 — RazorpayX payout account (no Route onboarding).
router.get('/payout-account',  ctrl.getPayoutAccount);
router.post('/payout-account', payoutAccountLimiter, ctrl.createPayoutAccount);
// BE-14 — the only way to change an ACTIVE account's bank details.
router.post('/payout-account/change-request', payoutAccountLimiter, ctrl.requestPayoutAccountChange);
router.patch('/bank-account', requireKyc, ctrl.updateBankAccount);

// R8 — billing details (for the commission invoice).
router.get('/billing',   requireKyc, ctrl.getBilling);
router.patch('/billing', requireKyc, ctrl.updateBilling);

// R29 — advisor referrals: attach a buyer so the ADVISOR commission line
// pre-fills automatically on their leads. Any KYC'd partner can view/revoke
// their own; creating one is refused by the service unless partnerSubType
// is ADVISOR.
router.post('/referrals',         requireKyc, referralCtrl.createMine);
router.get('/referrals',          requireKyc, referralCtrl.listMine);
router.patch('/referrals/:id/revoke', requireKyc, referralCtrl.revokeMine);

// Support tickets (Help & Support page)
router.get('/support-tickets',      ctrl.getSupportTickets);
router.post('/support-tickets',     supportTicketLimiter, ctrl.createSupportTicket);
router.get('/support-tickets/:id',  validateObjectId('id'), ctrl.getSupportTicketById);
router.post('/support-tickets/:id/reply', validateObjectId('id'), ctrl.replyToSupportTicket);

module.exports = router;
