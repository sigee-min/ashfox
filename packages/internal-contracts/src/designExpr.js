'use strict';

const {
  NUMERIC_DESIGN_BUILTINS,
  exactNumber,
  exactScalarBinary,
  evalDesignBuiltin,
  evalDesignMember,
  compareDesignNums,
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

const unwrapResult = (res, ctx, offset) => {
  if (res.ok) return res.value;
  if (res.error === 'rational-limit' && ctx?.onLimit) {
    ctx.onLimit(ctx.unitKey ?? '', offset);
  }
  return null;
};

const evalEqual = (left, right) => {
  if (left.kind !== right.kind) return false;
  if (left.kind === 'number') {
    return left.unit === right.unit && compareDesignNums(left, right) === 0;
  }
  if (left.kind !== 'tuple') return left.value === right.value;
  return (
    left.items.length === right.items.length &&
    left.items.every((item, idx) => evalEqual(item, right.items[idx]))
  );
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

const evalTupleBinary = (op, left, right, ctx, offset) => {
  if (left.kind === 'tuple' && right.kind === 'tuple') {
    if ((op !== '+' && op !== '-') || left.items.length !== right.items.length) return null;
    const items = [];
    for (let i = 0; i < left.items.length; i += 1) {
      const a = left.items[i];
      const b = right.items[i];
      if (a.kind !== 'number' || b.kind !== 'number') return null;
      const val = unwrapResult(exactScalarBinary(op, a, b), ctx, offset);
      if (!val) return null;
      items.push(val);
    }
    return { kind: 'tuple', items };
  }
  const vec = left.kind === 'tuple' ? left : right;
  const scalar = left.kind === 'tuple' ? right : left;
  if (
    (op !== '*' && op !== '/') ||
    scalar.kind !== 'number' ||
    (scalar.unit !== 'plain' && scalar.unit !== 'ratio') ||
    (left.kind !== 'tuple' && op !== '*')
  ) {
    return null;
  }
  const items = [];
  for (const item of vec.items) {
    if (item.kind !== 'number') return null;
    const res =
      left.kind === 'tuple'
        ? exactScalarBinary(op, item, scalar)
        : exactScalarBinary(op, scalar, item);
    const val = unwrapResult(res, ctx, offset);
    if (!val) return null;
    items.push(val);
  }
  return { kind: 'tuple', items };
};

const evalBinaryExpr = (expr, designName, allDesigns, cache, active, ctx, offset) => {
  const left = evalNode(expr.left, designName, allDesigns, cache, active, ctx, offset);
  const right = evalNode(expr.right, designName, allDesigns, cache, active, ctx, offset);
  if (!left || !right) return null;
  if (expr.operator === '==') return { kind: 'bool', value: evalEqual(left, right) };
  if (expr.operator === '!=') return { kind: 'bool', value: !evalEqual(left, right) };
  if (left.kind === 'number' && right.kind === 'number') {
    return unwrapResult(exactScalarBinary(expr.operator, left, right), ctx, offset);
  }
  if (left.kind === 'tuple' || right.kind === 'tuple') {
    return evalTupleBinary(expr.operator, left, right, ctx, offset);
  }
  return null;
};

const evalSequenceItems = (items, designName, allDesigns, cache, active, ctx, offset) => {
  const out = [];
  for (const item of items) {
    const val = evalNode(item, designName, allDesigns, cache, active, ctx, offset);
    if (!val) return null;
    out.push(val);
  }
  return out;
};

// Track the owning field or check start offset so limit errors report the authoring site.
const evalDesignExpr = (expr, designName, allDesigns, cache, active, ctx) =>
  evalNode(expr, designName, allDesigns, cache, active, ctx, expr.span?.start?.offset ?? 0);

const evalNode = (expr, designName, allDesigns, cache, active, ctx, offset) => {
  switch (expr.kind) {
    case 'boolean':
      return { kind: 'bool', value: expr.value };
    case 'string':
      return { kind: 'string', value: expr.value };
    case 'color':
      return { kind: 'color', value: expr.value };
    case 'number':
      return unwrapResult(
        exactNumber(expr.numerator, expr.denominator, expr.unit, expr.rawUnit),
        ctx,
        offset,
      );
    case 'path':
      return resolvePathExpr(expr.value, designName, allDesigns, cache, active, ctx);
    case 'unary': {
      const inner = evalNode(expr.operand, designName, allDesigns, cache, active, ctx, offset);
      if (!inner || inner.kind !== 'number') return null;
      return expr.operator === '-'
        ? unwrapResult(exactNumber(-inner.numerator, inner.denominator, inner.unit), ctx, offset)
        : inner;
    }
    case 'tuple': {
      const items = evalSequenceItems(
        expr.elements,
        designName,
        allDesigns,
        cache,
        active,
        ctx,
        offset,
      );
      return items ? { kind: 'tuple', items } : null;
    }
    case 'binary':
      return evalBinaryExpr(expr, designName, allDesigns, cache, active, ctx, offset);
    case 'call': {
      const args = evalSequenceItems(expr.args, designName, allDesigns, cache, active, ctx, offset);
      return args ? unwrapResult(evalDesignBuiltin(expr.callee, args), ctx, offset) : null;
    }
    case 'member': {
      const obj = evalNode(expr.object, designName, allDesigns, cache, active, ctx, offset);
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
        if (expr.kind === 'number' && ctx?.onLimit) {
          evalDesignExpr(expr, designName, designs, cache, active, ctx);
        }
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
  onLimit: state.onLimit,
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

const resolveCrossModuleDesigns = (units, resolveImport, onImportUsed, onCheckFailure, onLimit) => {
  const designsByUnit = new Map();
  for (const [unitPath, unit] of units) {
    designsByUnit.set(unitPath, toDesignFieldMap(unit.rawDesigns));
  }
  const state = {
    units,
    onLimit,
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
