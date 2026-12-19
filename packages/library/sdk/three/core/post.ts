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
  DEFAULT_POST_PASS_FLAGS,
  POST_CONTRACT_VERSION,
  POST_LEGACY_DEFAULTS,
  POST_QUALITY_TIERS,
  estimatePostTransientBytes,
  shouldResetPostHistory,
  validatePostFrameInput,
  type PostDebugView,
  type PostPassFlags,
} from '../../spec/post';
import postGlsl from '../adapters/v185/shaders/post.glsl';
import { parseGlslSections } from './glslSections';
import { isWorldWaterMesh } from './worldWaterMount';

export interface PostRenderOptions {
  readonly exposureEv?: number;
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
}

export interface PostFrameStats {
  readonly width: number;
  readonly height: number;
  readonly tier: LookQualityTier;
  readonly transientBytes: number;
  readonly budgetBytes: number;
  readonly gbufferSwaps: number;
  readonly historyResets: number;
  readonly targetAllocations: number;
  readonly passesExecuted: number;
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

const createFallbackTex = (): THREE.DataTexture => {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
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
    count: 3,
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
  // Slot 0: depthNormal (RGBA16F), Slot 1: material (RGBA8), Slot 2: emissive (RGBA16F).
  target.textures[0]!.minFilter = THREE.NearestFilter;
  target.textures[0]!.magFilter = THREE.NearestFilter;
  target.textures[1]!.type = THREE.UnsignedByteType;
  target.textures[1]!.minFilter = THREE.NearestFilter;
  target.textures[1]!.magFilter = THREE.NearestFilter;
  target.textures[2]!.minFilter = THREE.LinearFilter;
  target.textures[2]!.magFilter = THREE.LinearFilter;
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

/** Reusable zero-alloc-per-frame Look C post graph for Three.js WebGL2. */
export class AshfoxPostGraph {
  private readonly sections: Record<string, string>;
  private readonly quadGeo: THREE.BufferGeometry;
  private readonly quadScene = new THREE.Scene();
  private readonly quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly quadMesh: THREE.Mesh;
  private readonly fallbackTex: THREE.DataTexture;

  private readonly gtaoMat: THREE.ShaderMaterial;
  private readonly gtaoBlurMat: THREE.ShaderMaterial;
  private readonly ssrMat: THREE.ShaderMaterial;
  private readonly bloomExtractMat: THREE.ShaderMaterial;
  private readonly bloomDownMat: THREE.ShaderMaterial;
  private readonly bloomUpMat: THREE.ShaderMaterial;
  private readonly compositeMat: THREE.ShaderMaterial;

  private sceneTarget?: THREE.WebGLRenderTarget;
  private gbufferTarget?: THREE.WebGLRenderTarget;
  private gtaoA?: THREE.WebGLRenderTarget;
  private gtaoB?: THREE.WebGLRenderTarget;
  private ssrTarget?: THREE.WebGLRenderTarget;
  private historyA?: THREE.WebGLRenderTarget;
  private historyB?: THREE.WebGLRenderTarget;
  private bloomDown: THREE.WebGLRenderTarget[] = [];
  private bloomUp: THREE.WebGLRenderTarget[] = [];

  private width = 0;
  private height = 0;
  private tier: LookQualityTier = 'high';
  private historyRead = 0;
  private historyHasData = false;
  private historyResets = 0;
  private targetAllocations = 0;
  private disposed = false;

  private readonly proxies = new WeakMap<THREE.Material, ProxyEntry>();
  private readonly swappedMeshes: THREE.Mesh[] = [];
  private readonly savedMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly hiddenObjects: THREE.Object3D[] = [];
  private readonly clearColorTmp = new THREE.Color();
  private readonly envHorizonTmp = new THREE.Color(0.28, 0.36, 0.48);
  private readonly envZenithTmp = new THREE.Color(0.08, 0.14, 0.28);
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly texelSsr = new THREE.Vector2();
  private readonly texelTmp = new THREE.Vector2();
  private readonly axisX = new THREE.Vector2(1, 0);
  private readonly axisY = new THREE.Vector2(0, 1);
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
    gbufferSwaps: 0,
    historyResets: 0,
    targetAllocations: 0,
    passesExecuted: 0,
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
    this.fallbackTex = createFallbackTex();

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
    this.compositeMat = makePostPassMaterial(vert, `${core}\n${this.sections.compositeFrag!}`, {
      uSceneColorTex: { value: this.fallbackTex },
      uDepthNormalTex: { value: this.fallbackTex },
      uMaterialTex: { value: this.fallbackTex },
      uEmissiveTex: { value: this.fallbackTex },
      uGtaoTex: { value: this.fallbackTex },
      uSsrTex: { value: this.fallbackTex },
      uBloomTex: { value: this.fallbackTex },
      uHistoryTex: { value: this.fallbackTex },
      uExposureMul: { value: 1 },
      uBloomIntensity: { value: 0.22 },
      uIndirectShare: { value: 0.65 },
      uUseGtao: { value: 1 },
      uUseSsr: { value: 1 },
      uUseBloom: { value: 1 },
      uUseAgx: { value: 1 },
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
    this.releaseTargets();
    this.historyHasData = false;
    this.historyResets += 1;
  }

  resetHistory(): void {
    this.historyHasData = false;
    this.historyResets += 1;
  }

  private releaseTargets(): void {
    this.sceneTarget?.dispose();
    this.gbufferTarget?.dispose();
    this.gtaoA?.dispose();
    this.gtaoB?.dispose();
    this.ssrTarget?.dispose();
    this.historyA?.dispose();
    this.historyB?.dispose();
    for (const t of this.bloomDown) t.dispose();
    for (const t of this.bloomUp) t.dispose();
    this.sceneTarget = undefined;
    this.gbufferTarget = undefined;
    this.gtaoA = undefined;
    this.gtaoB = undefined;
    this.ssrTarget = undefined;
    this.historyA = undefined;
    this.historyB = undefined;
    this.bloomDown = [];
    this.bloomUp = [];
  }

  private ensureTargets(width: number, height: number): void {
    if (this.width === width && this.height === height && this.sceneTarget) return;
    this.releaseTargets();
    this.width = width;
    this.height = height;
    this.historyHasData = false;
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
      fragmentShader: this.sections.gbufferFrag!,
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
      },
    });
    mat.customProgramCacheKey = () => 'ashfox_post_gbuffer_v1';
    const entry: ProxyEntry = { material: mat, source, isTransparent };
    this.proxies.set(source, entry);
    return entry;
  }

