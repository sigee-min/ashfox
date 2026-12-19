/**
 * Shared Phase 2 producer lifecycle, indirect/direct/refraction binding,
 * invalidation, and disposal coordinator owned by Track D (#3066).
 */
import * as THREE from 'three';
import type { LookQualityTier } from '../../../spec/look';
import { threeAdapter, type ThreeCsm } from '../adapter';
import { createPhase2Producers } from './producers';

export interface Phase2VoxelGiProducer {
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly estimatedBytes: number;
  readonly activeBrickCount: () => number;
  readonly getTextures: () => {
    readonly shR: THREE.Texture;
    readonly shG: THREE.Texture;
    readonly shB: THREE.Texture;
    readonly geomOpacity: THREE.DataTexture;
  };
  readonly propagate: () => void;
  readonly setTier: (tier: 'balanced' | 'high' | 'ultra') => void;
  readonly dispose: () => void;
}

export interface Phase2SunCloudInput {
  readonly altitudeM: number;
  readonly coverage: number;
  readonly density: number;
  readonly storm: number;
  readonly clockS: number;
  readonly windScaleX: number;
  readonly windScaleZ: number;
  readonly cloudLayers: number;
}

export interface Phase2SunUniforms {
  readonly uAshfoxSunDepthAtlas: { value: THREE.Texture | null };
  readonly uAshfoxSunVisReady: { value: number };
  readonly uAshfoxSunVisTier: { value: THREE.Vector4 };
  readonly uAshfoxSunVisParams: { value: THREE.Vector4 };
  readonly uAshfoxCascadeOrtho: { value: THREE.Vector4[] };
  readonly uAshfoxCascadeSplits: { value: THREE.Vector4 };
  readonly uAshfoxCloudShadow: { value: THREE.Vector4 };
  readonly uAshfoxCloudWind: { value: THREE.Vector4 };
  readonly uAshfoxSunVisDir: { value: THREE.Vector4 };
  readonly uAshfoxSunVisSunColor: { value: THREE.Color };
  readonly uAshfoxShaftParams: { value: THREE.Vector4 };
}

export interface Phase2SunVisibilityProducer {
  readonly active: boolean;
  readonly uniforms: Phase2SunUniforms;
  readonly hookObject: THREE.Mesh;
  readonly attachToGroup: (group: THREE.Group) => void;
  readonly ensureAtlas: (renderer: THREE.WebGLRenderer, csm: ThreeCsm) => void;
  readonly updateFromAtmosphere: (
    csm: ThreeCsm | null,
    dirtyMask: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    clouds: Phase2SunCloudInput,
    renderer?: THREE.WebGLRenderer,
  ) => void;
  readonly syncCascadeDepth: (
    renderer: THREE.WebGLRenderer,
    csm: ThreeCsm,
    dirtyMask?: number,
  ) => number;
  readonly renderShafts: (
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    depthTexture: THREE.Texture,
    fullWidth: number,
    fullHeight: number,
  ) => THREE.WebGLRenderTarget | null;
  readonly compositeShafts: (
    renderer: THREE.WebGLRenderer,
    destination: THREE.WebGLRenderTarget | null,
    colorTexture: THREE.Texture,
    depthTexture: THREE.Texture,
    intensity?: number,
  ) => void;
  readonly getShaftTarget: () => THREE.WebGLRenderTarget | null;
  readonly getMetrics: () => {
    readonly active: boolean;
    readonly atlasBytes: number;
    readonly shaftBytes: number;
    readonly totalBytes: number;
    readonly depthSyncCount: number;
    readonly shaftRenderCount: number;
    readonly resizes: number;
  };
  readonly dispose: () => void;
}

export interface Phase2WaterSsrHandoff {
  readonly texture: THREE.Texture | null;
  readonly weight?: number;
}

export interface Phase2DepthSurfaceProducer {
  readonly getStats: () => {
    readonly width: number;
    readonly height: number;
    readonly allocations: number;
    readonly captures: number;
    readonly estimatedBytes: number;
    readonly disposed: boolean;
  };
  readonly getTexture: () => THREE.Texture | null;
  readonly getDepthTexture: () => THREE.DepthTexture | null;
  readonly ensureSize: (width: number, height: number) => boolean;
  readonly capture: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ) => void;
  readonly bindMaterials: (
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: Phase2WaterSsrHandoff,
  ) => void;
  readonly unbindMaterials: (materials: readonly THREE.ShaderMaterial[]) => void;
  readonly presentOpaque: (renderer: THREE.WebGLRenderer) => void;
  readonly dispose: () => void;
}

