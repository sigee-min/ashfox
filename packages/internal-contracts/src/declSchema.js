'use strict';
const { normalizeDesignUnit, compareDesignNums } = require('./designBuiltins');
const { ashfoxNumberRatio, exactDecimalParts } = require('./exact');

const { declFailure, damerauLevenshtein } = require('./diagnostic');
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

const maxDistance = 2;
const maxSuggestions = 3;

// Parser scopes grow in source order. Keep that order across length buckets.
class DeclarationImports extends Set {
  #byLength = new Map();

  add(name) {
    if (this.has(name)) return this;
    const bucket = this.#byLength.get(name.length) ?? [];
    bucket.push({ name, order: this.size });
    this.#byLength.set(name.length, bucket);
    return super.add(name);
  }

  *eligible(length) {
    for (let n = length - maxDistance; n <= length + maxDistance; n++) {
      const bucket = this.#byLength.get(n);
      if (bucket) yield* bucket;
    }
  }
}

exports.createDeclarationImports = () => new DeclarationImports();

const closest = (actual, candidates) => {
  const best = [];
  for (const { name, order } of candidates) {
    if (Math.abs(actual.length - name.length) > maxDistance) continue;
    const distance = damerauLevenshtein(actual, name, maxDistance);
    if (distance > maxDistance) continue;
    best.push({ name, distance, order });
    best.sort((a, b) => a.distance - b.distance || a.order - b.order);
    if (best.length > maxSuggestions) best.pop();
  }
  return best.map((item) => item.name);
};

const suggestionsFor = (actual, names = []) =>
  closest(
    actual,
    names.map((name, order) => ({ name, order })),
  );

const report = (ctx, span, expected, actual, suggestions = []) => {
  const docs = ctx.schema && 'ashfox docs schema ' + ctx.schema.id + ' --json';
  const issue = declFailure('design.invalid-declaration', undefined, span, {
    expected,
    actual,
    suggestions,
    docs,
  });
  ctx.diagnostics.push(issue);
  return issue;
};

const numeric = (expr, unit) => {
  if (expr.kind === 'unary') {
    const n = numeric(expr.operand, unit);
    return n && expr.operator === '-' ? { ...n, numerator: -n.numerator } : n;
  }
  if (expr.kind !== 'number') return undefined;
  // A schema that explicitly requests milliseconds or cents keeps that denomination.
  const raw = expr.unit === unit && (unit === 'millisecond' || unit === 'cent');
  const scale = normalizeDesignUnit(raw ? 'plain' : expr.unit, expr.rawUnit);
  if (expr.denominator === 0n || (scale.unit !== 'plain' && scale.unit !== unit)) return undefined;
  const den = expr.denominator * scale.denFactor;
  const num = expr.numerator * scale.numFactor;
  return den < 0n
    ? { numerator: -num, denominator: -den, unit: scale.unit }
    : { numerator: num, denominator: den, unit: scale.unit };
};

// Schema limits are decimal numbers, including subnormals such as 5e-324.
const compareLimit = (value, limit) => {
  const bound = exactDecimalParts(String(Math.abs(limit)), 324);
  if (!bound) return -Math.sign(limit);
  if (limit < 0) bound.numerator = -bound.numerator;
  return compareDesignNums(value, bound);
};

const scalarNumber = (type, expr) => {
  const integer = type.integer || type.kind === 'int';
  if (expr.kind === 'scalar') {
    const value = expr.value;
    if (!Number.isFinite(value) || value < type.min || value > type.max) return undefined;
    return integer && !Number.isInteger(value) ? undefined : value;
  }
  const value = numeric(expr, type.unit);
  if (!value || (integer && value.numerator % value.denominator !== 0n)) return undefined;
  if (type.min !== undefined && compareLimit(value, type.min) < 0) return undefined;
  if (type.max !== undefined && compareLimit(value, type.max) > 0) return undefined;
  const rounded = ashfoxNumberRatio(value);
  return Number.isFinite(rounded) ? rounded : undefined;
};

const vector = (type, expr) => {
  if (expr.kind !== 'tuple' || expr.elements.length !== (type.kind === 'vec2' ? 2 : 3))
    return undefined;
  const values = expr.elements.map((item) => scalarNumber(type, item));
  return values.every(Number.isFinite) ? values : undefined;
};

