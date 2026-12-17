import assert from 'node:assert/strict';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS } from '../../../../packages/library/sdk/spec/look';
import { createWorldParticlesController } from '../../../../packages/library/sdk/three/adapters/v185';
import { WorldParticlePass } from '../../../../packages/library/sdk/three/core/worldParticlePass';
import { runBrowserModule } from '../support/chromeHarness';
import { registerTest } from '../support/pending';
import { ALL_STD_PRESETS } from '../support/worldparticles';

// 1. Pure data: emitter softFade packing, tier ambient flags & budget clamping/restore.
{
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(60, 1, 0.2, 100);
  camera.position.z = 6;
  camera.updateMatrixWorld();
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
  const meshes = controller.group.children as THREE.Mesh<
    THREE.BufferGeometry,
    THREE.ShaderMaterial
  >[];
  assert.equal(controller.getStats().drawCalls, 2);
  assert.ok(ALL_STD_PRESETS.sun_dust!.lit);
  const data = (meshes[0]!.material.uniforms.uEmitterTex!.value as THREE.DataTexture).image
    .data as unknown as Float32Array;
  assert.equal(data[31], Math.fround(ALL_STD_PRESETS.chimney_smoke!.softFade));
  assert.equal(data[63], Math.fround(-1 - ALL_STD_PRESETS.ember!.softFade));
  for (const [name, spec] of Object.entries(LOOK_QUALITY_TIERS)) {
    assert.equal(spec.ambientSoft, name !== 'mobile');
    assert.equal(spec.ambientLit, name !== 'mobile');
  }
  const limited = new WorldParticlePass({
    ...LOOK_QUALITY_TIERS.mobile,
    ambientParticlesMax: 1,
    ambientDrawCallsMax: 1,
  });
  const geometry = meshes[0]!.geometry as THREE.InstancedBufferGeometry;
  const count = geometry.instanceCount;
  limited.hide(scene, camera);
  assert.equal(geometry.instanceCount, 1);
  assert.equal(meshes[1]!.visible, false);
  limited.restore();
  assert.equal(geometry.instanceCount, count);
  assert.ok(meshes.every((m) => m.visible));
  controller.dispose();
}

