const { success, created } = require('../../utils/ApiResponse');
const ApiError = require('../../utils/ApiError');
const service = require('./users.service');
const {
  requestPhoneOtpSchema,
  verifyPhoneOtpSchema,
  toggleFavoriteSchema,
  uploadDocumentSchema,
  raiseTicketSchema,
  createLoanSchema,
  updateProfileSchema,
  requestVideoTourSchema,
  raiseDisputeSchema,
  rateLeadSchema,
  updateConsentSchema,
  withdrawConsentSchema,
  requestDeletionSchema,
  reopenTicketSchema,
  verifyTicketSchema,
  ticketCommentSchema,
  cancelLeadSchema,
} = require('./users.validator');

async function requestPhoneOtp(req, res, next) {
  try {
    const { phone } = requestPhoneOtpSchema.parse(req.body);
    const result = await service.requestPhoneOtp(req.user.id, phone);
    success(res, result);
  } catch (err) { next(err); }
}

async function verifyPhoneOtp(req, res, next) {
  try {
    const { phone, otp } = verifyPhoneOtpSchema.parse(req.body);
    const result = await service.verifyPhoneOtp(req.user.id, phone, otp);
    success(res, result, 'Phone number verified');
  } catch (err) { next(err); }
}

async function getMyLeads(req, res, next) {
  try {
    const leads = await service.getMyLeads(req.user.id);
    success(res, leads);
  } catch (err) { next(err); }
}

async function getMyPayments(req, res, next) {
  try {
    success(res, await service.getMyPayments(req.user.id));
  } catch (err) { next(err); }
}

async function getMyServicePayments(req, res, next) {
  try {
    success(res, await service.getMyServicePayments(req.user.id));
  } catch (err) { next(err); }
}

