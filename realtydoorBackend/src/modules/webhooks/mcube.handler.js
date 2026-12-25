'use strict';

// MCube's "On Call" and "On Hangup" reports for calls on the company number. MCube cannot sign a request, so the webhook URL carries
// ?token=<MCUBE_WEBHOOK_TOKEN> (same method as the WATI webhook). Without the token set, production refuses everything.
const crypto = require('crypto');
const logger = require('../../lib/logger');
const { parseCallEvent, isOurNumber } = require('../../lib/mcube');
const telephony = require('../telephony/telephony.service');

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function mcubeWebhook(req, res) {
  const token = process.env.MCUBE_WEBHOOK_TOKEN;
  if (!token) {
    if (process.env.NODE_ENV === 'production') {
      logger.error('[mcubeWebhook] MCUBE_WEBHOOK_TOKEN is not set: rejecting the call report');
      return res.status(503).json({ error: 'Webhook not configured' });
    }
    logger.warn('[mcubeWebhook] MCUBE_WEBHOOK_TOKEN is not set: accepting an unauthenticated call report (non-production only)');
  } else if (!tokenMatches(req.headers['x-mcube-token'] ?? req.query?.token, token)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const event = parseCallEvent(req.body || {});
  if (!event) return res.json({ status: 'ignored' });
  // Only calls on our company number count (owner, 28 Nov 2026): the account's other number is used for something else.
  if (!isOurNumber(event)) return res.json({ status: 'ignored', reason: 'other number' });
  try {
    await telephony.recordCall(event);
    return res.json({ status: 'ok' });
  } catch (err) {
    // A 500 lets MCube send the report again; the record is safe to receive twice.
    logger.error('[mcubeWebhook] could not record the call', { error: err.message, callId: event.callId });
    return res.status(500).json({ error: 'Could not record the call' });
  }
}

module.exports = { mcubeWebhook };
