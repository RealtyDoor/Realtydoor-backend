const { z } = require('zod');
const { success, created } = require('../../utils/ApiResponse');
const { parsePagination, paginate } = require('../../utils/pagination');
const service = require('./admin.service');
const {
  getUsersQuerySchema,
  assignLeadSchema,
  createLeadSchema,
  confirmLeadSchema,
  rejectLeadSchema,
  rejectPropertySchema,
  verifyKycSchema,
  updateLoanStatusSchema,
  changeUserRoleSchema,
  editPropertySchema,
  approvePropertySchema,
  requestPropertyChangesSchema,
  requestKycDocumentsSchema,
  updateTicketSchema,
  dispatchTicketSchema,
  resolveTicketSchema,
  linkTicketToDealSchema,
  addVendorAvailabilitySchema,
  createStaffMemberSchema,
  updateStaffPermissionsSchema,
  createServiceSchema,
  updateServiceSchema,
  createTeamMemberSchema,
  updateTeamMemberSchema,
  verifyDocumentSchema,
  updateVideoTourSchema,
  createVendorSchema,
  updateVendorSchema,
  adminResolveDisputeSchema,
  moderateReviewSchema,
  createRoutingRuleSchema,
  updateRoutingRuleSchema,
  overrideOtpSchema, suspendUserSchema,
} = require('./admin.validator');
// backend-work-still-open.md #9 — same shape the user-side ticket comment
// endpoint already validates against; reused rather than duplicated.
const { ticketCommentSchema } = require('../users/users.validator');
const disputeService = require('../disputes/disputes.service');
const reviewService  = require('../reviews/reviews.service');
const configService  = require('../config/config.service');
const { upsertConfigSchema } = require('../config/config.validator');
const partnerService = require('../partners/partners.service');
const { setPayoutStatusSchema } = require('../partners/partners.validator');
const { joinRejection } = require('../../lib/rejectionNote');
const ApiError = require('../../utils/ApiError');

async function getLeadById(req, res, next) {
  try {
    const lead = await service.getLeadById(req.params.id, req.user);
    success(res, lead);
  } catch (err) { next(err); }
}

