import * as THREE from 'three';
import type { ResolvedCamera } from '../../spec/camera';
import {
  ASHFOX_WATER_COMPOSITE_LAYER,
  WORLD_WATER_TUNING,
  type WaterTuningSpec,
} from '../../spec/water';
import { LOOK_QUALITY_TIERS, type LookQualityTier, type LookQualitySpec } from '../../spec/look';
import { WorldParticlePass } from './worldParticlePass';
import { setReceiverPass } from './worldSsr';
import { getActiveWorldPostLook } from './worldAtmo';
import { threeAdapter } from './adapter';
import { fitWorldPostSize, WorldPostEffects } from './worldPostFx';
import type { AshfoxWorldPost } from './worldTypes';

export interface AshfoxWorldPostOptions {
  readonly quality?: LookQualityTier;
  /** Explicit resolved camera, for example a GLB model or named preview view. */
  readonly camera?: ResolvedCamera;
  /** Isolated subjects need the scene alpha for canvas compositing instead of SSR weights. */
  readonly alpha?: 'coverage' | 'receiver';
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

function waterBounds(mesh: THREE.Mesh, out: THREE.Box3): void {
  const geometry = mesh.geometry;
  if (geometry && !geometry.boundingBox) geometry.computeBoundingBox();
  if (geometry?.boundingBox) {
    out.copy(geometry.boundingBox).applyMatrix4(mesh.matrixWorld);
  } else {
    out.setFromObject(mesh);
  }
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
    waterBounds(mesh, boxScratch);
    if (!boxScratch.isEmpty() && frustum.intersectsBox(boxScratch)) return true;
  }
  return false;
}

function setWaterUniform(material: THREE.ShaderMaterial, name: string, value: unknown): void {
  const uniform = material.uniforms[name];
  if (uniform) uniform.value = value;
}

