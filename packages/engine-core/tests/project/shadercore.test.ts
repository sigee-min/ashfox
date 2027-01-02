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
import { CARD_LAYOUTS } from '../../../../packages/library/sdk/spec/cards';
import { SURFACE_TUNING } from '../../../../packages/library/sdk/spec/surface';
import { emitGlslCore, gf, probeSwitch, runWebgl2Probes } from '../support/chromeHarness';
import { registerTest } from '../support/pending';

const CORE_DIR = path.resolve(__dirname, '../../../../packages/library/sdk/shader-core');
const source = (module: ShaderCoreModule): string =>
  fs.readFileSync(path.join(CORE_DIR, `${module}.core.glsl`), 'utf8');

// 1. Dialect lowering determinism & impure/splice fail-closed guards.
for (const module of SHADER_CORE_MODULES) {
  const kernel = source(module);
  for (const dialect of ['glsl'] as readonly ShaderCoreDialect[]) {
    const out = emitShaderCore(module, kernel, dialect);
    assert.equal(emitShaderCore(module, kernel.replace(/\n/g, '\r\n'), dialect), out);
    assert.ok(!/ashfoxVec3|[ \t]+$/m.test(out));
  }
}
for (const impure of [
  'uniform float u;',
  'varying vec2 v;',
  'float s() { return texture(t, v).r; }',
]) {
  assert.throws(() => emitShaderCore('noise', impure, 'glsl'), /pure subset/);
}
const emitStub = (module: ShaderCoreModule): string => `// ${module}\nbody();`;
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
      '// @ashfox:generated-start noise\n// @ashfox:generated-end wetness',
      emitStub,
    ),
  /closed by 'wetness'/,
);

// 2. Real Chrome WebGL2 execution of shipped particles, weather, surface & block hash GLSL kernels.
registerTest(
  (async () => {
    const particleProbes = [
      `vec4(ashfoxParticleIntegrate(vec3(1.0, 2.0, 3.0), vec3(2.0, 0.0, -1.0), 1.5, 0.5, 0.0), 0.0)`,
      `vec4(ashfoxParticleIntegrate(vec3(1.0, 0.0, 0.0), vec3(4.0, 0.0, 0.0), -2.0, 0.0, 2.0), 0.0)`,
      `vec4(ashfoxParticleIntegrate(vec3(0.0, 1.0, 0.0), vec3(3.0, 0.0, 0.0), 1.0, 0.00099, 1.0), 0.0)`,
      `vec4(ashfoxParticleIntegrate(vec3(0.0, 1.0, 0.0), vec3(3.0, 0.0, 0.0), 1.0, 0.00101, 1.0), 0.0)`,
      `vec4(ashfoxParticlePhase(1.5, 2.0, 0.25), 0.0)`,
      `vec4(ashfoxSplashNormal(3.0, 4.0, 12.0), 0.0)`,
      `vec4(ashfoxDepthFade(-1.0, 1.0), ashfoxDepthFade(0.25, 1.0), ashfoxDepthFade(0.5, 1.0), ashfoxDepthFade(2.0, 1.0))`,
      `vec4(ashfoxWeatherHeight(vec4(1.0), vec2(-32.0, 192.0)), ashfoxWeatherHeight(vec4(0.0, 0.0, 0.0, 1.0), vec2(-32.0, 192.0)), ashfoxWeatherHeight(vec4(0.5, 0.5, 1.0, 1.0), vec2(-32.0, 192.0)), 0.0)`,
    ];
    const w = SURFACE_TUNING.bevelWidthM;
    const surfaceProbes = [
      `vec4(ashfoxEdgeBand(0.0, ${gf(w)}), ashfoxEdgeBand(${gf(w)}, ${gf(w)}), ashfoxEdgeBand(${gf(w / 2)}, ${gf(w)}), ashfoxEdgeBand(-1.0, ${gf(w)}))`,
      `vec4(ashfoxWeatherGradient(0.0, ${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossFalloff)}), ashfoxWeatherGradient(${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossHeightM)}, ${gf(SURFACE_TUNING.mossFalloff)}), 0.0, 0.0)`,
    ];
    const hashMain = `
      int x = (id & 15) - 8; int y = ((id >> 4) & 7) - 4; int z = (id >> 7) - 4;
      uint h = ashfoxBlockHash(ivec3(x, y, z));
      _ashfoxOut = vec4(float(h & 3u), float(h) / 4294967296.0, 0.0, 1.0);
    `;
    // The corners of all tuft cards in 16 cells on either side of a seam, in the strongest wind.
    const cardMain = `
      int x = (id & 3) - 2; int z = (id >> 2) - 2;
      vec3 low = vec3(9.0); vec3 high = vec3(-9.0); vec3 first = vec3(0.0); bool rooted = true;
      for (int i = 0; i < ${CARD_LAYOUTS.tuft.cards.length * 4}; i++) {
        bool top = (i & 2) != 0;
        vec3 p = ashfoxCardPoint(vec3(0.0), 1, i >> 2, ashfoxCellHash(x, 5, z), ashfoxCellHash(x + 1, 6, z + 1),
          vec2(float(i & 1), float(top)), 0.0, 1.0, vec2(0.1), vec2(0.1));
        low = min(low, p); high = max(high, p); rooted = rooted && (top || p.y == 0.0);
        if (i == 0) first = p;
      }
      rooted = rooted && all(greaterThan(low.xz, vec2(0.02))) && all(lessThan(high.xz, vec2(0.98)));
      _ashfoxOut = vec4(min(high.x - low.x, high.z - low.z), float(rooted), first.xz);
    `;
    const [pRows, sRows, hRows, cardRows] = await runWebgl2Probes([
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
        label: 'core-block-hash',
        glsl: emitGlslCore('noise', 'surface'),
        main: hashMain,
        count: 1024,
      },
      { label: 'core-cards', glsl: emitGlslCore('cards'), main: cardMain, count: 16 },
    ]);
    for (const [span, rooted] of cardRows!) {
      assert.ok(span >= 0.85 && span <= 0.9501, `a tuft spans ${span} of its block`);
      assert.equal(rooted, 1, 'every card stands on the block top inside its cell');
    }
    assert.equal(new Set(cardRows!.map(String)).size, 16, 'each cell has its own pose');
    assert.deepEqual(pRows![0]!.slice(0, 3), [0, 0, 0]);
    assert.ok(Math.abs(pRows![1]![0]! - 2) < 1e-4 && Math.abs(pRows![1]![1]! + 4) < 1e-4);
    assert.ok(Math.abs(pRows![2]![0]! - pRows![3]![0]!) < 1e-3);
    assert.deepEqual(pRows![4]!.slice(0, 3), [0, 0, 1]);
    assert.ok(Math.abs(pRows![5]![0]! + 3 / 13) < 1e-5);
    assert.equal(pRows![6]![0], 0);
    assert.equal(pRows![6]![3], 1);
    assert.ok(Math.abs(pRows![7]![0]! - 160) < 1e-4);
    assert.deepEqual([...sRows![0]!], [1, 0, 0.5, 1]);
    assert.equal(sRows![1]![0], 1);
    const rotCounts = [0, 0, 0, 0];
    for (const row of hRows!) rotCounts[Math.round(row[0]!)]! += 1;
    for (const count of rotCounts) assert.ok(Math.abs(count / 1024 - 0.25) < 0.06);
    console.log('shadercore: dialect lowering + real WebGL2 kernels verified');
  })(),
);
