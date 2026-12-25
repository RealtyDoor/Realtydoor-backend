// Reception desk (23 Nov 2026). Only admins holding RECEPTION (or full admins) get in; a receptionist account is also locked out of every
// other route in the app (lib/staffLockdown.js). The admin list of all entries is GET /admin/reception-visits (admin.routes.js).
const router = require('express').Router();
const ctrl = require('./reception.controller');
const { authenticate } = require('../../middleware/auth');
const { requirePermission } = require('../../middleware/requirePermission');
const { requireAccessIdentityMatch } = require('../../middleware/cloudflareAccess');
const { visitPhotoUploader } = require('../../lib/fileUpload');
const { receptionVisitLimiter, receptionPhoneCheckLimiter, userUploadLimiter } = require('../../middleware/rateLimiter');

router.use(authenticate, requirePermission('RECEPTION'), requireAccessIdentityMatch); // Access identity = signed-in staff (when enforced)

router.get('/leads/search', ctrl.search);
router.post('/walk-in/check', receptionPhoneCheckLimiter, ctrl.walkInCheck); // walk-in, phone first (phase E)
router.get('/interest-options', ctrl.interestOptions);
router.get('/leads/today', ctrl.today); // today's booked visits, masked like search (6 Dec 2026)
// Failed entries are capped (receptionVisitLimiter); code guessing is stopped by the per-lead 3-try lock. Up to 3 photos, private under visits/.
router.post('/visits', userUploadLimiter, receptionVisitLimiter, visitPhotoUploader.fields([{ name: 'photos', maxCount: 3 }]), ctrl.recordVisit);
router.get('/visits', ctrl.myVisits);
// Check-in / check-out (6 Dec 2026). Failed attempts share the reception cap; the whole desk is shared between receptionists.
router.get('/desk', ctrl.desk);
router.post('/visits/check-in', receptionVisitLimiter, ctrl.checkIn);
router.post('/visits/:id/check-out', receptionVisitLimiter, ctrl.checkOut);
router.post('/visits/:id/remind-broker', receptionVisitLimiter, ctrl.remindBroker); // tell the broker again (phase D)
// Fix an entry the same day (phase G): add photos (up to 3 at a time, 6 in all) and/or a note. Same caps as recording.
router.post('/visits/:id/add', userUploadLimiter, receptionVisitLimiter, visitPhotoUploader.fields([{ name: 'photos', maxCount: 3 }]), ctrl.addToVisit);
// Projects at the desk (8 Dec 2026): read-only, the live project listings and their material. The brochure comes back as a signed link.
router.get('/projects', ctrl.listProjects);
router.get('/projects/:id', ctrl.getProject);
router.get('/projects/:id/brochure', ctrl.projectBrochure);

module.exports = router;
