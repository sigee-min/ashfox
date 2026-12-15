'use strict';

const { SHORT_TO_DESIGN_UNIT } = require('./designExpr');
const { exactDecimalParts } = require('./exact');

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

const parseCall = (state, callee, span) => {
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
  return { kind: 'call', callee, args, span };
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
    return state.take(')') ? { kind: 'tuple', elements, span: first.span } : null;
  }
};

const parseAtom = (state) => {
  const tok = state.peek();
  if (state.take('(')) return parseParenOrTuple(state);
  if (tok.kind === 'number') {
    const { text, rawUnit } = numberParts(tok);
    const unit = SHORT_TO_DESIGN_UNIT[rawUnit];
    const rational = unit && exactDecimalParts(text);
    if (!rational) return null;
    state.idx++;
    return { kind: 'number', ...rational, text, unit, rawUnit, span: tok.span };
  }
  if (tok.kind === 'string' || tok.kind === 'color') {
    state.idx += 1;
    return { kind: tok.kind, value: tok.value, span: tok.span };
  }
  if (tok.kind !== 'identifier') return null;
  state.idx += 1;
  if (state.take('(')) return parseCall(state, tok.value, tok.span);
  if (tok.value === 'true' || tok.value === 'false') {
    return { kind: 'boolean', value: tok.value === 'true', span: tok.span };
  }
  const segments = [tok.value];
  while (state.take('.')) {
    const seg = state.peek();
    if (seg.kind !== 'identifier') return null;
    state.idx += 1;
    segments.push(seg.value);
  }
  return { kind: 'path', segments, value: segments.join('.'), span: tok.span };
};

const parsePostfix = (state) => {
  let expr = parseAtom(state);
  while (expr && state.take('.')) {
    const mem = state.peek();
    if (mem.kind !== 'identifier') return null;
    state.idx += 1;
    expr = { kind: 'member', object: expr, member: mem.value, span: mem.span };
  }
  return expr;
};

const parseUnary = (state) => {
  const tok = state.peek();
  if (tok.kind === 'symbol' && (tok.value === '+' || tok.value === '-')) {
    state.idx += 1;
    const operand = parseUnary(state);
    return operand ? { kind: 'unary', operator: tok.value, operand, span: tok.span } : null;
  }
  return parsePostfix(state);
};

const parseBinary = (state, minPrec) => {
  let left = parseUnary(state);
  if (!left) return null;
  while (true) {
    const tok = state.peek();
    const prec = tok.kind === 'symbol' ? PRECEDENCE[tok.value] : undefined;
    if (prec === undefined || prec < minPrec) break;
    state.idx += 1;
    const right = parseBinary(state, prec + 1);
    if (!right) return null;
    left = { kind: 'binary', operator: tok.value, left, right, span: tok.span };
  }
  return left;
};

const numberParts = ({ value }) => {
  const rawUnit = /[a-zA-Z%]+$/.exec(value)?.[0] ?? '';
  return { text: value.slice(0, value.length - rawUnit.length), rawUnit };
};

const parseDesignExpr = (tokens) => {
  const state = {
    idx: 0,
    peek: () => tokens[state.idx] ?? { kind: 'eof', value: '' },
    take: (text) => {
      const cur = state.peek();
      if (cur.kind !== 'symbol' || cur.value !== text) return false;
      state.idx += 1;
      return true;
    },
  };
  const expr = parseBinary(state, 0);
  return expr && state.peek().kind === 'eof' ? expr : null;
};

module.exports = {
  parseDesignExpr,
  numberParts,
};
