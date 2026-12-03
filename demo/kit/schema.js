/**
 * Closed schema combinators for game specs and kit tables. A schema is a validator
 * `(value, path, ctx) → value` that returns the value with defaults applied and throws a
 * `SchemaError` naming the full path (`units.goblin_raider.melee.reech: unknown key`).
 * `ref(kind)` records `{ kind, id, path }` in `ctx.refs` so callers can check references
 * after every table is known.
 */

export class SchemaError extends Error {
  constructor(path, message) {
    super(`${path || '(root)'}: ${message}`);
    this.name = 'SchemaError';
    this.path = path;
  }
}

const fail = (path, message) => {
  throw new SchemaError(path, message);
};

const join = (path, key) => (path ? `${path}.${key}` : String(key));
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/** Wraps a check into a schema; `def` is the default for an absent value (undefined = required). */
const make = (kind, check, def, extra = {}) => {
  const schema = (value, path = '', ctx = {}) => {
    if (value === undefined) {
      if (schema.optional) return undefined;
      if (def !== undefined) return typeof def === 'function' && kind !== 'fn' ? def() : def;
      return fail(path, 'required');
    }
    return check(value, path, ctx);
  };
  schema.kind = kind;
  schema.optional = false;
  Object.assign(schema, extra);
  return schema;
};

const numeric = (kind, def, { min = -Infinity, max = Infinity } = {}) =>
  make(
    kind,
    (v, path) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(path, `expected ${kind}, got ${v}`);
      if (kind === 'int' && !Number.isInteger(v)) fail(path, `expected int, got ${v}`);
      if (v < min || v > max) fail(path, `${v} outside [${min}, ${max}]`);
      return v;
    },
    def,
  );

export const num = (def, opts) => numeric('num', def, opts);
export const int = (def, opts) => numeric('int', def, opts);

export const str = (def) =>
  make(
    'str',
    (v, path) => (typeof v === 'string' ? v : fail(path, `expected string, got ${typeName(v)}`)),
    def,
  );

export const bool = (def) =>
  make(
    'bool',
    (v, path) => (typeof v === 'boolean' ? v : fail(path, `expected boolean, got ${typeName(v)}`)),
    def,
  );

export const enumOf = (values, def) =>
  make(
    'enum',
    (v, path) =>
      values.includes(v) ? v : fail(path, `expected one of ${values.join('|')}, got ${v}`),
    def,
  );

/** Reference by id into another table (`units`, `abilities`, `shots`, `status`, ...). */
export const ref = (kind, def) =>
  make(
    'ref',
    (v, path, ctx) => {
      if (typeof v !== 'string') fail(path, `expected ${kind} id, got ${typeName(v)}`);
      ctx.refs?.push({ kind, id: v, path });
      return v;
    },
    def,
    { refKind: kind },
  );

export const list = (item, def) =>
  make(
    'list',
    (v, path, ctx) => {
      if (!Array.isArray(v)) fail(path, `expected list, got ${typeName(v)}`);
      return v.map((x, i) => item(x, `${path}[${i}]`, ctx));
    },
    def,
  );

export const map = (item, def) =>
  make(
    'map',
    (v, path, ctx) => {
      if (!isObj(v)) fail(path, `expected map, got ${typeName(v)}`);
      const out = {};
      for (const key of Object.keys(v)) out[key] = item(v[key], join(path, key), ctx);
      return out;
    },
    def,
  );

/**
 * Closed object: unknown keys throw unless `open` (then they pass through unchecked).
 * `allow` adds extra accepted key names that are passed through unchecked.
 */
export const obj = (shape, { open = false, allow = null, def } = {}) =>
  make(
    'obj',
    (v, path, ctx) => {
      if (!isObj(v)) fail(path, `expected object, got ${typeName(v)}`);
      const out = {};
      for (const key of Object.keys(v)) {
        if (Object.hasOwn(shape, key)) continue;
        if (open || allow?.includes(key)) out[key] = v[key];
        else fail(join(path, key), 'unknown key');
      }
      for (const key of Object.keys(shape)) {
        const value = shape[key](v[key], join(path, key), ctx);
        if (value !== undefined) out[key] = value;
      }
      return out;
    },
    def,
    { shape },
  );

/** A number, or a `[a, b]` range rolled at spawn. */
export const range = (item = num(), def) =>
  make(
    'range',
    (v, path, ctx) => {
      if (Array.isArray(v)) {
        if (v.length !== 2) fail(path, 'range needs exactly [a, b]');
        return [item(v[0], `${path}[0]`, ctx), item(v[1], `${path}[1]`, ctx)];
      }
      return item(v, path, ctx);
    },
    def,
  );

/** Optional wrapper: an absent value stays absent. */
export const opt = (schema) => {
  const wrapped = (value, path, ctx) =>
    value === undefined ? undefined : schema(value, path, ctx);
  Object.assign(wrapped, schema, { optional: true, inner: schema });
  return wrapped;
};

/** A string id or a non-empty candidate list of string ids (first present wins at load). */
export const cand = (def) =>
  make(
    'cand',
    (v, path) => {
      if (typeof v === 'string') return v;
      if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string')) return [...v];
      return fail(path, 'expected an id or a non-empty list of ids');
    },
    def,
  );

/** A function (documented escape hatches only: layout derive, plugins, view). */
export const fn = (def) =>
  make(
    'fn',
    (v, path) =>
      typeof v === 'function' ? v : fail(path, `expected function, got ${typeName(v)}`),
    def,
  );

/** Accepts any value unchecked (data owned and validated by another module). */
export const any = (def) => make('any', (v) => v, def);

/** First schema that accepts the value wins; otherwise the last error is rethrown. */
export const oneOf = (schemas, def) =>
  make(
    'oneOf',
    (v, path, ctx) => {
      let last = null;
      for (const s of schemas) {
        const refs = ctx.refs ? [] : null;
        try {
          const out = s(v, path, { ...ctx, refs });
          if (refs) ctx.refs.push(...refs);
          return out;
        } catch (err) {
          if (!(err instanceof SchemaError)) throw err;
          last = err;
        }
      }
      throw last ?? new SchemaError(path, 'no schema matched');
    },
    def,
  );

/** Validates `value` against `schema` at `path`; returns `{ value, refs }`. */
export const validate = (schema, value, path = '') => {
  const refs = [];
  return { value: schema(value, path, { refs }), refs };
};
