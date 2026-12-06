'use strict';

const { ASHFOX_UNIT_SUFFIXES } = require('./languageTokens');

const SPACE_RE = /(?:\s+|\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)+/uy;
const IDENT_RE = /[a-zA-Z_][a-zA-Z0-9_]*/uy;
const STRING_RE = /"(?:[^"\\\x00-\x1f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/uy;
const UNIT_ALT = [...ASHFOX_UNIT_SUFFIXES].sort((a, b) => b.length - a.length).join('|');
const UNIT_SUFFIX_RE = new RegExp(`(?:${UNIT_ALT})(?![a-zA-Z0-9_])`, 'iuy');

/** Advances past whitespace, `//` line comments, and `/* *\/` block comments in O(1) slice-free. */
const skipAshfoxSpace = (source, offset) => {
  SPACE_RE.lastIndex = offset;
  const next = SPACE_RE.exec(source) ? SPACE_RE.lastIndex : offset;
  return { next, unclosedComment: source.startsWith('/*', next) };
};

/** Reads an ASCII identifier at `offset` without slicing `source`, or returns `null`. */
const readAshfoxIdent = (source, offset) => {
  IDENT_RE.lastIndex = offset;
  return IDENT_RE.exec(source)?.[0] ?? null;
};

/** Reads a JSON-escaped double-quoted string at `offset`, or returns `null`. */
const readAshfoxString = (source, offset) => {
  STRING_RE.lastIndex = offset;
  const m = STRING_RE.exec(source);
  return m ? { value: JSON.parse(m[0]), next: STRING_RE.lastIndex } : null;
};

/** Reads a canonical `.ashfox` unit suffix at `offset` using the SSOT `ASHFOX_UNIT_SUFFIXES`. */
const readAshfoxUnitSuffix = (source, offset) => {
  UNIT_SUFFIX_RE.lastIndex = offset;
  const m = UNIT_SUFFIX_RE.exec(source);
  return m ? { unit: m[0].toLowerCase(), next: UNIT_SUFFIX_RE.lastIndex } : null;
};

module.exports = {
  readAshfoxIdent,
  readAshfoxString,
  readAshfoxUnitSuffix,
  skipAshfoxSpace,
};
