'use strict';

// One-time codes must never be readable by staff (security audit run-2, 28 Nov 2026: a CONTENT or LEADS admin could read a sign-in
// code from the WhatsApp log and sign in as that buyer or partner). PhoneOtp keeps only an HMAC of the code; the WhatsApp message to
// its owner is the only plain copy. These templates carry a code, so their values and text are hidden when stored and when read.
const CODE_TEMPLATES = new Set(['phone_verification_otp', 'site_visit_otp', 'commission_voucher_code']);
const HIDDEN = '[code hidden]';

// The listed names, and any later version or new code template named the same way (site_visit_otp_v2, *_otp, *_code).
const CODE_NAME = /(^|_)otp(_v\d+)?$|_code(_v\d+)?$/i;
const isCodeTemplate = (name) => CODE_TEMPLATES.has(String(name || '')) || CODE_NAME.test(String(name || ''));

/** [{name, value}] parameters as they may be stored: code values replaced. */
function redactParamList(templateName, parameters) {
  if (!parameters || !isCodeTemplate(templateName)) return parameters;
  return parameters.map((p) => ({ ...p, value: HIDDEN }));
}

/** A stored {name: value} parameters object: code values replaced. */
function redactParamObject(templateName, parameters) {
  if (!parameters || typeof parameters !== 'object' || !isCodeTemplate(templateName)) return parameters;
  return Object.fromEntries(Object.keys(parameters).map((k) => [k, HIDDEN]));
}

// Messages copied from WATI's own history (import, live thread) carry no template name, only the text WATI sent, for example
// "662875 is your verification code." Such text is recognised by its wording and the digits are hidden. A pincode in an ordinary
// chat ("pin code 560001") does not match, because the wording must name a verification, one-time or security code, or an OTP.
const CODE_WORDING = /\b(verification|one[- ]time|security|login|sign[- ]in|visit|voucher)\s+code\b|\bOTP\b/i;
function maskCodeDigits(text) {
  if (typeof text !== 'string' || !CODE_WORDING.test(text)) return text;
  return text.replace(/\b\d{4,8}\b/g, HIDDEN);
}

/** Text of a code message (rendered body, chat text). A code template's text is hidden whole; any other text has code-looking digits hidden. */
function redactText(templateName, text) {
  if (!text) return text;
  return isCodeTemplate(templateName) ? HIDDEN : maskCodeDigits(text);
}

/** A WatiMessageLog or WhatsAppMessage row, or any object with templateName / parameters / renderedText / text. */
function redactRow(row) {
  if (!row) return row;
  if (!isCodeTemplate(row.templateName)) {
    return 'text' in row || 'renderedText' in row
      ? { ...row, ...('text' in row && { text: maskCodeDigits(row.text) }), ...('renderedText' in row && { renderedText: maskCodeDigits(row.renderedText) }) }
      : row;
  }
  return {
    ...row,
    ...('parameters' in row && { parameters: redactParamObject(row.templateName, row.parameters) }),
    ...('renderedText' in row && { renderedText: redactText(row.templateName, row.renderedText) }),
    ...('text' in row && { text: redactText(row.templateName, row.text) }),
  };
}

module.exports = { CODE_TEMPLATES, HIDDEN, isCodeTemplate, maskCodeDigits, redactParamList, redactParamObject, redactText, redactRow };
