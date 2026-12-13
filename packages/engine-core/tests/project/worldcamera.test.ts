import { verifyGodotView } from '../support/godotview';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import {
  LOOK_QUALITY_TIERS,
  type LookQualitySpec,
  type LookQualityTier,
} from '../../../../packages/library/sdk/spec/look';
import {
  POINT_SHADOW_FACE_COUNT,
  POINT_SHADOW_MAP_SIZE,
} from '../../../../packages/library/sdk/spec/pointShadows';
import { createAshfoxWorldPost } from '../../../../packages/library/sdk/three/adapters/v185';
import { mockRenderer, targetBytes } from '../support/csmrenderer';
import { evaluateKernel } from '../support/glslkernel';
import { testCamera } from '../support/worldatmo';

verifyGodotView();
const kernel = fs.readFileSync(
  path.resolve(__dirname, '../../../../packages/library/sdk/shader-core/camera.core.glsl'),
  'utf8',
);

function testEyeAdaptation(): void {
  const { exposure } = testCamera().camera;
  const dt = 1 / 60;
  for (const [start, target, speed] of [
    [-1, 1.4, exposure.brightenEvPerSec],
    [1, -0.2, exposure.darkenEvPerSec],
  ] as const) {
    let ev: number = start;
    for (let frame = 0; frame < 90; frame++) {
      const next = Number(
        evaluateKernel(kernel, 'ashfoxAdaptExposure', [
          ev,
          target,
          exposure.brightenEvPerSec,
          exposure.darkenEvPerSec,
          dt,
        ]),
      );
      assert.ok(Math.abs(next - ev) <= speed * dt + 1e-14);
      assert.ok(Math.abs(next - target) <= Math.abs(ev - target));
      ev = next;
    }
    assert.equal(ev, target);
  }
  for (const uv of [
    [0, 0],
    [0.5, 0.5],
  ]) {
    assert.equal(evaluateKernel(kernel, 'ashfoxMeterWeight', [uv, 0]), 1);
  }
  assert.equal(evaluateKernel(kernel, 'ashfoxMeterWeight', [[0.5, 0.5], 1]), 1);
  assert.ok(Number(evaluateKernel(kernel, 'ashfoxMeterWeight', [[1, 1], 1])) < 0.3);
}

function coc(depth: number, focus: number, preset: 'natural_eye' | 'portrait_subject'): number {
  const lens = testCamera(0, { preset }).camera;
  const sensor = 0.024;
  const focal = sensor / (2 * Math.tan(THREE.MathUtils.degToRad(lens.fov) / 2));
  const radius = Number(
    evaluateKernel(kernel, 'ashfoxCircleOfConfusion', [
      depth,
      focus,
      focal,
      lens.aperture,
      1080 / sensor,
    ]),
  );
  return THREE.MathUtils.clamp(radius, -lens.maxCocPx, lens.maxCocPx);
}

assert.equal(coc(4, 4, 'portrait_subject'), 0);
assert.ok(coc(0.25, 4, 'portrait_subject') < 0);
assert.ok(coc(60, 4, 'portrait_subject') > 0);
assert.ok(coc(300, 4, 'portrait_subject') <= 12);
assert.ok(Math.abs(coc(4.3, 4, 'portrait_subject')) < 0.5);
assert.equal(Math.abs(coc(15, 20, 'natural_eye')), 0);
assert.equal(coc(300, 20, 'natural_eye'), 0);
testEyeAdaptation();

