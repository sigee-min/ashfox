import assert from 'node:assert/strict';

export type GlslValue = number | readonly number[];

/**
 * Evaluates a shader-core kernel's own source with a minimal interpreter for the pure
 * scalar/vector GLSL subset, so tests prove the shipped arithmetic rather than a re-typed copy.
 */
export const evaluateKernel = (
  kernel: string,
  name: string,
  args: readonly GlslValue[],
): GlslValue => {
  const head = new RegExp(`\\b\\w+\\s+${name}\\s*\\(([^)]*)\\)\\s*\\{`).exec(kernel);
  assert.ok(head, `${name} is declared`);
  let depth = 1;
  let end = head.index + head[0].length;
  for (; depth > 0; end += 1) depth += kernel[end] === '{' ? 1 : kernel[end] === '}' ? -1 : 0;
  const body = kernel.slice(head.index + head[0].length, end - 1);
  const tokens = body.match(/\d+\.\d*|\d+|[A-Za-z_]\w*|\|\||&&|[<>=!]=|[-+*/(){}<>,;=.]/g) ?? [];
  const params = head[1].split(',').map((param) => param.trim().split(/\s+/)[1]);
  const scope = new Map<string, GlslValue>(params.map((param, i) => [param, args[i]]));
  const zip = (a: GlslValue, b: GlslValue, op: (x: number, y: number) => number): GlslValue => {
    if (typeof a === 'number' && typeof b === 'number') return op(a, b);
    const n = typeof a === 'number' ? (b as readonly number[]).length : a.length;
    const at = (v: GlslValue, i: number) => (typeof v === 'number' ? v : v[i]);
    return Array.from({ length: n }, (_, i) => op(at(a, i), at(b, i)));
  };
  const num = (v: GlslValue): number => (typeof v === 'number' ? v : Number.NaN);
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const builtins: Record<string, (...a: GlslValue[]) => GlslValue> = {
    dot: (a, b) => (a as number[]).reduce((sum, x, i) => sum + x * (b as number[])[i], 0),
    sqrt: (a) => zip(a, 0, Math.sqrt),
    exp: (a) => zip(a, 0, Math.exp),
    max: (a, b) => zip(a, b, Math.max),
    min: (a, b) => zip(a, b, Math.min),
    saturate: (a) => zip(a, 0, (x) => Math.min(1, Math.max(0, x))),
    normalize: (a) => zip(a, Math.sqrt(builtins.dot(a, a) as number), (x, l) => x / l),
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
        const k = clamp((v - num(e0)) / (num(e1) - num(e0)), 0, 1);
        return k * k * (3 - 2 * k);
      }),
    vec3: (...a) => (a.length === 1 ? [num(a[0]), num(a[0]), num(a[0])] : a.map(num)),
  };
  let pos = 0;
  const peek = () => tokens[pos];
  const take = (expected?: string) => {
    const token = tokens[pos++];
    if (expected !== undefined) assert.equal(token, expected);
    return token;
  };
  const binary =
    (ops: readonly string[], next: () => GlslValue): (() => GlslValue) =>
    () => {
      let left = next();
      while (ops.includes(peek())) {
        const op = take();
        const right = next();
        left = zip(
          left,
          right,
          (x, y) =>
            ({
              '||': x || y ? 1 : 0,
              '&&': x && y ? 1 : 0,
              '<=': x <= y ? 1 : 0,
              '>=': x >= y ? 1 : 0,
              '<': x < y ? 1 : 0,
              '>': x > y ? 1 : 0,
              '+': x + y,
              '-': x - y,
              '*': x * y,
              '/': x / y,
            })[op] as number,
        );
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
      value = Number(token);
    } else if (peek() === '(') {
      take('(');
      const callArgs: GlslValue[] = [];
      while (peek() !== ')') {
        callArgs.push(orExpr());
        if (peek() === ',') take(',');
      }
      take(')');
      assert.ok(builtins[token], `builtin ${token}`);
      value = builtins[token](...callArgs);
    } else {
      assert.ok(scope.has(token), `bound ${token}`);
      value = scope.get(token) as GlslValue;
    }
    while (peek() === '.') {
      take('.');
      value = (value as readonly number[])['xyz'.indexOf(take())];
    }
    return value;
  };
  const mul = binary(['*', '/'], primary);
  const add = binary(['+', '-'], mul);
  const cmp = binary(['<=', '>=', '<', '>'], add);
  const and = binary(['&&'], cmp);
  const orExpr: () => GlslValue = binary(['||'], and);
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
        } else {
          for (let d = 1; d > 0;) d += take() === '{' ? 1 : tokens[pos - 1] === '}' ? -1 : 0;
          continue;
        }
        take('}');
        continue;
      }
      const target = /^(float|vec[234])$/.test(token) ? take() : token;
      take('=');
      scope.set(target, orExpr());
      take(';');
    }
    return undefined;
  };
  const result = block();
  assert.ok(result !== undefined, `${name} returns`);
  return result;
};
