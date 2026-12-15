'use strict';

const {
  NUMERIC_DESIGN_BUILTINS,
  evalDesignBuiltinCall,
  evalDesignMember,
  makeDesignNumber,
  compareDesignNums,
  multiply,
} = require('./designBuiltins');

const DECLARED_DESIGN_UNITS = Object.freeze({
  hour: 'hour',
  second: 'second',
  millisecond: 'millisecond',
  degree: 'degree',
  unit: 'unit',
  texel: 'texel',
  texel_rect: 'texel',
  block: 'block',
  metre: 'metre',
  hertz: 'hertz',
  frequency: 'hertz',
  decibel: 'decibel',
  lufs: 'lufs',
  semitone: 'semitone',
  cent: 'cent',
  ratio: 'ratio',
});

const DESIGN_UNIT_TO_SHORT = Object.freeze({
  plain: '',
  hour: 'h',
  second: 's',
  millisecond: 'ms',
  degree: 'deg',
  unit: 'u',
  texel: 'px',
  block: 'b',
  metre: 'm',
  hertz: 'hz',
  decibel: 'db',
  lufs: 'lufs',
  semitone: 'st',
  cent: 'cents',
  ratio: 'ratio',
});

const SHORT_TO_DESIGN_UNIT = Object.freeze({
  '': 'plain',
  h: 'hour',
  s: 'second',
  ms: 'millisecond',
  deg: 'degree',
  u: 'unit',
  px: 'texel',
  b: 'block',
  m: 'metre',
  hz: 'hertz',
  khz: 'hertz',
  db: 'decibel',
  lufs: 'lufs',
  st: 'semitone',
  cents: 'cent',
  '%': 'ratio',
});

const evalEqual = (left, right, product) => {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'number') {
    return left.unit === right.unit && compareDesignNums(left, right, product) === 0;
  }
  if (left.kind !== 'tuple') return left.value === right.value;
  return (
    left.items.length === right.items.length &&
    left.items.every((item, idx) => evalEqual(item, right.items[idx], product))
  );
};

const RELATIONS = new Set(['<', '<=', '>', '>=']);
const evalRelation = (op, left, right, product) => {
  if (left.unit !== right.unit) return null;
  const diff = compareDesignNums(left, right, product);
  if (op === '<') return { kind: 'bool', value: diff < 0 };
  if (op === '<=') return { kind: 'bool', value: diff <= 0 };
  if (op === '>') return { kind: 'bool', value: diff > 0 };
  if (op === '>=') return { kind: 'bool', value: diff >= 0 };
  return null;
};

const isDimless = (u) => u === 'plain' || u === 'ratio';

const mulUnit = (l, r) => {
  if (!isDimless(l) && !isDimless(r)) return null;
  if (l === 'plain') return r;
  if (r === 'plain') return l;
  return l === 'ratio' ? r : l;
};

const divUnit = (l, r) => {
  if (!isDimless(r) && l !== r) return null;
  if (l === 'ratio' && isDimless(r)) return 'ratio';
  if (l === 'plain' && r === 'ratio') return 'ratio';
  return l === r ? 'plain' : l;
};

const evalArith = (op, left, right, product) => {
  if (op === '+' || op === '-') {
    if (left.unit !== right.unit) return null;
    const a = product(left.numerator, right.denominator);
    const b = product(right.numerator, left.denominator);
    const num = op === '+' ? a + b : a - b;
    return makeDesignNumber(num, product(left.denominator, right.denominator), left.unit);
  }
  if (op === '*') {
    const unit = mulUnit(left.unit, right.unit);
    return unit
      ? makeDesignNumber(
          product(left.numerator, right.numerator),
          product(left.denominator, right.denominator),
          unit,
        )
      : null;
  }
  if (op === '/') {
    const unit = divUnit(left.unit, right.unit);
    return unit
      ? makeDesignNumber(
          product(left.numerator, right.denominator),
          product(left.denominator, right.numerator),
          unit,
        )
      : null;
  }
  if (op !== '%' || left.unit !== 'plain' || right.unit !== 'plain') return null;
  if (left.denominator !== 1n || right.denominator !== 1n || right.numerator === 0n) return null;
  return makeDesignNumber(left.numerator % right.numerator, 1n, 'plain');
};

