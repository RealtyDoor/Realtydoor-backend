'use strict';

// Admin behind Cloudflare Access (owner, 29 Nov 2026). Staff reach admin.realtydoor.com only after Cloudflare Access lets them in
// (staff email, second factor). Cloudflare then adds a signed token to every request (header Cf-Access-Jwt-Assertion), and the
// frontend forwards it to this API. Without this check, a stolen admin login could skip Access by calling the admin API through
// another host or the API host directly. With it, every /api/admin and /api/reception request must carry a valid Access token for
// this application, and the person Access let in must be the person signed in.
//
// Off unless CF_ACCESS_ENFORCE=true, so it can be switched on only after Access is live in Cloudflare (turning it on first would lock
// every admin out). Needs CF_ACCESS_TEAM_DOMAIN (for example realtydoor.cloudflareaccess.com) and CF_ACCESS_AUD (the Application
// Audience tag from the Access application). No library: RS256 with the public keys Cloudflare publishes for the team.
const crypto = require('crypto');
const ApiError = require('../utils/ApiError');
const logger = require('../lib/logger');

const KEYS_TTL_MS = 60 * 60 * 1000;   // Cloudflare rotates its signing keys rarely; refetch hourly, or at once for an unknown key id
const CLOCK_SKEW_S = 60;
let keyCache = { domain: null, at: 0, keys: new Map() };

const enforced = (env = process.env) => env.CF_ACCESS_ENFORCE === 'true';
const teamDomain = (env = process.env) => String(env.CF_ACCESS_TEAM_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function loadKeys(domain, { fetchImpl = fetch, force = false } = {}) {
  if (!force && keyCache.domain === domain && Date.now() - keyCache.at < KEYS_TTL_MS && keyCache.keys.size) return keyCache.keys;
  const res = await fetchImpl(`https://${domain}/cdn-cgi/access/certs`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Access keys: HTTP ${res.status}`);
  const body = await res.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk && jwk.kid && jwk.kty === 'RSA') keys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
  }
  keyCache = { domain, at: Date.now(), keys };
  return keys;
}

/**
 * Verifies a Cloudflare Access token. Returns its claims, or throws an Error saying why not. Exported for tests.
 * Checks: RS256 signature by a key Cloudflare publishes for this team, issuer = the team domain, audience includes CF_ACCESS_AUD,
 * not expired and not used before its time.
 */
async function verifyAccessToken(token, { env = process.env, fetchImpl, now = Date.now() } = {}) {
  const domain = teamDomain(env);
  const aud = String(env.CF_ACCESS_AUD || '').trim();
  if (!domain || !aud) throw new Error('Access is enforced but CF_ACCESS_TEAM_DOMAIN or CF_ACCESS_AUD is not set');
  if (typeof token !== 'string' || token.split('.').length !== 3) throw new Error('no Access token');
  const [h, p, sig] = token.split('.');
  let header; let claims;
  try { header = b64urlJson(h); claims = b64urlJson(p); } catch { throw new Error('malformed Access token'); }
  if (header.alg !== 'RS256' || !header.kid) throw new Error('unexpected Access token algorithm');

  let keys = await loadKeys(domain, { fetchImpl });
  if (!keys.has(header.kid)) keys = await loadKeys(domain, { fetchImpl, force: true });
  const key = keys.get(header.kid);
  if (!key) throw new Error('Access token signed by an unknown key');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'));
  if (!ok) throw new Error('Access token signature is not valid');

  const nowS = Math.floor(now / 1000);
  if (claims.iss !== `https://${domain}`) throw new Error('Access token is for another team');
  const auds = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!auds.includes(aud)) throw new Error('Access token is for another application');
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_S < nowS) throw new Error('Access token has expired');
  if (typeof claims.nbf === 'number' && claims.nbf - CLOCK_SKEW_S > nowS) throw new Error('Access token is not valid yet');
  return claims;
}

const REFUSED = () => new ApiError(403, 'Open the admin console at its own address to continue. If you are on it, sign in again.', { code: 'ACCESS_REQUIRED' });

/** Before authenticate: the request must carry a valid Access token for the admin application. */
async function requireCloudflareAccess(req, res, next) {
  if (!enforced()) return next();
  const token = req.headers['cf-access-jwt-assertion'];
  try {
    const claims = await verifyAccessToken(token);
    req.cfAccess = { email: String(claims.email || '').trim().toLowerCase() || null, sub: claims.sub || null };
    return next();
  } catch (err) {
    logger.warn('[cloudflareAccess] admin API refused', { path: req.originalUrl.split('?')[0], reason: err.message, ip: req.ip });
    return next(REFUSED());
  }
}

/** After authenticate: the person Access let in is the person signed in (a token from one staff member cannot carry another's login). */
function requireAccessIdentityMatch(req, res, next) {
  if (!enforced()) return next();
  const accessEmail = req.cfAccess && req.cfAccess.email;
  const signedIn = String(req.user?.email || '').trim().toLowerCase();
  if (!accessEmail || !signedIn || accessEmail !== signedIn) {
    logger.warn('[cloudflareAccess] Access identity does not match the signed-in admin', { userId: req.user?.id, ip: req.ip });
    return next(new ApiError(403, 'Your admin sign-in and your Cloudflare Access sign-in are different people. Sign in with the same work email in both.', { code: 'ACCESS_IDENTITY_MISMATCH' }));
  }
  return next();
}

function _resetKeyCache() { keyCache = { domain: null, at: 0, keys: new Map() }; }

module.exports = { requireCloudflareAccess, requireAccessIdentityMatch, verifyAccessToken, enforced, _resetKeyCache };
