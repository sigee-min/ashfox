import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import {
  createWorldParticlesController,
  THREE_V185_ADAPTER,
} from '../../../../packages/library/sdk/three/adapters/v185';
import { WorldParticlePass } from '../../../../packages/library/sdk/three/core/worldParticlePass';
import type { WorldVolumeLighting } from '../../../../packages/library/sdk/three/core/worldVolume';
import { ALL_STD_PRESETS } from '../support/worldparticles';

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 0.2, 100);
camera.position.z = 6;
camera.updateMatrixWorld();
const tier = LOOK_QUALITY_TIERS.high;
const target = THREE_V185_ADAPTER.renderer.createHdrTarget(64, 64, tier.msaaSamples);
const controller = createWorldParticlesController(
  scene,
  [
    {
      preset: 'chimney_smoke',
      shape: 'point',
      position: [0, 0, 0],
      radius: 0.4,
      seed: 'smoke',
      rateScale: 1,
      stageMask: 15,
    },
    {
      preset: 'ember',
      shape: 'point',
      position: [0, 0, 0],
      seed: 'spark',
      rateScale: 1,
      stageMask: 15,
    },
  ],
  { quality: 'high', presets: ALL_STD_PRESETS },
);
controller.update(0, 'night');
scene.updateMatrixWorld();
const meshes = controller.group.children as THREE.Mesh<
  THREE.BufferGeometry,
  THREE.ShaderMaterial
>[];
assert.equal(controller.getStats().drawCalls, 2);
assert.ok(ALL_STD_PRESETS.sun_dust!.lit);
const texture = meshes[0]!.material.uniforms.uEmitterTex!.value as THREE.DataTexture;
const data = texture.image.data as unknown as Float32Array;
assert.equal(data[31], Math.fround(ALL_STD_PRESETS.chimney_smoke!.softFade));
assert.equal(data[63], Math.fround(-1 - ALL_STD_PRESETS.ember!.softFade));

const sun = new THREE.DirectionalLight();
sun.shadow.map = THREE_V185_ADAPTER.renderer.createHdrTarget(32, 32);
sun.shadow.map.depthTexture!.compareFunction = THREE.LessEqualCompare;
const point = new THREE.PointLight(0xffffff, 6, 9);
point.position.set(2, 3, 1);
point.updateMatrixWorld();
const lighting: WorldVolumeLighting = {
  csm: { lights: [sun], breaks: [1], maxFar: 50 } as WorldVolumeLighting['csm'],
  fogDensity: 0,
  heightFalloff: 0,
  referenceHeight: 0,
  sunColor: new THREE.Color(1, 0.5, 0.25),
  lightDir: new THREE.Vector3(0, -1, 0),
  sunPower: 2,
  forEachLight: () => assert.fail('particle lights must not use the ranked halo subset'),
  forEachPointLight(visitor) {
    for (let i = 0; i < tier.maxPointLights + 1; i++) visitor(point);
  },
};
const water = THREE_V185_ADAPTER.renderer.createHdrTarget(64, 64);
let composite = target;
const depthHandle = {};
const attachments: unknown[] = [];
let fail = false;
let draws = 0;
const renderer = {
  autoClear: true,
  shadowMap: { enabled: true },
  extensions: { has: () => false },
  properties: {
    get: (obj: unknown) => {
      assert.equal(obj, target.depthTexture);
      return { __webglTexture: depthHandle };
    },
  },
  getContext: () => ({
    framebufferTexture2D: (_f: number, _a: number, _t: number, depth: unknown) =>
      attachments.push(depth),
  }),
  setRenderTarget(rt: THREE.WebGLRenderTarget) {
    assert.equal(rt, composite);
    assert.equal(rt.samples, 0);
  },
  render(layer: THREE.Scene) {
    draws++;
    assert.equal(attachments.at(-1), composite === target ? null : depthHandle);
    assert.equal(layer.children.length, 2);
    assert.ok(meshes.every((m) => !m.visible));
    for (const child of layer.children) {
      const mat = (child as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>).material;
      const u = mat.uniforms;
      assert.equal(u.uParticleDepth!.value, target.depthTexture);
      assert.equal(u.uShadowCount!.value, 1);
      assert.equal(u.tSunDepth!.value[0], sun.shadow.map!.depthTexture);
      assert.equal(mat.defines.ASHFOX_SHADOW_COMPARE, 1);
      assert.deepEqual(u.uParticleSun!.value.toArray(), [2, 1, 0.5]);
      assert.equal(u.uParticleLightCount!.value, tier.maxPointLights);
      assert.deepEqual(u.uParticleLights!.value[0].toArray(), [2, 3, -5, 9]);
      assert.deepEqual(u.uParticlePowers!.value[0].toArray(), [6, 6, 6, 2]);
      assert.doesNotMatch(mat.fragmentShader, /tSunDepth|particleVisibility/);
    }
    if (fail) throw new Error('interrupted draw');
  },
} as unknown as THREE.WebGLRenderer;

const pass = new WorldParticlePass(tier);
const draw = () => {
  try {
    pass.hide(scene, camera);
    pass.draw(renderer, scene, camera, composite, lighting, target);
  } finally {
    pass.restore();
  }
};
draw();
fail = true;
assert.throws(draw, /interrupted draw/);
assert.equal(draws, 2);
assert.deepEqual(attachments, [null, depthHandle, null, depthHandle]);
fail = false;
composite = water;
draw();
assert.equal(attachments.length, 4);
assert.equal(target.samples, tier.msaaSamples);
assert.ok(renderer.autoClear);
for (const mesh of meshes) {
  assert.ok(mesh.visible);
  assert.equal(mesh.material.uniforms.uParticleDepth!.value, null);
  assert.ok(mesh.material.uniforms.tSunDepth!.value.every((v: unknown) => v === null));
}
for (const [name, spec] of Object.entries(LOOK_QUALITY_TIERS)) {
  assert.equal(spec.ambientSoft, name !== 'mobile');
  assert.equal(spec.ambientLit, name !== 'mobile');
}
const mobile = new WorldParticlePass(LOOK_QUALITY_TIERS.mobile);
mobile.hide(scene, camera);
mobile.draw(renderer, scene, camera, composite, lighting, target);
assert.ok(meshes.every((m) => m.visible));
mobile.restore();
const limited = new WorldParticlePass({
  ...LOOK_QUALITY_TIERS.mobile,
  ambientParticlesMax: 1,
  ambientDrawCallsMax: 1,
});
const geometry = meshes[0]!.geometry as THREE.InstancedBufferGeometry;
const count = geometry.instanceCount;
limited.hide(scene, camera);
assert.equal(geometry.instanceCount, 1);
assert.ok(!meshes[1]!.visible);
limited.restore();
assert.equal(geometry.instanceCount, count);
assert.ok(meshes.every((m) => m.visible));
controller.dispose();
draw();
assert.equal(draws, 3);
water.dispose();
target.dispose();
sun.shadow.dispose();
console.log('particle post pass ok');
