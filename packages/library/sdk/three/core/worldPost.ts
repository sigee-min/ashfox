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

type WaterPassMaterialState = readonly [boolean, THREE.Blending];

function collectVisibleWaterMeshes(
  reg: AshfoxWaterPostRegistry | undefined,
  camera: THREE.Camera,
  frustum: THREE.Frustum,
  proj: THREE.Matrix4,
  box: THREE.Box3,
  out: THREE.Object3D[],
): number {
  out.length = 0;
  if (!reg || reg.meshes.size === 0) return 0;
  camera.updateMatrixWorld();
  frustum.setFromProjectionMatrix(
    proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  for (const mesh of reg.meshes) {
    if (!isPostObjectVisible(mesh) || !mesh.layers.test(camera.layers)) continue;
    mesh.updateWorldMatrix(true, false);
    if (mesh.frustumCulled) {
      const geo = mesh.geometry;
      if (geo && !geo.boundingBox) geo.computeBoundingBox();
      if (geo?.boundingBox) box.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
      else box.setFromObject(mesh);
      if (box.isEmpty() || !frustum.intersectsBox(box)) continue;
    }
    out.push(mesh);
  }
  return out.length;
}

function pruneWaterPassState(
  mats: Set<THREE.ShaderMaterial> | undefined,
  passState: Map<THREE.ShaderMaterial, WaterPassMaterialState>,
): void {
  for (const [m, [depthWrite, blending]] of passState) {
    if (mats?.has(m)) continue;
    [m.depthWrite, m.blending] = [depthWrite, blending];
    passState.delete(m);
  }
}

function syncWaterUniforms(
  mats: Set<THREE.ShaderMaterial>,
  camera: THREE.Camera,
  opaque: THREE.WebGLRenderTarget,
  passState: Map<THREE.ShaderMaterial, WaterPassMaterialState>,
): void {
  pruneWaterPassState(mats, passState);
  for (const m of mats) {
    if (!passState.has(m)) {
      passState.set(m, [m.depthWrite, m.blending]);
      [m.depthWrite, m.blending] = [true, THREE.NoBlending];
    }
    const u = m.uniforms;
    if (!u?.uSceneColorMap) continue;
    u.uSceneColorMap.value = opaque.texture;
    if (u.uSceneDepthMap) u.uSceneDepthMap.value = opaque.depthTexture;
    if (u.uHasSceneDepth) u.uHasSceneDepth.value = 1;
    if (u.uSceneProjectionInverse) u.uSceneProjectionInverse.value = camera.projectionMatrixInverse;
    (u.uResolution?.value as THREE.Vector2 | undefined)?.set(opaque.width, opaque.height);
  }
}

function resetWaterUniforms(
  mats: Set<THREE.ShaderMaterial> | undefined,
  passState: Map<THREE.ShaderMaterial, WaterPassMaterialState>,
): void {
  pruneWaterPassState(undefined, passState);
  for (const m of mats ?? []) {
    const u = m.uniforms;
    if (!u?.uSceneColorMap) continue;
    u.uSceneColorMap.value = null;
    if (u.uSceneDepthMap) u.uSceneDepthMap.value = null;
    if (u.uHasSceneDepth) u.uHasSceneDepth.value = 0;
    (u.uResolution?.value as THREE.Vector2 | undefined)?.set(1, 1);
  }
}

function isolateWaterLayer(
  reg: AshfoxWaterPostRegistry | undefined,
  out: [THREE.Mesh, number][],
): void {
  out.length = 0;
  for (const m of reg?.meshes ?? []) {
    out.push([m, m.layers.mask]);
    m.layers.set(WATER_COMPOSITE_LAYER);
  }
}

function restoreWaterLayer(saved: [THREE.Mesh, number][]): void {
  for (const [m, mask] of saved) m.layers.mask = mask;
  saved.length = 0;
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
  private readonly waterScene = new THREE.Scene();
  private readonly waterPassState = new Map<THREE.ShaderMaterial, WaterPassMaterialState>();
  private readonly savedWaterMasks: [THREE.Mesh, number][] = [];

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
    this.waterScene.name = 'ashfoxWaterPass';
    this.waterScene.matrixWorldAutoUpdate = false;
    this.waterScene.background = null;
    this.waterScene.userData.__ashfoxOwnerScene = scene;
    this.waterScene.layers.set(WATER_COMPOSITE_LAYER);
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
    const { renderer, waterScene } = this;
    const target = this.ensureWaterTarget(opaque.width, opaque.height);
    // Explicit MSAA resolve may discard the opaque color renderbuffer.
    threeAdapter().renderer.blitTargets(renderer, opaque, target);
    syncWaterUniforms(reg.mats, camera, opaque, this.waterPassState);
    camera.layers.set(WATER_COMPOSITE_LAYER);
    try {
      renderer.setRenderTarget(target);
      renderer.autoClear = false;
      renderer.render(waterScene, camera);
    } catch (error) {
      resetWaterUniforms(reg.mats, this.waterPassState);
      throw error;
    } finally {
      waterScene.children.length = 0;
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
    // The refraction pass clears the SSR receiver mask. For coverage, blend water
    // with the foreground on its normal scene layer instead.
    const reg = this.coverage ? undefined : ud.__ashfoxWaterPostRegistry;
    if (this.waterPassState.size > 0 && (!reg || reg.mats.size === 0)) {
      pruneWaterPassState(undefined, this.waterPassState);
    }
    const waterVisible =
      collectVisibleWaterMeshes(
        reg,
        camera,
        this.frustum,
        this.projScreenMatrix,
        this.boxScratch,
        this.waterScene.children,
      ) > 0;
    const prevRT = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevCamMask = camera.layers.mask;
    isolateWaterLayer(reg, this.savedWaterMasks);
    const prevToneMapping = renderer.toneMapping;
    try {
      renderer.toneMapping = THREE.NoToneMapping;
      this.particles.hide(scene, camera);
      renderWorldScene(renderer, scene, camera, target, this.coverage);
      this.effects.renderVolume(target, camera, look?.volume);
      const composite = waterVisible && reg ? this.renderWaterPass(reg, camera, target) : target;
      camera.layers.mask = prevCamMask;
      this.particles.draw(renderer, scene, camera, composite, look?.volume, target, this.coverage);
      this.effects.render(
        scene,
        look,
        composite,
        target,
        camera,
        ud.__ashfoxUnderwater ?? 0,
        ud.__ashfoxUnderwaterTime ?? 0,
        dt,
        intent,
        subject ?? (intent?.focus === 'subject' ? look?.focusSubject : undefined),
      );
    } finally {
      this.waterScene.children.length = 0;
      camera.layers.mask = prevCamMask;
      this.particles.restore();
      renderer.setRenderTarget(prevRT);
      renderer.autoClear = prevAutoClear;
      renderer.toneMapping = prevToneMapping;
      restoreWaterLayer(this.savedWaterMasks);
    }
  }

  private clearRefraction(): void {
    const ud: WorldPostSceneData = this.scene.userData;
    resetWaterUniforms(ud.__ashfoxWaterPostRegistry?.mats, this.waterPassState);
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
