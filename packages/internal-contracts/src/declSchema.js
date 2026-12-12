'use strict';

const tag = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/u;
const reference = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const frozen = (value) => {
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) frozen(item);
    Object.freeze(value);
  }
  return value;
};

const describe = (type) => {
  const result = { type: type.kind };
  if (type.unit) result.unit = type.unit;
  if (type.values) result.allowed = type.values;
  if (type.min !== undefined || type.max !== undefined)
    result.range = [type.min ?? -Number.MAX_VALUE, type.max ?? Number.MAX_VALUE];
  if (type.kind === 'list') result.range = [0, type.maxItems];
  return result;
};

const report = (ctx, span, expected, actual, candidates = []) => {
  const suggestions = candidates
    .filter((name) => Math.abs(actual.length - name.length) <= 2)
    .map((name) => ({ name, distance: ctx.distance(actual, name) }))
    .filter((item) => item.distance <= 2)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map((item) => item.name);
  ctx.diagnostics.push({
    code: 'design.invalid-declaration',
    severity: 'error',
    span,
    expected,
    actual,
    message: `Expected ${expected.type}, got ${actual}.`,
    ...(suggestions.length ? { suggestions } : {}),
  });
};

const numeric = (expr, unit) => {
  if (expr.kind === 'unary') {
    const n = numeric(expr.operand, unit);
    return n === undefined ? undefined : expr.operator === '-' ? -n : n;
  }
  if (expr.kind !== 'number') return undefined;
  let value = Number(expr.numerator) / Number(expr.denominator);
  const actual = expr.unit;
  if (actual === 'millisecond' && unit === 'second') return value / 1000;
  if (actual !== 'plain' && actual !== unit) return undefined;
  if (expr.rawUnit === 'khz') value *= 1000;
  if (expr.rawUnit === '%') value /= 100;
  return value;
};
const scalarNumber = (type, expr) => {
  const value = numeric(expr, type.unit);
  if (!Number.isFinite(value) || value < type.min || value > type.max) return undefined;
  if (type.integer && !Number.isInteger(value)) return undefined;
  return value;
};

const vector = (type, expr) => {
  if (expr.kind !== 'tuple' || expr.elements.length !== (type.kind === 'vec2' ? 2 : 3))
    return undefined;
  const values = expr.elements.map((item) => numeric(item, type.unit));
  return values.every(Number.isFinite) ? values : undefined;
};

const pathValue = (ctx, type, expr) => {
  if (expr.kind !== 'path') return undefined;
  const name = expr.value;
  if (type.kind === 'tag') return tag.test(name) ? name : undefined;
  if (type.kind === 'enum') return type.values.includes(name) ? name : undefined;
  const parts = name.split('.');
  if (parts.length !== (type.target === 'import' ? 1 : 2) || !parts.every((p) => reference.test(p)))
    return undefined;
  return ctx.imports.has(parts[0]) ? name : undefined;
};
const scalar = (ctx, type, expr) => {
  switch (type.kind) {
    case 'number':
      return scalarNumber(type, expr);
    case 'vec2':
    case 'vec3':
      return vector(type, expr);
    case 'tag':
    case 'enum':
    case 'ref':
      return pathValue(ctx, type, expr);
    case 'bool':
      return expr.kind === 'boolean' ? expr.value : undefined;
    case 'color':
    case 'string':
      return expr.kind === type.kind ? expr.value : undefined;
    default:
      return undefined;
  }
};

const actualValue = (expr) => {
  if (expr.kind === 'number') return expr.text + expr.rawUnit;
  if (expr.kind === 'unary') return expr.operator + actualValue(expr.operand);
  if (expr.kind === 'tuple') return '(' + expr.elements.map(actualValue).join(', ') + ')';
  return String(expr.value ?? expr.kind);
};

const referenceCandidates = (ctx, expr) => {
  const suffix = expr.value.slice(expr.value.split('.')[0].length);
  return Array.from(ctx.imports, (alias) => alias + suffix);
};

const readValue = (ctx, type, expr, depth) => {
  if (depth > 3 && (expr.kind === 'map' || expr.kind === 'list')) {
    return report(ctx, expr.span, { type: 'nesting depth', range: [0, 3] }, String(depth));
  }
  if (type.kind === 'list' && expr.kind === 'list') {
    if (expr.elements.length > type.maxItems)
      return report(ctx, expr.span, describe(type), String(expr.elements.length));
    return expr.elements.map((item) => readValue(ctx, type.of, item, depth + 1));
  }
  if (type.kind === 'record' && expr.kind === 'map')
    return readRecord(ctx, type.schema, expr, depth + 1);
  const value = scalar(ctx, type, expr);
  if (value === undefined) {
    const candidates =
      type.kind === 'ref' && expr.kind === 'path' ? referenceCandidates(ctx, expr) : type.values;
    report(ctx, expr.span, describe(type), actualValue(expr), candidates);
  }
  return value;
};

const readEntry = (ctx, schema, result, entry, depth) => {
  const { key, value, span } = entry;
  if (!Object.hasOwn(schema.fields, key)) {
    const fields = Object.keys(schema.fields);
    report(ctx, span, { type: schema.id + ' field', fields }, key, fields);
    const [closest, ...other] = ctx.diagnostics.at(-1).suggestions ?? [];
    if (closest && !other.length) ctx.misspelled.add(closest);
    return;
  }
  if (Object.hasOwn(result, key)) return report(ctx, span, { type: 'unique field' }, key);
  result[key] = readValue(ctx, schema.fields[key].type, value, depth);
};

function readRecord(ctx, id, block, depth) {
  const schema =
    typeof id === 'string' ? (Object.hasOwn(ctx.schemas, id) ? ctx.schemas[id] : null) : id;
  if (!schema) {
    const allowed = Object.keys(ctx.schemas);
    return report(ctx, block.span, { type: 'schema', allowed }, id, allowed);
  }
  ctx = { ...ctx, misspelled: new Set() };
  const result = Object.create(null);
  for (const entry of block.entries) readEntry(ctx, schema, result, entry, depth);
  for (const [key, field] of Object.entries(schema.fields)) {
    if (Object.hasOwn(result, key)) continue;
    if (Object.hasOwn(field, 'default')) result[key] = field.default;
    else if (!field.optional && !ctx.misspelled.has(key))
      report(
        ctx,
        { start: block.span.end, end: block.span.end },
        { ...describe(field.type), fields: [key] },
        'missing ' + key,
      );
  }
  return Object.fromEntries(Object.entries(result));
}

exports.createDeclarationReader = (distance) => (schema, block, scope) => {
  const diagnostics = [];
  const value = readRecord({ ...scope, distance, diagnostics }, schema, block, 1);
  return frozen({ value: diagnostics.length ? null : value, diagnostics });
};