async function getLeads(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getAllLeads(req.query, skip, limit, req.user);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function assignLead(req, res, next) {
  try {
    const { partnerId, reason } = assignLeadSchema.parse(req.body);
    const lead = await service.assignLead(req.params.id, partnerId, req.user.id, req.ip, reason);
    success(res, lead, 'Lead assigned');
  } catch (err) { next(err); }
}

// Auto-assign: the backend picks the partner instead of the admin naming one.
async function autoAssignLead(req, res, next) {
  try {
    const result = await service.autoAssignLead(req.params.id, req.user.id, req.ip);
    success(res, result, `Assigned to ${result.assignedTo.companyName || result.assignedTo.name}`);
  } catch (err) { next(err); }
}

async function autoAssignUnassignedLeads(req, res, next) {
  try {
    const result = await service.autoAssignUnassignedLeads(req.query, req.user.id, req.ip);
    success(res, result, `${result.assignedCount} of ${result.totalConsidered} lead(s) assigned`);
  } catch (err) { next(err); }
}

// backend-work-still-open.md #7
async function listRoutingRules(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listRoutingRules(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function createRoutingRule(req, res, next) {
  try {
    const data = createRoutingRuleSchema.parse(req.body);
    created(res, await service.createRoutingRule(data, req.user.id, req.ip), 'Routing rule created');
  } catch (err) { next(err); }
}

async function updateRoutingRule(req, res, next) {
  try {
    const data = updateRoutingRuleSchema.parse(req.body);
    success(res, await service.updateRoutingRule(req.params.id, data, req.user.id, req.ip), 'Routing rule updated');
  } catch (err) { next(err); }
}

async function deleteRoutingRule(req, res, next) {
  try {
    success(res, await service.deleteRoutingRule(req.params.id, req.user.id, req.ip), 'Routing rule deleted');
  } catch (err) { next(err); }
}

async function dispatchTicketAutomatically(req, res, next) {
  try {
    const result = await service.dispatchTicketAutomatically(req.params.id, req.user.id, req.ip);
    success(res, result, `Dispatched to ${result.vendorName}`);
  } catch (err) { next(err); }
}

async function createLead(req, res, next) {
  try {
    const data = createLeadSchema.parse(req.body);
    // Role split (12 Dec 2026): a BDE may log a lead by hand (an incoming call). It becomes their own lead; they cannot hand it to a partner.
    const { salesAccess } = require('../../lib/leadSales');
    const access = salesAccess(req.user);
    const bde = access.bde || access.teamLead; // a sales manager's own lead is theirs too; they can hand it to a telecaller
    if (bde) delete data.partnerId;
    const lead = await service.createLead(data, req.user.id, req.ip, bde ? { ownerStaffId: req.user.id } : {});
    created(res, lead, 'Lead created');
  } catch (err) { next(err); }
}

async function confirmLead(req, res, next) {
  try {
    const { partnerId } = confirmLeadSchema.parse(req.body ?? {});
    const lead = await service.confirmLead(req.params.id, partnerId, req.user.id, req.ip);
    success(res, lead, lead.warning || 'Lead confirmed');
  } catch (err) { next(err); }
}

async function setDoNotContact(req, res, next) {
  try {
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    success(res, await service.setDoNotContact(req.params.id, enabled, req.user.id, req.ip), enabled ? 'Marked do not contact' : 'Contact allowed again');
  } catch (err) { next(err); }
}

async function getRelatedLeads(req, res, next) {
  try { success(res, await service.getRelatedLeads(req.params.id)); } catch (err) { next(err); }
}

async function rejectLead(req, res, next) {
  try {
    const { reason, reasonCode } = rejectLeadSchema.parse(req.body);
    const lead = await service.rejectLead(req.params.id, reason, req.user.id, req.ip, reasonCode);
    success(res, lead, 'Lead rejected');
  } catch (err) { next(err); }
}

async function setLeadNote(req, res, next) {
  try {
    const { note } = z.object({ note: z.string().trim().max(2000) }).parse(req.body);
    const lead = await service.setLeadAdminNote(req.params.id, note, req.user.id, req.ip);
    success(res, lead, 'Note saved');
  } catch (err) { next(err); }
}

const objectIdLike = z.string().regex(/^[a-f\d]{24}$/i, 'Invalid id');
const leadDetailsSchema = z.object({
  buyerName: z.string().trim().min(2).max(80).optional(),
  buyerEmail: z.union([z.literal(''), z.string().trim().email().max(120)]).optional(),
  buyerPhone: z.string().trim().min(5).max(20).optional(),
  budget: z.string().trim().max(60).optional(),
  city: z.string().trim().max(60).optional(),
  buyerMessage: z.string().trim().max(1500).optional(),
  propertyInterest: z.string().trim().max(200).optional(),
  projectId: z.union([objectIdLike, z.literal('')]).optional(),
}).strict();

async function updateLeadDetails(req, res, next) {
  try {
    const data = leadDetailsSchema.parse(req.body);
    success(res, await service.updateLeadDetails(req.params.id, data, req.user.id, req.ip), 'Lead updated');
  } catch (err) { next(err); }
}

async function overrideLeadOtp(req, res, next) {
  try {
    const { note } = overrideOtpSchema.parse(req.body ?? {});
    const result = await service.overrideLeadOtp(req.params.id, req.user.id, req.ip, note);
    success(res, result, 'OTP unlocked and a fresh code sent to the buyer');
  } catch (err) { next(err); }
}

// 3.5 — admin side of the payout-account clarification flow.
async function setPayoutAccountStatus(req, res, next) {
  try {
    const { status, note } = setPayoutStatusSchema.parse(req.body);
    const result = await partnerService.setPayoutAccountStatus(req.params.id, status, note, req.user.id, req.ip);
    success(res, result, `Payout account marked ${status}`);
  } catch (err) { next(err); }
}

// B125 — re-check the partner's RazorpayX fund account and reconcile the status.
async function syncPayoutAccount(req, res, next) {
  try {
    const result = await partnerService.syncPayoutAccount(req.params.id, req.user.id, req.ip);
    success(res, result, result.changed ? 'Payout account status updated from RazorpayX' : 'Payout account is already in sync');
  } catch (err) { next(err); }
}

// R14 — every partner's payout account in one view, not a one-at-a-time
// status-setter with nothing to list from.
async function listPayoutAccounts(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await partnerService.listPayoutAccounts(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function getPendingProperties(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getPendingProperties(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function approveProperty(req, res, next) {
  try {
    // 4.14 — body is optional; omitting it approves as public + searchable,
    // not featured, which is what approving did before this existed.
    const { visibility } = approvePropertySchema.parse(req.body ?? {});
    const property = await service.approveProperty(req.params.id, req.user.id, req.ip, visibility || {});
    const where = ['public'];
    if (property.isSearchable) where.push('search');
    if (property.isFeatured) where.push('homepage');
    success(res, property, `Property approved (visible in: ${where.join(', ')})`);
  } catch (err) { next(err); }
}

// 4.15 — ask for specific fixes without rejecting the listing.
// R9 — ask for specific KYC documents instead of rejecting.
async function requestKycDocuments(req, res, next) {
  try {
    const { items, note, dueInDays } = requestKycDocumentsSchema.parse(req.body);
    const user = await service.requestKycDocuments(
      req.params.userId, { items, note, dueInDays }, req.user.id, req.ip,
    );
    success(res, user, `Requested ${items.length} document(s)`);
  } catch (err) { next(err); }
}

async function requestPropertyChanges(req, res, next) {
  try {
    const { items, note } = requestPropertyChangesSchema.parse(req.body);
    const property = await service.requestPropertyChanges(
      req.params.id, { items, note }, req.user.id, req.user.name, req.ip,
    );
    success(res, property, `Requested ${items.length} change(s)`);
  } catch (err) { next(err); }
}

async function rejectProperty(req, res, next) {
  try {
    const { reason, note } = rejectPropertySchema.parse(req.body);
    const property = await service.rejectProperty(req.params.id, joinRejection(reason, note), req.user.id, req.ip);
    success(res, property, 'Property rejected');
  } catch (err) { next(err); }
}

async function getPendingKyc(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getPendingKyc(skip, limit, req.query.status);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function verifyKyc(req, res, next) {
  try {
    const { action, note } = verifyKycSchema.parse(req.body);
    const updated = await service.verifyKyc(req.params.userId, action, note, req.user.id, req.ip);
    success(res, updated, `KYC ${action === 'APPROVE' ? 'approved' : 'rejected'}`);
  } catch (err) { next(err); }
}

// 5.x — re-run the automated PAN/GSTIN/RERA check on demand.
async function autoVerifyKyc(req, res, next) {
  try {
    const result = await service.reRunKycAutoVerification(req.params.userId, req.user.id, req.ip);
    success(res, result, result ? 'Automated verification re-run' : 'No PAN/GSTIN/RERA on file to check');
  } catch (err) { next(err); }
}

async function getRevenue(req, res, next) {
  try {
    const summary = await service.getRevenueSummary();
    success(res, summary);
  } catch (err) { next(err); }
}

async function getAuditLogs(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getAuditLogs(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function getUserPrivacyEvents(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const result = await service.getUserPrivacyEvents(req.params.id, req.query, skip, limit, req.user.id, req.ip);
    if (req.query.format === 'csv') {
      res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="privacy-events-${req.params.id}.csv"`);
      return res.send(result.csv);
    }
    success(res, paginate(result.data, result.total, page, limit));
  } catch (err) { next(err); }
}

async function getPartnerMetrics(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getPartnerMetrics(skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function getUsers(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const filters = getUsersQuerySchema.parse(req.query);
    const { data, total, summary } = await service.getAllUsers(filters, skip, limit);
    success(res, { ...paginate(data, total, page, limit), summary });
  } catch (err) { next(err); }
}

async function changeUserRole(req, res, next) {
  try {
    const { role } = changeUserRoleSchema.parse(req.body);
    const updated = await service.changeUserRole(req.params.id, role, req.user.id, req.ip, req.user);
    success(res, updated, `Role updated to ${role}`);
  } catch (err) { next(err); }
}

async function editProperty(req, res, next) {
  try {
    const data = editPropertySchema.parse(req.body);
    const property = await service.editProperty(
      req.params.id, data, req.user.id, req.user.name, req.ip,
    );
    success(res, property, 'Property updated');
  } catch (err) { next(err); }
}

async function getLoans(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getAllLoans(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function getLoanById(req, res, next) {
  try {
    const loan = await service.getLoanById(req.params.id);
    success(res, loan);
  } catch (err) { next(err); }
}

async function updateLoanStatus(req, res, next) {
  try {
    const { status, adminNote, rejectionReason, ...extraFields } = updateLoanStatusSchema.parse(req.body);
    const loan = await service.updateLoanStatus(
      req.params.id, status, status === 'REJECTED' ? (rejectionReason || adminNote) : adminNote, req.user.id, extraFields,
    );
    success(res, loan, 'Loan status updated');
  } catch (err) { next(err); }
}

async function getLoanBankStats(req, res, next) {
  try {
    const stats = await service.getLoanBankStats();
    success(res, stats);
  } catch (err) { next(err); }
}

async function suspendUser(req, res, next) {
  try {
    const { suspend, reason } = suspendUserSchema.parse(req.body ?? {});
    const updated = await service.suspendUser(req.params.id, suspend, reason, req.user.id, req.ip);
    success(res, updated, suspend ? 'User suspended' : 'User unsuspended');
  } catch (err) { next(err); }
}

// ─── 16.x — staff directory / permission matrix ─────────────────────────────

async function listStaff(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listStaff(skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function createStaffMember(req, res, next) {
  try {
    const data = createStaffMemberSchema.parse(req.body);
    const staff = await service.createStaffMember(req.params.id, data, req.user.id, req.ip, req.user);
    created(res, staff, 'Staff member added');
  } catch (err) { next(err); }
}

async function updateStaffPermissions(req, res, next) {
  try {
    const data = updateStaffPermissionsSchema.parse(req.body);
    const staff = await service.updateStaffPermissions(req.params.id, data, req.user.id, req.ip, req.user);
    success(res, staff, 'Permissions updated');
  } catch (err) { next(err); }
}

async function removeStaffMember(req, res, next) {
  try {
    const removed = await service.removeStaffMember(req.params.id, req.user.id, req.ip, req.user);
    success(res, removed, 'Staff member removed');
  } catch (err) { next(err); }
}

async function getTicket(req, res, next) {
  try {
    const ticket = await service.getTicketById(req.params.id);
    success(res, ticket);
  } catch (err) { next(err); }
}

async function getTickets(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.getAllTickets(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function updateTicket(req, res, next) {
  try {
    const { status, vendorName, vendorPhone } = updateTicketSchema.parse(req.body);
    const ticket = await service.updateTicketStatus(req.params.id, status, vendorName, vendorPhone);
    success(res, ticket, 'Ticket updated');
  } catch (err) { next(err); }
}

async function getRatingsSummary(req, res, next) {
  try {
    success(res, await service.getRatingsSummary());
  } catch (err) { next(err); }
}

async function getTicketStats(req, res, next) {
  try {
    const stats = await service.getTicketStats();
    success(res, stats);
  } catch (err) { next(err); }
}

// 7.2 / 7.9 — dispatch a vendor (or reassign, by calling again with a
// different vendorId).
async function dispatchTicket(req, res, next) {
  try {
    const data = dispatchTicketSchema.parse(req.body);
    const ticket = await service.dispatchTicket(req.params.id, data, req.user.id, req.ip);
    success(res, ticket, 'Vendor dispatched');
  } catch (err) { next(err); }
}

// 7.4 / 7.5
async function resolveTicket(req, res, next) {
  try {
    const data = resolveTicketSchema.parse(req.body);
    const ticket = await service.resolveTicket(req.params.id, data, req.user.id, req.ip);
    success(res, ticket, 'Ticket resolved');
  } catch (err) { next(err); }
}

// 7.8
async function linkTicketToDeal(req, res, next) {
  try {
    const { leadId } = linkTicketToDealSchema.parse(req.body);
    const ticket = await service.linkTicketToDeal(req.params.id, leadId, req.user.id, req.ip);
    success(res, ticket, 'Ticket linked to deal');
  } catch (err) { next(err); }
}

// backend-work-still-open.md #9
async function getTicketComments(req, res, next) {
  try {
    const comments = await service.getAdminTicketComments(req.params.id);
    success(res, comments);
  } catch (err) { next(err); }
}

async function addTicketComment(req, res, next) {
  try {
    const data = ticketCommentSchema.parse(req.body);
    const comment = await service.addAdminTicketComment(req.params.id, req.user.id, data, req.ip);
    created(res, comment, 'Comment posted');
  } catch (err) { next(err); }
}

async function getPropertyById(req, res, next) {
  try {
    const property = await service.getPropertyByIdAdmin(req.params.id);
    success(res, property);
  } catch (err) { next(err); }
}

async function getKycById(req, res, next) {
  try {
    const user = await service.getKycByUserId(req.params.userId);
    success(res, user);
  } catch (err) { next(err); }
}

async function getUserById(req, res, next) {
  try {
    const user = await service.getUserByIdAdmin(req.params.id);
    success(res, user);
  } catch (err) { next(err); }
}

async function getUserInquiries(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listUserInquiriesAdmin(req.params.id, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function getUserSubscriptions(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listUserSubscriptionsAdmin(req.params.id, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function listDocuments(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.adminListDocuments(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function verifyDocument(req, res, next) {
  try {
    const { action, note } = verifyDocumentSchema.parse(req.body);
    const doc = await service.adminVerifyDocument(req.params.id, action, note, req.user.id);
    success(res, doc, `Document ${action === 'APPROVE' ? 'approved' : 'rejected'}`);
  } catch (err) { next(err); }
}

async function listContactMessages(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total, statusCounts, unreadCount } = await service.listContactMessages(req.query, skip, limit);
    // statusCounts (and the unread count) ride alongside the pagination envelope so the inbox tabs
    // get their badges without a second request.
    success(res, { ...paginate(data, total, page, limit), statusCounts, unreadCount });
  } catch (err) { next(err); }
}

async function markContactRead(req, res, next) {
  try {
    const msg = await service.markContactRead(req.params.id);
    success(res, msg, 'Marked as read');
  } catch (err) { next(err); }
}

async function listNriLeads(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listNriLeads(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function markNriLeadRead(req, res, next) {
  try {
    const lead = await service.markNriLeadRead(req.params.id);
    success(res, lead, 'Marked as read');
  } catch (err) { next(err); }
}

async function listTeam(req, res, next) {
  try {
    const members = await service.adminListTeam();
    success(res, members);
  } catch (err) { next(err); }
}

async function createTeamMember(req, res, next) {
  try {
    const data = createTeamMemberSchema.parse(req.body);
    const member = await service.adminCreateTeamMember(data);
    created(res, member, 'Team member added');
  } catch (err) { next(err); }
}

async function updateTeamMember(req, res, next) {
  try {
    const data = updateTeamMemberSchema.parse(req.body);
    const member = await service.adminUpdateTeamMember(req.params.id, data);
    success(res, member, 'Team member updated');
  } catch (err) { next(err); }
}

async function deleteTeamMember(req, res, next) {
  try {
    await service.adminDeleteTeamMember(req.params.id);
    success(res, null, 'Team member removed');
  } catch (err) { next(err); }
}

async function getPartnerById(req, res, next) {
  try {
    const partner = await service.getPartnerById(req.params.id);
    success(res, partner);
  } catch (err) { next(err); }
}

async function listServices(req, res, next) {
  try {
    const services = await service.adminListServices();
    success(res, services);
  } catch (err) { next(err); }
}

async function createService(req, res, next) {
  try {
    const data = createServiceSchema.parse(req.body);
    const svc = await service.adminCreateService(data);
    created(res, svc, 'Service created');
  } catch (err) { next(err); }
}

async function updateService(req, res, next) {
  try {
    const data = updateServiceSchema.parse(req.body);
    const svc = await service.adminUpdateService(req.params.id, data);
    success(res, svc, 'Service updated');
  } catch (err) { next(err); }
}

async function deleteService(req, res, next) {
  try {
    await service.adminDeleteService(req.params.id);
    success(res, null, 'Service deactivated');
  } catch (err) { next(err); }
}

async function uploadVideoTourFile(req, res, next) {
  try {
    if (!req.file) throw new ApiError(400, 'Video file is required');
    const tour = await service.uploadVideoTourFile(req.params.id, req.file.path);
    success(res, tour, 'Video uploaded and tour marked completed');
  } catch (err) { next(err); }
}

async function listVideoTours(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.listVideoTours(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function updateVideoTour(req, res, next) {
  try {
    const data = updateVideoTourSchema.parse(req.body);
    const tour = await service.updateVideoTour(req.params.id, data);
    success(res, tour, 'Video tour updated');
  } catch (err) { next(err); }
}

async function listVendors(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await service.adminListVendors(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

// 7.1 — rating + jobsCount + availableSlots, not on the plain list row
// shape. ?nearPropertyId=/?nearLat=&nearLng= adds distanceMetres.
async function getVendor(req, res, next) {
  try {
    const vendor = await service.getVendorById(req.params.id, req.query);
    success(res, vendor);
  } catch (err) { next(err); }
}

async function addVendorAvailability(req, res, next) {
  try {
    const data = addVendorAvailabilitySchema.parse(req.body);
    const slot = await service.addVendorAvailabilitySlot(req.params.id, data);
    created(res, slot, 'Availability slot added');
  } catch (err) { next(err); }
}

async function listVendorAvailability(req, res, next) {
  try {
    const slots = await service.listVendorAvailability(req.params.id);
    success(res, slots);
  } catch (err) { next(err); }
}

async function deleteVendorAvailability(req, res, next) {
  try {
    await service.deleteVendorAvailabilitySlot(req.params.id, req.params.slotId);
    success(res, null, 'Availability slot removed');
  } catch (err) { next(err); }
}

async function createVendor(req, res, next) {
  try {
    const data = createVendorSchema.parse(req.body);
    const vendor = await service.adminCreateVendor(data);
    created(res, vendor, 'Vendor added');
  } catch (err) { next(err); }
}

async function updateVendor(req, res, next) {
  try {
    const data = updateVendorSchema.parse(req.body);
    const vendor = await service.adminUpdateVendor(req.params.id, data);
    success(res, vendor, 'Vendor updated');
  } catch (err) { next(err); }
}

async function deleteVendor(req, res, next) {
  try {
    const vendor = await service.adminDeleteVendor(req.params.id);
    success(res, vendor, 'Vendor deactivated');
  } catch (err) { next(err); }
}

async function getAnalytics(req, res, next) {
  try {
    const analytics = await service.getAdminAnalytics();
    // Security audit run-2: money figures only for staff with FINANCE or FINANCE_VIEW (the route also lets LEADS and USERS in).
    const { holdsPermission } = require('../../middleware/requirePermission');
    if (!holdsPermission(req.user, ['FINANCE', 'FINANCE_VIEW'])) {
      analytics.escrowReleased = null;
      analytics.revenueByMonth = null;
    }
    success(res, analytics);
  } catch (err) { next(err); }
}

async function listDisputes(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await disputeService.adminListDisputes(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function resolveDispute(req, res, next) {
  try {
    const data = adminResolveDisputeSchema.parse(req.body);
    const dispute = await disputeService.adminResolveDispute(req.params.id, data, req.user.id);
    success(res, dispute, 'Dispute updated');
  } catch (err) { next(err); }
}

async function listReviews(req, res, next) {
  try {
    const { page, limit, skip } = parsePagination(req.query);
    const { data, total } = await reviewService.adminListReviews(req.query, skip, limit);
    success(res, paginate(data, total, page, limit));
  } catch (err) { next(err); }
}

async function moderateReview(req, res, next) {
  try {
    const { action } = moderateReviewSchema.parse(req.body);
    const review = await reviewService.adminModerateReview(req.params.id, action, req.user.id);
    success(res, review, `Review ${action === 'APPROVE' ? 'approved' : 'rejected'}`);
  } catch (err) { next(err); }
}

async function listConfig(req, res, next) {
  try {
    const config = await configService.adminListConfig();
    success(res, config);
  } catch (err) { next(err); }
}

async function upsertConfig(req, res, next) {
  try {
    const data = upsertConfigSchema.parse(req.body);
    const entry = await configService.adminUpsertConfig(req.params.key, data, req.user.id, req.ip);
    success(res, entry, 'Config updated');
  } catch (err) { next(err); }
}

async function deleteConfig(req, res, next) {
  try {
    await configService.adminDeleteConfig(req.params.key);
    success(res, null, 'Config key deleted');
  } catch (err) { next(err); }
}

module.exports = {
  getLeadById, getLeads, getRelatedLeads, setDoNotContact, assignLead, autoAssignLead, autoAssignUnassignedLeads, createLead, confirmLead, rejectLead, overrideLeadOtp,
  listRoutingRules, createRoutingRule, updateRoutingRule, deleteRoutingRule, dispatchTicketAutomatically,
  setPayoutAccountStatus, listPayoutAccounts, syncPayoutAccount,
  getPendingProperties, approveProperty, rejectProperty, editProperty,
  requestPropertyChanges,
  requestKycDocuments,
  getPendingKyc, verifyKyc, autoVerifyKyc,
  getRevenue, getAuditLogs, getUserPrivacyEvents, getPartnerMetrics,
  getTickets, getTicket, updateTicket, getTicketStats, getRatingsSummary,
  dispatchTicket, resolveTicket, linkTicketToDeal, getTicketComments, addTicketComment,
  getLoans, getLoanById, updateLoanStatus, getLoanBankStats,
  getUsers, changeUserRole, getUserById, getUserInquiries, getUserSubscriptions, suspendUser,
  listStaff, createStaffMember, updateStaffPermissions, removeStaffMember,
  getPartnerById,
  getPropertyById,
  setLeadNote, updateLeadDetails,
  getKycById,
  listDocuments, verifyDocument,
  listContactMessages, markContactRead,
  listNriLeads, markNriLeadRead,
  listTeam, createTeamMember, updateTeamMember, deleteTeamMember,
  listServices, createService, updateService, deleteService,
  listVideoTours, updateVideoTour, uploadVideoTourFile,
  listVendors, getVendor, createVendor, updateVendor, deleteVendor,
  addVendorAvailability, listVendorAvailability, deleteVendorAvailability,
  getAnalytics,
  listDisputes, resolveDispute,
  listReviews, moderateReview,
  listConfig, upsertConfig, deleteConfig,
};
