import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import {
  bindReceiverMask,
  setReceiverPass,
} from '../../../../packages/library/sdk/three/core/worldSsr';
import { mockRenderer } from '../support/csmrenderer';
import path from 'node:path';
import {
  buildUnityWaterHlslDefines,
  buildUnityRuntimeTuningBlock,
} from '../../src/sdk/unity/tuning';
import { buildGodotWaterDefines, buildGodotRuntimeTuningConsts } from '../../src/sdk/godot/tuning';
import { evaluateKernel } from '../support/glslkernel';
import { emitShaderCore } from '../../../../packages/library/sdk/shader-core/emit';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';

const repo = path.resolve(__dirname, '../../../..');
const core = fs.readFileSync(
  path.join(repo, 'packages/library/sdk/shader-core/ssr.core.glsl'),
  'utf8',
);
const adapter = fs.readFileSync(
  path.join(repo, 'packages/library/sdk/three/adapters/v185/shaders/worldSsrCore.glsl'),
  'utf8',
);
assert.ok(adapter.includes(emitShaderCore('ssr', core, 'glsl')));
for (const [tier, scale, iterations, refine, levels] of [
  ['ultra', 0.5, 48, 4, 5],
  ['high', 0.5, 28, 3, 5],
  ['balanced', 0.25, 12, 2, 3],
  ['mobile', 0, 0, 0, 0],
] as const) {
  const spec = LOOK_QUALITY_TIERS[tier];
  assert.deepEqual(
    [spec.ssrScale, spec.ssrMaxIterations, spec.ssrRefineSteps, spec.ssrHizLevels],
    [scale, iterations, refine, levels],
  );
}
for (const rough of [0.5, 0.9, 1])
  assert.equal(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [rough, 1]), 0);
for (const rough of [0.08, 0.22, 0.35])
  assert.ok(Number(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [rough, 1])) > 0);
assert.equal(evaluateKernel(core, 'ashfoxSsrReceiverWeight', [0.08, -1]), 0);
assert.equal(evaluateKernel(core, 'ashfoxSsrFresnel', [0]), 1);
assert.equal(evaluateKernel(core, 'ashfoxSsrFresnel', [1]), 0.04);

const confidence = (x: number, error = 0, facing = 1) =>
  Number(evaluateKernel(core, 'ashfoxSsrConfidence', [[x, 0.5], error, 10, facing]));
assert.equal(confidence(0), 0);
assert.equal(confidence(0.5), 1);
assert.equal(confidence(0.5, 1), 0);
assert.equal(confidence(0.5, 0, -1), 0);
for (const width of [1048, 1576]) {
  let previous = 0;
  for (let pixel = 0; pixel <= Math.ceil(width * 0.16); pixel++) {
    const next = confidence(pixel / width);
    assert.ok(next >= previous && next - previous <= 4 / 255);
    previous = next;
  }
}
const scene = new THREE.Scene();
const { renderer } = mockRenderer(scene, 64, 64);
for (const transparent of [false, true]) {
  const mat = new THREE.MeshBasicMaterial({ transparent });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), mat);
  bindReceiverMask(mat);
  const draw = () =>
    mat.onBeforeRender(
      renderer,
      scene,
      new THREE.PerspectiveCamera(),
      mesh.geometry,
      mesh,
      new THREE.Group(),
    );
  setReceiverPass(scene, true);
  draw();
  assert.equal(mat.blendSrcAlpha, THREE.ZeroFactor);
  assert.equal(mat.blendDstAlpha, transparent ? THREE.OneMinusSrcAlphaFactor : THREE.ZeroFactor);
  setReceiverPass(scene, false);
  draw();
  assert.equal(mat.blending, THREE.NormalBlending);
  mesh.geometry.dispose();
  mat.dispose();
}
const retired =
  /\b(?:ASHFOX_REFL_DETAIL_LAYER|AshfoxReflectionTier|maxReflectionTier|reflectionTierIndex|reflectionTier|uAshfoxReflectionTier|puddle_env|worldWaterPlanar|reflRT|renderReflection|invalidateReflection|uPlanarReflMap|uHasPlanarRefl|planar[A-Z]\w*|reflMax\w*|reflMicroPropRadiusM)\b/;
for (const dir of [
  'packages/library/sdk/spec',
  'packages/library/sdk/three',
  'packages/render-core/src',
  'packages/engine-core/src/project/directory',
  'apps/cli/src/observe',
]) {
  for (const entry of fs.readdirSync(path.join(repo, dir), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !/\.(ts|glsl|json)$/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, retired, file);
    if (['previewDecl.ts', 'contract.ts', 'weather.ts'].includes(entry.name))
      assert.doesNotMatch(source, /\breflections\b/, file);
  }
}
assert.equal(
  fs.existsSync(path.join(repo, 'packages/library/sdk/three/core/worldWaterPlanar.ts')),
  false,
);

const constants = (...parts: string[]) =>
  parts
    .join('\n')
    .split('\n')
    .filter((line) => /planar|refl/i.test(line));
assert.deepEqual(constants(buildUnityWaterHlslDefines(), buildUnityRuntimeTuningBlock('', '')), [
  '            #define ASHFOX_PLANAR_VALID_MIN_M 0.15',
  '            #define ASHFOX_PLANAR_VALID_MAX_M 0.55',
  '            #define ASHFOX_PLANAR_REFL_DISTORT 0.042',
  '        public const int AshfoxReflDetailLayer = 1;',
  '        public const float ReflMaxFarM = 220f;',
  '        public const int ReflMaxResPx = 512;',
  '        public const float ReflMicroPropRadiusM = 1.25f;',
  '        public const float PlanarClipBiasM = 0.03f;',
]);
assert.deepEqual(constants(buildGodotWaterDefines(), buildGodotRuntimeTuningConsts()), [
  '#define ASHFOX_WATER_PLANAR_VALID_MIN_M 0.15',
  '#define ASHFOX_WATER_PLANAR_VALID_MAX_M 0.55',
  '#define ASHFOX_WATER_PLANAR_REFL_DISTORT 0.042',
  'const ASHFOX_REFL_DETAIL_MASK: int = 1 << 1',
  'const ASHFOX_REFL_MAX_FAR_M: float = 220.0',
  'const ASHFOX_REFL_MAX_RES_PX: int = 512',
  'const ASHFOX_REFL_MICRO_PROP_RADIUS_M: float = 1.25',
]);
