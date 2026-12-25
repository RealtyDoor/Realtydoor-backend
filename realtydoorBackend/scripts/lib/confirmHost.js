'use strict';
// Security audit run-2: a script that writes to the database prints which database it is about to change, and with --apply it
// refuses to run unless --confirm-host names that host exactly. Without this, a script run with the production DATABASE_URL in the
// environment (the container, or a copied .env) changed production on --apply alone.
function dbHost(url = process.env.DATABASE_URL || '') {
  return String(url).replace(/^[a-z+]+:\/\/[^@]*@/, '').split('/')[0].split('?')[0];
}

function requireConfirmedHost(apply, argv = process.argv) {
  const host = dbHost();
  console.log(`Database: ${host || '(DATABASE_URL not set)'}   Mode: ${apply ? 'APPLY' : 'dry run'}`);
  if (!apply) return host;
  const i = argv.indexOf('--confirm-host');
  const given = i >= 0 ? argv[i + 1] : undefined;
  if (!host || given !== host) {
    console.error(`--apply needs --confirm-host ${host || '<host>'} (exactly as printed above).`);
    process.exit(1);
  }
  return host;
}

module.exports = { dbHost, requireConfirmedHost };
