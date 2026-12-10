'use strict';

// Ringg AI voice calls ("Preeti"). Docs read 3 Dec 2026 (docs.ringg.ai):
//   - Base https://prod-api.ringg.ai/ca/api/v0, header X-API-KEY (never also an Authorization header: Ringg answers 400).
//   - POST /calling/outbound/individual { name, mobile_number (+91...), agent_id, from_number_id, custom_args_values, call_config }.
//     200 -> { status: "success", data: { call_id, call_status } }. 400: no caller number, a Ringg test number, or a DND number.
//     402: not enough balance.
// Settings: RINGG_API_KEY (secret), RINGG_AGENT_ID, RINGG_FROM_NUMBER_ID (a real number in the Ringg workspace; test numbers are refused).
const ApiError = require('../utils/ApiError');
const logger = require('./logger');

const DEFAULT_BASE = 'https://prod-api.ringg.ai/ca/api/v0';
// Office hours for AI calls, India time (same as the call centre's call-back hours).
const CALL_START = '09:30';
const CALL_END = '19:30';
const MAX_CALL_SECONDS = 360;

const last10 = (v) => { const d = String(v ?? '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : ''; };

/** Which settings are missing. An empty list means AI calling can be used. */
function missingSettings(env = process.env) {
  return ['RINGG_API_KEY', 'RINGG_AGENT_ID', 'RINGG_FROM_NUMBER_ID'].filter((k) => !String(env[k] || '').trim());
}

/** Ringg only takes strings in custom_args_values; anything empty is sent as an empty string so the prompt never shows "undefined". */
function cleanVariables(vars) {
  return Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v).slice(0, 2000)]));
}

/** Place one AI call. Returns { callId, status }. Throws an ApiError with plain words on every failure. */
async function startCall({ name, phone, variables = {} }, { fetchImpl = fetch, env = process.env } = {}) {
  const missing = missingSettings(env);
  if (missing.length) throw new ApiError(503, 'AI calling is not switched on yet. Ask the owner to finish the Ringg setup.', { code: 'AI_CALLING_NOT_CONFIGURED', missing });
  const ten = last10(phone);
  if (!ten) throw new ApiError(400, 'This lead has no valid phone number to call.', { code: 'CUSTOMER_PHONE_INVALID' });

  const body = {
    name: String(name || 'there').slice(0, 80),
    mobile_number: `+91${ten}`,
    agent_id: env.RINGG_AGENT_ID.trim(),
    from_number_id: env.RINGG_FROM_NUMBER_ID.trim(),
    custom_args_values: cleanVariables({ callee_name: name || 'there', ...variables }),
    smart_formatter: { extract_first_name: true },
    call_config: {
      max_call_length: MAX_CALL_SECONDS,
      call_time: { call_start_time: CALL_START, call_end_time: CALL_END, timezone: 'Asia/Kolkata' },
    },
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  let res;
  try {
    res = await fetchImpl(`${env.RINGG_API_URL || DEFAULT_BASE}/calling/outbound/individual`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': env.RINGG_API_KEY.trim() },
      body: JSON.stringify(body),
    });
  } catch (err) {
    logger.warn('[ringg] call request failed', { error: err.name });
    throw new ApiError(502, 'The AI calling service did not answer. Try again in a minute.', { code: 'AI_CALLING_UNREACHABLE' });
  } finally { clearTimeout(timer); }

  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (res.ok && data?.data?.call_id) return { callId: String(data.data.call_id), status: String(data.data.call_status || 'registered') };

  const said = String(data?.message || data?.detail || '').slice(0, 200);
  logger.warn('[ringg] call refused', { status: res.status, message: said });
  if (res.status === 402) throw new ApiError(402, 'The AI calling balance has run out. Ask the owner to top it up in Ringg.', { code: 'AI_CALLING_NO_BALANCE' });
  if (res.status === 401 || res.status === 403) throw new ApiError(503, 'The AI calling key was refused. Ask the owner to check the Ringg key.', { code: 'AI_CALLING_KEY_REFUSED' });
  if (res.status === 400 && /dnd/i.test(said)) throw new ApiError(409, 'This number is on the Do Not Disturb list, so the AI cannot call it. A person may call if the buyer asked us to.', { code: 'DND_NUMBER' });
  if (res.status === 400 && /test/i.test(said)) throw new ApiError(503, 'Ringg refuses calls from its test number. Ask the owner to connect a real caller number in Ringg.', { code: 'AI_CALLING_TEST_NUMBER' });
  throw new ApiError(502, 'The AI call could not be started. Try again, or call the buyer yourself.', { code: 'AI_CALL_REFUSED' });
}

module.exports = { startCall, missingSettings, cleanVariables, last10, CALL_START, CALL_END, MAX_CALL_SECONDS };