export interface Phase2ProducerFactoryContext {
  readonly root: THREE.Group;
  readonly renderer?: THREE.WebGLRenderer;
  readonly tier: LookQualityTier;
}

export interface Phase2ProducerRuntime {
  readonly ids: readonly string[];
  readonly voxelGi?: Phase2VoxelGiProducer;
  readonly sunVisibility?: Phase2SunVisibilityProducer;
  readonly replaceSunVisibility?: (tier: LookQualityTier) => Phase2SunVisibilityProducer;
  readonly depthSurface?: Phase2DepthSurfaceProducer;
  dispose(): void;
}

interface Phase2GiUniforms {
  readonly uAshfoxGiShR: { value: THREE.Texture | null };
  readonly uAshfoxGiShG: { value: THREE.Texture | null };
  readonly uAshfoxGiShB: { value: THREE.Texture | null };
  readonly uAshfoxGiGeomOpacity: { value: THREE.Texture | null };
  readonly uAshfoxGiSkyVisibility: { value: THREE.Texture | null };
  readonly uAshfoxGiAtlasSize: { value: THREE.Vector2 };
  readonly uAshfoxGiReady: { value: number };
}

export interface Phase2ProducerBundle {
  readonly ids: readonly string[];
  readonly voxelGi?: Phase2VoxelGiProducer;
  readonly sunVisibility?: Phase2SunVisibilityProducer;
  readonly depthSurface?: Phase2DepthSurfaceProducer;
  readonly giUniforms: Phase2GiUniforms;
  readonly isDisposed: () => boolean;
  readonly setTier: (tier: LookQualityTier) => void;
  readonly onInvalidate: () => void;
  readonly updateAtmosphere: (
    csm: ThreeCsm | null,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    clouds: Phase2SunCloudInput,
    renderer?: THREE.WebGLRenderer,
  ) => void;
  readonly syncGi: (scene: THREE.Scene) => void;
  readonly syncSun: (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    csm: ThreeCsm | null,
  ) => void;
  readonly trackWaterMaterials: (materials: readonly THREE.ShaderMaterial[]) => void;
  readonly consumeSsrHandoff: () => Phase2WaterSsrHandoff;
  readonly setSsrHandoff: (texture: THREE.Texture | null, weight?: number) => void;
  readonly dispose: () => void;
}

interface GiHookState {
  __ashfoxGiBound?: boolean;
}

const GI_FRAG_PARS = /* glsl */ `
uniform sampler2D uAshfoxGiShR;
uniform sampler2D uAshfoxGiShG;
uniform sampler2D uAshfoxGiShB;
uniform sampler2D uAshfoxGiGeomOpacity;
uniform sampler2D uAshfoxGiSkyVisibility;
uniform vec2 uAshfoxGiAtlasSize;
uniform float uAshfoxGiReady;
`;

const GI_INDIRECT_BODY = /* glsl */ `
#include <lights_fragment_end>
if (uAshfoxGiReady > 0.5) {
  vec2 ashfoxGiUv = fract((gl_FragCoord.xy + vec2(0.5)) / max(uAshfoxGiAtlasSize, vec2(1.0)));
  vec4 ashfoxGiGeom = texture2D(uAshfoxGiGeomOpacity, ashfoxGiUv);
  float ashfoxGiSkyVis = clamp(texture2D(uAshfoxGiSkyVisibility, ashfoxGiUv).b, 0.0, 1.0);
  float ashfoxGiPass = clamp(1.0 - ashfoxGiGeom.r, 0.0, 1.0);
  vec3 ashfoxGiIrr = max(vec3(
    texture2D(uAshfoxGiShR, ashfoxGiUv).r,
    texture2D(uAshfoxGiShG, ashfoxGiUv).r,
    texture2D(uAshfoxGiShB, ashfoxGiUv).r
  ) * 0.88622693, vec3(0.0));
  reflectedLight.indirectDiffuse += diffuseColor.rgb * ashfoxGiIrr * ashfoxGiSkyVis * ashfoxGiPass;
}
`;

