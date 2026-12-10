const ApiError = require('../utils/ApiError');
const { isLimitedStaff } = require('../lib/staffLockdown');

// A BDE (staff whose only permission is SALES) is still an admin account, and most admin reads were never gated by permission
// (dashboards, users, escrow lists and so on). So for them the whole admin API is closed except these lead routes, which are
// themselves scoped to the leads they own (see leadScope in lib/leadSales.js). Paths are relative to the /admin mount.
const ID = '[a-f\\d]{24}';
const ALLOWED = [
  ['GET', /^\/leads\/?$/],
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

function restrictSalesOnly(req, res, next) {
  // Any limited staff (SALES and/or RECEPTION only) that reaches /admin gets only the BDE lead routes.
  if (!isLimitedStaff(req.user)) return next();
  if (ALLOWED.some(([method, re]) => method === req.method && re.test(req.path))) return next();
  return next(new ApiError(403, 'Not available for your role'));
}

module.exports = { restrictSalesOnly, ALLOWED };