function postFixture(
  quality: LookQualityTier,
  width: number,
  height: number,
  manual = false,
  baseEv = -0.75,
) {
  const scene = new THREE.Scene();
  const { renderer, targets } = mockRenderer(scene, width, height);
  const camera = new THREE.PerspectiveCamera(38, width / height, 0.25, 1000);
  const intent = testCamera(baseEv, {
    preset: 'portrait_subject',
    ev_compensation: 0.25,
    exposure_mode: manual ? 'manual' : 'auto',
  }).camera;
  const draws: {
    name: string;
    target: THREE.WebGLRenderTarget | null;
    input?: unknown;
    reflection?: THREE.Texture;
    bias?: number;
    range?: number[];
    meter?: number[];
    tile?: number;
  }[] = [];
  const realDraw = renderer.render.bind(renderer);
  renderer.render = (s, c) => {
    const mesh = s.children[0];
    const material = mesh instanceof THREE.Mesh ? mesh.material : undefined;
    const uniforms = material?.uniforms;
    draws.push({
      name: material?.name ?? 'scene',
      target: renderer.getRenderTarget(),
      input:
        uniforms?.tPreviousFocus?.value ??
        uniforms?.tPreviousEv?.value ??
        uniforms?.tQuarterBloom?.value ??
        uniforms?.tAdaptedExposure?.value,
      reflection: uniforms?.tReflection?.value,
      bias: uniforms?.uExposureBias?.value,
      range: uniforms?.uEvRange?.value.toArray(),
      meter: uniforms?.uMeterSize?.value.toArray(),
      tile: material?.defines.ASHFOX_METER_TILE,
    });
    if (material?.name === 'AshfoxDofFocus') {
      assert.ok(
        uniforms.uFocusUv.value.x > 0.5,
        'subject focus uses the projected off-center point',
      );
    }
    realDraw(s, c);
  };
  const post = createAshfoxWorldPost(renderer, scene, { quality, camera: intent });
  post.setEnabled(true);
  const subject = new THREE.Vector3(0.75, 0, -4);
  camera.updateMatrixWorld(true);
  post.render(camera, 1 / 60, subject);
  post.render(camera, 1 / 60, subject);
  return { draws, post, targets };
}

function assertDofFields(
  find: (name: string) => THREE.WebGLRenderTarget | null | undefined,
  source: THREE.WebGLRenderTarget,
  scale: number,
): void {
  for (const name of ['AshfoxDofSetup', 'AshfoxDofGather']) {
    const target = find(name);
    if (scale === 0) {
      assert.equal(target, undefined);
      continue;
    }
    assert.ok(target);
    assert.deepEqual(
      [target.width, target.height],
      [Math.floor(source.width * scale), Math.floor(source.height * scale)],
    );
    assert.equal(target.textures.length, 2);
    assert.equal(targetBytes(target), target.width * target.height * 16);
  }
}

function reservedBytes(tier: LookQualitySpec, source: THREE.WebGLRenderTarget): number {
  const cascades = tier.csmCascades * tier.csmMapSize ** 2;
  const pointShadowFaces = tier.shadowedPointLights * 2 * POINT_SHADOW_FACE_COUNT;
  const shadows = 8 * (cascades + pointShadowFaces * POINT_SHADOW_MAP_SIZE ** 2);
  const water = 12 * source.width * source.height;
  return shadows + water + 8 * 768 * 1024;
}

