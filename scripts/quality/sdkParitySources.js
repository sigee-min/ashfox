'use strict';

/**
 * Comment-free source views for the SDK parity gate. Each engine file is read
 * once and split into aligned `text` (comments blanked, literals kept) and
 * `code` (literal bodies blanked too) views so binding checks can tell
 * executable expressions from strings that merely spell a binding.
 */

const fs = require('node:fs');
const path = require('node:path');

const IDENT = '[A-Za-z_$][A-Za-z0-9_$]*';
const REGEX_PRECEDERS = new Set([
  '',
  '(',
  ',',
  '=',
  ':',
  '[',
  '!',
  '&',
  '|',
  '?',
  '{',
  '}',
  ';',
  '+',
  '-',
  '*',
  '%',
  '<',
  '>',
  '~',
  '^',
]);

/**
 * Blanks comments while keeping newlines and offsets, returning two aligned
 * views: `text` keeps string literals (generated shader output, binding-call
 * arguments) and `code` also blanks every string, template and regex literal
 * body so binding expressions are only ever matched in executable code.
 * TypeScript sources also track template literals (with nested `${}` code) and
 * regex literals so quote characters inside them never desynchronise the scan.
 */
const stripComments = (text, ext) => {
  const ts = ext === '.ts';
  const hashComments = ext === '.gd';
  const slashComments = !hashComments;
  const out = [];
  const code = [];
  const emit = (...parts) => {
    for (const part of parts) {
      out.push(part);
      code.push(part);
    }
  };
  const literal = (part) => {
    out.push(part);
    code.push(part.replace(/[^\n]/g, ' '));
  };
  const stack = []; // 'code' frames opened by `${` inside templates track brace depth.
  let inTemplate = false;
  let lastSignificant = '';
  const blank = (from, to) => {
    for (let k = from; k < to; k += 1) emit(text[k] === '\n' ? '\n' : ' ');
  };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const next = text[i + 1];
    if (inTemplate) {
      if (c === '\\') {
        literal(c + (next ?? ''));
        i += 2;
      } else if (c === '`') {
        emit(c);
        inTemplate = false;
        lastSignificant = '`';
        i += 1;
      } else if (c === '$' && next === '{') {
        emit('${');
        stack.push(0);
        inTemplate = false;
        lastSignificant = '{';
        i += 2;
      } else {
        literal(c);
        i += 1;
      }
      continue;
    }
    if (slashComments && c === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (slashComments && c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end < 0 ? text.length : end + 2;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (hashComments && c === '#') {
      const end = text.indexOf('\n', i);
      const stop = end < 0 ? text.length : end;
      blank(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
      const stop = Math.min(text.length, j + 1);
      emit(c);
      literal(text.slice(i + 1, stop));
      lastSignificant = c;
      i = stop;
      continue;
    }
    if (ts && c === '`') {
      emit(c);
      inTemplate = true;
      i += 1;
      continue;
    }
    if (ts && c === '/' && REGEX_PRECEDERS.has(lastSignificant)) {
      let j = i + 1;
      let inClass = false;
      while (j < text.length && text[j] !== '\n') {
        if (text[j] === '\\') j += 1;
        else if (text[j] === '[') inClass = true;
        else if (text[j] === ']') inClass = false;
        else if (text[j] === '/' && !inClass) break;
        j += 1;
      }
      const stop = Math.min(text.length, j + 1);
      literal(text.slice(i, stop));
      lastSignificant = '/';
      i = stop;
      continue;
    }
    if (ts && stack.length > 0) {
      if (c === '{') stack[stack.length - 1] += 1;
      else if (c === '}') {
        if (stack[stack.length - 1] === 0) {
          stack.pop();
          emit(c);
          inTemplate = true;
          i += 1;
          continue;
        }
        stack[stack.length - 1] -= 1;
      }
    }
    emit(c);
    if (!/\s/.test(c)) lastSignificant = /[A-Za-z0-9_$)\].]/.test(c) ? 'x' : c;
    i += 1;
  }
  return { text: out.join(''), code: code.join('') };
};