const syncGiUniformMap = (
  target: Record<string, THREE.IUniform>,
  source: Phase2GiUniforms,
): void => {
  if (target.uAshfoxGiShR) target.uAshfoxGiShR.value = source.uAshfoxGiShR.value;
  if (target.uAshfoxGiShG) target.uAshfoxGiShG.value = source.uAshfoxGiShG.value;
  if (target.uAshfoxGiShB) target.uAshfoxGiShB.value = source.uAshfoxGiShB.value;
  if (target.uAshfoxGiGeomOpacity) {
    target.uAshfoxGiGeomOpacity.value = source.uAshfoxGiGeomOpacity.value;
  }
  if (target.uAshfoxGiSkyVisibility) {
    target.uAshfoxGiSkyVisibility.value = source.uAshfoxGiSkyVisibility.value;
  }
  if (target.uAshfoxGiAtlasSize) target.uAshfoxGiAtlasSize.value = source.uAshfoxGiAtlasSize.value;
  if (target.uAshfoxGiReady) target.uAshfoxGiReady.value = source.uAshfoxGiReady.value;
};

const syncSunUniformMap = (
  target: Record<string, THREE.IUniform>,
  source: Phase2SunUniforms,
): void => {
  if (target.uAshfoxSunDepthAtlas) {
    target.uAshfoxSunDepthAtlas.value = source.uAshfoxSunDepthAtlas.value;
  }
  if (target.uAshfoxSunVisReady) target.uAshfoxSunVisReady.value = source.uAshfoxSunVisReady.value;
  if (target.uAshfoxSunVisTier) target.uAshfoxSunVisTier.value = source.uAshfoxSunVisTier.value;
  if (target.uAshfoxSunVisParams) {
    target.uAshfoxSunVisParams.value = source.uAshfoxSunVisParams.value;
  }
  if (target.uAshfoxCascadeOrtho) {
    target.uAshfoxCascadeOrtho.value = source.uAshfoxCascadeOrtho.value;
  }
  if (target.uAshfoxCascadeSplits) {
    target.uAshfoxCascadeSplits.value = source.uAshfoxCascadeSplits.value;
  }
  if (target.uAshfoxCloudShadow) target.uAshfoxCloudShadow.value = source.uAshfoxCloudShadow.value;
  if (target.uAshfoxCloudWind) target.uAshfoxCloudWind.value = source.uAshfoxCloudWind.value;
  if (target.uAshfoxSunVisDir) target.uAshfoxSunVisDir.value = source.uAshfoxSunVisDir.value;
  if (target.uAshfoxSunVisSunColor) {
    target.uAshfoxSunVisSunColor.value = source.uAshfoxSunVisSunColor.value;
  }
  if (target.uAshfoxShaftParams) target.uAshfoxShaftParams.value = source.uAshfoxShaftParams.value;
};

