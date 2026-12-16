import assert from 'node:assert/strict';
import {
  AMBIENT_EMITTER_SHAPES,
  AMBIENT_SPRITE_SHAPES,
  WEATHER_GRID,
  WEATHER_VOLUME,
} from '../../../../packages/library/sdk/spec/ambient';
import { evaluateKernel } from '../support/glslkernel';

type Embedded = (key: string) => string;

function checkQuality(runtime: string) {
  assert.match(
    runtime,
    /func set_quality\([\s\S]*?_tier = LOOK_QUALITY_TIERS\[quality\][\s\S]*?_sync_ambient_quality\(\)/,
  );
  assert.match(
    runtime,
    /func _sync_ambient_quality\(\)[\s\S]*?_bind_ambient\(_vfx_nodes\[key\], _vfx_bucket_presets\[key\]\)[\s\S]*?update_ambient\(0\.0, _vfx_camera\)/,
  );
  assert.match(
    runtime,
    /func _dispose_ambient\(\)[\s\S]*?_vfx_entries\.clear\(\)\s+_vfx_bucket_presets\.clear\(\)/,
  );
}

export function checkAmbientShaders(runtime: string, embedded: Embedded) {
  const unlit = embedded('PARTICLE_UNLIT_SOURCE');
  const hard = embedded('PARTICLE_LIT_SOURCE');
  const soft = embedded('PARTICLE_SOURCE');
  assert.match(unlit, /render_mode [^;]*unshaded;/);
  assert.deepEqual(unlit.match(/sampler2D \w+/g), [
    'sampler2D emitters',
    'sampler2D particle_atlas',
  ]);
  assert.doesNotMatch(unlit, /void light|point_visibility|@lighting|EMISSION/);
  for (const shader of [unlit, hard])
    assert.doesNotMatch(shader, /scene_depth|hint_depth_texture|INV_PROJECTION_MATRIX/);
  for (const shader of [soft, hard]) {
    assert.match(shader, /void light\(\)/);
    assert.match(shader, /EMISSION = rgb \* 0\.08/);
  }
  for (const shader of [unlit, hard, soft]) {
    assert.match(shader, /corner \* size \* length\(MODEL_MATRIX\[1\].xyz\) \* step/);
    assert.doesNotMatch(shader, /@soft-|@lit-|controls.w|uniform bool soft/);
  }
  for (const [kind, names] of [
    ['EMITTER', AMBIENT_EMITTER_SHAPES],
    ['SPRITE', AMBIENT_SPRITE_SHAPES],
  ] as const) {
    names.forEach((name, i) =>
      assert.ok(soft.includes(`const int ASHFOX_${kind}_${name.toUpperCase()} = ${i};`)),
    );
  }
  const weather = embedded('WEATHER_SOURCE');
  assert.deepEqual(evaluateKernel(weather, 'ashfoxSplashNormal', [0, 0, 1]), [-0, 1, -0]);
  assert.deepEqual(evaluateKernel(weather, 'ashfoxSplashNormal', [3, 4, 12]), [
    -3 / 13,
    12 / 13,
    -4 / 13,
  ]);
  for (const [gap, result] of [
    [-1, 0],
    [0, 0],
    [0.25, 0.15625],
    [0.5, 0.5],
    [2, 1],
  ] as const)
    assert.equal(evaluateKernel(soft, 'ashfoxDepthFade', [gap, 1]), result);
  assert.equal(Number(embedded('WEATHER_WIDTH')), WEATHER_VOLUME.width);
  assert.equal(Number(embedded('WEATHER_HEIGHT')), WEATHER_VOLUME.height);
  assert.equal(Number(embedded('WEATHER_BELOW')), WEATHER_VOLUME.belowCamera);
  assert.ok(runtime.includes(`const COLUMN_RES := ${WEATHER_GRID.resolution}\n`));
  assert.ok(runtime.includes(`const COLUMN_SPAN := ${WEATHER_GRID.span}.0\n`));
  assert.deepEqual(
    evaluateKernel(weather, 'ashfoxSplashEnvelope', [0.5, [0, 0, 1, 1]]),
    [1.125, 1],
  );
  assert.deepEqual(
    evaluateKernel(weather, 'ashfoxSplashEnvelope', [0.5, [0, 0, 0, 1]]),
    [1.125, 0],
  );
  assert.deepEqual(
    evaluateKernel(soft, 'ashfoxParticleVelocity', [
      [2, 4],
      [1, 0.5, 0, 0],
    ]),
    [4, 2, 0],
  );
  assert.deepEqual(
    evaluateKernel(soft, 'ashfoxParticleVelocity', [
      [-2, 4],
      [0, 0, 0, 0],
    ]),
    [1.4, -1.5, 0],
  );
  checkQuality(runtime);
}
