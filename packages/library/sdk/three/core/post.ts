/**
 * Three.js WebGL2 Look C post-processing graph.
 *
 * Owns pooled render targets, a single shared G-buffer proxy program, GTAO with
 * edge-aware bilateral filtering, bounded SSR with environment fallback and
 * temporal AABB clamping, selective emissive-only HDR bloom, and single AgX
 * tone mapping with sRGB output encoding while preserving UI alpha.
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../spec/look';
import {
  DEFAULT_AUTO_EXPOSURE,
  DEFAULT_POST_PASS_FLAGS,
  POST_CONTRACT_VERSION,
  POST_QUALITY_TIERS,
  TEMPORAL_CAMERA_TIERS,
  estimatePostTransientBytes,
  estimateTemporalCameraBytes,
  jitterOffsetPx,
  shouldResetPostHistory,
  validateAutoExposureConfig,
  validatePostFrameInput,
  type AutoExposureConfig,
  type ExposureMode,
  type PostDebugView,
  type PostPassFlags,
} from '../../spec/post';
import postGlsl from '../adapters/v185/shaders/post.glsl';
import type { ThreeCsm } from './adapter';
import { parseGlslSections } from './glslSections';
import { PostGbufferPass, type PostUniformValue } from './postGbuffer';
import { PostTargetPool } from './postTargets';
import type { Phase2ProducerBundle } from './temporalCamera/frameBindings';
import { isWorldWaterMesh } from './worldWaterMount';

export interface PostRenderOptions {
  readonly exposureEv?: number;
  readonly exposureMode?: ExposureMode;
  readonly autoExposure?: boolean | Partial<AutoExposureConfig>;
  readonly taa?: boolean;
  readonly dtSeconds?: number;
  readonly worldKey?: string;
  readonly invalidHistory?: boolean;
  readonly windTime?: number;
  readonly waveTime?: number;
  readonly surfaceWetness?: number;
  readonly puddleCoverage?: number;
  readonly envHorizon?: THREE.Color;
  readonly envZenith?: THREE.Color;
  readonly historyValid?: boolean;
  readonly cameraCut?: boolean;
  readonly passes?: Partial<PostPassFlags>;
  readonly debugView?: PostDebugView;
  readonly indirectShare?: number;
  readonly transparent?: boolean;
  readonly producers?: Phase2ProducerBundle;
  readonly csm?: ThreeCsm | null;
  readonly shaftIntensity?: number;
}

export interface PostFrameStats {
  readonly width: number;
  readonly height: number;
  readonly tier: LookQualityTier;
  readonly transientBytes: number;
  readonly budgetBytes: number;
  readonly temporalBytes: number;
  readonly temporalBudgetBytes: number;
  readonly gbufferSwaps: number;
  readonly historyResets: number;
  readonly targetAllocations: number;
  readonly passesExecuted: number;
  readonly jitterIndex: number;
  readonly jitterFrames: number;
  readonly exposureMode: ExposureMode;
  readonly exposureEv: number;
  readonly taaActive: boolean;
}

const DEBUG_VIEW_INDEX: Readonly<Record<PostDebugView, number>> = {
  final: 0,
  depth: 1,
  normal: 2,
  roughness: 3,
  puddle: 4,
  emissive: 5,
  gtao: 6,
  ssr: 7,
  bloom: 8,
  history: 9,
  velocity: 10,
  taa: 11,
  reactive: 12,
};

const createQuadGeometry = (): THREE.BufferGeometry => {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
  );
  geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 2, 0, 0, 2]), 2));
  return geo;
};

const createSolidTex = (r: number, g: number, b: number, a: number): THREE.DataTexture => {
  const tex = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1);
  tex.needsUpdate = true;
  return tex;
};

const makeEmptyPostStats = (tier: LookQualityTier): PostFrameStats => ({
  width: 0,
  height: 0,
  tier,
  transientBytes: 0,
  budgetBytes: 0,
  temporalBytes: 0,
  temporalBudgetBytes: 0,
  gbufferSwaps: 0,
  historyResets: 0,
  targetAllocations: 0,
  passesExecuted: 0,
  jitterIndex: 0,
  jitterFrames: TEMPORAL_CAMERA_TIERS[tier].jitterFrames,
  exposureMode: 'manual',
  exposureEv: 0,
  taaActive: false,
});

const DEFAULT_ENV_HORIZON = new THREE.Color(0.28, 0.36, 0.48);
const DEFAULT_ENV_ZENITH = new THREE.Color(0.08, 0.14, 0.28);
const CONTINUATION_LAYER_BIT = 1 << 30;

/** Reusable zero-alloc-per-frame Look C post graph for Three.js WebGL2. */
export class AshfoxPostGraph {
  private readonly quadGeo: THREE.BufferGeometry;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadMesh: THREE.Mesh;
  private readonly fallbackTex: THREE.DataTexture;
  private readonly emptyEmissiveTex: THREE.DataTexture;
  private readonly targets = new PostTargetPool();
  private readonly gbuffer: PostGbufferPass;
  private readonly passMats: THREE.ShaderMaterial[] = [];

  private readonly gtaoMat: THREE.ShaderMaterial;
  private readonly gtaoBlurMat: THREE.ShaderMaterial;
  private readonly ssrMat: THREE.ShaderMaterial;
  private readonly bloomExtractMat: THREE.ShaderMaterial;
  private readonly bloomDownMat: THREE.ShaderMaterial;
  private readonly bloomUpMat: THREE.ShaderMaterial;
  private readonly lumaInitMat: THREE.ShaderMaterial;
  private readonly lumaDownMat: THREE.ShaderMaterial;
  private readonly lumaAdaptMat: THREE.ShaderMaterial;
  private readonly taaMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;