function assertGraph(quality: LookQualityTier, width: number, height: number): void {
  const tier = LOOK_QUALITY_TIERS[quality];
  const { draws, post, targets } = postFixture(quality, width, height);
  const graph = [
    'scene',
    ...Array(tier.ssrHizLevels).fill('AshfoxHiZ'),
    ...(tier.ssrScale ? ['AshfoxSsr'] : []),
    ...(tier.gtaoScale ? ['AshfoxWorldGtao'] : []),
    ...(tier.dofScale ? ['AshfoxDofFocus', 'AshfoxDofSetup', 'AshfoxDofGather'] : []),
    'AshfoxBloomPrefilter',
    'AshfoxExposureMeter',
    'AshfoxExposureAdapt',
    ...Array(tier.bloomMips - 1).fill('AshfoxBloomDownsample'),
    ...Array(tier.bloomMips - 1 + Number(tier.gtaoScale > 0)).fill('AshfoxBloomUpsample'),
    'AshfoxWorldGradeShader',
  ];
  assert.deepEqual(
    draws.map(({ name }) => name),
    [...graph, ...graph],
  );
  const find = (name: string) => draws.find((call) => call.name === name)?.target;
  const reflection = find('AshfoxSsr')?.texture;
  for (const draw of draws) {
    if (['AshfoxDofSetup', 'AshfoxBloomPrefilter', 'AshfoxWorldGradeShader'].includes(draw.name)) {
      assert.equal(draw.reflection ?? undefined, reflection, draw.name);
    }
  }
  const source = find('scene')!;
  const firstMip = find('AshfoxBloomPrefilter')!;
  const meter = find('AshfoxExposureMeter')!;
  const meterDraw = draws.find(({ name }) => name === 'AshfoxExposureMeter')!;
  assert.equal(meterDraw.input, firstMip.texture);
  const meterSize = [
    Math.floor(source.width * tier.exposureMeterScale),
    Math.floor(source.height * tier.exposureMeterScale),
  ];
  assert.deepEqual(meterDraw.meter, meterSize);
  assert.deepEqual(
    [meter.width, meter.height],
    meterSize.map((size) => Math.ceil(size / meterDraw.tile!)),
  );
  assert.equal(targetBytes(meter), meter.width * meter.height * 4);
  assertDofFields(find, source, tier.dofScale);
  const adaptation = draws.filter(({ name }) => name === 'AshfoxExposureAdapt');
  const composite = draws.filter(({ name }) => name === 'AshfoxWorldGradeShader');
  assert.deepEqual(
    composite.map(({ bias }) => bias),
    [-0.5, -0.5],
  );
  for (const [i, { target, input }] of adaptation.entries()) {
    assert.ok(target);
    assert.deepEqual(
      [target.width, target.height, target.texture.type],
      [1, 1, THREE.HalfFloatType],
    );
    assert.equal(targetBytes(target), 4);
    assert.notEqual(target.texture, input);
    assert.equal(composite[i]?.input, target.texture);
  }
  assert.equal(adaptation[1]?.input, adaptation[0]?.target?.texture);
  const live = [...targets].reduce((sum, target) => sum + targetBytes(target), 0);
  const totalMiB = (live + reservedBytes(tier, source)) / 1024 ** 2;
  console.log(`${quality} ${width}x${height} camera with reserves: ${totalMiB.toFixed(2)} MiB`);
  assert.ok(totalMiB <= tier.postBudgetMiB);
  post.dispose();
  assert.equal(targets.size, 0);
}

for (const tier of Object.keys(LOOK_QUALITY_TIERS) as LookQualityTier[]) {
  assertGraph(tier, 1920, 1080);
  assertGraph(tier, 2560, 1440);
}
for (const base of [1024, Number.MAX_VALUE, -Number.MAX_VALUE, -122.26, 122.76]) {
  assert.throws(() => postFixture('mobile', 127, 133, false, base), /targetEv/);
}
for (const base of [-122.25, 122.75]) {
  const { draws, post } = postFixture('mobile', 127, 133, false, base);
  const bias = draws.at(-1)?.bias;
  const range = draws.find(({ name }) => name === 'AshfoxExposureAdapt')?.range;
  assert.equal(bias, base + 0.25);
  assert.deepEqual(range, [-4, 4]);
  for (const endpoint of range) {
    const ev = Math.fround(Math.fround(bias) + Math.fround(endpoint));
    const multiplier = Math.fround(2 ** ev / Math.fround(0.6));
    assert.ok(Number.isFinite(multiplier) && multiplier > 0);
  }
  post.dispose();
}
const manual = postFixture('mobile', 127, 133, true);
assert.ok(manual.draws.every(({ name }) => !name.includes('Exposure') && !name.includes('Dof')));
assert.equal(manual.draws.at(-1)?.bias, -0.5);
manual.post.dispose();
console.log('camera kernel, per-tier post graph, target memory and resource disposal tests ok');
