import './volumeshader';
import { checkAmbientShaders } from './ambientshaders';
import { THREE_V185_SHADERS as three } from '../../../../packages/library/sdk/three/adapters/v185/shaderAdapter';
import { generateRuntimeSdk } from '../../src';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreDialect,
  type ShaderCoreModule,
} from '../../../../packages/library/sdk/shader-core/emit';
import { SURFACE_CLASSES, SURFACE_TUNING } from '../../../../packages/library/sdk/spec/surface';
import { evaluateKernel, type GlslValue } from '../support/glslkernel';

const CORE_DIR = path.resolve(__dirname, '../../../../packages/library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');
const vec = (value: GlslValue): readonly number[] => value as readonly number[];
const scalar = (value: GlslValue): number => value as number;
const DIALECTS: readonly ShaderCoreDialect[] = ['glsl', 'gdshader', 'hlsl'];

// 1. All kernels exist and emit deterministically in every dialect.
const EXPECTED_MODULES =
  'ssr noise sky aerial flora waterMotion waterOptics waterSurface wetness surface terrainPom volume particles particleIds particleQuad particleSurface effect particleMask weather weatherMask camera'.split(
    ' ',
  );
assert.deepEqual([...SHADER_CORE_MODULES], EXPECTED_MODULES);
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
        `// Generated from packages/library/sdk/shader-core/${module}.core.glsl (${dialect})`,
      ),
    );
    assert.ok(
      balanced(first, '(', ')') && balanced(first, '{', '}'),
      `${module}/${dialect} balanced`,
    );
    assert.ok(!/ashfoxVec3|[ \t]+$/m.test(first), `${module}/${dialect} fully lowered`);
    if (dialect === 'hlsl') {
      assert.ok(
        !/\b(vec[234]|ivec[234]|uvec[234]|mat[234]|mix|fract|mod)\b/.test(first),
        `${module} HLSL tokens`,
      );
    } else {
      assert.ok(
        !/\b(saturate|float[234]|uint[234]|lerp|frac)\b/.test(first),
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

// 5. Ambient particles (#804): closed-form buoyancy/drag integration and size over life.
{
  const particles = source('particles');
  assert.throws(
    () =>
      spliceGeneratedBlocks(
        '// @ashfox:generated-start particles\n// @ashfox:generated-end particles',
        emit,
      ),
    /requires an earlier 'noise'/,
  );
  const atZero = vec(
    evaluateKernel(particles, 'ashfoxParticleIntegrate', [[1, 2, 3], [2, 0, -1], 1.5, 0.5, 0]),
  );
  assert.deepEqual([...atZero], [0, 0, 0], 'zero age has zero displacement');
  const noDrag = vec(
    evaluateKernel(particles, 'ashfoxParticleIntegrate', [[1, 0, 0], [4, 0, 0], -2, 0, 2]),
  );
  assert.ok(
    Math.abs(noDrag[0]! - 2) < 1e-6 && Math.abs(noDrag[1]! - -4) < 1e-6,
    'zero-drag ballistic',
  );
  const below = vec(
    evaluateKernel(particles, 'ashfoxParticleIntegrate', [[0, 1, 0], [3, 0, 0], 1, 0.00099, 1]),
  );
  const above = vec(
    evaluateKernel(particles, 'ashfoxParticleIntegrate', [[0, 1, 0], [3, 0, 0], 1, 0.00101, 1]),
  );
  for (let i = 0; i < 3; i += 1) {
    assert.ok(Math.abs(below[i]! - above[i]!) < 1e-4, `drag branch continuity axis ${i}`);
  }
  const dragged = vec(
    evaluateKernel(particles, 'ashfoxParticleIntegrate', [[0, 0, 0], [2, 0, 1], 0.95, 0.25, 4]),
  );
  assert.ok(
    dragged[0]! > 0 && dragged[1]! > 0 && dragged[2]! > 0,
    'buoyancy rises and wind advects',
  );
  assert.equal(scalar(evaluateKernel(particles, 'ashfoxParticleSize', [0.35, 1.45, 0])), 0.35);
  assert.equal(scalar(evaluateKernel(particles, 'ashfoxParticleSize', [0.35, 1.45, 1])), 1.45);
  assert.equal(scalar(evaluateKernel(particles, 'ashfoxParticleSize', [0.35, 1.45, -1])), 0.35);
}

const kernelBody = (kernel: string, name: string): string => {
  const head = new RegExp(`\\b\\w+\\s+${name}\\s*\\([^)]*\\)\\s*\\{`).exec(kernel);
  assert.ok(head, name);
  const start = head.index + head[0].length;
  let depth = 1;
  let end = start;
  for (; depth > 0 && end < kernel.length; end += 1) {
    depth += kernel[end] === '{' ? 1 : kernel[end] === '}' ? -1 : 0;
  }
  assert.equal(depth, 0);
  return kernel.slice(start, end - 1);
};

// Execute the emitted hash, not a second set of hand-entered hash constants.
// The narrow lowering below models float32 arithmetic and wrapping unsigned products.
const compileBlockHash = () => {
  const noise = kernelBody(source('noise'), 'ashfoxHash21')
    .replace(
      /vec3 p3 = fract\(p\.xyx \* ([\d.]+)\);/,
      'let a = fract(f(x * f($1))), b = fract(f(y * f($1))), c = a;',
    )
    .replace(
      /p3 \+= dot\(p3, p3\.yzx \+ ([\d.]+)\);/,
      'const d = f(f(f(a * f(b + f($1))) + f(b * f(c + f($1)))) + f(c * f(a + f($1)))); a = f(a + d); b = f(b + d); c = f(c + d);',
    )
    .replace(/fract\(\(p3\.x \+ p3\.y\) \* p3\.z\)/, 'fract(f(f(a + b) * c))');
  const hash21 = new Function(
    'x',
    'y',
    `const f = Math.fround; const fract = v => f(v - Math.floor(v)); ${noise}`,
  ) as (x: number, y: number) => number;
  const surface = emitShaderCore('surface', source('surface'), 'glsl');
  const body = kernelBody(surface, 'ashfoxBlockHash')
    .replace(
      /uint\s+h\s*=\s*uint\(ashfoxHash21\(vec2\(float\(cell.x\), float\(cell.z\)\)\) \* ([\d.]+)\);/,
      'let h = (ashfoxHash21(cell.x, cell.z) * $1) >>> 0;',
    )
    .replace(/uint\(cell\.(\w)\) \* (\d+)u/g, 'Math.imul(cell.$1, $2)')
    .replace(/\((h \^ \(h >> \d+u\))\) \* (\d+)u/g, 'Math.imul($1, $2)')
    .replace(/\b(\d+)u\b/g, '$1')
    .replace(/h >> /g, 'h >>> ')
    .replace(/return ([^;]+);/, 'return ($1) >>> 0;');
  return new Function('ashfoxHash21', 'cell', body).bind(null, hash21) as (cell: {
    x: number;
    y: number;
    z: number;
  }) => number;
};

const adjacentCorrelation = (cells: Uint32Array, side: number, stride: number): number => {
  let [n, sx, sy, sxx, syy, sxy] = [0, 0, 0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) {
    if (Math.floor(i / stride) % side === side - 1) continue;
    const x = cells[i]! / 4294967296;
    const y = cells[i + stride]! / 4294967296;
    n++;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
  }
  return (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy));
};

{
  const hash = compileBlockHash();
  const side = 100;
  const cells = new Uint32Array(side ** 3);
  const counts = [0, 0, 0, 0];
  for (let i = 0; i < cells.length; i++) {
    const cell = {
      x: (i % side) - 50,
      y: (Math.floor(i / side) % side) - 50,
      z: Math.floor(i / (side * side)) - 50,
    };
    const value = hash(cell);
    cells[i] = value;
    counts[value & 3]!++;
  }
  for (const count of counts) assert.ok(Math.abs(count / cells.length - 0.25) <= 0.01);
  const correlations = [1, side, side * side].map((stride) =>
    adjacentCorrelation(cells, side, stride),
  );
  assert.ok(
    correlations.every((value) => Math.abs(value) <= 0.02),
    String(correlations),
  );
  assert.equal(cells[0], hash({ x: -50, y: -50, z: -50 }));
  console.log('surface hash rotation counts:', counts, 'adjacent correlations:', correlations);
}

{
  const surface = emitShaderCore('surface', source('surface'), 'glsl');
  const width = SURFACE_TUNING.bevelWidthM;
  assert.equal(evaluateKernel(surface, 'ashfoxEdgeBand', [0, width]), 1);
  assert.equal(evaluateKernel(surface, 'ashfoxEdgeBand', [width, width]), 0);
  assert.equal(evaluateKernel(surface, 'ashfoxEdgeBand', [width / 2, width]), 0.5);
  assert.equal(evaluateKernel(surface, 'ashfoxEdgeBand', [-1, width]), 1);
  for (const [height, falloff] of [
    [SURFACE_TUNING.mossHeightM, SURFACE_TUNING.mossFalloff],
    [SURFACE_TUNING.grimeHeightM, SURFACE_TUNING.grimeFalloff],
    [SURFACE_TUNING.dampHeightM, SURFACE_TUNING.dampFalloff],
    [SURFACE_TUNING.dustHeightM, SURFACE_TUNING.dustFalloff],
  ]) {
    assert.equal(evaluateKernel(surface, 'ashfoxWeatherGradient', [0, height, falloff]), 1);
    const atHeight = Number(
      evaluateKernel(surface, 'ashfoxWeatherGradient', [height, height, falloff]),
    );
    assert.ok(Math.abs(atHeight - Math.exp(-falloff)) < 1e-12);
  }
  assert.ok(Object.isFrozen(SURFACE_CLASSES) && Object.isFrozen(SURFACE_TUNING));
  for (const [name, spec] of Object.entries(SURFACE_CLASSES)) {
    assert.ok(Object.isFrozen(spec));
    assert.ok(
      name === 'metal'
        ? spec.f0 === 'albedo'
        : typeof spec.f0 === 'number' && spec.f0 >= 0.02 && spec.f0 <= 0.08,
    );
    assert.ok(spec.microRoughnessAmp >= 0 && spec.microRoughnessAmp <= 0.12);
    assert.ok(
      spec.clearcoat >= 0 &&
        spec.clearcoat <= 1 &&
        spec.clearcoatRoughness >= 0 &&
        spec.clearcoatRoughness <= 1,
    );
  }
  assert.throws(
    () => emitShaderCore('surface', 'float f() { return ashfoxSurfaceTuning(typo); }', 'glsl'),
    /unknown surface tuning key/,
  );
  assert.throws(
    () =>
      spliceGeneratedBlocks(
        '// @ashfox:generated-start surface\n// @ashfox:generated-end surface',
        () => surface,
      ),
    /requires an earlier 'noise'/,
  );
}

// Execute the embedded shader bytes, including multiple phase cycles, shadow and grazing rays.
const runtime = generateRuntimeSdk('godot').find(
  (f) => f.fileName === 'ashfox_runtime.gd',
)!.content;
const embedded = (key: string): string =>
  JSON.parse(runtime.split('const ' + key + ' := ')[1]!.split('\n')[0]!);
const particles = embedded('PARTICLE_SOURCE');
const volume = embedded('VOLUME_SOURCE');
const weather = embedded('WEATHER_SOURCE');
assert.ok(particles.includes(emitShaderCore('particles', source('particles'), 'gdshader')));
assert.ok(volume.includes(emitShaderCore('volume', source('volume'), 'gdshader')));
assert.match(particles, /hint_depth_texture/);
assert.match(particles, /point_visibility\(world_center, point_slot\(SPECULAR_AMOUNT\)\)/);

// Run the generated slot arithmetic across Godot's float32 light buffer and
// the emitted -X face path for a receiver at zero and a blocker at x = 3.
const pointShader = embedded('ASHFOX_WORLD_SCATTER_SHADER');
const slotBody = /int point_slot\(float amount\) \{([^}]+)\}/.exec(pointShader)![1]!;
const decode = new Function(
  'floatBitsToInt',
  'MAX_SHADOW_LIGHTS',
  'amount',
  slotBody.replace('int slot', 'const slot'),
).bind(
  null,
  (v: number) => new Int32Array(new Float32Array([v]).buffer)[0],
  Number(/const MAX_SHADOW_LIGHTS := (\d+)/.exec(runtime)![1]),
) as (amount: number) => number;
const amount = /var amount := (.+)\n\t\tif lamp.light_specular/.exec(runtime)![1]!;
const encode = new Function('float', 'slot', 'return ' + amount).bind(null, Number) as (
  slot: number,
) => number;
assert.match(runtime, /lamp.light_specular = amount \* 0\.5/);
assert.match(runtime, /_set_shadow_slot\(id, slot if fade > 0 else -1\)/);
assert.match(runtime, /elif not active\[id\]:\s+_set_shadow_slot\(id, -1\)/);
const visibilityBody = /float point_visibility\([^{]+\{([\s\S]+?)\n\}/.exec(pointShader)![1]!;
const visibility = new Function(
  'point_sources',
  'slot',
  'face_visibility',
  'CUBE_FACES',
  'length',
  'abs',
  'sign',
  'vec2',
  'mix',
  visibilityBody
    .replace(/vec[234]|float |int /g, (t) => (t === 'vec2' ? t : 'let '))
    .replace('vec2 uv;', 'let uv;')
    .replace('world_pos - source.xyz', 'source.direction'),
) as (...args: unknown[]) => number;
for (const order of [
  [2, 4],
  [4, 2],
]) {
  for (const mixed of [true, false]) {
    const ready = order.filter((x) => !mixed || x === 4);
    const sources = ready.map((x) => ({ direction: { x: -x, y: 0, z: 0 }, w: 1 }));
    function contribution(x: number, blocked: boolean) {
      const slot = decode(2 * Math.fround(encode(ready.indexOf(x)) * 0.5));
      const sample = (index: number, _uv: number, dist: number) => {
        assert.equal(index, ready.indexOf(x) * 6 + 1);
        assert.equal(dist, x);
        return Number(!blocked || dist < 3);
      };
      return visibility(
        sources,
        slot,
        sample,
        6,
        (d: { x: number }) => Math.abs(d.x),
        (d: { x: number }) => ({ ...d, x: Math.abs(d.x) }),
        Math.sign,
        () => 0,
        (_a: number, b: number) => b,
      );
    }
    assert.deepEqual(
      order.map((x) => contribution(x, false)),
      [1, 1],
    );
    assert.equal(contribution(2, true), 1);
    assert.equal(contribution(4, true), 0);
  }
}
assert.match(particles, /float visibility = ATTENUATION/);
checkAmbientShaders(runtime, embedded);
for (const [module, godot, glsl] of [
  ['noise', weather, three.worldWeatherVert],
  ['weather', weather, three.worldWeatherVert],
  ['weatherMask', weather, three.worldWeatherFrag],
  ['particleIds', particles, three.worldParticlesVert],
  ['particleIds', particles, three.worldParticlesFrag],
  ['particleQuad', particles, three.worldParticlesVert],
  ['particleMask', particles, three.worldParticlesFrag],
] as const) {
  assert.ok(godot.includes(emitShaderCore(module, source(module), 'gdshader')));
  assert.ok(glsl.includes(emitShaderCore(module, source(module), 'glsl')));
}
for (const [time, expected] of [
  [0, [0.25, 0.5, 0]],
  [1.5, [0, 0, 1]],
  [4.5, [0.5, 1, 2]],
] as const) {
  assert.deepEqual(evaluateKernel(particles, 'ashfoxParticlePhase', [time, 2, 0.25]), expected);
}
assert.deepEqual(
  evaluateKernel(particles, 'ashfoxParticleIntegrate', [[1, 1, 0], [0, 0, 2], 1, 0, 2]),
  [2, 4, 0],
);
const intrinsics = {
  atan: (x: GlslValue) => Math.atan(Number(x)),
  inversesqrt: (x: GlslValue) => 1 / Math.sqrt(Number(x)),
  exp2: (x: GlslValue) => 2 ** Number(x),
};
const halo = (x: number, z: number, len: number) =>
  scalar(
    evaluateKernel(volume, 'ashfoxVolumeHaloIntegral', [[x, 0, z], [0, 0, 1], len, 2], intrinsics),
  );
assert.equal(halo(2, 3, 6), 0);
assert.equal(halo(0, 3, 1), 0);
assert.equal(halo(0, -3, 10), 0);
assert.ok(Math.abs(halo(0, 3, 6) - (10 * Math.atan(10) - 4 / 4.04)) < 1e-6);
assert.ok(Math.abs(halo(0, 3, 3) * 2 - halo(0, 3, 6)) < 1e-6);
for (const visible of [0, 1]) {
  const step = vec(evaluateKernel(volume, 'ashfoxVolumeStep', [1, -1, 1, visible], intrinsics));
  assert.deepEqual(step, [0.4 * visible, 0.6]);
}
for (const packed of [
  [1, 1, 1, 1],
  [0, 0, 0, 1],
  [0.5, 0.5, 1, 1],
]) {
  const height = scalar(evaluateKernel(weather, 'ashfoxWeatherHeight', [packed, [-32, 192]]));
  assert.ok(Math.abs(height - (-32 + 192 * packed[0]!)) < 1e-6);
}