  private tier: LookQualityTier = 'high';
  private historyRead = 0;
  private historyHasData = false;
  private taaHistoryRead = 0;
  private taaHistoryHasData = false;
  private exposureRead = 0;
  private exposureHasData = false;
  private frameIndex = 0;
  private historyResets = 0;
  private targetAllocations = 0;
  private lastScene?: THREE.Scene;
  private lastWorldKey?: string;
  private lastProducers?: Phase2ProducerBundle;
  private prevWindTime = 0;
  private prevWaveTime = 0;
  private disposed = false;

  private readonly waterMeshesTmp: THREE.Mesh[] = [];
  private readonly waterSetTmp = new Set<THREE.Object3D>();
  private readonly waterMatsTmp: THREE.ShaderMaterial[] = [];
  private readonly savedLayerObjs: THREE.Object3D[] = [];
  private readonly savedLayerMasks: number[] = [];
  private readonly uiObjects: THREE.Object3D[] = [];
  private readonly uiRoots = new Set<THREE.Object3D>();
  private readonly clearColorTmp = new THREE.Color();
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly savedCameraProj = new THREE.Matrix4();
  private readonly savedCameraInvProj = new THREE.Matrix4();
  private readonly currUnjitteredViewProj = new THREE.Matrix4();
  private readonly prevUnjitteredViewProj = new THREE.Matrix4();
  private readonly texelSsr = new THREE.Vector2();
  private readonly texelFull = new THREE.Vector2();
  private readonly shaftHalfTexel = new THREE.Vector2(1, 1);
  private readonly texelTmp = new THREE.Vector2();
  private readonly jitterUv = new THREE.Vector2();
  private readonly axisX = new THREE.Vector2(1, 0);
  private readonly axisY = new THREE.Vector2(0, 1);
  private readonly readExpBuf = new Uint16Array(4);
  private lastValidW = 0;
  private lastValidH = 0;
  private lastValidNear = 0;
  private lastValidFar = 0;
  private lastValidEv = Number.NaN;

