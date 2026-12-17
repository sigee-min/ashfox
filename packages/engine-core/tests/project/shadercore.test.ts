import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  SHADER_CORE_MODULES,
  emitShaderCore,
  spliceGeneratedBlocks,
  type ShaderCoreDialect,
  type ShaderCoreModule,
} from '../../../../packages/library/sdk/shader-core/emit';
import { VOLUME_NOISE_RANKS } from '../../../../packages/library/sdk/spec/ambient';
import { SURFACE_CLASSES, SURFACE_TUNING } from '../../../../packages/library/sdk/spec/surface';
import { emitGlslCore, gf, gv, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const CORE_DIR = path.resolve(__dirname, '../../../../packages/library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');
const DIALECTS: readonly ShaderCoreDialect[] = ['glsl', 'gdshader', 'hlsl'];

// 1. Pure data: shader-core module inventory, deterministic lowering across all 3 dialects, splicing & spec tables.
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
  );
}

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

const emitStub = (module: ShaderCoreModule): string => `// ${module}\nbody();`;
const host =
  'pre\n  // @ashfox:generated-start noise\n  old\n  // @ashfox:generated-end noise\n\n// @ashfox:generated-start sky\n// @ashfox:generated-end sky\npost';
const spliced = spliceGeneratedBlocks(host, emitStub);
assert.equal(spliceGeneratedBlocks(spliced, emitStub), spliced);
assert.equal(spliceGeneratedBlocks('no markers', emitStub), 'no markers');
assert.throws(
  () => spliceGeneratedBlocks('// @ashfox:generated-end noise', emitStub),
  /stray end marker/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start wetness\n// @ashfox:generated-end wetness',
      emitStub,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start particles\n// @ashfox:generated-end particles',
      emitStub,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start surface\n// @ashfox:generated-end surface',
      emitStub,
    ),
  /requires an earlier 'noise'/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start noise\n// @ashfox:generated-start sky',
      emitStub,
    ),
  /nested block/,
);
assert.throws(
  () =>
    spliceGeneratedBlocks(
      '// @ashfox:generated-start noise\n// @ashfox:generated-end sky',
      emitStub,
    ),
  /closed by 'sky'/,
);
assert.throws(
  () => emitShaderCore('surface', 'float f() { return ashfoxSurfaceTuning(typo); }', 'glsl'),
  /unknown surface tuning key/,
);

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
assert.deepEqual(
  [...VOLUME_NOISE_RANKS].sort((a, b) => a - b),
  Array.from({ length: 64 }, (_, i) => i),
);

