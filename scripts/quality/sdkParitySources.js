'use strict';

/**
 * Comment-free source views for the SDK parity gate. Each engine file is read
 * once and split into aligned `text` (comments blanked, literals kept) and
 * `code` (literal bodies blanked too) views so binding checks can tell
 * executable expressions from strings that merely spell a binding.
 */

const fs = require('node:fs');
const ts = require('typescript');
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

const declarations = (file, exportedOnly = false) => {
  const result = new Map();
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if (exportedOnly && !statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
      continue;
    for (const decl of statement.declarationList.declarations)
      if (decl.initializer) result.set(decl.name.getText(file), decl.initializer);
  }
  return result;
};

// Resolve actual Three host expressions once, excluding declarations, comments
// and string contents. Keep the shader only when passed to the section parser.
const threeProjections = (host) => {
  if (!host) return;
  const file = ts.createSourceFile(host.fileName, host.content, ts.ScriptTarget.Latest, true);
  const indexed = new Map(),
    calls = new Set(),
    sections = new Set(),
    bindings = declarations(file);
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      calls.add(node.expression.text);
      if (node.expression.text === 'parseGlslSections' && node.arguments.length === 1)
        sections.add(node.arguments[0].getText(file));
    }
    if (ts.isPropertyAccessExpression(node) && ts.isElementAccessExpression(node.expression)) {
      const table = node.expression.expression.getText(file);
      if (!indexed.has(table)) indexed.set(table, new Set());
      indexed.get(table).add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  const shaders = [];
  for (const name of sections) {
    const value = bindings.get(name);
    if (value && ts.isStringLiteral(value)) shaders.push(value.text);
  }
  return { indexed, calls, bindings, shaders };
};

const addDerivedSpecKeys = (root, library, specFile, source, host, bound) => {
  if (!specFile || !fs.existsSync(path.join(root, specFile))) return;
  const text = fs.readFileSync(path.join(root, specFile), 'utf8');
  const spec = ts.createSourceFile(specFile, text, ts.ScriptTarget.Latest);
  const bindings = declarations(spec, true);
  const emitted = (name) =>
    host?.bindings.get(name)?.getText() === bindings.get(name)?.getText(spec);
  const projected = host && bindings.has(source) && emitted(source);
  if (projected) for (const key of host.indexed.get(source) ?? []) bound.add(key);
  for (const [name, value] of bindings) {
    if (name === source) continue;
    if (ts.isArrowFunction(value)) {
      if (!projected || !host.calls.has(name) || !emitted(name)) continue;
      if (!new RegExp(`\\b${escapeRegExp(name)}\\s*\\(`).test(library)) continue;
    } else {
      if (
        !ts.isCallExpression(value) ||
        value.expression.getText(spec) !== 'Object.freeze' ||
        !value.arguments.length ||
        !ts.isObjectLiteralExpression(value.arguments[0])
      )
        continue;
      if (!new RegExp(`\\b${escapeRegExp(name)}\\b`).test(library)) continue;
    }
    addAliasKeyAccesses(stripComments(value.getText(spec), '.ts').code, [source], bound);
  }
};

module.exports = Object.freeze({
  threeProjections,
  IDENT,
  addAliasKeyAccesses,
  addCSharpParameterKeys,
  addDerivedSpecKeys,
  createSourceReader,
  escapeRegExp,
  sourceAliases,
  stripComments,
});
