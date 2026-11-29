'use strict';

// MCube (VMC Technologies) cloud telephony: the helpers shared by click-to-call and the call webhook.
// MCube documents two things (owner pasted both, 25 Nov 2026):
//   - Outbound API: POST https://api.mcube.com/Restmcube-api/outbound-calls, JSON { HTTP_AUTHORIZATION, exenumber, custnumber, refurl, refid }.
//     MCube rings exenumber (the staff member) first, then custnumber (the buyer).
//   - Event webhook ("On Call" and "On Hangup"): JSON with starttime, callid, emp_phone, clicktocalldid, callto, dialstatus, filename,
//     direction, endtime, disconnectedby, answeredtime, groupname, agentname. MCube sends no signature, so we put a secret in the URL.
const ApiError = require('../utils/ApiError');
const logger = require('./logger');

const DEFAULT_URL = 'https://api.mcube.com/Restmcube-api/outbound-calls';

const digits = (v) => String(v ?? '').replace(/\D/g, '');
/** The last ten digits of an Indian mobile number: how MCube writes it, and the part that never changes between +91, 91 and 0 prefixes. */
const last10 = (v) => { const d = digits(v); return d.length >= 10 ? d.slice(-10) : ''; };
/** Every way a number may be stored on a lead, so one lookup finds it. */
const phoneVariants = (v) => { const t = last10(v); return t ? [`+91${t}`, `91${t}`, t, `0${t}`] : []; };

