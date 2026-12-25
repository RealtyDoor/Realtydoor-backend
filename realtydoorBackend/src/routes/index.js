const router = require('express').Router();

const authRoutes = require('../modules/auth/auth.routes');
const propertiesRoutes = require('../modules/properties/properties.routes');
const leadsRoutes = require('../modules/leads/leads.routes');
const usersRoutes = require('../modules/users/users.routes');
const partnersRoutes = require('../modules/partners/partners.routes');
const adminRoutes = require('../modules/admin/admin.routes');
const escrowRoutes = require('../modules/escrow/escrow.routes');
const servicesRoutes = require('../modules/services/services.routes');
const cmsRoutes = require('../modules/cms/cms.routes');
const faqRoutes = require('../modules/faq/faq.routes');
const notificationsRoutes = require('../modules/notifications/notifications.routes');
const contactRoutes = require('../modules/contact/contact.routes');
const nriLeadsRoutes = require('../modules/nriLeads/nriLeads.routes');
const serviceRequestsRoutes = require('../modules/serviceRequests/serviceRequests.routes');
const localityRoutes = require('../modules/locality/locality.routes');
const b2bRoutes = require('../modules/b2b/b2b.routes');
const configRoutes = require('../modules/config/config.routes');
const projectRoutes = require('../modules/projects/project.routes');
const micrositeRoutes = require('../modules/microsites/microsite.routes');
const onboardingFormRoutes = require('../modules/onboarding/onboarding.routes');
const receptionRoutes = require('../modules/reception/reception.routes');

// Private files (BUG-048; audit Nov 2026, A1). Every JSON answer from every route carries short-lived signed links for files
// outside the bucket's public folders, and a signed link sent back in a request body is stored as the plain link.
const { signPrivateUrls, unsignRequestUrls } = require('../lib/signedUrls');
router.use(signPrivateUrls, unsignRequestUrls);

// Auth (sync on login, profile)
router.use('/auth', authRoutes);

// Public
router.use('/properties', propertiesRoutes);
router.use('/projects', projectRoutes); // 4.10/4.11 — developer-led multi-unit projects
router.use('/microsites', micrositeRoutes); // GET /api/microsites/:slug — standalone property page, served by the FE at /m/<slug>
router.use('/services', servicesRoutes);
router.use('/blog', cmsRoutes);           // GET /api/blog and /api/blog/:slug
router.use('/faqs', faqRoutes);           // GET /api/faqs and /api/faqs/:slug (content pre-parsed)
router.use('/contact', contactRoutes);
router.use('/nri-leads', nriLeadsRoutes);
router.use('/onboarding-forms', onboardingFormRoutes); // build-out form: reached with a private link, no login
router.use('/service-requests', serviceRequestsRoutes);
router.use('/locality-insights', localityRoutes);
router.use('/partner/b2b', b2bRoutes);
router.use('/config', configRoutes);

// Authenticated
router.use('/leads', leadsRoutes);
router.use('/user', usersRoutes);
router.use('/partner', partnersRoutes);
router.use('/notifications', notificationsRoutes);
router.use('/escrow', escrowRoutes);

// Admin
// Admin behind Cloudflare Access (29 Nov 2026): when CF_ACCESS_ENFORCE=true, these APIs answer only requests that passed Access.
const { requireCloudflareAccess } = require('../middleware/cloudflareAccess');
router.use('/admin', requireCloudflareAccess, adminRoutes);
router.use('/reception', requireCloudflareAccess, receptionRoutes); // reception desk: records site visits (23 Nov 2026)

module.exports = router;