const pathValue = (ctx, type, expr) => {
  if (expr.kind !== 'path') return undefined;
  const name = expr.value;
  if (type.kind === 'tag') return tag.test(name) ? name : undefined;
  if (type.kind === 'enum' || type.kind === 'union')
    return type.values.includes(name) ? name : undefined;
  const parts = name.split('.');
  if (parts.length !== (type.target === 'import' ? 1 : 2) || !parts.every((p) => reference.test(p)))
    return undefined;
  return ctx.imports.has(parts[0]) ? name : undefined;
};
const scalar = (ctx, type, expr) => {
  switch (type.kind) {
    case 'expression':
      return expr;
    case 'asset':
      return expr.kind === 'string' || expr.kind === 'path' ? expr.value : undefined;
    case 'int':
    case 'float':
    case 'number':
      return scalarNumber(type, expr);
    case 'vec2':
    case 'vec3':
      return vector(type, expr);
    case 'tag':
    case 'union':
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
  const { imports, index } = ctx;
  if (!index.aliases) {
    index.aliases = imports instanceof DeclarationImports ? imports : new DeclarationImports();
    if (imports !== index.aliases) for (const name of imports) index.aliases.add(name);
  }
  const dot = expr.value.indexOf('.');
  const alias = dot < 0 ? expr.value : expr.value.slice(0, dot);
  const suffix = expr.value.slice(alias.length);
  return closest(alias, index.aliases.eligible(alias.length)).map((name) => name + suffix);
};

const readValue = (ctx, type, expr, depth) => {
  // A flat tag vector is a bounded leaf. It cannot introduce nested records.
  const tags = type.kind === 'list' && type.of.kind === 'tag' && expr.kind === 'list';
  if (depth > 3 && !tags && (expr.kind === 'map' || expr.kind === 'list')) {
    return report(ctx, expr.span, { type: 'nesting depth', range: [0, 3] }, String(depth));
  }
  if (type.kind === 'range' && expr.kind === 'range')
    return [expr.min, expr.max].map((item) => readValue(ctx, type.of, item, depth + 1));
  if (type.kind === 'transition' && expr.kind === 'transition' && expr.steps.length >= 2)
    return expr.steps.map((step) => readValue(ctx, type.of, step.value, depth + 1));
  if (type.kind === 'list' && expr.kind === 'list') {
    if (expr.elements.length > type.maxItems)
      return report(ctx, expr.span, describe(type), String(expr.elements.length));
    return expr.elements.map((item) => readValue(ctx, type.of, item, depth + 1));
  }
  if (type.kind === 'record' && expr.kind === 'map')
    return decodeBlock(ctx, type.schema, expr, depth + 1);
  const value = scalar(ctx, type, expr);
  if (value === undefined) {
    const actual = actualValue(expr);
    const suggestions =
      type.kind === 'ref' && expr.kind === 'path'
        ? referenceCandidates(ctx, expr)
        : suggestionsFor(actual, type.values);
    report(ctx, expr.span, describe(type), actual, suggestions);
  }
  return value;
};

const declarationEntries = {
  keyOf: (entry) => entry.key,
  isExpression: () => false,
  input: (entry) => entry.value,
};

// Open expression keys participate in uniqueness, never in the schema vocabulary.
const readEntry = (ctx, schema, result, entry, depth) => {
  const { span } = entry;
  const key = ctx.source.keyOf(entry);
  if (Object.hasOwn(result, key) || ctx.expressions?.has(key))
    return report(ctx, span, { type: 'unique field' }, key);
  if (ctx.source.isExpression(key)) {
    (ctx.expressions ??= new Set()).add(key);
    return;
  }
  if (!Object.hasOwn(schema.fields, key)) {
    const fields = (ctx.fields ??= Object.keys(schema.fields));
    const issue = report(
      ctx,
      span,
      { type: schema.id + ' field', fields },
      key,
      suggestionsFor(key, fields),
    );
    const [closest, ...other] = issue.suggestions ?? [];
    if (closest && !other.length) {
      ctx.misspelled.add(closest);
      if (
        key.length >= 3 &&
        damerauLevenshtein(key, closest, 1) === 1 &&
        span.end.offset - span.start.offset >= key.length
      )
        ctx.repairs.push({ entry, depth, issue, closest, index: ctx.diagnostics.length - 1 });
    }
    return;
  }
  const value = ctx.source.input(entry, key);
  result[key] = readValue(ctx, schema.fields[key].type, value, depth);
};

// Test the corrected binding in isolation. Lowered records have synthetic value
// spans and cannot prove that a key was authored at the reported offset.
function acceptsRepair(ctx, entry, key, depth) {
  const value = ctx.source.input(entry, key);
  if (value.span.start.offset < entry.span.start.offset + ctx.source.keyOf(entry).length)
    return false;
  if (ctx.source.isExpression(key)) return true;
  const diagnostics = [];
  readValue({ ...ctx, diagnostics }, ctx.schema.fields[key].type, value, depth);
  return diagnostics.length === 0;
}

// A field span may include its assignment. Replace only the leading name, never a
// value, and withhold edits when two assignments would bind the same key.
function offerRepairs(ctx, result) {
  if (!ctx.repairs.length) return;
  const occupied = new Set([...Object.keys(result), ...(ctx.expressions ?? [])]);
  const seen = new Set();
  for (const { closest } of ctx.repairs) {
    if (seen.has(closest)) occupied.add(closest);
    seen.add(closest);
  }
  for (const { closest, issue, index, entry, depth } of ctx.repairs) {
    if (occupied.has(closest) || !Object.hasOwn(ctx.schema.fields, closest)) continue;
    if (!acceptsRepair(ctx, entry, closest, depth)) continue;
    const { start } = issue.span;
    const end = {
      ...start,
      offset: start.offset + issue.actual.length,
      column: start.column + issue.actual.length,
    };
    ctx.diagnostics[index] = {
      ...issue,
      fix: { span: { start, end }, replacement: closest },
    };
  }
}
function decodeBlock(ctx, id, block, depth, source = declarationEntries) {
  const schema =
    typeof id === 'string' ? (Object.hasOwn(ctx.schemas, id) ? ctx.schemas[id] : null) : id;
  if (!schema) {
    const allowed = Object.keys(ctx.schemas);
    return report(ctx, block.span, { type: 'schema', allowed }, id, suggestionsFor(id, allowed));
  }
  ctx = {
    ...ctx,
    schema,
    source,
    repairs: [],
    misspelled: new Set(),
    expressions: null,
    fields: null,
  };
  const result = Object.create(null);
  for (const entry of block.entries) readEntry(ctx, schema, result, entry, depth);
  offerRepairs(ctx, result);
  for (const [key, field] of Object.entries(schema.fields)) {
    if (Object.hasOwn(result, key) || ctx.expressions?.has(key)) continue;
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

exports.createDeclarationReader = () => (schema, block, scope, source) => {
  const diagnostics = [];
  const value = decodeBlock({ ...scope, diagnostics, index: {} }, schema, block, 1, source);
  return frozen({ value: diagnostics.length ? null : value, diagnostics });
};

// Lowered blocks hold child objects whose validation needs domain context (e.g. canvas size).
// Bind their keys here, leaving ownership and mutation of those objects with the caller.
const origin = Object.freeze({ offset: 0, line: 1, column: 1 });
const span = Object.freeze({ start: origin, end: origin });
const scope = { schemas: {}, imports: new Set() };
exports.blockSchema = (id, required, optional = []) => {
  const entry = (key, optional) => [key, { doc: key, optional, type: { kind: 'expression' } }];
  return frozen({
    id,
    doc: id,
    since: 1,
    fields: Object.fromEntries([
      ...required.map((key) => entry(key, false)),
      ...optional.map((key) => entry(key, true)),
    ]),
  });
};
exports.loweredBlock = (record) => ({
  span,
  entries: Object.entries(record).map(([key, raw]) => ({
    key,
    span,
    value:
      raw !== null && typeof raw === 'object'
        ? { kind: 'child', key, span }
        : exports.literalExpression(raw),
  })),
});
exports.createLiteralReader = (readDeclaration) => (type, value) => {
  const schema = {
    id: 'literal',
    doc: 'literal',
    since: 1,
    fields: { value: { type, optional: false, doc: 'value' } },
  };
  return readDeclaration(
    schema,
    { entries: [{ key: 'value', value, span: value.span }], span: value.span },
    scope,
  );
};
exports.literalExpression = (value) => {
  if (typeof value === 'string') return { kind: 'path', value, span };
  if (typeof value === 'boolean') return { kind: 'boolean', value, span };
  if (typeof value === 'number') return { kind: 'scalar', value, span };
  return { kind: 'invalid', span };
};
