const ApiError = require('../utils/ApiError');
const { isLimitedStaff } = require('../lib/staffLockdown');

// A BDE (staff whose only permission is SALES) is still an admin account, and most admin reads were never gated by permission
// (dashboards, users, escrow lists and so on). So for them the whole admin API is closed except these lead routes, which are
// themselves scoped to the leads they own (see leadScope in lib/leadSales.js). Paths are relative to the /admin mount.
const ID = '[a-f\\d]{24}';
const ALLOWED = [
  ['GET', /^\/leads\/?$/],
  ['POST', /^\/leads\/?$/], // add a lead by hand; it is theirs (admin.controller createLead)
  ['GET', /^\/leads\/sales-summary\/?$/],
  ['GET', /^\/leads\/owners\/?$/],
  ['GET', new RegExp(`^/leads/${ID}/?$`, 'i')],
  ['GET', new RegExp(`^/leads/${ID}/notes/?$`, 'i')],
  ['POST', new RegExp(`^/leads/${ID}/notes/?$`, 'i')],
  ['PATCH', new RegExp(`^/leads/${ID}/sales/?$`, 'i')],
  // The calling list for the qualification pool: take a batch, see it, tap an outcome (modules/admin/leadCalling.service.js).
  ['GET', /^\/leads\/pool\/my-batch\/?$/],
  ['POST', /^\/leads\/pool\/take\/?$/],
  ['POST', new RegExp(`^/leads/${ID}/pool/outcome/?$`, 'i')],
  // Phone calls on the company number: start a call from a lead, and see its calls (modules/telephony).
  ['POST', new RegExp(`^/leads/${ID}/call/?$`, 'i')],
  ['GET', new RegExp(`^/leads/${ID}/calls/?$`, 'i')],
  ['GET', /^\/calls\/missed\/?$/],
  // AI calls (Preeti): see the briefs, see what Preeti would say, start an AI call on one's own lead, see its AI calls. Changing a
  // brief is manager-only (LEADS) and stays outside this list.
  ['GET', /^\/ai-calls\/briefs\/?$/],
  ['GET', new RegExp(`^/leads/${ID}/ai-call/preview/?$`, 'i')],
  ['POST', new RegExp(`^/leads/${ID}/ai-call/?$`, 'i')],
  ['GET', new RegExp(`^/leads/${ID}/ai-calls/?$`, 'i')],
  // Knowledge base: read scripts, guides and answered questions; project help on a lead; note a question nobody could answer.
  ['GET', /^\/knowledge\/scripts\/?$/],
  ['GET', /^\/knowledge\/guides\/?$/],
  ['GET', /^\/knowledge\/questions\/?$/],
  ['GET', new RegExp(`^/leads/${ID}/knowledge/?$`, 'i')],
  ['POST', new RegExp(`^/leads/${ID}/knowledge/questions/?$`, 'i')],
  ['POST', new RegExp(`^/calls/${ID}/called-back/?$`, 'i')],
];

// Sales manager (SALES_TEAM, 12 Dec 2026): the BDE routes (scoped to every lead for them) plus the team's numbers.
const SALES_TEAM_ALLOWED = [
  ['GET', /^\/calls\/summary\/?$/],
  ['GET', /^\/sales\/team\/?$/],
];

// Partner manager (PARTNER_MANAGER, 12 Dec 2026): only their own partners, through the my-partners routes (modules/partnerManager).
const PARTNER_MANAGER_ALLOWED = [
  ['GET', /^\/my-partners\/?$/],
  ['GET', new RegExp(`^/my-partners/${ID}/?$`, 'i')],
];

/** The admin routes a limited staff member may call, from the limited permissions they hold. Reception holds none here. */
function allowedFor(user) {
  const held = user.adminPermissions || [];
  const list = [];
  if (held.includes('SALES') || held.includes('SALES_TEAM')) list.push(...ALLOWED);
  if (held.includes('SALES_TEAM')) list.push(...SALES_TEAM_ALLOWED);
  if (held.includes('PARTNER_MANAGER')) list.push(...PARTNER_MANAGER_ALLOWED);
  return list;
}

function restrictSalesOnly(req, res, next) {
  // Limited staff (only SALES, SALES_TEAM, PARTNER_MANAGER and/or RECEPTION) reach only the /admin routes their permissions need.
  if (!isLimitedStaff(req.user)) return next();
  if (allowedFor(req.user).some(([method, re]) => method === req.method && re.test(req.path))) return next();
  return next(new ApiError(403, 'Not available for your role'));
}

module.exports = { restrictSalesOnly, ALLOWED, SALES_TEAM_ALLOWED, PARTNER_MANAGER_ALLOWED, allowedFor };