const createSourceReader = () => {
  const cache = new Map();
  const reader = (file) => {
    if (!cache.has(file)) {
      cache.set(file, stripComments(fs.readFileSync(file, 'utf8'), path.extname(file)));
    }
    return cache.get(file);
  };
  reader.reads = () => cache.size;
  return reader;
};

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `source` plus identifiers bound to it (or typed with `specType`) in `code`. */
const sourceAliases = (code, source, specType) => {
  const aliases = new Set([source]);
  const src = escapeRegExp(source);
  const aliasDecl = new RegExp(
    `(?<![A-Za-z0-9_$.])(${IDENT})(?:\\s*:\\s*[^=,;)]+)?\\s*=\\s*(?:[^;,\\n)]*\\?\\?\\s*)?${src}(?![A-Za-z0-9_$]|\\s*\\.)`,
    'g',
  );
  for (const match of code.matchAll(aliasDecl)) aliases.add(match[1]);
  if (specType) {
    const typed = new RegExp(
      `(?<![A-Za-z0-9_$.])(${IDENT})\\s*\\??\\s*:\\s*(?:Readonly<\\s*)?(?:Partial<\\s*)?${escapeRegExp(specType)}\\b`,
      'g',
    );
    for (const match of code.matchAll(typed)) aliases.add(match[1]);
  }
  return aliases;
};

const addAliasKeyAccesses = (code, aliases, bound) => {
  for (const alias of aliases) {
    const access = new RegExp(
      `(?<![A-Za-z0-9_$.])${escapeRegExp(alias)}\\s*\\.\\s*(${IDENT})`,
      'g',
    );
    for (const match of code.matchAll(access)) bound.add(match[1]);
  }
};

// The code view blanks strings and comments, so only structural braces remain.
const methodBody = (code, start) => {
  let depth = 1;
  for (let i = start; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    if (code[i] === '}') depth -= 1;
    if (depth === 0) return code.slice(start, i);
  }
  return '';
};

const addCSharpParameterKeys = (code, specType, bound) => {
  const method = /\b\w+\s+\w+\s*\(([^(){};]*)\)\s*\{/g;
  const parameter = new RegExp(
    '(?:^|,)\\s*' + escapeRegExp(specType) + '\\s+(' + IDENT + ')\\s*(?=,|$)',
    'g',
  );
  for (const signature of code.matchAll(method)) {
    const aliases = Array.from(signature[1].matchAll(parameter), (match) => match[1]);
    if (aliases.length === 0) continue;
    const body = methodBody(code, signature.index + signature[0].length);
    addAliasKeyAccesses(body, aliases, bound);
  }
};

const addDerivedSpecKeys = (root, libraryCode, specFile, source, bound) => {
  const abs = specFile ? path.join(root, specFile) : '';
  if (!abs || !fs.existsSync(abs)) return;
  const derivedRe =
    /export const ([A-Z0-9_]+)(?:\s*:[^=]+)?\s*=\s*Object\.freeze\(\{([\s\S]*?)\}\);/g;
  const accRe = new RegExp(`\\b${escapeRegExp(source)}\\s*\\.\\s*(${IDENT})`, 'g');
  for (const m of fs.readFileSync(abs, 'utf8').matchAll(derivedRe)) {
    if (m[1] === source || !new RegExp(`\\b${m[1]}\\b`).test(libraryCode)) continue;
    for (const k of m[2].matchAll(accRe)) bound.add(k[1]);
  }
};

module.exports = Object.freeze({
  IDENT,
  addAliasKeyAccesses,
  addCSharpParameterKeys,
  addDerivedSpecKeys,
  createSourceReader,
  escapeRegExp,
  sourceAliases,
  stripComments,
});
