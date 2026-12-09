import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreDialect,
  type ShaderCoreModule,
} from '../../../../library/sdk/shader-core/emit';
import { WATER_OPTICAL_PRESETS } from '../../../../library/sdk/spec/water';

const CORE_DIR = path.resolve(__dirname, '../../../../library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');
const DIALECTS: readonly ShaderCoreDialect[] = ['glsl', 'gdshader', 'hlsl'];

// 1. All six kernels exist and emit deterministically in every dialect.
assert.deepEqual(
  [...SHADER_CORE_MODULES],
  ['noise', 'sky', 'aerial', 'waterOptics', 'wetness', 'terrainPom'],
);
const balanced = (text: string, open: string, close: string): boolean => {
  let depth = 0;
  for (const ch of text) {
    depth += ch === open ? 1 : ch === close ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
};
for (const module of SHADER_CORE_MODULES) {
  const kernel = source(module);
  assert.ok(/\bashfox\w+\s*\(/.test(kernel), `${module} declares ashfox kernels`);
  for (const dialect of DIALECTS) {
    const first = emitShaderCore(module, kernel, dialect);
    assert.equal(
      emitShaderCore(module, kernel, dialect),
      first,
      `${module}/${dialect} deterministic`,
    );
    assert.equal(
      emitShaderCore(module, kernel.replace(/\n/g, '\r\n'), dialect),
      first,
      'EOL agnostic',
    );
    assert.ok(
      first.startsWith(
        `// Generated from library/sdk/shader-core/${module}.core.glsl (${dialect})`,
      ),
    );
    assert.ok(
      balanced(first, '(', ')') && balanced(first, '{', '}'),
      `${module}/${dialect} balanced`,
    );
    assert.ok(!/ashfoxVec3|[ \t]+$/m.test(first), `${module}/${dialect} fully lowered`);
    if (dialect === 'hlsl') {
      assert.ok(
        !/\b(vec[234]|ivec[234]|mat[234]|mix|fract|mod)\b/.test(first),
        `${module} HLSL tokens`,
      );
    } else {
      assert.ok(
        !/\b(saturate|float[234]|lerp|frac)\b/.test(first),
        `${module}/${dialect} GLSL tokens`,
      );
    }
  }
  assert.equal(
    emitShaderCore(module, kernel, 'glsl').split('\n').slice(1).join('\n'),
    emitShaderCore(module, kernel, 'gdshader').split('\n').slice(1).join('\n'),
    'GLSL ES 300 and GDShader share one lowering',
  );
}

// 2. Mechanical translation rules.
const probe =
  'vec3 f(ivec2 c, mat3 m) { return mix(ashfoxVec3(saturate(fract(mod(1.0, 2.0)))), vec3(0.0), 0.5); }';
assert.equal(
  emitShaderCore('noise', probe, 'hlsl').split('\n')[1],
  'float3 f(int2 c, float3x3 m) { return lerp(((float3)(saturate(frac(fmod(1.0, 2.0))))), float3(0.0), 0.5); }',
);
assert.equal(
  emitShaderCore('noise', probe, 'glsl').split('\n')[1],
  'vec3 f(ivec2 c, mat3 m) { return mix(vec3(clamp(fract(mod(1.0, 2.0)), 0.0, 1.0)), vec3(0.0), 0.5); }',
);
assert.match(
  emitShaderCore('noise', 'float g(float x) { return saturate(saturate(x)); }', 'gdshader'),
  /clamp\(clamp\(x, 0\.0, 1\.0\), 0\.0, 1\.0\)/,
);
assert.throws(
  () => emitShaderCore('noise', 'float x() { return 1.0; }', 'wgsl'),
  /no registered translator/,
);
for (const impure of [
  'uniform float u;',
  'varying vec2 v;',
  'float s() { return texture(t, v).r; }',
  '#define X 1',
]) {
  assert.throws(() => emitShaderCore('noise', impure, 'glsl'), /pure subset/);
}

// Water GGX: evaluate the kernel source itself with a minimal interpreter for
// the pure scalar/vector subset so degenerate directions are proven finite.
type GlslValue = number | readonly number[];
const evaluateKernel = (kernel: string, name: string, args: readonly GlslValue[]): GlslValue => {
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
{
  const optics = source('waterOptics');
  assert.doesNotMatch(optics, /normalize\(v \+ l\)/, 'half vector is never normalized unguarded');
  const ggx = (n: number[], v: number[], l: number[], rough = 0.08, dist = 30) =>
    evaluateKernel(optics, 'ashfoxGgxToksvigSpec', [n, v, l, rough, dist, [60, 0.25]]) as number;
  const up = [0, 1, 0];
  const norm = (v: number[]) => v.map((x) => x / Math.hypot(...v));
  const grazing = norm([1, 1e-7, 0]);
  const cases: readonly [string, number[], number[], number[], boolean][] = [
    ['opposing light at grazing view', up, grazing, grazing.map((x) => -x), false],
    ['exactly grazing view', up, [1, 0, 0], [-1, 0, 0], false],
    ['light below the surface', up, norm([0.3, 1, 0]), norm([0.2, -1, 0]), false],
    ['view below the surface', up, norm([0.3, -1, 0]), norm([0.2, 1, 0]), false],
    ['zero directions', up, [0, 0, 0], [0, 0, 0], false],
    ['grazing light, overhead view', up, up, norm([1, 1e-6, 0]), true],
    ['mirror reflection', up, norm([0.4, 1, 0]), norm([-0.4, 1, 0]), true],
  ];
  for (const [label, n, v, l, contributes] of cases) {
    const value = ggx(n, v, l);
    assert.ok(Number.isFinite(value) && value >= 0, `${label}: ${value}`);
    if (contributes) assert.ok(value > 0, `${label} contributes`);
    else assert.equal(value, 0, `${label} contributes nothing`);
  }
  for (let i = 0; i < 64; i += 1) {
    const dir = (k: number) => norm([Math.sin(k * 1.7), Math.cos(k * 0.9), Math.sin(k * 2.3)]);
    const value = ggx(up, dir(i), dir(i + 31), (i % 8) / 8, i * 4);
    assert.ok(Number.isFinite(value) && value >= 0, `sweep ${i}: ${value}`);
  }
}

// Water optics (#361): Beer-Lambert, sun/sky irradiance, night zeroing, Fresnel and alpha floor.
{
  const optics = source('waterOptics');
  const vec = (value: GlslValue): readonly number[] => value as readonly number[];
  const scalar = (value: GlslValue): number => value as number;
  for (const preset of Object.values(WATER_OPTICAL_PRESETS)) {
    let previous = [1, 1, 1];
    for (let depth = 0; depth <= 24; depth += 0.5) {
      const transmit = vec(
        evaluateKernel(optics, 'ashfoxBeerLambert', [[...preset.extinctionPerMeter], depth]),
      );
      transmit.forEach((t, i) => {
        assert.ok(t <= previous[i]! + 1e-12 && t > 0, `${preset.id} transmit monotonic @${depth}m`);
      });
      previous = [...transmit];
    }
    assert.ok(previous[0]! < previous[2]!, `${preset.id} red extinguishes before blue`);
  }
  const sunColor = [1, 0.96, 0.88];
  const sssView = [0, -0.6, 0.8];
  const sssLight = [0, 0.6, -0.8];
  const sss = (sun: readonly number[]) =>
    vec(
      evaluateKernel(optics, 'ashfoxWaterSss', [
        sssView,
        sssLight,
        [...sun],
        [0.05, 0.085, 0.075],
        1.2,
      ]),
    );
  for (const sunHeight of [-1, -0.5, -0.2, -0.04]) {
    const sun = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, sunHeight]));
    assert.deepEqual([...sun], [0, 0, 0], `night sun irradiance @${sunHeight}`);
    assert.deepEqual(
      sss(sun).map((x) => x + 0),
      [0, 0, 0],
      `night SSS is exactly zero @${sunHeight}`,
    );
  }
  const noon = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, 0.78]));
  assert.deepEqual([...noon], sunColor, 'noon sun irradiance is the full sun colour');
  assert.ok(
    sss(noon).every((x) => x > 0),
    'backlit crest scatters under daylight',
  );
  const golden = vec(evaluateKernel(optics, 'ashfoxSunIrradiance', [sunColor, 0.08]));
  assert.ok(golden[0]! > 0 && golden[0]! < 1, 'golden hour irradiance ramps');
  const sky = [0.3, 0.42, 0.6];
  const overcast = vec(evaluateKernel(optics, 'ashfoxWaterIrradiance', [sky, [0, 0, 0], 0.5]));
  assert.deepEqual([...overcast], sky, 'sky ambient alone lights the body when the sun is gone');
  const fresnel = (cos: number) =>
    scalar(evaluateKernel(optics, 'ashfoxSchlickFresnel', [cos, 0.02, 0.96]));
  assert.ok(Math.abs(fresnel(1) - 0.02) < 1e-12, 'normal incidence F0 = 0.02');
  assert.ok(fresnel(0) >= 0.94 && fresnel(0) <= 0.96, `grazing Fresnel ${fresnel(0)}`);
  const alpha = (transmit: number[], reflectance: number) =>
    scalar(evaluateKernel(optics, 'ashfoxWaterSurfaceAlpha', [transmit, reflectance, 0.06]));
  assert.equal(alpha([1, 1, 1], 0), 0.06, 'clear shallows sit on the 0.06 alpha floor');
  assert.ok(alpha([0.01, 0.01, 0.01], 0) > 0.9, 'deep water is near opaque');
  assert.ok(alpha([1, 1, 1], 0.96) > 0.9, 'grazing reflection raises coverage');
  const body = vec(
    evaluateKernel(optics, 'ashfoxBeerLambertBody', [
      [0.4, 0.3, 0.2],
      [0.1, 0.1, 0.1],
      [1, 1, 1],
    ]),
  );
  assert.deepEqual(
    [...body],
    [0.4, 0.3, 0.2],
    'zero-depth water shows the refracted bed untouched',
  );

  // Final composite (#499): straight-alpha blend `src * a + dst * (1 - a)` against the
  // undisplaced framebuffer must apply RGB Beer-Lambert exactly once and keep refraction.
  const close = (actual: readonly number[], expected: readonly number[], label: string) =>
    actual.forEach((x, i) => assert.ok(Math.abs(x - expected[i]!) < 1e-9, `${label}: ${actual}`));
  const blend = (body: number[], refl: number[], transmit: number[], f: number, scene: number) => {
    const surface = alpha(transmit, f);
    const src = vec(
      evaluateKernel(optics, 'ashfoxWaterComposite', [body, refl, transmit, f, surface, scene]),
    );
    const a = scalar(evaluateKernel(optics, 'ashfoxWaterCompositeAlpha', [surface, scene]));
    return (dst: readonly number[]) => src.map((s, i) => s * a + dst[i]! * (1 - a));
  };
  const displacedBed = [0.8, 0.5, 0.2];
  const undisplacedBed = [0.1, 0.9, 0.6];
  const transmit = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.45, 0.09, 0.05], 2]));
  const inScatter = [0.02, 0.05, 0.06];
  const refracted = [
    ...vec(
      evaluateKernel(optics, 'ashfoxBeerLambertBody', [displacedBed, inScatter, [...transmit]]),
    ),
  ];
  const reflSky = [0.5, 0.6, 0.7];
  for (const f of [0, 0.02, 0.4, 0.96]) {
    const lit = blend(refracted, reflSky, [...transmit], f, 1)(undisplacedBed);
    const once = displacedBed.map(
      (b, i) => (b * transmit[i]! + inScatter[i]! * (1 - transmit[i]!)) * (1 - f) + reflSky[i]! * f,
    );
    close(lit, once, `scene colour F=${f}: RGB Beer-Lambert once over the displaced bed`);
  }
  assert.ok(transmit[0]! < transmit[2]!, 'probe transmit is chromatic');
  const lum = (v: readonly number[]) => v[0]! * 0.2126 + v[1]! * 0.7152 + v[2]! * 0.0722;
  const clearScatter = [0.01, 0.02, 0.03];
  const clear = vec(evaluateKernel(optics, 'ashfoxBeerLambert', [[0.4, 0.4, 0.4], 0.1]));
  for (const f of [0.2, 0.96]) {
    const fb = blend(clearScatter, reflSky, [...clear], f, 0)(undisplacedBed);
    const expected = undisplacedBed.map(
      (d, i) =>
        reflSky[i]! * f + clearScatter[i]! * (1 - lum(clear)) * (1 - f) + d * lum(clear) * (1 - f),
    );
    close(fb, expected, `no scene colour F=${f}: reflection is not attenuated twice by coverage`);
  }
}

