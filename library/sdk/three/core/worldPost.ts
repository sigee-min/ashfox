import * as THREE from 'three';
import {
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_TUNING,
  type WaterTuningSpec,
} from '../../spec/water';
import { LOOK_QUALITY_TIERS, type LookQualityTier } from '../../spec/look';
import { threeAdapter } from './adapter';
import { fitWorldPostSize, WorldPostEffects } from './worldPostFx';
import type { AshfoxWorldPost } from './worldTypes';

export interface AshfoxWorldPostOptions {
  readonly quality?: LookQualityTier;
  readonly waterTuning?: WaterTuningSpec;
}

interface AshfoxWaterPostRegistry {
  readonly meshes: Set<THREE.Mesh>;
  readonly mats: Set<THREE.ShaderMaterial>;
}

const WATER_COMPOSITE_LAYER = ASHFOX_WATER_COMPOSITE_LAYER;

function disposeTarget(rt: THREE.WebGLRenderTarget | null): void {
  if (!rt) return;
  rt.depthTexture?.dispose();
  rt.dispose();
}

function isPostObjectVisible(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
  }
  return true;
}

function hasVisibleWaterInFrustum(
  reg: AshfoxWaterPostRegistry | undefined,
  camera: THREE.Camera,
  frustum: THREE.Frustum,
  projScreenMatrix: THREE.Matrix4,
  boxScratch: THREE.Box3,
): boolean {
  if (!reg || reg.meshes.size === 0) return false;
  camera.updateMatrixWorld();
  projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  frustum.setFromProjectionMatrix(projScreenMatrix);
  for (const mesh of reg.meshes) {
    if (!isPostObjectVisible(mesh)) continue;
    mesh.updateWorldMatrix(true, false);
    if (mesh.geometry) {
      if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
      if (mesh.geometry.boundingBox) {
        boxScratch.copy(mesh.geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
      } else {
        boxScratch.setFromObject(mesh);
      }
    } else {
      boxScratch.setFromObject(mesh);
    }
    if (!boxScratch.isEmpty() && frustum.intersectsBox(boxScratch)) return true;
  }
  return false;
}

function syncWaterUniforms(
  mats: Set<THREE.ShaderMaterial>,
  camera: THREE.Camera,
  refRt: THREE.WebGLRenderTarget,
  depthTex: THREE.DepthTexture | null | undefined,
  hasDepth: boolean,
  w: number,
  h: number,
): void {
  const persp = camera as THREE.PerspectiveCamera;
  const near = typeof persp.near === 'number' ? persp.near : 0.25;
  const far = typeof persp.far === 'number' ? persp.far : 1000;
  for (const m of mats) {
    if (!m.uniforms?.uSceneColorMap) continue;
    m.uniforms.uSceneColorMap.value = hasDepth ? refRt.texture : null;
    if (m.uniforms.uSceneDepthMap)
      m.uniforms.uSceneDepthMap.value = hasDepth ? (depthTex ?? null) : null;
    if (m.uniforms.uHasSceneDepth) m.uniforms.uHasSceneDepth.value = hasDepth ? 1 : 0;
    if (m.uniforms.uSceneProjectionInverse)
      m.uniforms.uSceneProjectionInverse.value = camera.projectionMatrixInverse;
    if (m.uniforms.uCameraNear) m.uniforms.uCameraNear.value = near;
    if (m.uniforms.uCameraFar) m.uniforms.uCameraFar.value = far;
    if (m.uniforms.uResolution?.value) (m.uniforms.uResolution.value as THREE.Vector2).set(w, h);
  }
}

function resetWaterUniforms(mats: Set<THREE.ShaderMaterial>): void {
  for (const m of mats) {
    if (!m.uniforms?.uSceneColorMap) continue;
    m.uniforms.uSceneColorMap.value = null;
    if (m.uniforms.uSceneDepthMap) m.uniforms.uSceneDepthMap.value = null;
    if (m.uniforms.uHasSceneDepth) m.uniforms.uHasSceneDepth.value = 0;
    if (m.uniforms.uCameraNear) m.uniforms.uCameraNear.value = 0.25;
    if (m.uniforms.uCameraFar) m.uniforms.uCameraFar.value = 1000;
    if (m.uniforms.uResolution?.value) (m.uniforms.uResolution.value as THREE.Vector2).set(1, 1);
  }
}

function isolateWaterLayer(reg: AshfoxWaterPostRegistry | undefined): [THREE.Mesh, number][] {
  const saved: [THREE.Mesh, number][] = [];
  if (!reg) return saved;
  for (const m of reg.meshes) {
    saved.push([m, m.layers.mask]);
    m.layers.set(WATER_COMPOSITE_LAYER);
  }
  return saved;
}

function restoreWaterLayer(saved: readonly [THREE.Mesh, number][]): void {
  for (const [m, mask] of saved) m.layers.mask = mask;
}

interface WorldPostSceneData {
  __ashfoxBeforeRender?: Array<
    (renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera) => void
  >;
  __ashfoxUnderwater?: number;
  __ashfoxUnderwaterTime?: number;
  __ashfoxWaterPostRegistry?: AshfoxWaterPostRegistry;
}

function renderWorldScene(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  target: THREE.WebGLRenderTarget,
): void {
  camera.layers.disable(WATER_COMPOSITE_LAYER);
  renderer.setRenderTarget(target);
  renderer.autoClear = true;
  renderer.render(scene, camera);
}

export function createAshfoxWorldPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: AshfoxWorldPostOptions,
): AshfoxWorldPost {
  const quality = LOOK_QUALITY_TIERS[options?.quality ?? 'balanced'];
  const water = options?.waterTuning ?? WORLD_WATER_TUNING;
  const effects = new WorldPostEffects(quality, water);
  let sceneRT: THREE.WebGLRenderTarget | null = null;
  let refractRT: THREE.WebGLRenderTarget | null = null;
  let enabled = false;
  const size = new THREE.Vector2();
  const frustum = new THREE.Frustum();
  const projScreenMatrix = new THREE.Matrix4();
  const boxScratch = new THREE.Box3();

  const ensureSceneRT = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (sceneRT?.width === w && sceneRT.height === h) return sceneRT;
    disposeTarget(sceneRT);
    const bridge = threeAdapter().renderer;
    const samples = Math.min(
      quality.msaaSamples,
      renderer.capabilities?.maxSamples ?? quality.msaaSamples,
    );
    sceneRT = bridge.createHdrTarget(w, h, true, samples);
    effects.setSize(w, h);
    return sceneRT;
  };

  const ensureRefract = (w: number, h: number): THREE.WebGLRenderTarget => {
    if (refractRT?.width === w && refractRT.height === h) return refractRT;
    disposeTarget(refractRT);
    const bridge = threeAdapter().renderer;
    refractRT = bridge.createHdrTarget(w, h, bridge.supportsDepthTexture);
    return refractRT;
  };

  const renderWaterPass = (
    reg: AshfoxWaterPostRegistry,
    camera: THREE.Camera,
    target: THREE.WebGLRenderTarget,
    w: number,
    h: number,
  ): void => {
    const refRt = ensureRefract(w, h);
    const blitOk = threeAdapter().renderer.blitTargets(renderer, target, refRt, w, h);
    const depthTex = refRt.depthTexture ?? target.depthTexture;
    syncWaterUniforms(reg.mats, camera, refRt, depthTex, blitOk && Boolean(depthTex), w, h);
    const prevBg = scene.background;
    const depthWrites = Array.from(
      reg.mats,
      (material) => [material, material.depthWrite] as const,
    );
    for (const [material] of depthWrites) material.depthWrite = true;
    const shadowMap = renderer.shadowMap;
    const prevShadowAuto = shadowMap?.autoUpdate;
    scene.background = null;
    if (shadowMap) shadowMap.autoUpdate = false;
    camera.layers.set(WATER_COMPOSITE_LAYER);
    try {
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      renderer.render(scene, camera);
    } catch (error) {
      resetWaterUniforms(reg.mats);
      throw error;
    } finally {
      if (shadowMap && prevShadowAuto !== undefined) shadowMap.autoUpdate = prevShadowAuto;
      scene.background = prevBg;
      for (const [material, depthWrite] of depthWrites) material.depthWrite = depthWrite;
    }
  };

  const renderFrame = (camera: THREE.Camera): void => {
    const ud: WorldPostSceneData = scene.userData;
    for (const hook of ud.__ashfoxBeforeRender ?? []) hook(renderer, scene, camera);
    renderer.getSize(size);
    const pr = renderer.getPixelRatio?.() ?? 1;
    fitWorldPostSize(
      Math.max(1, size.x * pr),
      Math.max(1, size.y * pr),
      quality,
      water,
      renderer.capabilities?.maxTextureSize ?? Infinity,
      size,
    );
    const target = ensureSceneRT(size.x, size.y);
    const reg = ud.__ashfoxWaterPostRegistry;
    const waterVisible = hasVisibleWaterInFrustum(
      reg,
      camera,
      frustum,
      projScreenMatrix,
      boxScratch,
    );
    const prevRT = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevCamMask = camera.layers.mask;
    const savedWaterMasks = isolateWaterLayer(reg);
    const prevToneMapping = renderer.toneMapping;
    try {
      renderer.toneMapping = THREE.NoToneMapping;
      renderWorldScene(renderer, scene, camera, target);
      if (waterVisible && reg) renderWaterPass(reg, camera, target, size.x, size.y);
      // SSR can consume this resolved HDR color (including receiver alpha) and depth after water.
      camera.layers.mask = prevCamMask;
      effects.render(
        renderer,
        scene,
        target,
        camera,
        ud.__ashfoxUnderwater ?? 0,
        ud.__ashfoxUnderwaterTime ?? 0,
      );
    } finally {
      camera.layers.mask = prevCamMask;
      renderer.setRenderTarget(prevRT);
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevToneMapping;
      restoreWaterLayer(savedWaterMasks);
    }
  };

  const clearRefraction = (): void => {
    const reg = (scene.userData as { __ashfoxWaterPostRegistry?: AshfoxWaterPostRegistry })
      .__ashfoxWaterPostRegistry;
    if (reg) resetWaterUniforms(reg.mats);
  };

  return {
    render(camera) {
      if (!enabled || !camera) return false;
      renderFrame(camera);
      return true;
    },
    setSize(w, h) {
      size.set(w, h);
    },
    setEnabled(next) {
      enabled = Boolean(next);
      if (!enabled) clearRefraction();
    },
    isEnabled: () => enabled,
    dispose() {
      clearRefraction();
      disposeTarget(sceneRT);
      disposeTarget(refractRT);
      sceneRT = null;
      refractRT = null;
      effects.dispose();
    },
  };
}
