'use strict';

/**
 * Comment-free source views for the SDK parity gate. Each engine file is read
 * once and stripped to executable `code` (comments and literal bodies blanked)
 * so binding checks can tell executable expressions from strings that merely
 * spell a binding.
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
 * Blanks comments and string/template/regex literal bodies while preserving
 * newlines and offsets so binding expressions are matched only in executable
 * code. TypeScript sources track template literals (with nested `${}` code)
 * and regex literals so quote characters inside them never desynchronise.
 */
const stripComments = (text, ext) => {
  const ts = ext === '.ts';
  const hashComments = ext === '.gd';
  const slashComments = !hashComments;
  const code = [];
  const emit = (part) => code.push(part);
  const literal = (part) => code.push(part.replace(/[^\n]/g, ' '));
  const stack = [];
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
  return { code: code.join('') };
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

module.exports = Object.freeze({
  addAliasKeyAccesses,
  createSourceReader,
  sourceAliases,
  stripComments,
});
