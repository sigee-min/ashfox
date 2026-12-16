import { failDecl } from '../../directory/declTokens';
import {
  exactDecimalParts,
  normalizeDesignUnit,
  SHORT_TO_DESIGN_UNIT,
} from '@ashfox/internal-contracts';
import { freeze } from '../../../immutable';
import { docsHint, suggestUnit } from '../../source/suggest';
import type {
  AshfoxExpr,
  AshfoxEasing,
  AshfoxInlineMapExpr,
  AshfoxMapEntry,
  AshfoxTransitionStep,
} from './blockAst';
import {
  atEnd,
  checkSym,
  currentTok,
  enterDepth,
  expectIdent,
  expectSym,
  failAt,
  joinSpan,
  leaveDepth,
  matchSym,
  peekTok,
  readDottedPath,
  takeTok,
  validateSnakeKey,
  type BlockParserState,
  type ExpressionState,
  type AssetExpressionState,
} from './blockCursor';
import type { ProgramToken } from './lex';
import type { ProgramBinaryOperator, ProgramExpr, ProgramUnit } from './contract';
import { parseBinaryExpr } from '@ashfox/internal-contracts/program';

// A recursive descent keeps the same state throughout, so every child belongs
// to the same expression domain as its parent.
type Expr = ProgramExpr | AshfoxExpr;
type Parsed<S> = S extends AssetExpressionState ? ProgramExpr : AshfoxExpr;

const assetUnits: Readonly<Partial<Record<string, ProgramUnit>>> = {
  '': 'plain',
  u: 'unit',
  px: 'texel',
  deg: 'degree',
  s: 'second',
  ms: 'second',
  '%': 'ratio',
};

const parseNumberExpr = (s: ExpressionState): Expr => {
  const tok = takeTok(s);
  const match = /^([0-9]+(?:\.[0-9]+)?|\.[0-9]+)([A-Za-z%]*)$/.exec(tok.value);
  const parsed = match === null ? null : exactDecimalParts(match[1]!);
  const rawUnit = match?.[2] ?? '';
  const units = s.asset ? assetUnits : SHORT_TO_DESIGN_UNIT;
  const unit = units[rawUnit];
  const domain = s.asset ? 'asset' : 'program';
  if (match === null || parsed === null) {
    failAt(s, `${domain}.invalid-number`, 'Numeric literals must be finite.', tok);
  } else if (unit === undefined) {
    const allowed = Object.keys(units).filter(Boolean);
    const suggested = suggestUnit(rawUnit, allowed);
    failAt(
      s,
      `${domain}.invalid-number-unit`,
      `Unsupported numeric unit "${rawUnit}".`,
      tok,
      docsHint('model'),
      {
        expected: { type: 'unit', allowed },
        actual: rawUnit,
        ...(suggested ? { suggestions: [suggested] } : {}),
      },
    );
  }
  const designUnit = SHORT_TO_DESIGN_UNIT[rawUnit] ?? 'plain';
  const denFactor = s.asset ? normalizeDesignUnit(designUnit, rawUnit).denFactor : 1n;
  return freeze({
    kind: 'number',
    numerator: parsed?.numerator ?? 0n,
    denominator: (parsed?.denominator ?? 1n) * denFactor,
    text: match?.[1] ?? '0',
    unit: unit ?? 'plain',
    rawUnit,
    span: tok.span,
  });
};

const parseCommaList = <S extends ExpressionState>(
  s: S,
  close: string,
  items: Parsed<S>[] = [],
) => {
  if (s.model === 'preview') return freeze([...items, parseExpr(s)]);
  while (!checkSym(s, close) && !atEnd(s)) {
    if (s.model === 'outputs' && currentTok(s).kind !== 'identifier')
      failDecl(s.path, 'Expected output format name');
    items.push(
      s.model === 'outputs'
        ? (freeze({ kind: 'path', ...readDottedPath(s, false) }) as Parsed<S>)
        : parseExpr(s),
    );
    if (!matchSym(s, ',')) break;
  }
  return freeze(items);
};

const closeItems = (s: ExpressionState, close: string, label: string) => {
  const tok = currentTok(s);
  // A quoted closer ends asset recovery without consuming the string.
  if (s.asset && tok.value === close && tok.kind !== 'symbol') return tok;
  return expectSym(s, close, `Expected ${close} to close a ${label}.`);
};

const parseIdentOrCall = (s: ExpressionState, preset = false): Expr => {
  const first = takeTok(s);
  const qualified = preset && checkSym(s, '.');
  if (!qualified && ['true', 'false'].includes(first.value))
    return freeze({
      kind: 'boolean',
      value: first.value === 'true',
      span: first.span,
    });
  const segments = [first.value];
  let end = first.span;
  while (
    !s.asset &&
    (!s.model || (qualified && segments.length === 1)) &&
    checkSym(s, '.') &&
    peekTok(s).kind === 'identifier'
  ) {
    takeTok(s);
    const next = takeTok(s);
    segments.push(next.value);
    end = next.span;
  }

  if (s.model || !matchSym(s, '(')) {
    if (s.asset) return freeze({ kind: 'name', value: first.value, span: first.span });
    return freeze({
      kind: 'path',
      segments: freeze(segments),
      value: segments.join('.'),
      span: joinSpan(first.span, end),
    });
  }
  const args =
    !s.asset && currentTok(s).kind === 'identifier' && peekTok(s).value === '='
      ? freeze([parseInlineMap(s, first, ')')])
      : parseCommaList(s, ')');
  const span = joinSpan(first.span, closeItems(s, ')', 'call').span);
  return s.asset
    ? freeze({ kind: 'call', name: first.value, args: args as ProgramExpr[], span })
    : freeze({ kind: 'call', callee: segments.join('.'), args: args as AshfoxExpr[], span });
};

