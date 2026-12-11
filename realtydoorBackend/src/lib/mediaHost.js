'use strict';

// Where site pictures are served from (Option B of admin-nextjs/docs/PROD_PHOTOS_FIX.md, 11 Dec 2026).
// Without MEDIA_CDN_HOST nothing changes: every link is the bucket's own address. With it (a CloudFront host such as
// media.realtydoor.com), new PUBLIC pictures get a CloudFront link; private files (papers, KYC, recordings) always keep the bucket
// address and are only ever handed out as short signed links. Links of either kind are recognised as our own.

const PUBLIC_PREFIXES = ['properties/', 'blog/', 'admin-cms/', 'partners/profile-photos/', 'microsites/', 'realtydoor/properties/'];
const PRIVATE_PREFIXES = ['properties/documents/'];
const isPublicKey = (key) => PUBLIC_PREFIXES.some((p) => key.startsWith(p)) && !PRIVATE_PREFIXES.some((p) => key.startsWith(p));

const bucketHost = (env = process.env) => `${env.AWS_S3_BUCKET}.s3.${env.AWS_REGION}.amazonaws.com`.toLowerCase();
function cdnHost(env = process.env) {
  const h = String(env.MEDIA_CDN_HOST || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return /^[a-z0-9.-]+$/.test(h) ? h : '';
}

/** The link a newly stored file gets. */
function urlForKey(key, env = process.env) {
  const cdn = cdnHost(env);
  return cdn && isPublicKey(key) ? `https://${cdn}/${key}` : `https://${bucketHost(env)}/${key}`;
}

/** Our own storage hosts: the bucket, and the CloudFront host when one is set. */
function ownHosts(env = process.env) {
  return [bucketHost(env), cdnHost(env)].filter(Boolean);
}

/** The storage key behind one of our own links (either host), or null. */
function keyOfOwnUrl(url, env = process.env) {
  if (typeof url !== 'string' || url.length > 2048) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== 'https:' || !ownHosts(env).includes(u.host.toLowerCase())) return null;
  let key;
  try { key = decodeURIComponent(u.pathname.slice(1)); } catch { return null; }
  return key && !key.split('/').includes('..') ? key : null;
}

module.exports = { PUBLIC_PREFIXES, PRIVATE_PREFIXES, isPublicKey, bucketHost, cdnHost, urlForKey, ownHosts, keyOfOwnUrl };