  private stats: PostFrameStats = makeEmptyPostStats('high');

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    tier: LookQualityTier = 'high',
  ) {
    this.tier = tier;
    const sections = parseGlslSections(postGlsl);
    const core = sections.postCore!;
    const vert = sections.quadVert!;
    this.quadGeo = createQuadGeometry();
    this.fallbackTex = createSolidTex(255, 255, 255, 255);
    this.emptyEmissiveTex = createSolidTex(0, 0, 0, 0);
    this.gbuffer = new PostGbufferPass(
      this.renderer,
      sections.gbufferVert!,
      `${core}\n${sections.gbufferFrag!}`,
      this.fallbackTex,
      this.currUnjitteredViewProj,
      this.prevUnjitteredViewProj,
    );
    const pass = (
      fragKey: string,
      init: Record<string, PostUniformValue['value']>,
    ): THREE.ShaderMaterial => {
      const uniforms: Record<string, THREE.IUniform> = {};
      for (const [k, value] of Object.entries(init)) uniforms[k] = { value };
      const mat = new THREE.ShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: vert,
        fragmentShader: `${core}\n${sections[fragKey]!}`,
        uniforms,
        depthTest: false,
        depthWrite: false,
        blending: THREE.NoBlending,
        toneMapped: false,
      });
      this.passMats.push(mat);
      return mat;
    };
    const fb = this.fallbackTex;
    this.gtaoMat = pass('gtaoFrag', {
      uDepthNormalTex: fb,
      uMaterialTex: fb,
      uEmissiveTex: fb,
      uInvProj: this.invProjTmp,
      uTexelSize: this.texelSsr,
      uDirections: 6,
      uSteps: 3,
      uRadiusM: 1.4,
      uPower: 1.3,
    });
    this.gtaoBlurMat = pass('gtaoBlurFrag', {
      uGtaoTex: fb,
      uDepthNormalTex: fb,
      uAxis: this.axisX,
      uTexelSize: this.texelSsr,
    });
    this.ssrMat = pass('ssrFrag', {
      uSceneColorTex: fb,
      uDepthNormalTex: fb,
      uMaterialTex: fb,
      uHistoryTex: fb,
      uVelocityTex: fb,
      uProj: new THREE.Matrix4(),
      uInvProj: this.invProjTmp,
      uTexelSize: this.texelSsr,
      uSteps: 24,
      uMaxDistM: 32,
      uHistoryValid: 0,
      uHistoryAlpha: 0.1,
      uUseHistory: 1,
      uEnvHorizon: DEFAULT_ENV_HORIZON.clone(),
      uEnvZenith: DEFAULT_ENV_ZENITH.clone(),
    });
    this.bloomExtractMat = pass('bloomExtractFrag', {
      uEmissiveTex: fb,
      uThreshold: 0.72,
      uKnee: 0.35,
    });
    this.bloomDownMat = pass('bloomDownFrag', { uSourceTex: fb, uTexelSize: this.texelTmp });
    this.bloomUpMat = pass('bloomUpFrag', {
      uSourceTex: fb,
      uBaseTex: fb,
      uTexelSize: this.texelTmp,
    });
    this.lumaInitMat = pass('lumaInitFrag', {
      uSceneColorTex: fb,
      uShaftTex: fb,
      uTexelSize: this.texelFull,
      uMinLum: DEFAULT_AUTO_EXPOSURE.minLuminance,
      uMaxLum: DEFAULT_AUTO_EXPOSURE.maxLuminance,
      uVignetteWeight: DEFAULT_AUTO_EXPOSURE.vignetteWeight,
      uShaftIntensity: 0,
      uUseShafts: 0,
    });
    this.lumaDownMat = pass('lumaDownFrag', { uLumaTex: fb, uTexelSize: this.texelTmp });
    this.lumaAdaptMat = pass('lumaAdaptFrag', {
      uLumaTex: fb,
      uPrevExposureTex: fb,
      uKeyValue: DEFAULT_AUTO_EXPOSURE.keyValue,
      uCompEv: DEFAULT_AUTO_EXPOSURE.compensationEv,
      uMinEv: DEFAULT_AUTO_EXPOSURE.minEv,
      uMaxEv: DEFAULT_AUTO_EXPOSURE.maxEv,
      uBrightSpeed: DEFAULT_AUTO_EXPOSURE.adaptBrightSpeed,
      uDarkSpeed: DEFAULT_AUTO_EXPOSURE.adaptDarkSpeed,
      uDtSeconds: 1 / 60,
      uManualEv: 0,
      uAutoExposure: 0,
      uReset: 1,
    });
    this.taaMat = pass('taaFrag', {
      uSceneColorTex: fb,
      uTaaHistoryTex: fb,
      uDepthNormalTex: fb,
      uVelocityTex: fb,
      uExposureTex: fb,
      uShaftTex: fb,
      uTexelSize: this.texelFull,
      uJitterUv: this.jitterUv,
      uShaftHalfTexel: this.shaftHalfTexel,
      uShaftSigmaM: 1,
      uShaftIntensity: 0,
      uCameraFar: 400,
      uHistoryValid: 0,
      uBaseAlpha: TEMPORAL_CAMERA_TIERS.high.taaBaseAlpha,
      uUseTaa: 1,
      uUseShafts: 0,
    });
    this.compositeMat = pass('compositeFrag', {
      uSceneColorTex: fb,
      uDepthNormalTex: fb,
      uMaterialTex: fb,
      uEmissiveTex: this.emptyEmissiveTex,
      uGtaoTex: fb,
      uSsrTex: fb,
      uBloomTex: fb,
      uHistoryTex: fb,
      uVelocityTex: fb,
      uTaaTex: fb,
      uExposureTex: fb,
      uShaftTex: fb,
      uShaftHalfTexel: this.shaftHalfTexel,
      uShaftSigmaM: 1,
      uShaftIntensity: 0,
      uCameraFar: 400,
      uExposureMul: 1,
      uBloomIntensity: 0.22,
      uIndirectShare: 0.65,
      uUseGtao: 1,
      uUseSsr: 1,
      uUseBloom: 1,
      uUseAgx: 1,
      uUseTaa: 0,
      uUseAutoExposure: 0,
      uUseShafts: 0,
      uDebugView: 0,
    });
    this.quadMesh = new THREE.Mesh(this.quadGeo, this.compositeMat);
    this.quadMesh.frustumCulled = false;
    this.quadScene.add(this.quadMesh);
  }

  getStats(): PostFrameStats {
    return this.stats;
  }

  setTier(tier: LookQualityTier): void {
    if (this.tier === tier) return;
    this.tier = tier;
    this.releaseTargets();
    this.resetHistory();
  }

  resetHistory(): void {
    this.historyHasData = this.taaHistoryHasData = this.exposureHasData = false;
    this.frameIndex = 0;
    this.historyResets += 1;
    this.lastProducers?.onInvalidate();
  }

  /** Explicit GPU readback for test/capture exposure traces (never called during render). */
  readExposureState(): {
    readonly adaptedEv: number;
    readonly targetEv: number;
    readonly exposureMul: number;
    readonly prevExposureMul: number;
  } | null {
    const rt = this.exposureRead === 0 ? this.targets.exposureA : this.targets.exposureB;
    if (!rt) return null;
    this.renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, this.readExpBuf);
    return {
      adaptedEv: THREE.DataUtils.fromHalfFloat(this.readExpBuf[0]!),
      targetEv: THREE.DataUtils.fromHalfFloat(this.readExpBuf[1]!),
      exposureMul: THREE.DataUtils.fromHalfFloat(this.readExpBuf[2]!),
      prevExposureMul: THREE.DataUtils.fromHalfFloat(this.readExpBuf[3]!),
    };
  }

  private releaseTargets(): void {
    this.targets.release();
    (this.compositeMat.uniforms as Record<string, PostUniformValue>).uEmissiveTex!.value =
      this.emptyEmissiveTex;
  }

  private runAutoExposure(
    sceneColorTex: THREE.Texture,
    useAutoExposure: boolean,
    manualEv: number,
    dtSeconds: number,
    reset: boolean,
    aeConfig: AutoExposureConfig,
    shaftTex: THREE.Texture,
    useShafts: boolean,
    shaftIntensity: number,
  ): { readonly tex: THREE.Texture; readonly passes: number } {
    if (!useAutoExposure) return { tex: this.fallbackTex, passes: 0 };
    const readExp = this.exposureRead === 0 ? this.targets.exposureA! : this.targets.exposureB!;
    const writeExp = this.exposureRead === 0 ? this.targets.exposureB! : this.targets.exposureA!;
    let passes = 0;
    const lu = this.lumaInitMat.uniforms as Record<string, PostUniformValue>;
    lu.uSceneColorTex!.value = sceneColorTex;
    lu.uShaftTex!.value = shaftTex;
    lu.uShaftIntensity!.value = shaftIntensity;
    lu.uUseShafts!.value = useShafts ? 1 : 0;
    lu.uMinLum!.value = aeConfig.minLuminance;
    lu.uMaxLum!.value = aeConfig.maxLuminance;
    lu.uVignetteWeight!.value = aeConfig.vignetteWeight;
    const lumaMips = this.targets.lumaMips;
    this.drawQuad(this.lumaInitMat, lumaMips[0]!);
    passes += 1;

    for (let i = 1; i < lumaMips.length; i += 1) {
      const prev = lumaMips[i - 1]!;
      const curr = lumaMips[i]!;
      const du = this.lumaDownMat.uniforms as Record<string, PostUniformValue>;
      du.uLumaTex!.value = prev.texture;
      this.texelTmp.set(1 / prev.width, 1 / prev.height);
      this.drawQuad(this.lumaDownMat, curr);
      passes += 1;
    }
    const au = this.lumaAdaptMat.uniforms as Record<string, PostUniformValue>;
    au.uLumaTex!.value = lumaMips[lumaMips.length - 1]!.texture;
    au.uPrevExposureTex!.value = readExp.texture;
    au.uKeyValue!.value = aeConfig.keyValue;
    au.uCompEv!.value = aeConfig.compensationEv;
    au.uMinEv!.value = aeConfig.minEv;
    au.uMaxEv!.value = aeConfig.maxEv;
    au.uBrightSpeed!.value = aeConfig.adaptBrightSpeed;
    au.uDarkSpeed!.value = aeConfig.adaptDarkSpeed;
    au.uDtSeconds!.value = dtSeconds;
    au.uManualEv!.value = manualEv;
    au.uAutoExposure!.value = 1;
    au.uReset!.value = reset || !this.exposureHasData ? 1 : 0;
    this.drawQuad(this.lumaAdaptMat, writeExp);
    this.exposureRead = 1 - this.exposureRead;
    this.exposureHasData = true;
    passes += 1;
    return { tex: writeExp.texture, passes };
  }

  private resolveUiObjects(scene: THREE.Scene): void {
    this.uiObjects.length = 0;
    this.uiRoots.clear();
    const visit = (obj: THREE.Object3D): void => {
      if (!obj.visible) return;
      if ((obj.userData as { ashfoxUi?: boolean }).ashfoxUi === true) {
        this.uiObjects.push(obj);
        this.uiRoots.add(obj);
        return;
      }
      for (let i = 0; i < obj.children.length; i += 1) {
        visit(obj.children[i]!);
      }
    };
    for (let i = 0; i < scene.children.length; i += 1) {
      visit(scene.children[i]!);
    }
  }

  private resolveAutoExposureConfig(
    input?: boolean | Partial<AutoExposureConfig>,
  ): AutoExposureConfig {
    if (!input || input === true) return DEFAULT_AUTO_EXPOSURE;
    const cfg: AutoExposureConfig = { ...DEFAULT_AUTO_EXPOSURE, ...input };
    const errs = validateAutoExposureConfig(cfg);
    if (errs.length > 0) {
      throw new Error(`Invalid auto-exposure config: ${errs.join('; ')}`);
    }
    return cfg;
  }

  private isOpaqueMesh(obj: THREE.Mesh): boolean {
    const mat = obj.material;
    if (Array.isArray(mat)) {
      for (let i = 0; i < mat.length; i += 1) {
        const m = mat[i];
        if (!m || m.transparent || m.depthWrite === false) return false;
      }
      return true;
    }
    return Boolean(mat && !mat.transparent && mat.depthWrite !== false);
  }

  private visitContinuation(
    obj: THREE.Object3D,
    prevCamMask: number,
    uiOnly: boolean,
    inUi: boolean,
  ): void {
    if (!obj.visible) return;
    const nextInUi = inUi || (uiOnly && this.uiRoots.has(obj));
    const inPrevCam = (obj.layers.mask & prevCamMask) !== 0;
    const isDrawable =
      obj instanceof THREE.Mesh ||
      obj instanceof THREE.Sprite ||
      obj instanceof THREE.Line ||
      obj instanceof THREE.Points;
    const eligible =
      inPrevCam &&
      (!isDrawable ||
        (uiOnly
          ? nextInUi
          : this.waterSetTmp.has(obj) || !(obj instanceof THREE.Mesh) || !this.isOpaqueMesh(obj)));
    const prev = obj.layers.mask;
    const next = eligible ? prev | CONTINUATION_LAYER_BIT : prev & ~CONTINUATION_LAYER_BIT;
    if (next !== prev) {
      this.savedLayerObjs.push(obj);
      this.savedLayerMasks.push(prev);
      obj.layers.mask = next;
    }
    for (let i = 0; i < obj.children.length; i += 1) {
      this.visitContinuation(obj.children[i]!, prevCamMask, uiOnly, nextInUi);
    }
  }

  private renderContinuation(scene: THREE.Scene, camera: THREE.Camera, uiOnly: boolean): void {
    const prevBg = scene.background;
    const prevAutoClear = this.renderer.autoClear;
    const prevShadowAutoUpdate = this.renderer.shadowMap.autoUpdate;
    const prevShadowNeedsUpdate = this.renderer.shadowMap.needsUpdate;
    const prevCamMask = camera.layers.mask;
    try {
      scene.background = null;
      this.renderer.autoClear = false;
      this.renderer.shadowMap.autoUpdate = false;
      this.renderer.shadowMap.needsUpdate = false;
      for (let i = 0; i < scene.children.length; i += 1) {
        this.visitContinuation(scene.children[i]!, prevCamMask, uiOnly, false);
      }
      camera.layers.mask = CONTINUATION_LAYER_BIT;
      this.renderer.render(scene, camera);
    } finally {
      camera.layers.mask = prevCamMask;
      for (let i = 0; i < this.savedLayerObjs.length; i += 1) {
        this.savedLayerObjs[i]!.layers.mask = this.savedLayerMasks[i]!;
      }
      this.savedLayerObjs.length = 0;
      this.savedLayerMasks.length = 0;
      this.renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      this.renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
      this.renderer.autoClear = prevAutoClear;
      scene.background = prevBg;
    }
  }

  private drawQuad(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null): void {
    this.quadMesh.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quadScene, this.quadCam);
  }

  render(scene: THREE.Scene, camera: THREE.PerspectiveCamera, options?: PostRenderOptions): void {
    if (this.disposed) return;
    const size = this.renderer.getDrawingBufferSize(this.texelTmp);
    const width = Math.max(1, Math.floor(size.x));
    const height = Math.max(1, Math.floor(size.y));

    const ev = options?.exposureEv ?? 0;
    if (
      this.lastValidW !== width ||
      this.lastValidH !== height ||
      this.lastValidNear !== camera.near ||
      this.lastValidFar !== camera.far ||
      this.lastValidEv !== ev
    ) {
      const check = validatePostFrameInput({
        version: POST_CONTRACT_VERSION,
        width,
        height,
        nearM: camera.near,
        farM: camera.far,
        exposureEv: ev,
        linearColor: true,
        normalSpace: 'view',
        depthConvention: 'ndc-gl',
        projection: camera.projectionMatrix.elements,
        historyValid: options?.historyValid ?? true,
      });
      if (!check.ok) {
        throw new Error(
          `Invalid post frame input: ${check.diagnostics.map((d) => d.message).join('; ')}`,
        );
      }
      this.lastValidW = width;
      this.lastValidH = height;
      this.lastValidNear = camera.near;
      this.lastValidFar = camera.far;
      this.lastValidEv = ev;
    }

    const producers =
      options?.producers ??
      (scene.userData as { __ashfoxPhase2Producers?: Phase2ProducerBundle })
        .__ashfoxPhase2Producers;
    const producerChanged = this.lastProducers !== producers;
    const targets = this.targets;
    const resized = targets.width !== width || targets.height !== height;
    const worldChanged =
      producerChanged ||
      (this.lastScene !== undefined && this.lastScene !== scene) ||
      (this.lastWorldKey !== undefined &&
        options?.worldKey !== undefined &&
        this.lastWorldKey !== options.worldKey);
    if (targets.ensure(width, height, this.tier)) {
      (this.compositeMat.uniforms as Record<string, PostUniformValue>).uEmissiveTex!.value =
        this.emptyEmissiveTex;
      this.historyHasData = this.taaHistoryHasData = this.exposureHasData = false;
      this.historyResets += 1;
      this.targetAllocations += 1;
    }
    const spec = POST_QUALITY_TIERS[this.tier];
    const camSpec = TEMPORAL_CAMERA_TIERS[this.tier];
    const po = options?.passes;
    const useGtao = po?.gtao ?? DEFAULT_POST_PASS_FLAGS.gtao;
    const useSsr = po?.ssr ?? DEFAULT_POST_PASS_FLAGS.ssr;
    const useBloom = po?.bloom ?? DEFAULT_POST_PASS_FLAGS.bloom;
    const useHistory = po?.history ?? DEFAULT_POST_PASS_FLAGS.history;
    const useAgx = po?.agx ?? DEFAULT_POST_PASS_FLAGS.agx;
    const useTaa = Boolean(
      spec.enabled &&
      camSpec.enabled &&
      !options?.transparent &&
      (options?.taa ?? po?.taa ?? DEFAULT_POST_PASS_FLAGS.taa),
    );
    const useAutoExposure =
      spec.enabled &&
      (options?.exposureMode === 'auto' ||
        (options?.exposureMode !== 'manual' &&
          (Boolean(options?.autoExposure) || Boolean(po?.autoExposure))));
    const exposureMode: ExposureMode = useAutoExposure ? 'auto' : 'manual';
    const aeConfig = this.resolveAutoExposureConfig(options?.autoExposure);
    const dtSeconds = Math.max(0, options?.dtSeconds ?? 1 / 60);
    const windTime = options?.windTime ?? 0;
    const waveTime = options?.waveTime ?? 0;
    const exposureMul = Math.pow(2, ev);
    const prevToneMapping = this.renderer.toneMapping;
    const prevExposure = this.renderer.toneMappingExposure;

    const frameReset = shouldResetPostHistory({
      historyValid: options?.historyValid ?? true,
      resized,
      tierChanged: false,
      cameraCut: Boolean(options?.cameraCut),
      worldChanged,
      invalidHistory: Boolean(options?.invalidHistory),
    });
    if (frameReset) {
      if (this.historyHasData || this.taaHistoryHasData || this.exposureHasData) {
        this.historyResets += 1;
      }
      this.historyHasData = this.taaHistoryHasData = this.exposureHasData = false;
    }
    if (!spec.enabled || !useSsr) this.historyHasData = false;
    if (!spec.enabled || !useTaa) this.taaHistoryHasData = false;
    if (!spec.enabled || !useAutoExposure) this.exposureHasData = false;
    const ssrReset = frameReset || !this.historyHasData;
    if (ssrReset) {
      this.lastProducers?.onInvalidate();
      if (producers !== this.lastProducers) producers?.onInvalidate();
    }
    const taaReset = frameReset || !this.taaHistoryHasData;
    const resetMotion = frameReset || (!this.historyHasData && !this.taaHistoryHasData);
    let passesExecuted = 0;
    let gbufferSwaps = 0;
    let activeJitterIndex = 0;

    // Save unjittered camera projection & view-projection before applying sub-pixel Halton jitter.
    this.savedCameraProj.copy(camera.projectionMatrix);
    this.savedCameraInvProj.copy(camera.projectionMatrixInverse);
    this.currUnjitteredViewProj.multiplyMatrices(this.savedCameraProj, camera.matrixWorldInverse);
    if (resetMotion) {
      this.prevUnjitteredViewProj.copy(this.currUnjitteredViewProj);
    }

    try {
      activeJitterIndex = useTaa ? this.frameIndex : 0;
      if (useTaa && camSpec.jitterFrames > 0 && !taaReset) {
        const [jx, jy] = jitterOffsetPx(activeJitterIndex, camSpec.jitterFrames);
        this.jitterUv.set(jx / width, jy / height);
        camera.projectionMatrix.elements[8] += (2 * jx) / width;
        camera.projectionMatrix.elements[9] += (2 * jy) / height;
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      } else {
        this.jitterUv.set(0, 0);
      }

      // Separate UI objects so they stay outside metering, G-buffer, and temporal filtering.
      this.resolveUiObjects(scene);
      for (let i = 0; i < this.uiObjects.length; i += 1) {
        this.uiObjects[i]!.visible = false;
      }

      this.renderer.toneMapping = THREE.NoToneMapping;
      this.renderer.toneMappingExposure = 1;
      // 0. Update Phase 2 GI & sun visibility producers before the opaque scene pass.
      if (producers && !producers.isDisposed()) {
        producers.syncGi(scene);
        producers.syncSun(this.renderer, scene, options?.csm ?? null);
      }

      // 1. Main linear HDR scene pass (snapshot opaque color+depth before water when depthSurface is active).
      if (
        producers?.depthSurface &&
        !producers.isDisposed() &&
        spec.enabled &&
        !options?.transparent
      ) {
        scene.traverse((obj) => {
          if (!obj.visible || !isWorldWaterMesh(obj)) return;
          this.waterMeshesTmp.push(obj);
          this.waterSetTmp.add(obj);
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const mat of mats) {
            if (mat instanceof THREE.ShaderMaterial && !this.waterMatsTmp.includes(mat)) {
              this.waterMatsTmp.push(mat);
            }
          }
        });
      }
      if (producers?.depthSurface && this.waterMeshesTmp.length > 0) {
        const ds = producers.depthSurface;
        ds.ensureSize(width, height);
        ds.capture(this.renderer, scene, camera, this.waterMeshesTmp);
        producers.trackWaterMaterials(this.waterMatsTmp);
        try {
          ds.bindMaterials(
            this.waterMatsTmp,
            camera,
            ssrReset ? { texture: null, weight: 0 } : producers.consumeSsrHandoff(),
          );
          this.renderer.setRenderTarget(targets.scene!);
          this.renderer.clear(true, true, false);
          ds.presentOpaque(this.renderer);
          this.renderContinuation(scene, camera, false);
        } finally {
          ds.unbindMaterials(this.waterMatsTmp);
        }
      } else {
        this.renderer.setRenderTarget(targets.scene!);
        if (options?.transparent) {
          const prevAlpha = this.renderer.getClearAlpha();
          this.renderer.getClearColor(this.clearColorTmp);
          try {
            this.renderer.setClearColor(0x000000, 0);
            this.renderer.clear(true, true, false);
            this.renderer.render(scene, camera);
          } finally {
            this.renderer.setClearColor(this.clearColorTmp, prevAlpha);
          }
        } else {
          this.renderer.clear(true, true, false);
          this.renderer.render(scene, camera);
        }
      }
      passesExecuted += 1;

      if (!spec.enabled) {
        const cu = this.compositeMat.uniforms as Record<string, PostUniformValue>;
        cu.uSceneColorTex!.value = targets.scene!.texture;
        cu.uEmissiveTex!.value = this.emptyEmissiveTex;
        cu.uExposureMul!.value = exposureMul;
        cu.uUseGtao!.value = 0;
        cu.uUseSsr!.value = 0;
        cu.uUseBloom!.value = 0;
        cu.uUseAgx!.value = useAgx ? 1 : 0;
        cu.uUseTaa!.value = 0;
        cu.uUseAutoExposure!.value = 0;
        cu.uUseShafts!.value = 0;
        cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
        this.drawQuad(this.compositeMat, null);
        passesExecuted += 1;
        this.stats = {
          ...makeEmptyPostStats(this.tier),
          width,
          height,
          historyResets: this.historyResets,
          targetAllocations: this.targetAllocations,
          passesExecuted,
          jitterFrames: 0,
          exposureEv: ev,
        };
      } else {
        // 2. MRT G-buffer pass (depthNormal + material + emissive + unjittered velocity).
        const gbufferTarget = targets.gbuffer!;
        gbufferSwaps = this.gbuffer.render(
          gbufferTarget,
          scene,
          camera,
          options?.surfaceWetness ?? 0,
          options?.puddleCoverage ?? 0,
          windTime,
          waveTime,
          this.prevWindTime,
          this.prevWaveTime,
          resetMotion,
        );
        passesExecuted += 1;

        const dnTex = gbufferTarget.textures[0]!;
        const matTex = gbufferTarget.textures[1]!;
        const emTex = gbufferTarget.textures[2]!;
        const velTex = gbufferTarget.textures[3]!;
        const sw = gbufferTarget.width;
        const sh = gbufferTarget.height;
        this.texelSsr.set(1 / sw, 1 / sh);
        this.texelFull.set(1 / width, 1 / height);
        this.invProjTmp.copy(this.savedCameraInvProj);

        // 3. GTAO + separable edge-aware bilateral filter.
        if (useGtao) {
          const gu = this.gtaoMat.uniforms as Record<string, PostUniformValue>;
          gu.uDepthNormalTex!.value = dnTex;
          gu.uMaterialTex!.value = matTex;
          gu.uEmissiveTex!.value = emTex;
          gu.uInvProj!.value = this.invProjTmp;
          gu.uDirections!.value = spec.gtaoDirections;
          gu.uSteps!.value = spec.gtaoSteps;
          gu.uRadiusM!.value = spec.gtaoRadiusM;
          gu.uPower!.value = spec.gtaoPower;
          this.drawQuad(this.gtaoMat, targets.gtaoA!);

          const bu = this.gtaoBlurMat.uniforms as Record<string, PostUniformValue>;
          bu.uDepthNormalTex!.value = dnTex;
          bu.uGtaoTex!.value = targets.gtaoA!.texture;
          bu.uAxis!.value = this.axisX;
          this.drawQuad(this.gtaoBlurMat, targets.gtaoB!);
          bu.uGtaoTex!.value = targets.gtaoB!.texture;
          bu.uAxis!.value = this.axisY;
          this.drawQuad(this.gtaoBlurMat, targets.gtaoA!);
          passesExecuted += 3;
        }

        // 4. Bounded SSR + motion-reprojected temporal AABB clamped history.
        const readHist = this.historyRead === 0 ? targets.historyA! : targets.historyB!;
        const writeHist = this.historyRead === 0 ? targets.historyB! : targets.historyA!;

        if (useSsr) {
          const su = this.ssrMat.uniforms as Record<string, PostUniformValue>;
          su.uSceneColorTex!.value = targets.scene!.texture;
          su.uDepthNormalTex!.value = dnTex;
          su.uMaterialTex!.value = matTex;
          su.uHistoryTex!.value = readHist.texture;
          su.uVelocityTex!.value = velTex;
          (su.uProj!.value as THREE.Matrix4).copy(this.savedCameraProj);
          su.uInvProj!.value = this.invProjTmp;
          su.uSteps!.value = spec.ssrSteps;
          su.uMaxDistM!.value = spec.ssrMaxDistM;
          su.uHistoryValid!.value = ssrReset ? 0 : 1;
          su.uHistoryAlpha!.value = spec.historyAlpha;
          su.uUseHistory!.value = useHistory ? 1 : 0;
          (su.uEnvHorizon!.value as THREE.Color).copy(options?.envHorizon ?? DEFAULT_ENV_HORIZON);
          (su.uEnvZenith!.value as THREE.Color).copy(options?.envZenith ?? DEFAULT_ENV_ZENITH);
          this.drawQuad(this.ssrMat, writeHist);
          this.historyRead = 1 - this.historyRead;
          this.historyHasData = true;
          producers?.setSsrHandoff(writeHist.texture, 1);
          passesExecuted += 1;
        } else {
          producers?.setSsrHandoff(null, 0);
        }

        // 4b. Render half-resolution volumetric shafts after SSR; sample directly in metering/TAA/composite (zero full-res copy).
        const litSceneTex: THREE.Texture = targets.scene!.texture;
        const sunVis = producers && !producers.isDisposed() ? producers.sunVisibility : undefined;
        const shaftIntensity = Math.max(0, options?.shaftIntensity ?? 1);
        let shaftTex: THREE.Texture = this.fallbackTex;
        let shaftSigmaM = 1;
        let useShafts = false;
        if (
          sunVis?.active &&
          shaftIntensity > 0.0001 &&
          sunVis.uniforms.uAshfoxSunVisReady.value > 0.5 &&
          sunVis.uniforms.uAshfoxSunVisDir.value.w > 0.001 &&
          targets.scene!.depthTexture &&
          !options?.transparent
        ) {
          const halfShaft = sunVis.renderShafts(
            this.renderer,
            camera,
            targets.scene!.depthTexture,
            width,
            height,
          );
          if (halfShaft) {
            shaftTex = halfShaft.texture;
            this.shaftHalfTexel.set(
              1 / Math.max(1, halfShaft.width),
              1 / Math.max(1, halfShaft.height),
            );
            shaftSigmaM = sunVis.uniforms.uAshfoxShaftParams.value.w;
            useShafts = true;
            passesExecuted += 1;
          }
        }

        // 5. Luminance metering pyramid (64->16->4) & inline 4x4->1x1 asymmetric exposure adaptation.
        const expRes = this.runAutoExposure(
          litSceneTex,
          useAutoExposure,
          ev,
          dtSeconds,
          frameReset,
          aeConfig,
          shaftTex,
          useShafts,
          shaftIntensity,
        );
        passesExecuted += expRes.passes;

        // 6. Temporal HDR resolve (unjittered + Catmull-Rom + YCoCg variance clamp + reactive weights).
        const readTaa = this.taaHistoryRead === 0 ? targets.taaHistoryA! : targets.taaHistoryB!;
        const writeTaa = this.taaHistoryRead === 0 ? targets.taaHistoryB! : targets.taaHistoryA!;
        const tu = this.taaMat.uniforms as Record<string, PostUniformValue>;
        const cu = this.compositeMat.uniforms as Record<string, PostUniformValue>;
        if (useTaa) {
          tu.uSceneColorTex!.value = cu.uSceneColorTex!.value = litSceneTex;
          tu.uDepthNormalTex!.value = cu.uDepthNormalTex!.value = dnTex;
          tu.uVelocityTex!.value = cu.uVelocityTex!.value = velTex;
          tu.uExposureTex!.value = cu.uExposureTex!.value = expRes.tex;
          tu.uShaftTex!.value = cu.uShaftTex!.value = shaftTex;
          tu.uShaftSigmaM!.value = cu.uShaftSigmaM!.value = shaftSigmaM;
          tu.uShaftIntensity!.value = cu.uShaftIntensity!.value = shaftIntensity;
          tu.uCameraFar!.value = cu.uCameraFar!.value = camera.far;
          tu.uUseTaa!.value = cu.uUseTaa!.value = 1;
          tu.uUseShafts!.value = cu.uUseShafts!.value = useShafts ? 1 : 0;
          tu.uTaaHistoryTex!.value = readTaa.texture;
          tu.uHistoryValid!.value = taaReset ? 0 : 1;
          tu.uBaseAlpha!.value = camSpec.taaBaseAlpha;
          this.drawQuad(this.taaMat, writeTaa);
          this.taaHistoryRead = 1 - this.taaHistoryRead;
          this.taaHistoryHasData = true;
          this.frameIndex = (this.frameIndex + 1) % Math.max(1, camSpec.jitterFrames);
          passesExecuted += 1;
        } else {
          cu.uSceneColorTex!.value = litSceneTex;
          cu.uDepthNormalTex!.value = dnTex;
          cu.uVelocityTex!.value = velTex;
          cu.uExposureTex!.value = expRes.tex;
          cu.uShaftTex!.value = shaftTex;
          cu.uShaftSigmaM!.value = shaftSigmaM;
          cu.uShaftIntensity!.value = shaftIntensity;
          cu.uCameraFar!.value = camera.far;
          cu.uUseTaa!.value = 0;
          cu.uUseShafts!.value = useShafts ? 1 : 0;
        }

        // 7. Selective emissive-only HDR bloom pyramid.
        let bloomResultTex: THREE.Texture = this.fallbackTex;
        const { bloomDown, bloomUp } = targets;
        if (useBloom && bloomDown.length > 0) {
          const eu = this.bloomExtractMat.uniforms as Record<string, PostUniformValue>;
          eu.uEmissiveTex!.value = emTex;
          eu.uThreshold!.value = spec.bloomThreshold;
          eu.uKnee!.value = spec.bloomKnee;
          this.drawQuad(this.bloomExtractMat, bloomDown[0]!);
          passesExecuted += 1;

          for (let i = 1; i < bloomDown.length; i += 1) {
            const prev = bloomDown[i - 1]!;
            const curr = bloomDown[i]!;
            const du = this.bloomDownMat.uniforms as Record<string, PostUniformValue>;
            du.uSourceTex!.value = prev.texture;
            this.texelTmp.set(1 / prev.width, 1 / prev.height);
            this.drawQuad(this.bloomDownMat, curr);
            passesExecuted += 1;
          }

          let currentTex = bloomDown[bloomDown.length - 1]!.texture;
          for (let i = bloomUp.length - 2; i >= 0; i -= 1) {
            const low = bloomDown[i + 1]!;
            const base = bloomDown[i]!;
            const out = bloomUp[i]!;
            const uu = this.bloomUpMat.uniforms as Record<string, PostUniformValue>;
            uu.uSourceTex!.value = currentTex;
            uu.uBaseTex!.value = base.texture;
            this.texelTmp.set(1 / low.width, 1 / low.height);
            this.drawQuad(this.bloomUpMat, out);
            currentTex = out.texture;
            passesExecuted += 1;
          }
          bloomResultTex = currentTex;
        }

        // 8. Composite + single exposure apply before AgX + single linear->sRGB encode.
        cu.uMaterialTex!.value = matTex;
        cu.uEmissiveTex!.value = emTex;
        cu.uGtaoTex!.value = targets.gtaoA!.texture;
        cu.uSsrTex!.value = writeHist.texture;
        cu.uBloomTex!.value = bloomResultTex;
        cu.uHistoryTex!.value = readHist.texture;
        cu.uTaaTex!.value = writeTaa.texture;
        cu.uExposureMul!.value = exposureMul;
        cu.uBloomIntensity!.value = spec.bloomIntensity;
        cu.uIndirectShare!.value = options?.indirectShare ?? 0.85;
        cu.uUseGtao!.value = useGtao ? 1 : 0;
        cu.uUseSsr!.value = useSsr ? 1 : 0;
        cu.uUseBloom!.value = useBloom ? 1 : 0;
        cu.uUseAgx!.value = useAgx ? 1 : 0;
        cu.uUseAutoExposure!.value = useAutoExposure ? 1 : 0;
        cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
        this.drawQuad(this.compositeMat, null);
        passesExecuted += 1;

        this.prevUnjitteredViewProj.copy(this.currUnjitteredViewProj);
        this.prevWindTime = windTime;
        this.prevWaveTime = waveTime;
        this.lastScene = scene;
        this.lastWorldKey = options?.worldKey;
        this.lastProducers = producers;

        this.stats = {
          width,
          height,
          tier: this.tier,
          transientBytes: estimatePostTransientBytes(width, height, this.tier),
          budgetBytes: spec.transientBudgetMb * 1024 * 1024,
          temporalBytes: estimateTemporalCameraBytes(width, height, this.tier, spec.ssrScale),
          temporalBudgetBytes: camSpec.extraBudgetMb * 1024 * 1024,
          gbufferSwaps,
          historyResets: this.historyResets,
          targetAllocations: this.targetAllocations,
          passesExecuted,
          jitterIndex: activeJitterIndex,
          jitterFrames: useTaa ? camSpec.jitterFrames : 0,
          exposureMode,
          exposureEv: useAutoExposure ? Number.NaN : ev,
          taaActive: useTaa,
        };
      }
    } finally {
      this.waterMeshesTmp.length = 0;
      this.waterSetTmp.clear();
      this.waterMatsTmp.length = 0;
      camera.projectionMatrix.copy(this.savedCameraProj);
      camera.projectionMatrixInverse.copy(this.savedCameraInvProj);
      for (let i = 0; i < this.uiObjects.length; i += 1) {
        this.uiObjects[i]!.visible = true;
      }
      this.renderer.setRenderTarget(null);
      this.renderer.toneMapping = prevToneMapping;
      this.renderer.toneMappingExposure = prevExposure;
    }

    // 9. UI overlay rendered strictly outside metering, temporal filtering, and AgX.
    if (this.uiObjects.length > 0) {
      try {
        this.renderContinuation(scene, camera, true);
      } finally {
        this.uiRoots.clear();
        this.uiObjects.length = 0;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseTargets();
    this.quadGeo.dispose();
    this.fallbackTex.dispose();
    this.emptyEmissiveTex.dispose();
    for (let i = 0; i < this.passMats.length; i += 1) this.passMats[i]!.dispose();
  }
}

export const createPostGraph = (
  renderer: THREE.WebGLRenderer,
  tier: LookQualityTier = 'high',
): AshfoxPostGraph => new AshfoxPostGraph(renderer, tier);