const parseSequence = (s: ExpressionState): Expr => {
  const open = takeTok(s);
  const tuple = open.value === '(';
  const close = tuple ? ')' : ']';
  const items: Expr[] = [];
  if (tuple && (s.asset || s.model || !checkSym(s, ')'))) {
    const first = parseExpr(s);
    if (s.model) expectSym(s, ',', 'Expected the second tuple element.');
    else if (!matchSym(s, ',')) {
      expectSym(s, ')', 'Expected ) to close a grouped expression.');
      return first;
    }
    items.push(first);
  }
  const elements = parseCommaList(s, close, items);
  const end = closeItems(s, close, tuple ? 'tuple' : s.asset ? 'vector' : 'list');
  const span = joinSpan(s.asset && tuple ? items[0]!.span : open.span, end.span);
  if (s.asset) return freeze({ kind: 'vector', values: elements as ProgramExpr[], span });
  return freeze({
    kind: tuple ? 'tuple' : 'list',
    elements: elements as AshfoxExpr[],
    span,
  });
};

const parseInlineMap = (s: BlockParserState, open = takeTok(s), end = '}'): AshfoxInlineMapExpr => {
  enterDepth(s, open);
  const entries: AshfoxMapEntry[] = [];
  try {
    while (!checkSym(s, end) && !atEnd(s)) {
      const key = expectIdent(s, 'Expected snake_case key in inline map.');
      validateSnakeKey(s, key);
      expectSym(s, '=', 'Expected = in inline map entry.');
      const value = parseExpr(s);
      if (end === ')') {
        if (!checkSym(s, end)) expectSym(s, ',', 'Expected comma between named arguments.');
      } else if (!matchSym(s, ';') && !checkSym(s, end)) matchSym(s, ',');
      entries.push(freeze({ key: key.value, value, span: joinSpan(key.span, value.span) }));
    }
    const close =
      end === ')' ? currentTok(s) : expectSym(s, '}', 'Expected } to close inline map.');
    return freeze({
      kind: 'map',
      entries: freeze(entries),
      span: joinSpan(open.span, close.span),
    });
  } finally {
    leaveDepth(s);
  }
};

const assetMember = (
  s: AssetExpressionState,
  object: ProgramExpr,
  token: ProgramToken,
): ProgramExpr => {
  const member = token.value;
  const span = joinSpan(object.span, token.span);
  // A further segment resolves a tentative axis (a.x.b) as qualification.
  if (object.kind === 'member' && object.object.kind === 'name') {
    const value = [object.object.value, object.member, member].join('.');
    return freeze({ kind: 'name', value, span });
  }
  if (member !== 'x' && member !== 'y' && member !== 'z') {
    if (object.kind === 'name')
      return freeze({ kind: 'name', value: object.value + '.' + member, span });
    failAt(s, 'asset.invalid-member', 'Vector member access only supports .x, .y, or .z.', token);
    return object;
  }
  if (object.kind === 'member') {
    failAt(s, 'asset.invalid-member', 'Vector member access cannot be chained.', token);
    return object;
  }
  return freeze({ kind: 'member', object, member, span });
};

const parseAtom = (s: ExpressionState, preset = false): Expr | null => {
  const tok = currentTok(s);
  if (tok.kind === 'number') return parseNumberExpr(s);
  if (tok.kind === 'string' || tok.kind === 'color') {
    takeTok(s);
    return freeze({ kind: tok.kind, value: tok.value, span: tok.span });
  }
  if (tok.kind === 'identifier') return parseIdentOrCall(s, preset);
  if (checkSym(s, '(') || checkSym(s, '[')) return parseSequence(s);
  if (!s.asset && checkSym(s, '{')) return parseInlineMap(s);
  return null;
};

const parsePostfix = (s: ExpressionState): Expr => {
  const tok = currentTok(s);
  let result = parseAtom(s);
  if (!result) {
    failAt(
      s,
      s.asset ? 'asset.expected-expression' : 'program.expected-expression',
      'Expected an expression.',
      tok,
    );
    if (!checkSym(s, ';') && !checkSym(s, '}')) takeTok(s);
    result = freeze({
      kind: 'number',
      numerator: 0n,
      denominator: 1n,
      text: '0',
      unit: 'plain',
      rawUnit: '',
      span: tok.span,
    });
    if (s.asset) return result;
  }
  while (checkSym(s, '.') && (s.asset || peekTok(s).kind === 'identifier')) {
    takeTok(s);
    if (currentTok(s).kind !== 'identifier') {
      failAt(s, 'asset.expected-identifier', 'A vector member requires x, y, or z after the dot.');
      break;
    }
    const member = takeTok(s);
    result = s.asset
      ? assetMember(s, result as ProgramExpr, member)
      : freeze({
          kind: 'member',
          object: result as AshfoxExpr,
          member: member.value,
          span: joinSpan(result.span, member.span),
        });
  }
  return result;
};

