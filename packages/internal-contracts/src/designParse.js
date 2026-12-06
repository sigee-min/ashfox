'use strict';

const { SHORT_TO_DESIGN_UNIT } = require('./designExpr');
const {
  readAshfoxIdent,
  readAshfoxString,
  readAshfoxUnitSuffix,
  skipAshfoxSpace,
} = require('./lexical');

const NUMBER_RE = /(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/uy;
const COLOR_RE = /#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?\b/uy;

const ZERO_SPAN = Object.freeze({
  start: Object.freeze({ offset: 0, line: 1, column: 1 }),
  end: Object.freeze({ offset: 0, line: 1, column: 1 }),
});

const exactDecimalParts = (numText) => {
  const match = /^(?:([0-9]+)(?:\.([0-9]+))?|\.([0-9]+))(?:[eE]([+-]?[0-9]+))?$/.exec(numText);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const frac = match[2] ?? match[3] ?? '';
  const exp = match[4] ? Number.parseInt(match[4], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 100) return null;
  const digits = BigInt(whole + frac);
  const scale = exp - frac.length;
  return scale >= 0
    ? { numerator: digits * 10n ** BigInt(scale), denominator: 1n }
    : { numerator: digits, denominator: 10n ** BigInt(-scale) };
};

const readNumToken = (src, pos) => {
  NUMBER_RE.lastIndex = pos;
  const m = NUMBER_RE.exec(src);
  if (!m) return null;
  const afterNum = NUMBER_RE.lastIndex;
  const u = readAshfoxUnitSuffix(src, afterNum);
  const rawUnit = u ? u.unit : '';
  const unit = SHORT_TO_DESIGN_UNIT[rawUnit];
  const rational = unit ? exactDecimalParts(m[0]) : null;
  if (!rational) return null;
  return {
    token: {
      kind: 'num',
      text: m[0],
      numerator: rational.numerator,
      denominator: rational.denominator,
      unit,
      rawUnit,
    },
    next: u ? u.next : afterNum,
  };
};

const readNextToken = (src, i) => {
  const ch = src[i];
  if (ch === '"') {
    const str = readAshfoxString(src, i);
    return str ? { token: { kind: 'str', text: str.value }, next: str.next } : null;
  }
  if (ch === '#') {
    COLOR_RE.lastIndex = i;
    const m = COLOR_RE.exec(src);
    return m
      ? { token: { kind: 'color', text: m[0].toLowerCase() }, next: COLOR_RE.lastIndex }
      : null;
  }
  if ((ch >= '0' && ch <= '9') || (ch === '.' && src[i + 1] >= '0' && src[i + 1] <= '9')) {
    return readNumToken(src, i);
  }
  const ident = readAshfoxIdent(src, i);
  if (ident) {
    return { token: { kind: 'ident', text: ident }, next: i + ident.length };
  }
  const two = src.slice(i, i + 2);
  if (two === '==' || two === '!=' || two === '<=' || two === '>=') {
    return { token: { kind: 'op', text: two }, next: i + 2 };
  }
  return { token: { kind: 'op', text: ch }, next: i + 1 };
};

const tokenizeDesignExpr = (src) => {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const space = skipAshfoxSpace(src, i);
    if (space.unclosedComment) return null;
    if (space.next > i) {
      i = space.next;
      continue;
    }
    const step = readNextToken(src, i);
    if (!step) return null;
    tokens.push(step.token);
    i = step.next;
  }
  tokens.push({ kind: 'eof', text: '' });
  return tokens;
};

const PRECEDENCE = Object.freeze({
  '==': 1,
  '!=': 1,
  '<': 2,
  '<=': 2,
  '>': 2,
  '>=': 2,
  '+': 3,
  '-': 3,
  '*': 4,
  '/': 4,
  '%': 4,
});

const parseCall = (state, callee) => {
  const args = [];
  if (!state.take(')')) {
    while (true) {
      const arg = parseBinary(state, 0);
      if (!arg) return null;
      args.push(arg);
      if (state.take(',')) continue;
      if (!state.take(')')) return null;
      break;
    }
  }
  return { kind: 'call', callee, args, span: ZERO_SPAN };
};

const parseParenOrTuple = (state) => {
  const first = parseBinary(state, 0);
  if (!first) return null;
  if (!state.take(',')) return state.take(')') ? first : null;
  const elements = [first];
  while (true) {
    const next = parseBinary(state, 0);
    if (!next) return null;
    elements.push(next);
    if (state.take(',')) continue;
    return state.take(')') ? { kind: 'tuple', elements, span: ZERO_SPAN } : null;
  }
};

const parseAtom = (state) => {
  const tok = state.peek();
  if (state.take('(')) return parseParenOrTuple(state);
  if (tok.kind === 'num') {
    state.idx += 1;
    return {
      kind: 'number',
      numerator: tok.numerator,
      denominator: tok.denominator,
      text: tok.text,
      unit: tok.unit,
      rawUnit: tok.rawUnit,
      span: ZERO_SPAN,
    };
  }
  if (tok.kind === 'str' || tok.kind === 'color') {
    state.idx += 1;
    return { kind: tok.kind === 'str' ? 'string' : 'color', value: tok.text, span: ZERO_SPAN };
  }
  if (tok.kind !== 'ident') return null;
  state.idx += 1;
  if (state.take('(')) return parseCall(state, tok.text);
  if (tok.text === 'true' || tok.text === 'false') {
    return { kind: 'boolean', value: tok.text === 'true', span: ZERO_SPAN };
  }
  const segments = [tok.text];
  while (state.take('.')) {
    const seg = state.peek();
    if (seg.kind !== 'ident') return null;
    state.idx += 1;
    segments.push(seg.text);
  }
  return { kind: 'path', segments, value: segments.join('.'), span: ZERO_SPAN };
};

const parsePostfix = (state) => {
  let expr = parseAtom(state);
  while (expr && state.take('.')) {
    const mem = state.peek();
    if (mem.kind !== 'ident') return null;
    state.idx += 1;
    expr = { kind: 'member', object: expr, member: mem.text, span: ZERO_SPAN };
  }
  return expr;
};

const parseUnary = (state) => {
  const tok = state.peek();
  if (tok.kind === 'op' && (tok.text === '+' || tok.text === '-')) {
    state.idx += 1;
    const operand = parseUnary(state);
    return operand ? { kind: 'unary', operator: tok.text, operand, span: ZERO_SPAN } : null;
  }
  return parsePostfix(state);
};

const parseBinary = (state, minPrec) => {
  let left = parseUnary(state);
  if (!left) return null;
  while (true) {
    const tok = state.peek();
    const prec = tok.kind === 'op' ? PRECEDENCE[tok.text] : undefined;
    if (prec === undefined || prec < minPrec) break;
    state.idx += 1;
    const right = parseBinary(state, prec + 1);
    if (!right) return null;
    left = { kind: 'binary', operator: tok.text, left, right, span: ZERO_SPAN };
  }
  return left;
};

/** Parses a raw Ashfox design/check expression string into an exact BigInt AST. */
const parseDesignExpr = (src) => {
  const tokens = tokenizeDesignExpr(src);
  if (!tokens) return null;
  const state = {
    tokens,
    idx: 0,
    peek: () => tokens[state.idx] ?? { kind: 'eof', text: '' },
    take: (text) => {
      const cur = state.peek();
      if (cur.kind !== 'op' || cur.text !== text) return false;
      state.idx += 1;
      return true;
    },
  };
  const expr = parseBinary(state, 0);
  return expr && state.peek().kind === 'eof' ? expr : null;
};

module.exports = {
  parseDesignExpr,
};
