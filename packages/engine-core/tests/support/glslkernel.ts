import assert from 'node:assert/strict';

export type GlslValue = number | readonly number[];

const zip = (a: GlslValue, b: GlslValue, op: (x: number, y: number) => number): GlslValue => {
  if (typeof a === 'number' && typeof b === 'number') return op(a, b);
  const n = typeof a === 'number' ? (b as readonly number[]).length : a.length;
  const at = (v: GlslValue, i: number) => (typeof v === 'number' ? v : v[i]!);
  return Array.from({ length: n }, (_, i) => op(at(a, i), at(b, i)));
};

const num = (v: GlslValue): number => (typeof v === 'number' ? v : Number.NaN);
const clampNum = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const flattenNums = (args: readonly GlslValue[]): number[] =>
  args.flatMap((v) => (typeof v === 'number' ? [v] : [...v]));

type GlslFunctions = Readonly<Record<string, (...args: GlslValue[]) => GlslValue>>;

const BUILTINS: GlslFunctions = {
  dot: (a, b) => (a as number[]).reduce((sum, x, i) => sum + x * (b as number[])[i]!, 0),
  length: (a) => (typeof a === 'number' ? Math.abs(a) : Math.sqrt(BUILTINS.dot!(a, a) as number)),
  sqrt: (a) => zip(a, 0, Math.sqrt),
  exp: (a) => zip(a, 0, Math.exp),
  abs: (a) => zip(a, 0, Math.abs),
  floor: (a) => zip(a, 0, Math.floor),
  fract: (a) => zip(a, 0, (x) => x - Math.floor(x)),
  sin: (a) => zip(a, 0, Math.sin),
  cos: (a) => zip(a, 0, Math.cos),
  float: (a) => num(a),
  max: (a, b) => zip(a, b, Math.max),
  min: (a, b) => zip(a, b, Math.min),
  step: (edge, x) => zip(x, edge, (v, e) => (v < e ? 0 : 1)),
  saturate: (a) => zip(a, 0, (x) => clampNum(x, 0, 1)),
  normalize: (a) => zip(a, Math.sqrt(BUILTINS.dot!(a, a) as number), (x, l) => x / l),
  pow: (a, b) => zip(a, b, Math.pow),
  clamp: (a, lo, hi) => zip(zip(a, lo, Math.max), hi, Math.min),
  mix: (a, b, t) =>
    zip(
      zip(a, t, (x, w) => x * (1 - w)),
      zip(b, t, (y, w) => y * w),
      (l, r) => l + r,
    ),
  smoothstep: (e0, e1, x) =>
    zip(x, 0, (v) => {
      const k = clampNum((v - num(e0)) / (num(e1) - num(e0)), 0, 1);
      return k * k * (3 - 2 * k);
    }),
  vec2: (...a) => {
    const flat = flattenNums(a);
    return flat.length === 1 ? [flat[0]!, flat[0]!] : flat;
  },
  vec3: (...a) => {
    const flat = flattenNums(a);
    return flat.length === 1 ? [flat[0]!, flat[0]!, flat[0]!] : flat;
  },
  vec4: (...a) => {
    const flat = flattenNums(a);
    return flat.length === 1 ? [flat[0]!, flat[0]!, flat[0]!, flat[0]!] : flat;
  },
  ashfoxVec3: (a) => [num(a), num(a), num(a)],
};

const BINARY_OPS: Record<string, (x: number, y: number) => number> = {
  '||': (x, y) => (x || y ? 1 : 0),
  '&&': (x, y) => (x && y ? 1 : 0),
  '<=': (x, y) => (x <= y ? 1 : 0),
  '>=': (x, y) => (x >= y ? 1 : 0),
  '<': (x, y) => (x < y ? 1 : 0),
  '>': (x, y) => (x > y ? 1 : 0),
  '+': (x, y) => x + y,
  '-': (x, y) => x - y,
  '*': (x, y) => x * y,
  '/': (x, y) => x / y,
};

const swizzle = (value: GlslValue, prop: string): GlslValue => {
  const arr = value as readonly number[];
  const idx = (ch: string) => 'xyzwrgba'.indexOf(ch) % 4;
  return prop.length === 1 ? arr[idx(prop)]! : [...prop].map((ch) => arr[idx(ch)]!);
};

const stripComments = (source: string): string =>
  source.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

const extractFunction = (kernel: string, name: string) => {
  const clean = stripComments(kernel);
  const head = new RegExp(`\\b\\w+\\s+${name}\\s*\\(([^)]*)\\)\\s*\\{`).exec(clean);
  assert.ok(head, `${name} is declared`);
  let depth = 1;
  let end = head.index + head[0].length;
  for (; depth > 0; end += 1) depth += clean[end] === '{' ? 1 : clean[end] === '}' ? -1 : 0;
  const body = clean.slice(head.index + head[0].length, end - 1);
  const tokens =
    body.match(/\d+\.\d*|\d+|[A-Za-z_]\w*|\|\||&&|\+\+|[<>=!+\-*/]=|[-+*/(){}<>,;=.?:]/g) ?? [];
  const params = head[1]!
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => p.split(/\s+/).at(-1)!);
  return { clean, tokens, params };
};

