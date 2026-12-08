const { success, created } = require('../../utils/ApiResponse');
const { searchSchema, recordVisitSchema, addToVisitSchema, checkInSchema, visitIdParam, myVisitsSchema, adminListSchema, walkInCheckSchema } = require('./reception.validator');
const service = require('./reception.service');
const projects = require('./reception.projects');
const { signUrl } = require('../../lib/signedUrls');

async function search(req, res, next) {
  try {
    const { q } = searchSchema.parse(req.query);
    success(res, await service.searchLeads(q));
  } catch (err) { next(err); }
}

// Walk-in, phone first (6 Dec 2026): does this number already have an open lead?
async function walkInCheck(req, res, next) {
  try {
    const { buyerPhone } = walkInCheckSchema.parse(req.body || {});
    success(res, await service.walkInCheck(req.user, buyerPhone, req.ip));
  } catch (err) { next(err); }
}

// Live projects for the walk-in "interested in" pick list (6 Dec 2026).
async function interestOptions(req, res, next) {
  try {
    success(res, await service.interestOptions());
  } catch (err) { next(err); }
}

// Today's booked visits for the desk (6 Dec 2026).
async function today(req, res, next) {
  try {
    success(res, await service.expectedToday());
  } catch (err) { next(err); }
}

// Everyone at the desk today, from every receptionist (6 Dec 2026).
async function desk(req, res, next) {
  try {
    success(res, await service.deskToday());
  } catch (err) { next(err); }
}

async function checkIn(req, res, next) {
  try {
    const { leadId } = checkInSchema.parse(req.body);
    const r = await service.checkIn(req.user, leadId, req.ip);
    (r.existing ? success : created)(res, r, r.existing ? 'Already checked in' : 'Checked in');
  } catch (err) { next(err); }
}

async function checkOut(req, res, next) {
  try {
    const { id } = visitIdParam.parse(req.params);
    success(res, await service.checkOut(req.user, id, req.ip), 'Checked out');
  } catch (err) { next(err); }
}

async function remindBroker(req, res, next) {
  try {
    const { id } = visitIdParam.parse(req.params);
    success(res, await service.remindBroker(req.user, id), 'Broker reminded');
  } catch (err) { next(err); }
}

async function recordVisit(req, res, next) {
  try {
    const data = recordVisitSchema.parse(req.body);
    const photoUrls = (req.files?.photos || []).map((f) => f.path);
    const result = await service.recordVisit(req.user, data, photoUrls, req.ip);
    created(res, result, result.codeVerified ? 'Visit recorded and marked done' : 'Visit recorded (not verified)');
  } catch (err) { next(err); }
}

async function addToVisit(req, res, next) {
  try {
    const { id } = visitIdParam.parse(req.params);
    const data = addToVisitSchema.parse(req.body);
    const photoUrls = (req.files?.photos || []).map((f) => f.path);
    success(res, await service.addToVisit(req.user, id, data, photoUrls, req.ip), 'Added to the visit');
  } catch (err) { next(err); }
}

async function myVisits(req, res, next) {
  try {
    const { day } = myVisitsSchema.parse(req.query);
    success(res, await service.myVisits(req.user.id, day));
  } catch (err) { next(err); }
}

async function adminList(req, res, next) {
  try {
    success(res, await service.adminList(adminListSchema.parse(req.query)));
  } catch (err) { next(err); }
}

// Projects at the desk (8 Dec 2026): every live project with its material, read from the project listings.
async function listProjects(req, res, next) {
  try { success(res, await projects.listProjects()); } catch (err) { next(err); }
}
async function getProject(req, res, next) {
  try {
    const { id } = visitIdParam.parse(req.params);
    success(res, await projects.getProject(id));
  } catch (err) { next(err); }
}
// The stored brochure, as a short-lived signed link (the bucket keeps listing papers private). No stored brochure: 404.
async function projectBrochure(req, res, next) {
  try {
    const { id } = visitIdParam.parse(req.params);
    const url = await projects.brochureFor(id);
    if (!url) return res.status(404).json({ success: false, message: 'This project has no brochure yet.', code: 'NO_BROCHURE' });
    success(res, { url: await signUrl(url) });
  } catch (err) { next(err); }
}

module.exports = { listProjects, getProject, projectBrochure, search, walkInCheck, interestOptions, today, desk, checkIn, checkOut, remindBroker, recordVisit, addToVisit, myVisits, adminList };