function syncWaterUniforms(
  mats: Set<THREE.ShaderMaterial>,
  camera: THREE.Camera,
  opaque: THREE.WebGLRenderTarget,
): void {
  const perspective = camera as THREE.PerspectiveCamera;
  const near = typeof perspective.near === 'number' ? perspective.near : 0.25;
  const far = typeof perspective.far === 'number' ? perspective.far : 1000;
  for (const material of mats) {
    if (!material.uniforms?.uSceneColorMap) continue;
    material.uniforms.uSceneColorMap.value = opaque.texture;
    setWaterUniform(material, 'uSceneDepthMap', opaque.depthTexture);
    setWaterUniform(material, 'uHasSceneDepth', 1);
    setWaterUniform(material, 'uSceneProjectionInverse', camera.projectionMatrixInverse);
    setWaterUniform(material, 'uCameraNear', near);
    setWaterUniform(material, 'uCameraFar', far);
    const resolution = material.uniforms.uResolution?.value as THREE.Vector2 | undefined;
    resolution?.set(opaque.width, opaque.height);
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
  coverage: boolean,
): void {
  camera.layers.disable(WATER_COMPOSITE_LAYER);
  renderer.setRenderTarget(target);
  renderer.autoClear = true;
  if (coverage) {
    renderer.render(scene, camera);
    return;
  }
  const pass = getActiveWorldPostLook(scene)?.receiverPass;
  setReceiverPass(scene, true);
  if (pass) pass.value = true;
  try {
    renderer.render(scene, camera);
  } finally {
    setReceiverPass(scene, false);
    if (pass) pass.value = false;
  }
}

export function createAshfoxWorldPost(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  options?: AshfoxWorldPostOptions,
): AshfoxWorldPost {
  const pass = new WorldPostPass(renderer, scene, options);
  return {
    render: (camera, dt, subject) => pass.render(camera, dt, subject),
    setSize: (w, h) => pass.setSize(w, h),
    setEnabled: (enabled) => pass.setEnabled(enabled),
    isEnabled: () => pass.isEnabled(),
    dispose: () => pass.dispose(),
  };
}

class WorldPostPass implements AshfoxWorldPost {
  private readonly quality: LookQualitySpec;

  private readonly particles: WorldParticlePass;
  private readonly effects: WorldPostEffects;
  private sceneRT: THREE.WebGLRenderTarget | null = null;
  private waterRT: THREE.WebGLRenderTarget | null = null;
  private enabled = false;
  private readonly frameTimer = new THREE.Timer();
  private readonly coverage: boolean;
  private readonly size = new THREE.Vector2();
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly boxScratch = new THREE.Box3();

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly scene: THREE.Scene,
    private readonly options?: AshfoxWorldPostOptions,
  ) {
    this.coverage = options?.alpha === 'coverage';
    const tier = LOOK_QUALITY_TIERS[options?.quality ?? 'balanced'];
    this.quality = this.coverage ? { ...tier, ssrScale: 0, ssrHizLevels: 0 } : tier;
    const water = options?.waterTuning ?? WORLD_WATER_TUNING;
    this.particles = new WorldParticlePass(this.quality);
    this.effects = new WorldPostEffects(renderer, this.quality, water, this.coverage);
  }

  private ensureSceneRT(w: number, h: number): THREE.WebGLRenderTarget {
    if (this.sceneRT?.width === w && this.sceneRT.height === h) return this.sceneRT;
    disposeTarget(this.sceneRT);
    const bridge = threeAdapter().renderer;
    const samples = bridge.selectHdrSamples(this.renderer, this.quality.msaaSamples);
    this.sceneRT = bridge.createHdrTarget(w, h, samples);
    this.effects.setSize(w, h);
    return this.sceneRT;
  }

  private ensureWaterTarget(w: number, h: number): THREE.WebGLRenderTarget {
    if (this.waterRT?.width === w && this.waterRT.height === h) return this.waterRT;
    disposeTarget(this.waterRT);
    this.waterRT = threeAdapter().renderer.createHdrTarget(w, h);
    return this.waterRT;
  }

  private renderWaterPass(
    reg: AshfoxWaterPostRegistry,
    camera: THREE.Camera,
    opaque: THREE.WebGLRenderTarget,
  ): THREE.WebGLRenderTarget {
    const { renderer, scene } = this;
    const target = this.ensureWaterTarget(opaque.width, opaque.height);
    // Explicit MSAA resolve may discard the opaque color renderbuffer.
    threeAdapter().renderer.blitTargets(renderer, opaque, target);
    syncWaterUniforms(reg.mats, camera, opaque);
    const prevBg = scene.background;
    const depthWrites = Array.from(
      reg.mats,
      (material) => [material, material.depthWrite, material.blending] as const,
    );
    for (const [material] of depthWrites) {
      material.depthWrite = true;
      material.blending = THREE.NoBlending;
    }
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
      for (const [material, depthWrite, blending] of depthWrites) {
        material.depthWrite = depthWrite;
        material.blending = blending;
      }
    }
    return target;
  }

  private scaledSceneTarget(intent: ResolvedCamera | undefined): THREE.WebGLRenderTarget {
    const { renderer, size } = this;
    renderer.getSize(size);
    const pr = renderer.getPixelRatio?.() ?? 1;
    fitWorldPostSize(
      Math.max(1, size.x * pr),
      Math.max(1, size.y * pr),
      this.quality,
      renderer.capabilities?.maxTextureSize ?? Infinity,
      size,
      intent,
    );
    return this.ensureSceneRT(size.x, size.y);
  }

  private renderFrame(camera: THREE.Camera, dt: number, subject?: THREE.Vector3): void {
    const { renderer, scene } = this;
    const ud: WorldPostSceneData = scene.userData;
    for (const hook of ud.__ashfoxBeforeRender ?? []) hook(renderer, scene, camera);
    const look = getActiveWorldPostLook(scene);
    const intent = this.options?.camera ?? look?.camera;
    const target = this.scaledSceneTarget(intent);
    // The refraction pass writes SSR weights into alpha. For coverage, blend water
    // with the foreground on its normal scene layer instead.
    const reg = this.coverage ? undefined : ud.__ashfoxWaterPostRegistry;
    const waterVisible = hasVisibleWaterInFrustum(
      reg,
      camera,
      this.frustum,
      this.projScreenMatrix,
      this.boxScratch,
    );
    const prevRT = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevCamMask = camera.layers.mask;
    const savedWaterMasks = isolateWaterLayer(reg);
    const prevToneMapping = renderer.toneMapping;
    try {
      renderer.toneMapping = THREE.NoToneMapping;
      this.particles.hide(scene, camera);
      renderWorldScene(renderer, scene, camera, target, this.coverage);
      this.effects.renderVolume(target, camera, look?.volume);
      const composite = waterVisible && reg ? this.renderWaterPass(reg, camera, target) : target;
      camera.layers.mask = prevCamMask;
      this.particles.draw(renderer, scene, camera, composite, look?.volume, target);
      this.effects.render(
        scene,
        look,
        composite,
        camera,
        ud.__ashfoxUnderwater ?? 0,
        ud.__ashfoxUnderwaterTime ?? 0,
        dt,
        intent,
        subject ?? (intent?.focus === 'subject' ? look?.focusSubject : undefined),
      );
    } finally {
      camera.layers.mask = prevCamMask;
      this.particles.restore();
      renderer.setRenderTarget(prevRT);
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevToneMapping;
      restoreWaterLayer(savedWaterMasks);
    }
  }

  private clearRefraction(): void {
    const ud: WorldPostSceneData = this.scene.userData;
    if (ud.__ashfoxWaterPostRegistry) resetWaterUniforms(ud.__ashfoxWaterPostRegistry.mats);
  }

  render(camera: THREE.Camera, dt?: number, subject?: THREE.Vector3): boolean {
    if (!this.enabled || !camera) return false;
    this.frameTimer.update();
    const delta = dt ?? this.frameTimer.getDelta();
    this.renderFrame(camera, Number.isFinite(delta) ? Math.max(0, delta) : 0, subject);
    return true;
  }

  setSize(w: number, h: number): void {
    this.size.set(w, h);
  }

  setEnabled(next: boolean): void {
    if (next && !this.enabled) this.frameTimer.reset();
    this.enabled = Boolean(next);
    if (!this.enabled) {
      this.clearRefraction();
      this.effects.resetCamera();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  dispose(): void {
    this.clearRefraction();
    disposeTarget(this.sceneRT);
    disposeTarget(this.waterRT);
    this.sceneRT = null;
    this.waterRT = null;
    this.effects.dispose();
    this.frameTimer.dispose();
  }
}