/**
 * Evaluates a shader-core kernel's own source with a minimal interpreter for the pure
 * scalar/vector GLSL subset, so tests prove the shipped arithmetic rather than a re-typed copy.
 */
export const evaluateKernel = (
  kernel: string,
  name: string,
  args: readonly GlslValue[],
  functions: GlslFunctions = {},
  round: (value: number) => number = (value) => value,
): GlslValue => {
  const { clean, tokens, params } = extractFunction(kernel, name);
  const scope = new Map<string, GlslValue>(params.map((param, i) => [param, args[i]!]));
  let pos = 0;
  const peek = () => tokens[pos] ?? '';
  const take = (expected?: string) => {
    const token = tokens[pos++] ?? '';
    if (expected !== undefined) assert.equal(token, expected);
    return token;
  };
  const skipBraces = () => {
    for (let d = 1; d > 0;) d += take() === '{' ? 1 : tokens[pos - 1] === '}' ? -1 : 0;
  };
  const binary =
    (ops: readonly string[], next: () => GlslValue): (() => GlslValue) =>
    () => {
      let left = next();
      while (ops.includes(peek())) {
        const op = take();
        left = zip(left, next(), (a, b) => round(BINARY_OPS[op]!(a, b)));
      }
      return left;
    };
  const primary = (): GlslValue => {
    const token = take();
    let value: GlslValue;
    if (token === '(') {
      value = orExpr();
      take(')');
    } else if (token === '-') {
      value = zip(primary(), 0, (x) => -x);
    } else if (/^\d/.test(token)) {
      value = round(Number(token));
    } else if (peek() === '(') {
      take('(');
      const callArgs: GlslValue[] = [];
      while (peek() !== ')') {
        callArgs.push(orExpr());
        if (peek() === ',') take(',');
      }
      take(')');
      const fn = functions[token] ?? BUILTINS[token];
      value = fn ? fn(...callArgs) : evaluateKernel(clean, token, callArgs, functions, round);
    } else {
      assert.ok(scope.has(token), `bound ${token}`);
      value = scope.get(token)!;
    }
    while (peek() === '.') {
      take('.');
      value = swizzle(value, take());
    }
    return value;
  };
  const mul = binary(['*', '/'], primary);
  const add = binary(['+', '-'], mul);
  const cmp = binary(['<=', '>=', '<', '>'], add);
  const and = binary(['&&'], cmp);
  const orOp: () => GlslValue = binary(['||'], and);
  const orExpr = (): GlslValue => {
    const value = orOp();
    if (peek() !== '?') return value;
    take('?');
    const whenTrue = orExpr();
    take(':');
    const whenFalse = orExpr();
    return num(value) ? whenTrue : whenFalse;
  };

  const assignStmt = (first: string): void => {
    const target = /^(float|int|vec[234])$/.test(first) ? take() : first;
    const op = take();
    if (op === '++') {
      scope.set(target, num(scope.get(target)!) + 1);
      return;
    }
    const rhs = orExpr();
    if (op === '=') scope.set(target, rhs);
    else if (op === '+=') scope.set(target, zip(scope.get(target)!, rhs, BINARY_OPS['+']!));
    else assert.fail(`unsupported assignment operator ${op}`);
  };

  const runFor = (): GlslValue | undefined => {
    take('(');
    assignStmt(take());
    take(';');
    const condPos = pos;
    while (peek() !== ';') pos += 1;
    take(';');
    const stepPos = pos;
    while (peek() !== ')') pos += 1;
    take(')');
    take('{');
    const bodyPos = pos;
    skipBraces();
    const afterPos = pos;
    for (;;) {
      pos = condPos;
      if (!num(orExpr())) break;
      pos = bodyPos;
      const ret = block();
      if (ret !== undefined) return ret;
      pos = stepPos;
      assignStmt(take());
    }
    pos = afterPos;
    return undefined;
  };

  const block = (): GlslValue | undefined => {
    while (pos < tokens.length && peek() !== '}') {
      const token = take();
      if (token === 'return') {
        const value = orExpr();
        take(';');
        return value;
      }
      if (token === 'if') {
        take('(');
        const condition = num(orExpr());
        take(')');
        take('{');
        if (condition) {
          const value = block();
          if (value !== undefined) return value;
          take('}');
        } else {
          skipBraces();
        }
        continue;
      }
      if (token === 'for') {
        const value = runFor();
        if (value !== undefined) return value;
        continue;
      }
      assignStmt(token);
      take(';');
    }
    return undefined;
  };

  const result = block();
  assert.ok(result !== undefined, `${name} returns`);
  return result;
};