  private syncProxy(
    entry: ProxyEntry,
    isWaterSurface: boolean,
    surfaceWetness: number,
    puddleCoverage: number,
  ): void {
    const src = entry.source;
    const u = entry.material.uniforms as Record<string, UniformValue>;
    const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
    const phys = src instanceof THREE.MeshPhysicalMaterial ? src : undefined;
    const ud = src.userData as {
      ashfoxWater?: unknown;
      ashfoxPuddleCoverage?: number;
      ashfoxReflectMask?: number;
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
    u.uRippleTime!.value =
      readUniformFloat(src, 'uTime', 0) * Math.max(0, readUniformFloat(src, 'uFlowSpeed', 1));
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
        this.syncProxy(proxy, isWater, surfaceWetness, puddleCoverage);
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
        this.swappedMeshes[i]!.material = this.savedMats[i]!;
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

    const resized = this.width !== width || this.height !== height;
    this.ensureTargets(width, height);
    const spec = POST_QUALITY_TIERS[this.tier];
    const po = options?.passes;
    const useGtao = po?.gtao ?? DEFAULT_POST_PASS_FLAGS.gtao;
    const useSsr = po?.ssr ?? DEFAULT_POST_PASS_FLAGS.ssr;
    const useBloom = po?.bloom ?? DEFAULT_POST_PASS_FLAGS.bloom;
    const useHistory = po?.history ?? DEFAULT_POST_PASS_FLAGS.history;
    const useAgx = po?.agx ?? DEFAULT_POST_PASS_FLAGS.agx;
    const exposureMul = Math.pow(2, ev);
    const prevToneMapping = this.renderer.toneMapping;
    const prevExposure = this.renderer.toneMappingExposure;

    this.renderer.toneMapping = THREE.NoToneMapping;
    this.renderer.toneMappingExposure = 1;
    let passesExecuted = 0;
    let gbufferSwaps = 0;

    try {
      // 1. Main linear HDR scene pass (preserving alpha for UI/transparent captures).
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
      passesExecuted += 1;

      if (!spec.enabled) {
        const cu = this.compositeMat.uniforms as Record<string, UniformValue>;
        cu.uSceneColorTex!.value = this.sceneTarget!.texture;
        cu.uExposureMul!.value = exposureMul;
        cu.uUseGtao!.value = 0;
        cu.uUseSsr!.value = 0;
        cu.uUseBloom!.value = 0;
        cu.uUseAgx!.value = useAgx ? 1 : 0;
        cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
        this.drawQuad(this.compositeMat, null);
        passesExecuted += 1;
        this.stats = {
          width,
          height,
          tier: this.tier,
          transientBytes: 0,
          budgetBytes: 0,
          gbufferSwaps: 0,
          historyResets: this.historyResets,
          targetAllocations: this.targetAllocations,
          passesExecuted,
        };
        return;
      }

      // 2. MRT G-buffer pass (depthNormal + material + emissive).
      gbufferSwaps = this.renderGbuffer(
        scene,
        camera,
        options?.surfaceWetness ?? 0,
        options?.puddleCoverage ?? 0,
      );
      passesExecuted += 1;

      const dnTex = this.gbufferTarget!.textures[0]!;
      const matTex = this.gbufferTarget!.textures[1]!;
      const emTex = this.gbufferTarget!.textures[2]!;
      const sw = this.gbufferTarget!.width;
      const sh = this.gbufferTarget!.height;
      this.texelSsr.set(1 / sw, 1 / sh);
      this.invProjTmp.copy(camera.projectionMatrixInverse);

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

      // 4. Bounded SSR + temporal AABB clamped history.
      const histReset = shouldResetPostHistory({
        historyValid: options?.historyValid ?? this.historyHasData,
        resized,
        tierChanged: false,
        cameraCut: Boolean(options?.cameraCut),
      });
      if (histReset && this.historyHasData) this.historyResets += 1;
      const readHist = this.historyRead === 0 ? this.historyA! : this.historyB!;
      const writeHist = this.historyRead === 0 ? this.historyB! : this.historyA!;

      if (useSsr) {
        const su = this.ssrMat.uniforms as Record<string, UniformValue>;
        su.uSceneColorTex!.value = this.sceneTarget!.texture;
        su.uDepthNormalTex!.value = dnTex;
        su.uMaterialTex!.value = matTex;
        su.uHistoryTex!.value = readHist.texture;
        (su.uProj!.value as THREE.Matrix4).copy(camera.projectionMatrix);
        su.uInvProj!.value = this.invProjTmp;
        su.uSteps!.value = spec.ssrSteps;
        su.uMaxDistM!.value = spec.ssrMaxDistM;
        su.uHistoryValid!.value = histReset ? 0 : 1;
        su.uHistoryAlpha!.value = spec.historyAlpha;
        su.uUseHistory!.value = useHistory ? 1 : 0;
        if (options?.envHorizon) (su.uEnvHorizon!.value as THREE.Color).copy(options.envHorizon);
        if (options?.envZenith) (su.uEnvZenith!.value as THREE.Color).copy(options.envZenith);
        this.drawQuad(this.ssrMat, writeHist);
        this.historyRead = 1 - this.historyRead;
        this.historyHasData = true;
        passesExecuted += 1;
      }

      // 5. Selective emissive-only HDR bloom pyramid.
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

      // 6. Composite + single AgX tone map + single linear->sRGB encode.
      const cu = this.compositeMat.uniforms as Record<string, UniformValue>;
      cu.uSceneColorTex!.value = this.sceneTarget!.texture;
      cu.uDepthNormalTex!.value = dnTex;
      cu.uMaterialTex!.value = matTex;
      cu.uEmissiveTex!.value = emTex;
      cu.uGtaoTex!.value = this.gtaoA!.texture;
      cu.uSsrTex!.value = writeHist.texture;
      cu.uBloomTex!.value = bloomResultTex;
      cu.uHistoryTex!.value = readHist.texture;
      cu.uExposureMul!.value = exposureMul;
      cu.uBloomIntensity!.value = spec.bloomIntensity;
      cu.uIndirectShare!.value = options?.indirectShare ?? 0.85;
      cu.uUseGtao!.value = useGtao ? 1 : 0;
      cu.uUseSsr!.value = useSsr ? 1 : 0;
      cu.uUseBloom!.value = useBloom ? 1 : 0;
      cu.uUseAgx!.value = useAgx ? 1 : 0;
      cu.uDebugView!.value = DEBUG_VIEW_INDEX[options?.debugView ?? 'final'];
      this.drawQuad(this.compositeMat, null);
      passesExecuted += 1;

      this.stats = {
        width,
        height,
        tier: this.tier,
        transientBytes: estimatePostTransientBytes(width, height, this.tier),
        budgetBytes: spec.transientBudgetMb * 1024 * 1024,
        gbufferSwaps,
        historyResets: this.historyResets,
        targetAllocations: this.targetAllocations,
        passesExecuted,
      };
    } finally {
      this.renderer.setRenderTarget(null);
      this.renderer.toneMapping = prevToneMapping;
      this.renderer.toneMappingExposure = prevExposure;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseTargets();
    this.quadGeo.dispose();
    this.fallbackTex.dispose();
    this.gtaoMat.dispose();
    this.gtaoBlurMat.dispose();
    this.ssrMat.dispose();
    this.bloomExtractMat.dispose();
    this.bloomDownMat.dispose();
    this.bloomUpMat.dispose();
    this.compositeMat.dispose();
  }
}

export const createPostGraph = (
  renderer: THREE.WebGLRenderer,
  tier: LookQualityTier = 'high',
): AshfoxPostGraph => new AshfoxPostGraph(renderer, tier);