const resolvePathExpr = (path, designName, allDesigns, cache, active, ctx) => {
  const parts = path.split('.');
  if (parts.some((p) => !p) || parts.length > 3) return null;
  if (parts.length === 3) return ctx && ctx.external ? ctx.external(path) : null;
  const targetDesign = parts.length === 2 ? parts[0] : designName;
  const fieldName = parts.length === 2 ? parts[1] : parts[0];
  const targetExpr = allDesigns.get(targetDesign)?.get(fieldName);
  if (!targetExpr) return null;
  const key =
    ctx && ctx.unitKey
      ? `${ctx.unitKey}\u0000${targetDesign}.${fieldName}`
      : `${targetDesign}.${fieldName}`;
  if (cache.has(key)) return cache.get(key) ?? null;
  if (active.has(key)) return null;
  active.add(key);
  const val = evalDesignExpr(targetExpr, targetDesign, allDesigns, cache, active, ctx);
  active.delete(key);
  cache.set(key, val);
  return val;
};

const evalBinaryExpr = (expr, designName, allDesigns, cache, active, ctx) => {
  const left = evalNode(expr.left, designName, allDesigns, cache, active, ctx);
  const right = evalNode(expr.right, designName, allDesigns, cache, active, ctx);
  if (!left || !right) return null;
  const product = ctx?.product ?? multiply;
  if (expr.operator === '==') return { kind: 'bool', value: evalEqual(left, right, product) };
  if (expr.operator === '!=') return { kind: 'bool', value: !evalEqual(left, right, product) };
  if (left.kind !== 'number' || right.kind !== 'number') return null;
  return RELATIONS.has(expr.operator)
    ? evalRelation(expr.operator, left, right, product)
    : evalArith(expr.operator, left, right, product);
};

const evalSequenceItems = (items, designName, allDesigns, cache, active, ctx) => {
  const out = [];
  for (const item of items) {
    const val = evalNode(item, designName, allDesigns, cache, active, ctx);
    if (!val) return null;
    out.push(val);
  }
  return out;
};

// Bind the product guard once per field or check. Nested nodes retain that owner
// until a path crosses into another declaration.
const evalDesignExpr = (expr, designName, allDesigns, cache, active, ctx) => {
  const scoped = ctx?.productAt
    ? { ...ctx, product: ctx.productAt(ctx.unitKey ?? '', expr.span.start.offset) }
    : ctx;
  return evalNode(expr, designName, allDesigns, cache, active, scoped);
};

const evalNode = (expr, designName, allDesigns, cache, active, ctx) => {
  switch (expr.kind) {
    case 'boolean':
      return { kind: 'bool', value: expr.value };
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'color':
      return { kind: 'color', value: expr.value };
    case 'number':
      return makeDesignNumber(
        expr.numerator,
        expr.denominator,
        expr.unit,
        expr.rawUnit,
        ctx?.product,
      );
    case 'path':
      return resolvePathExpr(expr.value, designName, allDesigns, cache, active, ctx);
    case 'unary': {
      const inner = evalNode(expr.operand, designName, allDesigns, cache, active, ctx);
      if (!inner || inner.kind !== 'number') return null;
      return expr.operator === '-'
        ? makeDesignNumber(-inner.numerator, inner.denominator, inner.unit)
        : inner;
    }
    case 'tuple': {
      const items = evalSequenceItems(expr.elements, designName, allDesigns, cache, active, ctx);
      return items ? { kind: 'tuple', items } : null;
    }
    case 'binary':
      return evalBinaryExpr(expr, designName, allDesigns, cache, active, ctx);
    case 'call': {
      const args = evalSequenceItems(expr.args, designName, allDesigns, cache, active, ctx);
      return args ? evalDesignBuiltinCall(expr.callee, args, ctx?.product) : null;
    }
    case 'member': {
      const obj = evalNode(expr.object, designName, allDesigns, cache, active, ctx);
      return obj ? evalDesignMember(obj, expr.member) : null;
    }
    default:
      return null;
  }
};

const coerceDesignExprUnit = (expr, unit) => {
  if (!unit) return expr;
  if (expr.kind === 'number') {
    return expr.unit === 'plain' && expr.rawUnit === '' ? { ...expr, unit } : expr;
  }
  if (expr.kind === 'unary') {
    return { ...expr, operand: coerceDesignExprUnit(expr.operand, unit) };
  }
  if (expr.kind === 'tuple') {
    return { ...expr, elements: expr.elements.map((el) => coerceDesignExprUnit(el, unit)) };
  }
  if (expr.kind === 'call' && NUMERIC_DESIGN_BUILTINS.has(expr.callee)) {
    return { ...expr, args: expr.args.map((arg) => coerceDesignExprUnit(arg, unit)) };
  }
  return expr;
};

const designValueToAst = (val, span) => {
  if (val.kind === 'bool') return { kind: 'boolean', value: val.value, span };
  if (val.kind === 'string') return { kind: 'string', value: val.value, span };
  if (val.kind === 'color') return { kind: 'color', value: val.value, span };
  if (val.kind === 'tuple') {
    return { kind: 'tuple', elements: val.items.map((item) => designValueToAst(item, span)), span };
  }
  return {
    kind: 'number',
    numerator: val.numerator,
    denominator: val.denominator,
    text: '',
    unit: val.unit,
    rawUnit: val.unit === 'plain' ? '' : val.unit,
    span,
  };
};

