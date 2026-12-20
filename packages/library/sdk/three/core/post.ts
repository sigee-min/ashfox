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
  LUMA_PYRAMID_SIZES,
  POST_CONTRACT_VERSION,
  POST_LEGACY_DEFAULTS,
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

interface ProxyEntry {
  readonly material: THREE.ShaderMaterial;
  readonly source: THREE.Material;
  readonly isTransparent: boolean;
}

interface UniformValue {
  value: number | THREE.Vector2 | THREE.Vector3 | THREE.Matrix4 | THREE.Color | THREE.Texture;
}

const readUniformFloat = (mat: THREE.Material, key: string, fallback: number): number => {
  const rec = (mat as { uniforms?: Record<string, { value?: unknown }> }).uniforms;
  const v = rec?.[key]?.value;
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
};

const readUniformTexture = (mat: THREE.Material, key: string): THREE.Texture | undefined => {
  const rec = (mat as { uniforms?: Record<string, { value?: unknown }> }).uniforms;
  const v = rec?.[key]?.value;
  return v instanceof THREE.Texture ? v : undefined;
};

const makeTarget = (
  w: number,
  h: number,
  format: THREE.PixelFormat,
  type: THREE.TextureDataType,
  withDepth = false,
): THREE.WebGLRenderTarget => {
  const target = new THREE.WebGLRenderTarget(w, h, {
    format,
    type,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: withDepth,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  if (withDepth) {
    target.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
  }
  return target;
};

const makeGbufferTarget = (w: number, h: number): THREE.WebGLRenderTarget => {
  const target = new THREE.WebGLRenderTarget(w, h, {
    count: 4,
    format: THREE.RGBAFormat,
    type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: true,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  // Slot 0: depthNormal (RGBA16F), Slot 1: material (RGBA8), Slot 2: emissive (RGBA16F), Slot 3: velocity (RGBA16F).
  target.textures[0]!.minFilter = THREE.NearestFilter;
  target.textures[0]!.magFilter = THREE.NearestFilter;
  target.textures[1]!.type = THREE.UnsignedByteType;
  target.textures[1]!.minFilter = THREE.NearestFilter;
  target.textures[1]!.magFilter = THREE.NearestFilter;
  target.textures[2]!.minFilter = THREE.LinearFilter;
  target.textures[2]!.magFilter = THREE.LinearFilter;
  target.textures[3]!.minFilter = THREE.NearestFilter;
  target.textures[3]!.magFilter = THREE.NearestFilter;
  return target;
};

const makePostPassMaterial = (
  vertSrc: string,
  fragSrc: string,
  uniforms: Record<string, THREE.IUniform>,
): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: vertSrc,
    fragmentShader: fragSrc,
    uniforms,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
    toneMapped: false,
  });

const DEFAULT_ENV_HORIZON = new THREE.Color(0.28, 0.36, 0.48);
const DEFAULT_ENV_ZENITH = new THREE.Color(0.08, 0.14, 0.28);
const CONTINUATION_LAYER_BIT = 1 << 30;

/** Reusable zero-alloc-per-frame Look C post graph for Three.js WebGL2. */
export class AshfoxPostGraph {
  private readonly sections: Record<string, string>;
  private readonly quadGeo: THREE.BufferGeometry;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadMesh: THREE.Mesh;
  private readonly fallbackTex: THREE.DataTexture;
  private readonly emptyEmissiveTex: THREE.DataTexture;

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

  private sceneTarget?: THREE.WebGLRenderTarget;
  private gbufferTarget?: THREE.WebGLRenderTarget;
  private gtaoA?: THREE.WebGLRenderTarget;
  private gtaoB?: THREE.WebGLRenderTarget;
  private ssrTarget?: THREE.WebGLRenderTarget;
  private historyA?: THREE.WebGLRenderTarget;
  private historyB?: THREE.WebGLRenderTarget;
  private taaHistoryA?: THREE.WebGLRenderTarget;
  private taaHistoryB?: THREE.WebGLRenderTarget;
  private lumaMips: THREE.WebGLRenderTarget[] = [];
  private exposureA?: THREE.WebGLRenderTarget;
  private exposureB?: THREE.WebGLRenderTarget;
  private bloomDown: THREE.WebGLRenderTarget[] = [];
  private bloomUp: THREE.WebGLRenderTarget[] = [];

  private width = 0;
  private height = 0;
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

  private readonly proxies = new WeakMap<THREE.Material, ProxyEntry>();
  private readonly prevModelMatrices = new WeakMap<THREE.Object3D, THREE.Matrix4>();
  private readonly swappedMeshes: THREE.Mesh[] = [];
  private readonly savedMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly hiddenObjects: THREE.Object3D[] = [];
  private readonly waterMeshesTmp: THREE.Mesh[] = [];
  private readonly waterSetTmp = new Set<THREE.Object3D>();
  private readonly waterMatsTmp: THREE.ShaderMaterial[] = [];
  private readonly savedLayerObjs: THREE.Object3D[] = [];
  private readonly savedLayerMasks: number[] = [];
  private readonly uiObjects: THREE.Object3D[] = [];
  private readonly uiRoots = new Set<THREE.Object3D>();
  private readonly clearColorTmp = new THREE.Color();
  private readonly envHorizonTmp = new THREE.Color().copy(DEFAULT_ENV_HORIZON);
  private readonly envZenithTmp = new THREE.Color().copy(DEFAULT_ENV_ZENITH);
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

  private stats: PostFrameStats = {
    width: 0,
    height: 0,
    tier: 'high',
    transientBytes: 0,
    budgetBytes: 0,
    temporalBytes: 0,
    temporalBudgetBytes: 0,
    gbufferSwaps: 0,
    historyResets: 0,
    targetAllocations: 0,
    passesExecuted: 0,
    jitterIndex: 0,
    jitterFrames: TEMPORAL_CAMERA_TIERS.high.jitterFrames,
    exposureMode: 'manual',
    exposureEv: 0,
    taaActive: false,
  };

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    tier: LookQualityTier = 'high',
  ) {
    this.tier = tier;
    this.sections = parseGlslSections(postGlsl);
    const core = this.sections.postCore!;
    const vert = this.sections.quadVert!;
    this.quadGeo = createQuadGeometry();
    this.fallbackTex = createSolidTex(255, 255, 255, 255);
    this.emptyEmissiveTex = createSolidTex(0, 0, 0, 0);

    this.gtaoMat = makePostPassMaterial(vert, `${core}\n${this.sections.gtaoFrag!}`, {
      uDepthNormalTex: { value: this.fallbackTex },
      uMaterialTex: { value: this.fallbackTex },
      uEmissiveTex: { value: this.fallbackTex },
      uInvProj: { value: this.invProjTmp },
      uTexelSize: { value: this.texelSsr },
      uDirections: { value: 6 },
      uSteps: { value: 3 },
      uRadiusM: { value: 1.4 },
      uPower: { value: 1.3 },
    });
    this.gtaoBlurMat = makePostPassMaterial(vert, `${core}\n${this.sections.gtaoBlurFrag!}`, {
      uGtaoTex: { value: this.fallbackTex },
      uDepthNormalTex: { value: this.fallbackTex },
      uAxis: { value: this.axisX },
      uTexelSize: { value: this.texelSsr },
    });
    this.ssrMat = makePostPassMaterial(vert, `${core}\n${this.sections.ssrFrag!}`, {
      uSceneColorTex: { value: this.fallbackTex },
      uDepthNormalTex: { value: this.fallbackTex },
      uMaterialTex: { value: this.fallbackTex },
      uHistoryTex: { value: this.fallbackTex },
      uVelocityTex: { value: this.fallbackTex },
      uProj: { value: new THREE.Matrix4() },
      uInvProj: { value: this.invProjTmp },
      uTexelSize: { value: this.texelSsr },
      uSteps: { value: 24 },
      uMaxDistM: { value: 32 },
      uHistoryValid: { value: 0 },
      uHistoryAlpha: { value: 0.1 },
      uUseHistory: { value: 1 },
      uEnvHorizon: { value: this.envHorizonTmp },
      uEnvZenith: { value: this.envZenithTmp },
    });
    this.bloomExtractMat = makePostPassMaterial(
      vert,
      `${core}\n${this.sections.bloomExtractFrag!}`,
      {
        uEmissiveTex: { value: this.fallbackTex },
        uThreshold: { value: 0.72 },
        uKnee: { value: 0.35 },
      },
    );
    this.bloomDownMat = makePostPassMaterial(vert, `${core}\n${this.sections.bloomDownFrag!}`, {
      uSourceTex: { value: this.fallbackTex },
      uTexelSize: { value: this.texelTmp },
    });
    this.bloomUpMat = makePostPassMaterial(vert, `${core}\n${this.sections.bloomUpFrag!}`, {
      uSourceTex: { value: this.fallbackTex },
      uBaseTex: { value: this.fallbackTex },
      uTexelSize: { value: this.texelTmp },
    });
    this.lumaInitMat = makePostPassMaterial(vert, `${core}\n${this.sections.lumaInitFrag!}`, {
      uSceneColorTex: { value: this.fallbackTex },
      uShaftTex: { value: this.fallbackTex },
      uTexelSize: { value: this.texelFull },
      uMinLum: { value: DEFAULT_AUTO_EXPOSURE.minLuminance },
      uMaxLum: { value: DEFAULT_AUTO_EXPOSURE.maxLuminance },
      uVignetteWeight: { value: DEFAULT_AUTO_EXPOSURE.vignetteWeight },
      uShaftIntensity: { value: 0 },
      uUseShafts: { value: 0 },
    });
    this.lumaDownMat = makePostPassMaterial(vert, `${core}\n${this.sections.lumaDownFrag!}`, {
      uLumaTex: { value: this.fallbackTex },
      uTexelSize: { value: this.texelTmp },
    });
    this.lumaAdaptMat = makePostPassMaterial(vert, `${core}\n${this.sections.lumaAdaptFrag!}`, {
      uLumaTex: { value: this.fallbackTex },
      uPrevExposureTex: { value: this.fallbackTex },
      uKeyValue: { value: DEFAULT_AUTO_EXPOSURE.keyValue },
      uCompEv: { value: DEFAULT_AUTO_EXPOSURE.compensationEv },
      uMinEv: { value: DEFAULT_AUTO_EXPOSURE.minEv },
      uMaxEv: { value: DEFAULT_AUTO_EXPOSURE.maxEv },
      uBrightSpeed: { value: DEFAULT_AUTO_EXPOSURE.adaptBrightSpeed },
      uDarkSpeed: { value: DEFAULT_AUTO_EXPOSURE.adaptDarkSpeed },
      uDtSeconds: { value: 1 / 60 },
      uManualEv: { value: 0 },
      uAutoExposure: { value: 0 },
      uReset: { value: 1 },
    });
    this.taaMat = makePostPassMaterial(vert, `${core}\n${this.sections.taaFrag!}`, {
      uSceneColorTex: { value: this.fallbackTex },
      uTaaHistoryTex: { value: this.fallbackTex },
      uDepthNormalTex: { value: this.fallbackTex },
      uVelocityTex: { value: this.fallbackTex },
      uExposureTex: { value: this.fallbackTex },
      uShaftTex: { value: this.fallbackTex },
      uTexelSize: { value: this.texelFull },
      uJitterUv: { value: this.jitterUv },
      uShaftHalfTexel: { value: this.shaftHalfTexel },
      uShaftSigmaM: { value: 1 },
      uShaftIntensity: { value: 0 },
      uCameraFar: { value: 400 },
      uHistoryValid: { value: 0 },
      uBaseAlpha: { value: TEMPORAL_CAMERA_TIERS.high.taaBaseAlpha },
      uUseTaa: { value: 1 },
      uUseShafts: { value: 0 },
    });
    this.compositeMat = makePostPassMaterial(vert, `${core}\n${this.sections.compositeFrag!}`, {
      uSceneColorTex: { value: this.fallbackTex },
      uDepthNormalTex: { value: this.fallbackTex },
      uMaterialTex: { value: this.fallbackTex },
      uEmissiveTex: { value: this.emptyEmissiveTex },
      uGtaoTex: { value: this.fallbackTex },
      uSsrTex: { value: this.fallbackTex },
      uBloomTex: { value: this.fallbackTex },
      uHistoryTex: { value: this.fallbackTex },
      uVelocityTex: { value: this.fallbackTex },
      uTaaTex: { value: this.fallbackTex },
      uExposureTex: { value: this.fallbackTex },
      uShaftTex: { value: this.fallbackTex },
      uShaftHalfTexel: { value: this.shaftHalfTexel },
      uShaftSigmaM: { value: 1 },
      uShaftIntensity: { value: 0 },
      uCameraFar: { value: 400 },
      uExposureMul: { value: 1 },
      uBloomIntensity: { value: 0.22 },
      uIndirectShare: { value: 0.65 },
      uUseGtao: { value: 1 },
      uUseSsr: { value: 1 },
      uUseBloom: { value: 1 },
      uUseAgx: { value: 1 },
      uUseTaa: { value: 0 },
      uUseAutoExposure: { value: 0 },
      uUseShafts: { value: 0 },
      uDebugView: { value: 0 },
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
    this.lastProducers?.onInvalidate();
    this.releaseTargets();
    this.resetHistory();
  }

  resetHistory(): void {
    this.historyHasData = false;
    this.taaHistoryHasData = false;
    this.exposureHasData = false;
    this.frameIndex = 0;
    this.historyResets += 1;
  }

  /** Explicit GPU readback for test/capture exposure traces (never called during render). */
  readExposureState(): {
    readonly adaptedEv: number;
    readonly targetEv: number;
    readonly exposureMul: number;
    readonly prevExposureMul: number;
  } | null {
    const rt = this.exposureRead === 0 ? this.exposureA : this.exposureB;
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
    this.sceneTarget?.dispose();
    this.gbufferTarget?.dispose();
    this.gtaoA?.dispose();
    this.gtaoB?.dispose();
    this.ssrTarget?.dispose();
    this.historyA?.dispose();
    this.historyB?.dispose();
    this.taaHistoryA?.dispose();
    this.taaHistoryB?.dispose();
    for (const t of this.lumaMips) t.dispose();
    this.exposureA?.dispose();
    this.exposureB?.dispose();
    for (const t of this.bloomDown) t.dispose();
    for (const t of this.bloomUp) t.dispose();
    this.sceneTarget = undefined;
    this.gbufferTarget = undefined;
    this.gtaoA = undefined;
    this.gtaoB = undefined;
    this.ssrTarget = undefined;
    this.historyA = undefined;
    this.historyB = undefined;
    this.taaHistoryA = undefined;
    this.taaHistoryB = undefined;
    this.lumaMips = [];
    this.exposureA = undefined;
    this.exposureB = undefined;
    this.bloomDown = [];
    this.bloomUp = [];
    (this.compositeMat.uniforms as Record<string, UniformValue>).uEmissiveTex!.value =
      this.emptyEmissiveTex;
  }

  private ensureTargets(width: number, height: number): void {
    if (this.width === width && this.height === height && this.sceneTarget) return;
    this.releaseTargets();
    this.width = width;
    this.height = height;
    this.historyHasData = false;
    this.taaHistoryHasData = false;
    this.exposureHasData = false;
    this.historyResets += 1;
    this.targetAllocations += 1;

    const spec = POST_QUALITY_TIERS[this.tier];
    this.sceneTarget = makeTarget(width, height, THREE.RGBAFormat, THREE.HalfFloatType, true);
    if (!spec.enabled) return;

    const sw = Math.max(1, Math.floor(width * spec.ssrScale));
    const sh = Math.max(1, Math.floor(height * spec.ssrScale));
    this.gbufferTarget = makeGbufferTarget(sw, sh);
    this.gtaoA = makeTarget(sw, sh, THREE.RGFormat, THREE.HalfFloatType, false);
    this.gtaoB = makeTarget(sw, sh, THREE.RGFormat, THREE.HalfFloatType, false);
    this.ssrTarget = makeTarget(sw, sh, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.historyA = makeTarget(sw, sh, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.historyB = makeTarget(sw, sh, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.taaHistoryA = makeTarget(width, height, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.taaHistoryB = makeTarget(width, height, THREE.RGBAFormat, THREE.HalfFloatType, false);
    for (let i = 0; i < LUMA_PYRAMID_SIZES.length - 1; i += 1) {
      const dim = LUMA_PYRAMID_SIZES[i]!;
      this.lumaMips.push(makeTarget(dim, dim, THREE.RGFormat, THREE.HalfFloatType, false));
    }
    this.exposureA = makeTarget(1, 1, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.exposureB = makeTarget(1, 1, THREE.RGBAFormat, THREE.HalfFloatType, false);
    this.exposureA.texture.minFilter = THREE.NearestFilter;
    this.exposureA.texture.magFilter = THREE.NearestFilter;
    this.exposureB.texture.minFilter = THREE.NearestFilter;
    this.exposureB.texture.magFilter = THREE.NearestFilter;

    let bw = Math.max(1, Math.floor(width * 0.5));
    let bh = Math.max(1, Math.floor(height * 0.5));
    for (let i = 0; i < spec.bloomMips; i += 1) {
      this.bloomDown.push(makeTarget(bw, bh, THREE.RGBAFormat, THREE.HalfFloatType, false));
      this.bloomUp.push(makeTarget(bw, bh, THREE.RGBAFormat, THREE.HalfFloatType, false));
      bw = Math.max(1, Math.floor(bw * 0.5));
      bh = Math.max(1, Math.floor(bh * 0.5));
    }
  }

  private getOrCreateProxy(source: THREE.Material, isWaterSurface: boolean): ProxyEntry {
    const existing = this.proxies.get(source);
    if (existing) return existing;

    const std = source instanceof THREE.MeshStandardMaterial ? source : undefined;
    const isTransparent =
      isWaterSurface || Boolean(source.transparent && (std ? std.opacity < 0.99 : true));
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.sections.gbufferVert!,
      fragmentShader: `${this.sections.postCore!}\n${this.sections.gbufferFrag!}`,
      side: source.side,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      toneMapped: false,
      uniforms: {
        uRoughness: { value: POST_LEGACY_DEFAULTS.roughness },
        uPuddleCoverage: { value: POST_LEGACY_DEFAULTS.puddleCoverage },
        uReflectMask: { value: POST_LEGACY_DEFAULTS.reflectMask },
        uSurfaceWetness: { value: 0 },
        uAlphaTest: { value: 0 },
        uHasMap: { value: 0 },
        uMap: { value: this.fallbackTex },
        uHasRoughnessMap: { value: 0 },
        uRoughnessMap: { value: this.fallbackTex },
        uHasNormalMap: { value: 0 },
        uNormalMap: { value: this.fallbackTex },
        uRippleParams: { value: new THREE.Vector3(0, 0, 0) },
        uRippleTime: { value: 0 },
        uHasEmissiveMap: { value: 0 },
        uEmissiveMap: { value: this.fallbackTex },
        uEmissiveColor: { value: new THREE.Color(0, 0, 0) },
        uEmissiveIntensity: { value: 0 },
        uIsTransparent: { value: isTransparent ? 1 : 0 },
        uStaticAo: { value: POST_LEGACY_DEFAULTS.ao },
        uPomDepthM: { value: 0 },
        uPrevModelMatrix: { value: new THREE.Matrix4() },
        uCurrUnjitteredViewProj: { value: this.currUnjitteredViewProj },
        uPrevViewProj: { value: this.prevUnjitteredViewProj },
        uWindTime: { value: 0 },
        uWindPrevTime: { value: 0 },
        uWindAmp: { value: 0 },
        uWaveHeight: { value: 0 },
        uWaveTime: { value: 0 },
        uWavePrevTime: { value: 0 },
        uIsWater: { value: 0 },
      },
    });
    mat.customProgramCacheKey = () => 'ashfox_post_gbuffer_v2';
    const entry: ProxyEntry = { material: mat, source, isTransparent };
    this.proxies.set(source, entry);
    return entry;
  }

  private syncProxy(
    entry: ProxyEntry,
    mesh: THREE.Mesh,
    isWaterSurface: boolean,
    surfaceWetness: number,
    puddleCoverage: number,
    windTime: number,
    waveTime: number,
    resetMotion: boolean,
  ): void {
    const src = entry.source;
    const u = entry.material.uniforms as Record<string, UniformValue>;
    const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
    const phys = src instanceof THREE.MeshPhysicalMaterial ? src : undefined;
    const ud = src.userData as {
      ashfoxWater?: unknown;
      ashfoxPuddleCoverage?: number;
      ashfoxReflectMask?: number;
      ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number };
      pomDepthM?: number;
      ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
    };
    const isWater =
      isWaterSurface || Boolean(ud.ashfoxWater) || (phys ? phys.transmission > 0.1 : false);
    const hasPackedAtlas = Boolean(
      (src.userData as { ashfoxTerrainArray?: unknown }).ashfoxTerrainArray,
    );
    const rough = std ? std.roughness : readUniformFloat(src, 'roughness', 0.85);
    const puddle =
      typeof ud.ashfoxPuddleCoverage === 'number'
        ? ud.ashfoxPuddleCoverage
        : readUniformFloat(src, 'uAshfoxPuddleCoverage', puddleCoverage);
    const wet = readUniformFloat(src, 'uAshfoxSurfaceWetness', surfaceWetness);
    const reflectMask =
      typeof ud.ashfoxReflectMask === 'number' ? ud.ashfoxReflectMask : isWater ? 1 : 0;

    u.uRoughness!.value = Math.max(
      0.04,
      Math.min(1, isWater ? Math.min(rough, 0.06) : hasPackedAtlas ? Math.max(rough, 0.78) : rough),
    );
    u.uPuddleCoverage!.value = Math.max(0, Math.min(1, puddle));
    u.uSurfaceWetness!.value = Math.max(0, Math.min(1, wet));
    u.uReflectMask!.value = Math.max(0, Math.min(1, reflectMask));
    u.uIsTransparent!.value = entry.isTransparent || isWater ? 1 : 0;
    u.uAlphaTest!.value = std ? std.alphaTest : src.alphaTest;
    u.uStaticAo!.value = std && std.aoMap ? std.aoMapIntensity : 1;
    u.uPomDepthM!.value =
      typeof ud.pomDepthM === 'number' && Number.isFinite(ud.pomDepthM)
        ? Math.max(0, Math.min(0.05, ud.pomDepthM))
        : 0;
    u.uIsWater!.value = isWater ? 1 : 0;
    u.uWindAmp!.value = ud.ashfoxFlora?.windSway ? (ud.ashfoxFlora.swayAmplitude ?? 0.08) : 0;
    u.uWindTime!.value = windTime;
    u.uWindPrevTime!.value = resetMotion ? windTime : this.prevWindTime;
    const prevMat = this.prevModelMatrices.get(mesh);
    const targetPrev = u.uPrevModelMatrix!.value as THREE.Matrix4;
    if (prevMat && !resetMotion) {
      targetPrev.copy(prevMat);
    } else {
      targetPrev.copy(mesh.matrixWorld);
    }

    if (std?.map) {
      u.uHasMap!.value = 1;
      u.uMap!.value = std.map;
    } else {
      u.uHasMap!.value = 0;
      u.uMap!.value = this.fallbackTex;
    }
    if (std?.roughnessMap && !hasPackedAtlas) {
      u.uHasRoughnessMap!.value = 1;
      u.uRoughnessMap!.value = std.roughnessMap;
    } else {
      u.uHasRoughnessMap!.value = 0;
      u.uRoughnessMap!.value = this.fallbackTex;
    }
    const rippleTex = readUniformTexture(src, 'uRippleMap');
    const waveHeight = Math.max(0, readUniformFloat(src, 'uWaveHeight', 0));
    const chop = Math.max(0.25, Math.min(2.5, readUniformFloat(src, 'uChoppiness', 0.35) / 0.35));
    const rippleGain = waveHeight > 0 ? waveHeight * chop : isWater ? 0.25 : 0;
    const rippleParams = u.uRippleParams!.value as THREE.Vector3;
    rippleParams.set(rippleGain, 0, 0);
    const matWaveTime = readUniformFloat(src, 'uTime', waveTime);
    u.uWaveHeight!.value = waveHeight;
    u.uWaveTime!.value = matWaveTime;
    u.uWavePrevTime!.value = resetMotion ? matWaveTime : this.prevWaveTime;
    u.uRippleTime!.value = matWaveTime * Math.max(0, readUniformFloat(src, 'uFlowSpeed', 1));
    if (rippleTex && readUniformFloat(src, 'uHasRippleMap', 0) > 0.5) {
      u.uHasNormalMap!.value = 1;
      u.uNormalMap!.value = rippleTex;
    } else {
      u.uHasNormalMap!.value = 0;
      u.uNormalMap!.value = this.fallbackTex;
    }
    if (std?.emissiveMap) {
      u.uHasEmissiveMap!.value = 1;
      u.uEmissiveMap!.value = std.emissiveMap;
    } else {
      u.uHasEmissiveMap!.value = 0;
      u.uEmissiveMap!.value = this.fallbackTex;
    }

    const col = u.uEmissiveColor!.value as THREE.Color;
    if (ud.ashfoxEmissive?.color && typeof ud.ashfoxEmissive.intensity === 'number') {
      col.setRGB(
        ud.ashfoxEmissive.color[0],
        ud.ashfoxEmissive.color[1],
        ud.ashfoxEmissive.color[2],
      );
      u.uEmissiveIntensity!.value = Math.max(0, ud.ashfoxEmissive.intensity);
    } else if (std) {
      col.copy(std.emissive);
      u.uEmissiveIntensity!.value = Math.max(0, std.emissiveIntensity);
    } else {
      col.setRGB(0, 0, 0);
      u.uEmissiveIntensity!.value = 0;
    }
  }

  private renderGbuffer(
    scene: THREE.Scene,
    camera: THREE.Camera,
    surfaceWetness: number,
    puddleCoverage: number,
    windTime: number,
    waveTime: number,
    resetMotion: boolean,
  ): number {
    this.swappedMeshes.length = 0;
    this.savedMats.length = 0;
    this.hiddenObjects.length = 0;

    const prevBg = scene.background;
    const prevAutoClear = this.renderer.autoClear;
    const prevClearAlpha = this.renderer.getClearAlpha();
    const prevTarget = this.renderer.getRenderTarget();
    this.renderer.getClearColor(this.clearColorTmp);
    let swapped = 0;
    let sceneStateMutated = false;

    try {
      scene.traverse((obj) => {
        if (!obj.visible) return;
        if (obj instanceof THREE.Points || obj instanceof THREE.Line) {
          this.hiddenObjects.push(obj);
          obj.visible = false;
          return;
        }
        if (!(obj instanceof THREE.Mesh)) return;
        const srcMat = obj.material;
        if (Array.isArray(srcMat) || !srcMat.visible) return;
        const isWater = isWorldWaterMesh(obj);
        if (srcMat.depthWrite === false && !isWater) {
          this.hiddenObjects.push(obj);
          obj.visible = false;
          return;
        }
        const proxy = this.getOrCreateProxy(srcMat, isWater);
        this.syncProxy(
          proxy,
          obj,
          isWater,
          surfaceWetness,
          puddleCoverage,
          windTime,
          waveTime,
          resetMotion,
        );
        this.swappedMeshes.push(obj);
        this.savedMats.push(srcMat);
        obj.material = proxy.material;
      });

      sceneStateMutated = true;
      scene.background = null;
      this.renderer.setRenderTarget(this.gbufferTarget!);
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.autoClear = true;
      this.renderer.clear(true, true, false);
      this.renderer.render(scene, camera);
      swapped = this.swappedMeshes.length;
    } finally {
      if (sceneStateMutated) {
        scene.background = prevBg;
        this.renderer.setRenderTarget(prevTarget);
        this.renderer.setClearColor(this.clearColorTmp, prevClearAlpha);
        this.renderer.autoClear = prevAutoClear;
      }
      for (let i = 0; i < this.swappedMeshes.length; i += 1) {
        const mesh = this.swappedMeshes[i]!;
        mesh.material = this.savedMats[i]!;
        let stored = this.prevModelMatrices.get(mesh);
        if (!stored) {
          stored = new THREE.Matrix4();
          this.prevModelMatrices.set(mesh, stored);
        }
        stored.copy(mesh.matrixWorld);
      }
      for (let i = 0; i < this.hiddenObjects.length; i += 1) {
        this.hiddenObjects[i]!.visible = true;
      }
      this.swappedMeshes.length = 0;
      this.savedMats.length = 0;
      this.hiddenObjects.length = 0;
    }
    return swapped;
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
    const readExp = this.exposureRead === 0 ? this.exposureA! : this.exposureB!;
    const writeExp = this.exposureRead === 0 ? this.exposureB! : this.exposureA!;
    let passes = 0;
    const lu = this.lumaInitMat.uniforms as Record<string, UniformValue>;
    lu.uSceneColorTex!.value = sceneColorTex;
    lu.uShaftTex!.value = shaftTex;
    lu.uShaftIntensity!.value = shaftIntensity;
    lu.uUseShafts!.value = useShafts ? 1 : 0;
    lu.uMinLum!.value = aeConfig.minLuminance;
    lu.uMaxLum!.value = aeConfig.maxLuminance;
    lu.uVignetteWeight!.value = aeConfig.vignetteWeight;
    this.drawQuad(this.lumaInitMat, this.lumaMips[0]!);
    passes += 1;

    for (let i = 1; i < this.lumaMips.length; i += 1) {
      const prev = this.lumaMips[i - 1]!;
      const curr = this.lumaMips[i]!;
      const du = this.lumaDownMat.uniforms as Record<string, UniformValue>;
      du.uLumaTex!.value = prev.texture;
      this.texelTmp.set(1 / prev.width, 1 / prev.height);
      this.drawQuad(this.lumaDownMat, curr);
      passes += 1;
    }
    const au = this.lumaAdaptMat.uniforms as Record<string, UniformValue>;
    au.uLumaTex!.value = this.lumaMips[this.lumaMips.length - 1]!.texture;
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
    this.savedLayerObjs.length = 0;
    this.savedLayerMasks.length = 0;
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
    const resized = this.width !== width || this.height !== height;
    const worldChanged =
      producerChanged ||
      (this.lastScene !== undefined && this.lastScene !== scene) ||
      (this.lastWorldKey !== undefined &&
        options?.worldKey !== undefined &&
        this.lastWorldKey !== options.worldKey);
    this.ensureTargets(width, height);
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
      this.historyHasData = false;
      this.taaHistoryHasData = false;
      this.exposureHasData = false;
      this.lastProducers?.onInvalidate();
      producers?.onInvalidate();
    }
    if (!spec.enabled || !useSsr) this.historyHasData = false;
    if (!spec.enabled || !useTaa) this.taaHistoryHasData = false;
    if (!spec.enabled || !useAutoExposure) this.exposureHasData = false;
    const ssrReset = frameReset || !this.historyHasData;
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
      this.waterMeshesTmp.length = 0;
      this.waterSetTmp.clear();
      this.waterMatsTmp.length = 0;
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
            frameReset ? { texture: null, weight: 0 } : producers.consumeSsrHandoff(),
          );
          this.renderer.setRenderTarget(this.sceneTarget!);
          this.renderer.clear(true, true, false);
          ds.presentOpaque(this.renderer);
          this.renderContinuation(scene, camera, false);
        } finally {
          ds.unbindMaterials(this.waterMatsTmp);
        }
      } else {
        this.renderer.setRenderTarget(this.sceneTarget!);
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
      this.waterMeshesTmp.length = 0;
      this.waterSetTmp.clear();
      this.waterMatsTmp.length = 0;
      passesExecuted += 1;

      if (!spec.enabled) {
        const cu = this.compositeMat.uniforms as Record<string, UniformValue>;
        cu.uSceneColorTex!.value = this.sceneTarget!.texture;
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
          width,
          height,
          tier: this.tier,
          transientBytes: 0,
          budgetBytes: 0,
          temporalBytes: 0,
          temporalBudgetBytes: 0,
          gbufferSwaps: 0,
          historyResets: this.historyResets,
          targetAllocations: this.targetAllocations,
          passesExecuted,
          jitterIndex: 0,
          jitterFrames: 0,
          exposureMode: 'manual',
          exposureEv: ev,
          taaActive: false,
        };
      } else {
        // 2. MRT G-buffer pass (depthNormal + material + emissive + unjittered velocity).
        gbufferSwaps = this.renderGbuffer(
          scene,
          camera,
          options?.surfaceWetness ?? 0,
          options?.puddleCoverage ?? 0,
          windTime,
          waveTime,
          resetMotion,
        );
        passesExecuted += 1;

        const dnTex = this.gbufferTarget!.textures[0]!;
        const matTex = this.gbufferTarget!.textures[1]!;
        const emTex = this.gbufferTarget!.textures[2]!;
        const velTex = this.gbufferTarget!.textures[3]!;
        const sw = this.gbufferTarget!.width;
        const sh = this.gbufferTarget!.height;
        this.texelSsr.set(1 / sw, 1 / sh);
        this.texelFull.set(1 / width, 1 / height);
        this.invProjTmp.copy(this.savedCameraInvProj);

        // 3. GTAO + separable edge-aware bilateral filter.
        if (useGtao) {
          const gu = this.gtaoMat.uniforms as Record<string, UniformValue>;
          gu.uDepthNormalTex!.value = dnTex;
          gu.uMaterialTex!.value = matTex;
          gu.uEmissiveTex!.value = emTex;
          gu.uInvProj!.value = this.invProjTmp;
          gu.uDirections!.value = spec.gtaoDirections;
          gu.uSteps!.value = spec.gtaoSteps;
          gu.uRadiusM!.value = spec.gtaoRadiusM;
          gu.uPower!.value = spec.gtaoPower;
          this.drawQuad(this.gtaoMat, this.gtaoA!);

          const bu = this.gtaoBlurMat.uniforms as Record<string, UniformValue>;
          bu.uDepthNormalTex!.value = dnTex;
          bu.uGtaoTex!.value = this.gtaoA!.texture;
          bu.uAxis!.value = this.axisX;
          this.drawQuad(this.gtaoBlurMat, this.gtaoB!);
          bu.uGtaoTex!.value = this.gtaoB!.texture;
          bu.uAxis!.value = this.axisY;
          this.drawQuad(this.gtaoBlurMat, this.gtaoA!);
          passesExecuted += 3;
        }

        // 4. Bounded SSR + motion-reprojected temporal AABB clamped history.
        const readHist = this.historyRead === 0 ? this.historyA! : this.historyB!;
        const writeHist = this.historyRead === 0 ? this.historyB! : this.historyA!;

        if (useSsr) {
          const su = this.ssrMat.uniforms as Record<string, UniformValue>;
          su.uSceneColorTex!.value = this.sceneTarget!.texture;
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
        const litSceneTex: THREE.Texture = this.sceneTarget!.texture;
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
          this.sceneTarget!.depthTexture &&
          !options?.transparent
        ) {
          const halfShaft = sunVis.renderShafts(
            this.renderer,
            camera,
            this.sceneTarget!.depthTexture,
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
        const readTaa = this.taaHistoryRead === 0 ? this.taaHistoryA! : this.taaHistoryB!;
        const writeTaa = this.taaHistoryRead === 0 ? this.taaHistoryB! : this.taaHistoryA!;
        if (useTaa) {
          const tu = this.taaMat.uniforms as Record<string, UniformValue>;
          tu.uSceneColorTex!.value = litSceneTex;
          tu.uTaaHistoryTex!.value = readTaa.texture;
          tu.uDepthNormalTex!.value = dnTex;
          tu.uVelocityTex!.value = velTex;
          tu.uExposureTex!.value = expRes.tex;
          tu.uShaftTex!.value = shaftTex;
          tu.uShaftSigmaM!.value = shaftSigmaM;
          tu.uShaftIntensity!.value = shaftIntensity;
          tu.uCameraFar!.value = camera.far;
          tu.uHistoryValid!.value = taaReset ? 0 : 1;
          tu.uBaseAlpha!.value = camSpec.taaBaseAlpha;
          tu.uUseTaa!.value = 1;
          tu.uUseShafts!.value = useShafts ? 1 : 0;
          this.drawQuad(this.taaMat, writeTaa);
          this.taaHistoryRead = 1 - this.taaHistoryRead;
          this.taaHistoryHasData = true;
          this.frameIndex = (this.frameIndex + 1) % Math.max(1, camSpec.jitterFrames);
          passesExecuted += 1;
        }

        // 7. Selective emissive-only HDR bloom pyramid.
        let bloomResultTex: THREE.Texture = this.fallbackTex;
        if (useBloom && this.bloomDown.length > 0) {
          const eu = this.bloomExtractMat.uniforms as Record<string, UniformValue>;
          eu.uEmissiveTex!.value = emTex;
          eu.uThreshold!.value = spec.bloomThreshold;
          eu.uKnee!.value = spec.bloomKnee;
          this.drawQuad(this.bloomExtractMat, this.bloomDown[0]!);
          passesExecuted += 1;

          for (let i = 1; i < this.bloomDown.length; i += 1) {
            const prev = this.bloomDown[i - 1]!;
            const curr = this.bloomDown[i]!;
            const du = this.bloomDownMat.uniforms as Record<string, UniformValue>;
            du.uSourceTex!.value = prev.texture;
            this.texelTmp.set(1 / prev.width, 1 / prev.height);
            this.drawQuad(this.bloomDownMat, curr);
            passesExecuted += 1;
          }

          let currentTex = this.bloomDown[this.bloomDown.length - 1]!.texture;
          for (let i = this.bloomUp.length - 2; i >= 0; i -= 1) {
            const low = this.bloomDown[i + 1]!;
            const base = this.bloomDown[i]!;
            const out = this.bloomUp[i]!;
            const uu = this.bloomUpMat.uniforms as Record<string, UniformValue>;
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
        const cu = this.compositeMat.uniforms as Record<string, UniformValue>;
        cu.uSceneColorTex!.value = litSceneTex;
        cu.uDepthNormalTex!.value = dnTex;
        cu.uMaterialTex!.value = matTex;
        cu.uEmissiveTex!.value = emTex;
        cu.uGtaoTex!.value = this.gtaoA!.texture;
        cu.uSsrTex!.value = writeHist.texture;
        cu.uBloomTex!.value = bloomResultTex;
        cu.uHistoryTex!.value = readHist.texture;
        cu.uVelocityTex!.value = velTex;
        cu.uTaaTex!.value = writeTaa.texture;
        cu.uExposureTex!.value = expRes.tex;
        cu.uShaftTex!.value = shaftTex;
        cu.uShaftSigmaM!.value = shaftSigmaM;
        cu.uShaftIntensity!.value = shaftIntensity;
        cu.uCameraFar!.value = camera.far;
        cu.uExposureMul!.value = exposureMul;
        cu.uBloomIntensity!.value = spec.bloomIntensity;
        cu.uIndirectShare!.value = options?.indirectShare ?? 0.85;
        cu.uUseGtao!.value = useGtao ? 1 : 0;
        cu.uUseSsr!.value = useSsr ? 1 : 0;
        cu.uUseBloom!.value = useBloom ? 1 : 0;
        cu.uUseAgx!.value = useAgx ? 1 : 0;
        cu.uUseTaa!.value = useTaa ? 1 : 0;
        cu.uUseAutoExposure!.value = useAutoExposure ? 1 : 0;
        cu.uUseShafts!.value = useShafts ? 1 : 0;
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
    this.gtaoMat.dispose();
    this.gtaoBlurMat.dispose();
    this.ssrMat.dispose();
    this.bloomExtractMat.dispose();
    this.bloomDownMat.dispose();
    this.bloomUpMat.dispose();
    this.lumaInitMat.dispose();
    this.lumaDownMat.dispose();
    this.lumaAdaptMat.dispose();
    this.taaMat.dispose();
    this.compositeMat.dispose();
  }
}

export const createPostGraph = (
  renderer: THREE.WebGLRenderer,
  tier: LookQualityTier = 'high',
): AshfoxPostGraph => new AshfoxPostGraph(renderer, tier);