const installGiHook = (mat: THREE.MeshStandardMaterial, uniforms: Phase2GiUniforms): void => {
  const ud = mat.userData as GiHookState;
  if (ud.__ashfoxGiBound) return;
  ud.__ashfoxGiBound = true;
  const hooks = threeAdapter().materialHooks;
  const prior = hooks.read(mat);
  hooks.install(mat, {
    cacheKey: () => `${prior.cacheKey ? prior.cacheKey.call(mat) : ''}|ashfoxGi`,
    compile: (shader, renderer) => {
      if (prior.compile) prior.compile.call(mat, shader, renderer);
      Object.assign(shader.uniforms, uniforms);
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n${GI_FRAG_PARS}`)
        .replace('#include <lights_fragment_end>', GI_INDIRECT_BODY);
    },
  });
  mat.needsUpdate = true;
};

/** Creates the single world-owned Phase 2 producer lifecycle controller. */
export function createPhase2FrameController(
  ctx: Phase2ProducerFactoryContext,
): Phase2ProducerBundle {
  const runtime = createPhase2Producers(ctx);
  const boundWaterMats = new Set<THREE.ShaderMaterial>();
  let disposed = false;
  let lastSsrTex: THREE.Texture | null = null;
  let lastSsrWeight = 0;

  const giUniforms: Phase2GiUniforms = {
    uAshfoxGiShR: { value: null },
    uAshfoxGiShG: { value: null },
    uAshfoxGiShB: { value: null },
    uAshfoxGiGeomOpacity: { value: null },
    uAshfoxGiSkyVisibility: { value: null },
    uAshfoxGiAtlasSize: {
      value: new THREE.Vector2(runtime.voxelGi?.atlasWidth ?? 1, runtime.voxelGi?.atlasHeight ?? 1),
    },
    uAshfoxGiReady: { value: 0 },
  };

  const refreshGiUniforms = (): void => {
    const gi = runtime.voxelGi;
    if (!gi || disposed) {
      giUniforms.uAshfoxGiReady.value = 0;
      giUniforms.uAshfoxGiShR.value = null;
      giUniforms.uAshfoxGiShG.value = null;
      giUniforms.uAshfoxGiShB.value = null;
      giUniforms.uAshfoxGiGeomOpacity.value = null;
      giUniforms.uAshfoxGiSkyVisibility.value = null;
      return;
    }
    const tex = gi.getTextures();
    giUniforms.uAshfoxGiShR.value = tex.shR;
    giUniforms.uAshfoxGiShG.value = tex.shG;
    giUniforms.uAshfoxGiShB.value = tex.shB;
    giUniforms.uAshfoxGiGeomOpacity.value = tex.geomOpacity;
    // PR #3060 packs skyVisibility into geomOpacity.b (single texture, zero extra memory).
    giUniforms.uAshfoxGiSkyVisibility.value = tex.geomOpacity;
    giUniforms.uAshfoxGiAtlasSize.value.set(gi.atlasWidth, gi.atlasHeight);
    giUniforms.uAshfoxGiReady.value = gi.activeBrickCount() > 0 ? 1 : 0;
  };

  const syncGi = (scene: THREE.Scene): void => {
    const gi = runtime.voxelGi;
    if (!gi || disposed) return;
    if (gi.activeBrickCount() > 0) gi.propagate();
    refreshGiUniforms();
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || !mat.visible) continue;
        if (mat instanceof THREE.ShaderMaterial) {
          syncGiUniformMap(mat.uniforms, giUniforms);
        } else if (mat instanceof THREE.MeshStandardMaterial && !mat.transparent) {
          installGiHook(mat, giUniforms);
        }
      }
    });
  };

  const syncSun = (
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    csm: ThreeCsm | null,
  ): void => {
    const sun = runtime.sunVisibility;
    if (!sun || disposed) return;
    if (csm && sun.active) sun.syncCascadeDepth(renderer, csm);
    scene.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh) || obj === sun.hookObject) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (mat instanceof THREE.ShaderMaterial) syncSunUniformMap(mat.uniforms, sun.uniforms);
      }
    });
  };

  const onInvalidate = (): void => {
    lastSsrTex = null;
    lastSsrWeight = 0;
  };

  return {
    ids: runtime.ids,
    get voxelGi() {
      return runtime.voxelGi;
    },
    get sunVisibility() {
      return runtime.sunVisibility;
    },
    get depthSurface() {
      return runtime.depthSurface;
    },
    giUniforms,
    isDisposed: () => disposed,
    setTier(tier) {
      if (disposed) return;
      onInvalidate();
      if (runtime.voxelGi && tier !== 'mobile') runtime.voxelGi.setTier(tier);
      runtime.replaceSunVisibility?.(tier);
    },
    onInvalidate,
    updateAtmosphere(csm, sunDir, sunColor, sunIntensity, clouds, renderer) {
      if (disposed || !runtime.sunVisibility) return;
      runtime.sunVisibility.updateFromAtmosphere(
        csm,
        0b1111,
        sunDir,
        sunColor,
        sunIntensity,
        clouds,
        renderer,
      );
    },
    syncGi,
    syncSun,
    trackWaterMaterials(materials) {
      for (const mat of materials) boundWaterMats.add(mat);
    },
    consumeSsrHandoff: () => ({ texture: lastSsrTex, weight: lastSsrWeight }),
    setSsrHandoff(texture, weight = 1) {
      lastSsrTex = texture;
      lastSsrWeight = texture ? weight : 0;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      onInvalidate();
      refreshGiUniforms();
      if (runtime.depthSurface && boundWaterMats.size > 0) {
        runtime.depthSurface.unbindMaterials([...boundWaterMats]);
      }
      boundWaterMats.clear();
      runtime.dispose();
    },
  };
}