const parseBinary = <S extends ExpressionState>(s: S): Parsed<S> =>
  parseBinaryExpr<Expr>({
    current: () => currentTok(s),
    take: () => takeTok(s),
    primary: () => parsePostfix(s),
    withDepth: (op, parse) => {
      enterDepth(s, s.asset ? currentTok(s) : op);
      try {
        return parse();
      } finally {
        leaveDepth(s);
      }
    },
    unary: (op, operand) =>
      freeze({
        kind: 'unary',
        operator: op.value as '+' | '-',
        operand,
        span: joinSpan(op.span, operand.span),
      } as Expr),
    binary: (op, left, right) =>
      freeze({
        kind: 'binary',
        operator: op.value as ProgramBinaryOperator,
        left,
        right,
        span: joinSpan(left.span, right.span),
      } as Expr),
  }) as Parsed<S>;

const parseRangeExpr = (s: BlockParserState): AshfoxExpr => {
  const min = parseBinary(s);
  if (!matchSym(s, '..')) return min;
  const max = parseBinary(s);
  return freeze({
    kind: 'range',
    min,
    max,
    span: joinSpan(min.span, max.span),
  });
};

export const parseOptionalEasing = (s: BlockParserState): AshfoxEasing | null => {
  if (currentTok(s).kind !== 'identifier') return null;
  const name = takeTok(s);
  validateSnakeKey(s, name);
  if (!matchSym(s, '(')) {
    return freeze({
      kind: 'easing',
      name: name.value,
      args: freeze([]),
      span: name.span,
    });
  }
  const args = parseCommaList(s, ')');
  const close = expectSym(s, ')', 'Expected ) to close easing arguments.');
  return freeze({
    kind: 'easing',
    name: name.value,
    args,
    span: joinSpan(name.span, close.span),
  });
};

// A duplicate key must be diagnosed before its potentially large literal is read.
const declarationNumber = (tok: ProgramToken, sign?: ProgramToken): AshfoxExpr =>
  freeze({
    kind: 'scalar',
    span: sign ? joinSpan(sign.span, tok.span) : tok.span,
    get text() {
      return sign ? '-' + tok.value : tok.value;
    },
    get value() {
      return Number(this.text);
    },
  });
const declarationAtom = (s: BlockParserState, preset: boolean): Expr => {
  if (s.model === 'outputs' && s.depth === 1) {
    if (!checkSym(s, '[')) expectSym(s, '[', 'Expected a format list.');
    return parseSequence(s);
  }
  if (s.model === 'preview' && s.depth === 2 && checkSym(s, '(')) return parseSequence(s);
  const dot = peekTok(s);
  if (preset && dot.kind === 'symbol' && dot.value === '.' && peekTok(s, 2).kind !== 'identifier')
    failDecl(s.path, 'Expected camera preset name', peekTok(s, 2).span);
  return declarationScalar(s, preset);
};
const declarationScalar = (s: BlockParserState, preset: boolean): Expr => {
  const component = s.model === 'preview' && s.depth === 3;
  const sign = !component && checkSym(s, '-') ? takeTok(s) : undefined;
  const tok = currentTok(s);
  if (tok.kind === 'number') return declarationNumber(takeTok(s), sign);
  if (component && tok.kind === 'symbol')
    return freeze({ kind: 'string', value: takeTok(s).value, span: tok.span });
  if (!sign && (tok.kind === 'identifier' || tok.kind === 'string')) return parseAtom(s, preset)!;
  if (s.model === 'preview') failDecl(s.path, 'Expected a preview scalar', tok.span);
  failDecl(s.path, sign ? 'Expected number after "-"' : `Unexpected token "${tok.value}"`);
};

export function parseExpr<S extends ExpressionState>(s: S, preset?: boolean): Parsed<S>;
export function parseExpr(s: ExpressionState, preset = false): Expr {
  enterDepth(s);
  try {
    if (s.model) return declarationAtom(s, preset);
    if (s.asset) return parseBinary(s);
    const first = parseRangeExpr(s);
    if (!checkSym(s, '->')) return first;
    const steps: AshfoxTransitionStep[] = [
      freeze({ value: first, easing: null, span: first.span }),
    ];
    while (matchSym(s, '->')) {
      const value = parseRangeExpr(s);
      const easing = parseOptionalEasing(s);
      const endSpan = easing?.span ?? value.span;
      steps.push(freeze({ value, easing, span: joinSpan(value.span, endSpan) }));
    }
    const last = steps[steps.length - 1]!;
    return freeze({
      kind: 'transition',
      steps: freeze(steps),
      span: joinSpan(first.span, last.span),
    });
  } finally {
    leaveDepth(s);
  }
}