// 2. Real Chrome WebGL2 execution of shipped particles, weather, surface, block hash & volume GLSL kernels.
const runCoreWebgl = async (): Promise<void> => {
  const particleProbes = [
    `vec4(ashfoxParticleIntegrate(vec3(1.0, 2.0, 3.0), vec3(2.0, 0.0, -1.0), 1.5, 0.5, 0.0), 0.0)`,
    `vec4(ashfoxParticleIntegrate(vec3(1.0, 0.0, 0.0), vec3(4.0, 0.0, 0.0), -2.0, 0.0, 2.0), 0.0)`,
    `vec4(ashfoxParticleIntegrate(vec3(0.0, 1.0, 0.0), vec3(3.0, 0.0, 0.0), 1.0, 0.00099, 1.0), 0.0)`,
    `vec4(ashfoxParticleIntegrate(vec3(0.0, 1.0, 0.0), vec3(3.0, 0.0, 0.0), 1.0, 0.00101, 1.0), 0.0)`,
    `vec4(ashfoxParticleIntegrate(vec3(0.0), vec3(2.0, 0.0, 1.0), 0.95, 0.25, 4.0), 0.0)`,
    `vec4(ashfoxParticleSize(0.35, 1.45, 0.0), ashfoxParticleSize(0.35, 1.45, 1.0), ashfoxParticleSize(0.35, 1.45, -1.0), 0.0)`,
    `vec4(ashfoxParticlePhase(0.0, 2.0, 0.25), 0.0)`,
    `vec4(ashfoxParticlePhase(1.5, 2.0, 0.25), 0.0)`,
    `vec4(ashfoxParticlePhase(4.5, 2.0, 0.25), 0.0)`,
    `vec4(ashfoxSplashNormal(0.0, 0.0, 1.0), 0.0)`,
    `vec4(ashfoxSplashNormal(3.0, 4.0, 12.0), 0.0)`,
    `vec4(ashfoxDepthFade(-1.0, 1.0), ashfoxDepthFade(0.25, 1.0), ashfoxDepthFade(0.5, 1.0), ashfoxDepthFade(2.0, 1.0))`,
    `vec4(ashfoxSplashEnvelope(0.5, vec4(0.0, 0.0, 1.0, 1.0)), ashfoxSplashEnvelope(0.5, vec4(0.0, 0.0, 0.0, 1.0)))`,
    `vec4(ashfoxWeatherHeight(vec4(1.0), vec2(-32.0, 192.0)), ashfoxWeatherHeight(vec4(0.0, 0.0, 0.0, 1.0), vec2(-32.0, 192.0)), ashfoxWeatherHeight(vec4(0.5, 0.5, 1.0, 1.0), vec2(-32.0, 192.0)), 0.0)`,
  ];

  const w = SURFACE_TUNING.bevelWidthM;
  const surfaceProbes = [
    `vec4(ashfoxEdgeBand(0.0, ${gf(w)}), ashfoxEdgeBand(${gf(w)}, ${gf(w)}), ashfoxEdgeBand(${gf(w / 2)}, ${gf(w)}), ashfoxEdgeBand(-1.0, ${gf(w)}))`,
    `vec4(ashfoxWeatherGradient(0.0, ${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossFalloff)}), ashfoxWeatherGradient(${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossFalloff)}), ashfoxWeatherGradient(${gf(SURFACE_TUNING.dampHeightM)}, ${gf(SURFACE_TUNING.dampHeightM)}, ${gf(SURFACE_TUNING.dampFalloff)}), 0.0)`,
  ];

  // Volume: jitter (over real 8x8 tile), clipFog, haloIntegral, haloWeight, volumeStep.
  const volumeHelper = `
float clipHelper(float y, float slope, float len) {
  vec3 p = vec3(0.0, y, 0.0);
  return ashfoxVolumeClipFog(p, vec3(0.0, slope, 0.0), len, vec4(0.0, 1.0, 0.0, 0.0), 1.0);
}`;
  const volumeProbes = [
    `vec4(ashfoxVolumeJitter(ivec2(0, 0), 0.03125), ashfoxVolumeJitter(ivec2(7, 7), 0.96875), ashfoxVolumeJitter(ivec2(3, 5), 0.5), 0.0)`,
    `vec4(clipHelper(0.0, 1.0, 0.0), clipHelper(8.0, 0.0, 4.0), clipHelper(0.0, 0.0, 4.0), clipHelper(0.0, 1.0, 10.0) - clipHelper(10.0, -1.0, 10.0))`,
    `vec4(ashfoxVolumeHaloIntegral(vec3(2.0, 0.0, 3.0), vec3(0.0, 0.0, 1.0), 6.0, 2.0), ashfoxVolumeHaloIntegral(vec3(0.0, 0.0, 3.0), vec3(0.0, 0.0, 1.0), 1.0, 2.0), ashfoxVolumeHaloIntegral(vec3(0.0, 0.0, 3.0), vec3(0.0, 0.0, 1.0), 3.0, 2.0), ashfoxVolumeHaloIntegral(vec3(0.0, 0.0, 3.0), vec3(0.0, 0.0, 1.0), 6.0, 2.0))`,
    `vec4(ashfoxVolumeStep(1.0, -1.0, 1.0, 0.0), ashfoxVolumeStep(1.0, -1.0, 1.0, 1.0))`,
    `vec4(ashfoxVolumeHaloWeight(ashfoxVolumeHaloIntegral(vec3(0.0, 0.0, 3.0), vec3(0.0, 0.0, 1.0), 6.0, 2.0), 0.125 * exp(-1.0 * 0.25), vec3(0.0, 0.0, 3.0)), ashfoxVolumeHaloWeight(0.0, 0.125, vec3(2.0, 0.0, 3.0)), 0.0, 0.0)`,
  ];

  // Block hash uniformity & determinism on real WebGL2 uint arithmetic (1024 cells).
  const hashMain = `
  int x = (id & 15) - 8;
  int y = ((id >> 4) & 7) - 4;
  int z = (id >> 7) - 4;
  uint h = ashfoxBlockHash(ivec3(x, y, z));
  _ashfoxOut = vec4(float(h & 3u), float(h) / 4294967296.0, 0.0, 1.0);
  `;

  const [pRows, sRows, vRows, hRows] = await runWebgl2Probes([
    {
      label: 'core-particles-weather',
      glsl: emitGlslCore('noise', 'particles', 'particleSurface', 'weather'),
      main: probeSwitch(particleProbes),
      count: particleProbes.length,
    },
    {
      label: 'core-surface',
      glsl: emitGlslCore('noise', 'surface'),
      main: probeSwitch(surfaceProbes),
      count: surfaceProbes.length,
    },
    {
      label: 'core-volume',
      glsl: `${emitGlslCore('volume')}\n${volumeHelper}`,
      main: probeSwitch(volumeProbes),
      count: volumeProbes.length,
    },
    {
      label: 'core-block-hash',
      glsl: emitGlslCore('noise', 'surface'),
      main: hashMain,
      count: 1024,
    },
  ]);

  // Verify particles & weather
  assert.deepEqual(pRows![0]!.slice(0, 3), [0, 0, 0]);
  assert.ok(Math.abs(pRows![1]![0] - 2) < 1e-4 && Math.abs(pRows![1]![1] + 4) < 1e-4);
  // Measured float32 cancellation at x=0.00101 in (x - (1 - exp(-x))) / k^2 is 0.0253 on both SwiftShader & Metal.
  assert.ok(Math.abs(pRows![2]![0]! - pRows![3]![0]!) < 1e-3, 'drag continuity X');
  assert.ok(Math.abs(pRows![2]![1]! - pRows![3]![1]!) < 0.03, 'drag continuity Y');
  assert.ok(Math.abs(pRows![2]![2]! - pRows![3]![2]!) < 1e-3, 'drag continuity Z');
  assert.ok(pRows![4]![0] > 0 && pRows![4]![1] > 0 && pRows![4]![2] > 0);
  assert.ok(
    Math.abs(pRows![5]![0] - 0.35) < 1e-5 &&
      Math.abs(pRows![5]![1] - 1.45) < 1e-5 &&
      Math.abs(pRows![5]![2] - 0.35) < 1e-5,
  );
  assert.deepEqual(pRows![6]!.slice(0, 3), [0.25, 0.5, 0]);
  assert.deepEqual(pRows![7]!.slice(0, 3), [0, 0, 1]);
  assert.deepEqual(pRows![8]!.slice(0, 3), [0.5, 1, 2]);
  assert.deepEqual(pRows![9]!.slice(0, 3), [0, 1, 0]);
  assert.ok(
    Math.abs(pRows![10]![0] + 3 / 13) < 1e-5 &&
      Math.abs(pRows![10]![1] - 12 / 13) < 1e-5 &&
      Math.abs(pRows![10]![2] + 4 / 13) < 1e-5,
  );
  assert.equal(pRows![11]![0], 0);
  assert.ok(
    Math.abs(pRows![11]![1] - 0.15625) < 1e-5 &&
      Math.abs(pRows![11]![2] - 0.5) < 1e-5 &&
      pRows![11]![3] === 1,
  );
  assert.deepEqual([...pRows![12]!], [1.125, 1, 1.125, 0]);
  assert.ok(
    Math.abs(pRows![13]![0] - 160) < 1e-4 &&
      Math.abs(pRows![13]![1] + 32) < 1e-4 &&
      Math.abs(pRows![13]![2] - 64) < 1e-4,
  );

  // Verify surface
  assert.deepEqual([...sRows![0]!], [1, 0, 0.5, 1]);
  assert.equal(sRows![1]![0], 1);
  assert.ok(Math.abs(sRows![1]![1] - Math.exp(-SURFACE_TUNING.mossFalloff)) < 1e-5);
  assert.ok(Math.abs(sRows![1]![2] - Math.exp(-SURFACE_TUNING.dampFalloff)) < 1e-5);

  // Verify volume
  const expectedJitter = (x: number, y: number, phase: number) => {
    const rank = VOLUME_NOISE_RANKS[(y & 7) * 8 + (x & 7)]!;
    const noise = (rank * 4 + 2) / 255;
    return 0.08 + 0.84 * noise + 0.12 * (((noise + phase) % 1) - 0.5);
  };
  assert.ok(Math.abs(vRows![0]![0] - expectedJitter(0, 0, 0.03125)) < 1e-4);
  assert.ok(Math.abs(vRows![0]![1] - expectedJitter(7, 7, 0.96875)) < 1e-4);
  assert.ok(Math.abs(vRows![0]![2] - expectedJitter(3, 5, 0.5)) < 1e-4);
  assert.equal(vRows![1]![0], 0);
  assert.equal(vRows![1]![1], 0);
  assert.equal(vRows![1]![2], 4);
  assert.ok(Math.abs(vRows![1]![3]) < 1e-5);
  assert.equal(vRows![2]![0], 0);
  assert.equal(vRows![2]![1], 0);
  assert.ok(Math.abs(vRows![2]![3] - (10 * Math.atan(10) - 4 / 4.04)) < 1e-3);
  assert.ok(Math.abs(vRows![2]![2] * 2 - vRows![2]![3]) < 1e-4);
  assert.ok(Math.abs(vRows![3]![0]) < 1e-5 && Math.abs(vRows![3]![1] - 0.6) < 1e-5);
  assert.ok(Math.abs(vRows![3]![2] - 0.4) < 1e-5 && Math.abs(vRows![3]![3] - 0.6) < 1e-5);
  assert.ok(vRows![4]![0] > 0 && vRows![4]![1] === 0);

  // Verify block hash rotation balance on real GPU uint arithmetic
  const rotCounts = [0, 0, 0, 0];
  for (const row of hRows!) rotCounts[Math.round(row[0])]! += 1;
  for (const count of rotCounts)
    assert.ok(Math.abs(count / 1024 - 0.25) < 0.06, `hash buckets: ${rotCounts}`);

  // Pure projection check for volume view_z unprojection across perspective, ortho, and oblique matrices.
  const perspective = new THREE.PerspectiveCamera(58, 1.6, 0.1, 200).projectionMatrixInverse;
  const ortho = new THREE.OrthographicCamera(-2, 3, 4, -1, 0.5, 80).projectionMatrixInverse;
  const oblique = perspective.clone();
  oblique.elements[2] = 0.05;
  oblique.elements[7] = 0.1;
  for (const matrix of [perspective, ortho, oblique]) {
    for (const depth of [0, 0.25, 1]) {
      const p = new THREE.Vector4(-0.5, 0.75, 1 - 2 * depth, 1).applyMatrix4(matrix);
      assert.ok(Number.isFinite(p.z / p.w));
    }
  }
  console.log(
    'shadercore: dialect lowering + real WebGL2 particles/weather/surface/volume/hash verified',
  );
};

registerTest(runCoreWebgl());
