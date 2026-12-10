'use strict';

// Prisma on MongoDB turns `contains` / `startsWith` with `mode: 'insensitive'` into a regular expression without escaping it
// (checked 8 Dec 2026: a search for "." matched every unit, and "(" made the database refuse the query, a 500). Pass any text a person
// typed through `literal()` first, so it is searched for as plain text.

const SPECIAL = /[.*+?^${}()|[\]\\/-]/g;

/** The text as a plain-text pattern: special characters escaped, trimmed, cut to `max` characters (before escaping). */
function literal(text, max = 100) {
  return String(text ?? '').trim().slice(0, max).replace(SPECIAL, '\\$&');
}

module.exports = { literal };