// 3. Wetness gating: _SKY_EXPOSURE dry gate with early-out, never the cave-only _SKY_ACCESS.
const wetness = source('wetness');
assert.match(wetness, /ashfoxWetSkyMask\(float skyExposure,/);
assert.match(wetness, /skyExposure <= dryCutoff\) \{\n\s*return 0\.0;/);
assert.ok(
  !/skyAccess/i.test(wetness.replace(/^\/\/.*$/gm, '')),
  'wetness kernels never read _SKY_ACCESS',
);
assert.match(
  wetness,
  /void ashfoxApplyWetnessPbr\([^)]*\) \{\n\s*if \(wetMask <= 0\.0 && puddleMask <= 0\.0\) \{\n\s*return;/,
);

// 4. Marker splicing preserves outside bytes and indentation, and validates structure.
const emit = (module: ShaderCoreModule): string => `// ${module}\nbody();`;
const host =
  'pre\n  // @ashfox:generated-start noise\n  old\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// @ashfox:generated-end sky\npost';
const spliced = spliceGeneratedBlocks(host, emit);
assert.equal(
  spliced,
  'pre\n  // @ashfox:generated-start noise\n  // noise\n  body();\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// sky\nbody();\n// @ashfox:generated-end sky\npost',
);
assert.equal(spliceGeneratedBlocks(spliced, emit), spliced, 'splicing is idempotent');
assert.equal(spliceGeneratedBlocks('no markers', emit), 'no markers');
assert.throws(
  () => spliceGeneratedBlocks('// @ashfox:generated-end noise', emit),
  /stray end marker/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness',
      emit,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks('// @ashfox:generated-start noise\n// @ashfox:generated-start sky', emit),
  /nested block/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks('// @ashfox:generated-start noise\n// @ashfox:generated-end sky', emit),
  /closed by 'sky'/,
);
for (const nameless of [
  '// @ashfox:generated-start\nstale\n// @ashfox:generated-end',
  '  // @ashfox:generated-start  \nstale\n  // @ashfox:generated-end noise',
  '// @ashfox:generated-start noise\nstale\n// @ashfox:generated-end',
  '// @ashfox:generated-end',
  '// @ashfox:generated-startnoise\n// @ashfox:generated-endnoise',
]) {
  assert.throws(() => spliceGeneratedBlocks(nameless, emit), /missing its module name/, nameless);
}