// 2. Real Chrome WebGL2: MSAA HDR depth detach/reattach, shadow compare & point-light pass, water target draw,
//    mobile pass-through & clean restore/disposal with zero GL feedback-loop errors.
const runParticlePassWebgl = async (): Promise<void> => {
  const result = await runBrowserModule<
    {
      sameTargetSum: number;
      waterTargetSum: number;
      samplesPreserved: boolean;
      autoClearRestored: boolean;
      uniformsCleared: boolean;
      mobileKeptVisible: boolean;
      glErr: number;
    },
    unknown
  >(
    `
    import * as THREE from 'three';
    import { LOOK_QUALITY_TIERS } from './packages/library/sdk/spec/look';
    import { createWorldParticlesController, THREE_V185_ADAPTER } from './packages/library/sdk/three/adapters/v185';
    import { WorldParticlePass } from './packages/library/sdk/three/core/worldParticlePass';
    import type { WorldVolumeLighting } from './packages/library/sdk/three/core/worldVolume';
    export async function run(presets: any) {
      const renderer = new THREE.WebGLRenderer({ antialias: false });
      renderer.setSize(64, 64, false);
      renderer.shadowMap.enabled = true;
      renderer.debug.onShaderError = (gl, _p, vs, fs) => { throw new Error('Shader error: ' + gl.getShaderInfoLog(vs) + ' ' + gl.getShaderInfoLog(fs)); };
      const gl = renderer.getContext();
      const checkGl = (step: string) => { const e = gl.getError(); if (e !== 0) throw new Error('WebGL2 error ' + e + ' at ' + step); };
      const tier = LOOK_QUALITY_TIERS.high;
      const scene = new THREE.Scene();
      const backdrop = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), new THREE.MeshBasicMaterial({ color: 0x050508 }));
      backdrop.position.z = -5;
      scene.add(backdrop);
      const camera = new THREE.PerspectiveCamera(60, 1, 0.2, 100);
      camera.position.z = 6; camera.updateMatrixWorld();
      const hdrSamples = THREE_V185_ADAPTER.renderer.selectHdrSamples(renderer, tier.msaaSamples);
      const target = THREE_V185_ADAPTER.renderer.createHdrTarget(64, 64, hdrSamples);
      const water = THREE_V185_ADAPTER.renderer.createHdrTarget(64, 64);
      const controller = createWorldParticlesController(
        scene,
        [
          { preset: 'chimney_smoke', shape: 'point', position: [0, 0, 0], radius: 0.4, seed: 'smoke', rateScale: 2, stageMask: 15 },
          { preset: 'ember', shape: 'point', position: [0, 0, 0], seed: 'spark', rateScale: 2, stageMask: 15 },
        ],
        { quality: 'high', presets },
      );
      controller.update(0.5, 'night');
      scene.updateMatrixWorld();
      const sun = new THREE.DirectionalLight(0xffffff, 2);
      sun.position.set(4, 8, 4); sun.castShadow = true; sun.shadow.mapSize.set(32, 32);
      scene.add(sun);
      const point = new THREE.PointLight(0xffffff, 6, 12);
      point.position.set(1, 2, 2); point.updateMatrixWorld();
      const lighting: WorldVolumeLighting = {
        csm: { lights: Array.from({ length: tier.csmCascades }, () => sun), breaks: Array.from({ length: tier.csmCascades }, (_, i) => (i + 1) / tier.csmCascades), maxFar: 50 } as WorldVolumeLighting['csm'],
        fogDensity: 0, heightFalloff: 0, referenceHeight: 0, sunColor: new THREE.Color(1, 0.5, 0.25),
        lightDir: new THREE.Vector3(0, -1, 0), sunPower: 2,
        forEachLight: () => { throw new Error('particle lights must not use ranked halo subset'); },
        forEachPointLight(v) { for (let i = 0; i < tier.maxPointLights + 1; i++) v(point); },
      };
      const pass = new WorldParticlePass(tier);
      const readSum = (rt: THREE.WebGLRenderTarget) => {
        const readRt = new THREE.WebGLRenderTarget(64, 64);
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: rt.texture }));
        renderer.setRenderTarget(readRt);
        renderer.render(quad, new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1));
        const buf = new Uint8Array(64 * 64 * 4);
        renderer.readRenderTargetPixels(readRt, 0, 0, 64, 64, buf);
        renderer.setRenderTarget(null);
        quad.geometry.dispose(); quad.material.dispose(); readRt.dispose();
        let sum = 0;
        for (let i = 0; i < buf.length; i += 4) sum += buf[i]! + buf[i + 1]! + buf[i + 2]!;
        return sum;
      };
      try {
        pass.hide(scene, camera);
        renderer.setRenderTarget(target); renderer.setClearColor(0x000000, 1); renderer.clear();
        renderer.render(scene, camera); checkGl('opaque');
        const baseSum = readSum(target);
        pass.draw(renderer, scene, camera, target, lighting, target); checkGl('passTarget');
        pass.restore();
        const sameTargetSum = readSum(target) - baseSum;

        pass.hide(scene, camera);
        renderer.setRenderTarget(water); renderer.clear();
        pass.draw(renderer, scene, camera, water, lighting, target); checkGl('passWater');
        pass.restore();
        const waterTargetSum = readSum(water);

        const meshes = controller.group.children as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>[];
        const uniformsCleared = meshes.every((m) => m.visible && m.material.uniforms.uParticleDepth?.value === null && m.material.uniforms.tSunDepth?.value.every((v: unknown) => v === null));
        const mobile = new WorldParticlePass(LOOK_QUALITY_TIERS.mobile);
        mobile.hide(scene, camera);
        const mobileKeptVisible = meshes.every((m) => m.visible);
        mobile.restore();
        const samplesPreserved = target.samples === hdrSamples;
        const autoClearRestored = renderer.autoClear === true;
        controller.dispose();
        pass.hide(scene, camera); pass.draw(renderer, scene, camera, water, lighting, target); pass.restore();
        return { sameTargetSum, waterTargetSum, samplesPreserved, autoClearRestored, uniformsCleared, mobileKeptVisible, glErr: gl.getError() };
      } finally {
        backdrop.geometry.dispose(); backdrop.material.dispose(); water.dispose(); target.dispose();
        sun.shadow.dispose(); renderer.dispose(); renderer.forceContextLoss();
      }
    }
  `,
    ALL_STD_PRESETS,
  );
  assert.equal(result.glErr, 0);
  assert.ok(result.sameTargetSum > 0 && result.waterTargetSum > 0);
  assert.equal(result.samplesPreserved, true);
  assert.equal(result.autoClearRestored, true);
  assert.equal(result.uniformsCleared, true);
  assert.equal(result.mobileKeptVisible, true);
  console.log('particlepass: budget clamp + real WebGL2 MSAA depth-detach particle pass verified');
};

registerTest(runParticlePassWebgl());