/** "2026-11-25 11:49:57" in India time -> Date. Anything unreadable gives null (never throws). */
function parseIst(v) {
  if (!v) return null;
  const d = new Date(`${String(v).trim().replace(' ', 'T')}+05:30`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "00:01:20" -> 80. A plain number of seconds is accepted too. */
function parseDuration(v) {
  if (v === undefined || v === null || v === '') return null;
  if (/^\d+$/.test(String(v))) return Number(v);
  const m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(v).trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

/** Only an https link is kept: the value comes from outside, and it ends up as a link that staff click. */
function safeUrl(v) {
  try {
    const u = new URL(String(v));
    return u.protocol === 'https:' ? u.toString() : null;
  } catch { return null; }
}

/** The one shape the rest of the code works with. Returns null when the event has no call id or no customer number. */
function parseCallEvent(body = {}) {
  // MCube's e-mail (28 Nov 2026) names the fields emp_number and call_to, its payload example emp_phone and callto: both are read.
  const callId = String(body.callid ?? '').trim();
  const customerPhone = last10(body.callto ?? body.call_to);
  if (!callId || !customerPhone) return null;
  const direction = String(body.direction || '').toLowerCase() === 'inbound' ? 'inbound' : 'outbound';
  return {
    callId, direction, customerPhone,
    agentPhone: last10(body.emp_phone ?? body.emp_number) || null,
    // MCube offered the agent's e-mail and our own reference (the lead id we sent as refid) in the payload; the field names are read leniently.
    agentEmail: [body.agentemail, body.agent_email, body.emp_email].map((v) => String(v ?? '').trim().toLowerCase()).find((v) => v.includes('@')) || null,
    refId: [body.refid, body.refId].map((v) => String(v ?? '').trim()).find((v) => /^[a-f\d]{24}$/i.test(v)) || null,
    agentName: body.agentname ? String(body.agentname).slice(0, 120) : null,
    did: digits(body.clicktocalldid ?? body.landingnumber) || null, // the call list API calls it landingnumber
    totalSeconds: parseDuration(body.callduration),
    dialStatus: body.dialstatus ? String(body.dialstatus).slice(0, 40) : null,
    startedAt: parseIst(body.starttime),
    endedAt: parseIst(body.endtime),
    answeredSeconds: parseDuration(body.answeredtime),
    disconnectedBy: body.disconnectedby ? String(body.disconnectedby).slice(0, 20) : null,
    groupName: body.groupname ? String(body.groupname).slice(0, 80) : null,
    recordingUrl: safeUrl(body.filename),
  };
}

/** Our numbers on MCube (MCUBE_DID, comma separated). The inbound company number 9844412345, and the line MCube places
 *  Click-to-Call through (seen 28 Nov 2026: 080 6273 9817). The account's other number (7676889999) is not ours to record. */
const companyNumbers = (env = process.env) => String(env.MCUBE_DID || '9844412345,8062739817').split(',').map((n) => digits(n).slice(-10)).filter(Boolean);
const companyNumber = (env = process.env) => companyNumbers(env)[0];
/** Only calls on our numbers count. A report that names no number at all is kept. */
const isOurNumber = (e, env = process.env) => !e.did || companyNumbers(env).includes(e.did.slice(-10));

/** MCube's call list (read-only, about the last two days). Used by the catch-up job. Times are India time, "YYYY-MM-DD HH:mm:ss". */
async function fetchCallList({ from, to }, { fetchImpl = fetch, env = process.env } = {}) {
  const token = env.MCUBE_API_TOKEN;
  if (!token) return [];
  const ist = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 20000);
  try {
    const res = await fetchImpl(env.MCUBE_CALL_LIST_URL || 'https://config.mcube.com/Restmcube-api/callsdatabydate', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({ start_date: ist(from), end_date: ist(to), Authorization: token }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !String(data?.status ?? '').toLowerCase().startsWith('succ')) {
      logger.warn('[mcube] call list refused', { http: res.status, status: data?.status });
      return [];
    }
    return Array.isArray(data.msg) ? data.msg : [];
  } finally { clearTimeout(timer); }
}

/** True when the call ended: the "On Hangup" event, the only one that carries the outcome. */
const isHangup = (e) => Boolean(e.endedAt);
const wasAnswered = (e) => String(e.dialStatus || '').toUpperCase() === 'ANSWER';

/** Start a call: MCube rings the staff member, then the buyer. Resolves with MCube's call id when it gives one. */
async function startOutboundCall({ agentPhone, customerPhone, refId }, { fetchImpl = fetch, env = process.env } = {}) {
  const token = env.MCUBE_API_TOKEN;
  if (!token) throw new ApiError(503, 'Calling is not switched on yet. Ask the owner to add the MCube key.', { code: 'CALLING_NOT_CONFIGURED' });
  const agent = last10(agentPhone);
  const customer = last10(customerPhone);
  if (!agent) throw new ApiError(400, 'Your own phone number is not saved on your account yet, and the call rings you first. Ask the owner to add it.', { code: 'AGENT_PHONE_MISSING' });
  if (!customer) throw new ApiError(400, 'This lead has no valid phone number to call.', { code: 'CUSTOMER_PHONE_INVALID' });

  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  let res;
  try {
    res = await fetchImpl(env.MCUBE_API_URL || DEFAULT_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal,
      body: JSON.stringify({ HTTP_AUTHORIZATION: token, exenumber: agent, custnumber: customer, refurl: 1, ...(refId && { refid: String(refId) }) }),
    });
  } catch (err) {
    logger.warn('[mcube] outbound call request failed', { error: err.name });
    throw new ApiError(502, 'The calling service did not answer. Try again in a minute.', { code: 'CALLING_UNREACHABLE' });
  } finally { clearTimeout(timer); }

  let data = null;
  try { data = await res.json(); } catch { /* MCube answered with something that is not JSON */ }
  const ok = res.ok && String(data?.status ?? '').toLowerCase().startsWith('succ');
  if (!ok) {
    // MCube's message is not logged: it may repeat the key we sent.
    logger.warn('[mcube] outbound call refused', { http: res.status, status: data?.status });
    // MCube says (25 Nov 2026) "Invalid Request or Executive is not opted for Outbound Calls or agent is in oncall": the staff number is on another call, or not set up for outbound calls.
    if (/not opted|oncall|on call/i.test(String(data?.msg || ''))) {
      throw new ApiError(409, 'Your phone is on another call, or is not listed as an agent at MCube. Finish the other call and try again. If it keeps happening, ask the owner to check your number under Agents in the MCube portal.', { code: 'AGENT_UNAVAILABLE' });
    }
    throw new ApiError(502, 'The call could not be started. Check that your phone number on your account is right, then try again.', { code: 'CALL_REFUSED' });
  }
  return { callId: data.callid || data.called || data.CallSessionId || null };
}

module.exports = { companyNumbers, companyNumber, isOurNumber, fetchCallList, digits, last10, phoneVariants, parseIst, parseDuration, safeUrl, parseCallEvent, isHangup, wasAnswered, startOutboundCall, DEFAULT_URL };