const RESOLVED_KINDS = new Set(['path', 'unary', 'binary', 'tuple', 'call', 'member']);

const resolveDesignFields = (designs, cache, active, ctx) => {
  for (const [designName, fields] of designs) {
    const resolved = new Map();
    for (const [field, expr] of fields) {
      if (RESOLVED_KINDS.has(expr.kind)) {
        const val = evalDesignExpr(expr, designName, designs, cache, active, ctx);
        resolved.set(field, val ? designValueToAst(val, expr.span) : expr);
      } else {
        resolved.set(field, expr);
      }
    }
    designs.set(designName, Object.freeze(resolved));
  }
};

const verifyDesignChecks = (out, checksByDesign, cache, active, onFailure, ctx) => {
  for (const { designName, checks } of checksByDesign) {
    for (const check of checks) {
      const res = evalDesignExpr(check.expr, designName, out, cache, active, ctx);
      const passed = res?.kind === 'bool' ? res.value : !ctx || ctx.deferUnresolvedChecks;
      if (passed) continue;
      if (onFailure) onFailure(designName, check.name, check.span);
      throw new Error(`asset.design-check: Design check "${designName}.${check.name}" failed.`);
    }
  }
};

const toDesignFieldMap = (record) => {
  const out = new Map();
  for (const [designName, fields] of Object.entries(record ?? {})) {
    out.set(designName, new Map(Object.entries(fields)));
  }
  return out;
};

const makeCrossContext = (ownerPath, state) => ({
  unitKey: ownerPath,
  productAt: state.productAt,
  external: (rawPath) => {
    const parts = rawPath.split('.');
    if (parts.length !== 3) return null;
    const [alias, designName, fieldName] = parts;
    const imp = state.units.get(ownerPath)?.imports.find((i) => i.alias === alias);
    if (!imp) return null;
    if (state.onImportUsed) state.onImportUsed(ownerPath, alias);
    const targetPath = state.resolveImport(ownerPath, imp.path);
    const targetDesigns = state.designsByUnit.get(targetPath);
    const targetExpr = targetDesigns?.get(designName)?.get(fieldName);
    if (!targetDesigns || !targetExpr) return null;
    const key = `${targetPath}\u0000${designName}.${fieldName}`;
    if (state.cache.has(key)) return state.cache.get(key) ?? null;
    if (state.active.has(key)) return null;
    state.active.add(key);
    const val = evalDesignExpr(
      targetExpr,
      designName,
      targetDesigns,
      state.cache,
      state.active,
      makeCrossContext(targetPath, state),
    );
    state.active.delete(key);
    state.cache.set(key, val);
    return val;
  },
});

const resolveCrossModuleDesigns = (
  units,
  resolveImport,
  onImportUsed,
  onCheckFailure,
  productAt,
) => {
  const designsByUnit = new Map();
  for (const [unitPath, unit] of units) {
    designsByUnit.set(unitPath, toDesignFieldMap(unit.rawDesigns));
  }
  const state = {
    units,
    productAt,
    designsByUnit,
    resolveImport,
    cache: new Map(),
    active: new Set(),
    onImportUsed,
  };
  for (const [unitPath, unit] of units) {
    const unitDesigns = designsByUnit.get(unitPath);
    const checksByDesign = Object.entries(unit.designChecks ?? {}).map(([designName, checks]) => ({
      designName,
      checks,
    }));
    const ctx = makeCrossContext(unitPath, state);
    if (checksByDesign.length > 0) {
      verifyDesignChecks(
        unitDesigns,
        checksByDesign,
        state.cache,
        state.active,
        onCheckFailure ? (d, c, s) => onCheckFailure(unitPath, d, c, s) : undefined,
        ctx,
      );
    }
    resolveDesignFields(unitDesigns, state.cache, state.active, ctx);
  }
  const out = new Map();
  for (const [unitPath, unitDesigns] of designsByUnit) {
    const record = {};
    for (const [designName, fields] of unitDesigns) {
      record[designName] = Object.fromEntries(fields.entries());
    }
    out.set(unitPath, record);
  }
  return out;
};

module.exports = {
  DECLARED_DESIGN_UNITS,
  DESIGN_UNIT_TO_SHORT,
  SHORT_TO_DESIGN_UNIT,
  coerceDesignExprUnit,
  designValueToAst,
  evalDesignExpr,
  resolveCrossModuleDesigns,
  resolveDesignFields,
  verifyDesignChecks,
};