async function getServiceReceipt(req, res, next) {
  try {
    const pdf = await service.getServiceReceipt(req.user.id, req.params.id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="service-receipt-${req.params.id}.pdf"`);
    res.send(pdf);
  } catch (err) { next(err); }
}

async function getMyLead(req, res, next) {
  try {
    const lead = await service.getMyLead(req.user.id, req.params.id);
    success(res, lead);
  } catch (err) { next(err); }
}

async function getMyRatings(req, res, next) {
  try { success(res, await service.getMyRatings(req.user.id)); } catch (err) { next(err); }
}

async function updateLeadRating(req, res, next) {
  try {
    const data = rateLeadSchema.parse(req.body);
    success(res, await service.updateLeadRating(req.user.id, req.params.leadId, data), 'Rating updated');
  } catch (err) { next(err); }
}

async function rateLead(req, res, next) {
  try {
    const data = rateLeadSchema.parse(req.body);
    const lead = await service.rateLead(req.user.id, req.params.leadId, data);
    success(res, lead, 'Rating submitted');
  } catch (err) { next(err); }
}

async function getCancelQuote(req, res, next) {
  try { success(res, await service.getCancelQuote(req.user.id, req.params.id)); } catch (err) { next(err); }
}

async function confirmDeal(req, res, next) {
  try { success(res, await service.confirmDeal(req.user.id, req.params.id), 'Thanks for confirming'); } catch (err) { next(err); }
}

async function cancelLead(req, res, next) {
  try {
    const data = cancelLeadSchema.parse(req.body);
    const result = await service.cancelLead(req.user.id, req.params.id, data);
    success(res, result, 'Inquiry cancelled');
  } catch (err) { next(err); }
}

async function updateConsent(req, res, next) {
  try {
    const data = updateConsentSchema.parse(req.body);
    const result = await service.updateConsent(req.user.id, data, req.ip, req.headers['user-agent']);
    success(res, result, 'Consent recorded');
  } catch (err) { next(err); }
}

async function getConsentState(req, res, next) {
  try {
    const result = await service.getConsentState(req.user.id);
    success(res, result);
  } catch (err) { next(err); }
}

// Backend gaps handoff, 2026-10-10 (#1) — GET /user/privacy, the nested
// shape the frontend actually calls. GET /user/consent above is kept as-is
// for whatever still reads its flatter shape.
async function getPrivacyState(req, res, next) {
  try {
    const result = await service.getPrivacyState(req.user.id);
    success(res, result);
  } catch (err) { next(err); }
}

// Canonical: POST /user/consent/withdraw { scope: 'MARKETING' | 'ALL' }.
async function withdrawConsent(req, res, next) {
  try {
    const { scope } = withdrawConsentSchema.parse(req.body);
    const result = await service.withdrawConsent(req.user.id, scope, req.ip, req.headers['user-agent']);
    success(res, result, 'Consent withdrawn');
  } catch (err) { next(err); }
}

// Legacy alias: POST /user/privacy/withdraw-consent, no body. Defaults to
// the lighter, non-destructive scope — an old caller that never knew about
// `scope: 'ALL'` must not suddenly start deleting the account.
async function withdrawConsentLegacy(req, res, next) {
  try {
    const result = await service.withdrawConsent(req.user.id, 'MARKETING', req.ip, req.headers['user-agent']);
    success(res, result, 'Consent withdrawn');
  } catch (err) { next(err); }
}

// Canonical: POST /user/account/deletion-request { confirm: true, reason? }.
async function requestAccountDeletion(req, res, next) {
  try {
    const { reason } = requestDeletionSchema.parse(req.body);
    const result = await service.requestAccountDeletion(req.user.id, reason, req.ip, req.headers['user-agent']);
    success(res, result, 'Account deletion requested. You have 30 days to cancel this before your data is anonymised.');
  } catch (err) { next(err); }
}

// Legacy alias: POST /user/privacy/delete-account, no body — the call
// itself is treated as confirmation, matching its old no-body contract.
async function requestAccountDeletionLegacy(req, res, next) {
  try {
    const result = await service.requestAccountDeletion(req.user.id, undefined, req.ip, req.headers['user-agent']);
    success(res, result, 'Account deletion requested. You have 30 days to cancel this before your data is anonymised.');
  } catch (err) { next(err); }
}

async function cancelAccountDeletion(req, res, next) {
  try {
    const result = await service.cancelAccountDeletion(req.user.id, req.ip, req.headers['user-agent']);
    success(res, result, 'Account deletion cancelled');
  } catch (err) { next(err); }
}

async function toggleFavorite(req, res, next) {
  try {
    const { propertyId } = toggleFavoriteSchema.parse(req.body);
    const result = await service.toggleFavorite(req.user.id, propertyId);
    success(res, result);
  } catch (err) { next(err); }
}

async function getClaimableLeads(req, res, next) {
  try { success(res, await service.getClaimableLeads(req.user.id)); } catch (err) { next(err); }
}

async function claimLead(req, res, next) {
  try { success(res, await service.claimLead(req.user.id, req.params.id), 'Inquiry added to your account'); } catch (err) { next(err); }
}

async function getDocuments(req, res, next) {
  try {
    const docs = await service.getDocuments(req.user.id);
    success(res, docs);
  } catch (err) { next(err); }
}

async function deleteDocument(req, res, next) {
  try {
    await service.deleteDocument(req.user.id, req.params.id);
    success(res, null, 'Document deleted');
  } catch (err) { next(err); }
}

async function uploadDocument(req, res, next) {
  try {
    if (!req.file) throw new ApiError(400, 'File is required');
    const { documentType } = uploadDocumentSchema.parse(req.body);
    const doc = await service.uploadDocument(req.user.id, documentType, req.file.path, req.file.originalname);
    created(res, doc, 'Document uploaded');
  } catch (err) { next(err); }
}

async function getSubscriptions(req, res, next) {
  try {
    const subs = await service.getSubscriptions(req.user.id);
    success(res, subs);
  } catch (err) { next(err); }
}

// Stores each photo under tickets/<this buyer's id>/, which is the only private folder a ticket or comment accepts from this buyer
// (users.service.js assertOwnPhotoLinks). The answer's links come back signed; send them as they are with the ticket.
async function uploadTicketPhotos(req, res, next) {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) throw new ApiError(400, 'Choose at least one photo.', { code: 'PHOTO_REQUIRED' });
    const urls = await service.uploadTicketPhotos(req.user.id, files);
    created(res, { urls }, 'Photos uploaded');
  } catch (err) { next(err); }
}

async function raiseTicket(req, res, next) {
  try {
    const data = raiseTicketSchema.parse(req.body);
    const ticket = await service.raiseTicket(req.user.id, data.subscriptionId, data);
    created(res, ticket, 'Ticket raised');
  } catch (err) { next(err); }
}

async function getMyTickets(req, res, next) {
  try {
    const tickets = await service.getMyTickets(req.user.id);
    success(res, tickets);
  } catch (err) { next(err); }
}

async function getMyTicketById(req, res, next) {
  try {
    const ticket = await service.getMyTicketById(req.user.id, req.params.id);
    success(res, ticket);
  } catch (err) { next(err); }
}

async function verifyTicket(req, res, next) {
  try {
    const data = verifyTicketSchema.parse(req.body);
    const ticket = await service.verifyTicket(req.user.id, req.params.id, data);
    success(res, ticket, 'Ticket verified and closed');
  } catch (err) { next(err); }
}

async function reopenTicket(req, res, next) {
  try {
    const { reason } = reopenTicketSchema.parse(req.body);
    const ticket = await service.reopenTicket(req.user.id, req.params.id, reason);
    success(res, ticket, 'Ticket reopened');
  } catch (err) { next(err); }
}

async function withdrawTicket(req, res, next) {
  try {
    await service.withdrawTicket(req.user.id, req.params.id);
    success(res, null, 'Ticket withdrawn');
  } catch (err) { next(err); }
}

async function getTicketComments(req, res, next) {
  try {
    const comments = await service.getTicketComments(req.user.id, req.params.id);
    success(res, comments);
  } catch (err) { next(err); }
}

async function addTicketComment(req, res, next) {
  try {
    const data = ticketCommentSchema.parse(req.body);
    const comment = await service.addTicketComment(req.user.id, req.params.id, data);
    created(res, comment, 'Comment posted');
  } catch (err) { next(err); }
}

async function createLoanApplication(req, res, next) {
  try {
    const data = createLoanSchema.parse(req.body);
    const loan = await service.createLoanApplication(req.user.id, data);
    created(res, loan, 'Loan application submitted');
  } catch (err) { next(err); }
}

async function getLoanEligibility(req, res, next) {
  try {
    const result = await service.getLoanEligibilityForUser(req.user.id);
    success(res, result);
  } catch (err) { next(err); }
}

async function getMyLoanApplications(req, res, next) {
  try {
    const loans = await service.getMyLoanApplications(req.user.id);
    success(res, loans);
  } catch (err) { next(err); }
}

async function getLoanApplicationById(req, res, next) {
  try {
    const loan = await service.getLoanApplicationById(req.user.id, req.params.id);
    success(res, loan);
  } catch (err) { next(err); }
}

async function getFavorites(req, res, next) {
  try {
    const favs = await service.getFavorites(req.user.id);
    success(res, favs);
  } catch (err) { next(err); }
}

async function updateProfile(req, res, next) {
  try {
    const data = updateProfileSchema.parse(req.body);
    const profile = await service.updateProfile(req.user.id, data, req.ip, req.headers['user-agent']);
    success(res, profile, 'Profile updated');
  } catch (err) { next(err); }
}

async function requestVideoTour(req, res, next) {
  try {
    const { propertyId, userNote } = requestVideoTourSchema.parse(req.body);
    const tour = await service.requestVideoTour(req.user.id, propertyId, userNote);
    res.status(201).json({ success: true, data: tour, message: 'Video tour requested' });
  } catch (err) { next(err); }
}

async function getMyVideoTours(req, res, next) {
  try {
    const tours = await service.getMyVideoTours(req.user.id);
    success(res, tours);
  } catch (err) { next(err); }
}

async function raiseDispute(req, res, next) {
  try {
    const data = raiseDisputeSchema.parse(req.body);
    const dispute = await service.raiseDispute(req.user.id, data);
    created(res, dispute, 'Dispute raised');
  } catch (err) { next(err); }
}

async function getMyDisputes(req, res, next) {
  try {
    const disputes = await service.getMyDisputes(req.user.id);
    success(res, disputes);
  } catch (err) { next(err); }
}

module.exports = {
  requestPhoneOtp, verifyPhoneOtp, getMyLeads, getMyPayments, getMyServicePayments, getServiceReceipt, getMyLead, rateLead, getMyRatings, updateLeadRating, getCancelQuote, cancelLead, confirmDeal, toggleFavorite, getFavorites, updateProfile,
  updateConsent,
  getConsentState, getPrivacyState,
  withdrawConsent, withdrawConsentLegacy,
  requestAccountDeletion, requestAccountDeletionLegacy,
  cancelAccountDeletion,
  getClaimableLeads, claimLead,
  getDocuments, uploadDocument, deleteDocument, getSubscriptions,
  uploadTicketPhotos, raiseTicket, getMyTickets, getMyTicketById, verifyTicket,
  reopenTicket, withdrawTicket, getTicketComments, addTicketComment,
  createLoanApplication, getMyLoanApplications, getLoanApplicationById, getLoanEligibility,
  requestVideoTour, getMyVideoTours,
  raiseDispute, getMyDisputes,
};
