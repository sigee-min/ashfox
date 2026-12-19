import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import type { WorldAtmosphereWire } from '../../spec/worldManifest';
import { threeAdapter, type ThreeCsm, type ThreeSkyEnvironmentBaker } from './adapter';
import { getWorldLighting } from './worldLights';
import { WorldCascades } from './worldCascades';
import { WorldFrameClock } from './worldFrame';
import {
  WORLD_SCENE_ENV_BASE,
  blendRainMistInto,
  clamp01,
  computeCsmSplits,
  computeGradeTint,
  computeStageEmissiveGain,
  computeWorldStageParams,
  evalPhysicalSkyHorizonBasis,
  resolveWorldAtmoStage,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import type {
  AshfoxWetnessUniforms,
  AshfoxWorldAtmosphere,
  AshfoxWorldCameraSpawn,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import { createWorldMaterialStore } from './worldAtmoMaterials';
import { createWorldShoreStore } from './worldShore';
import { bindWorldRootPom } from './worldWaterPom';
import { findEntityWetExposureOwner } from './worldWetExposure';
import { collectRootMeshes } from './helpers';

const SKY_LUT_WIDTH = 128;
const SKY_LUT_HEIGHT = 64;
const SKY_LUT_VERT = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

interface SkyLutUniformSource {
  readonly uSunDir: { value: THREE.Vector3 };
  readonly uSunColor: { value: THREE.Color };
  readonly uZenith: { value: THREE.Color };
  readonly uHorizon: { value: THREE.Color };
  readonly uMieHalo: { value: number };
  readonly uAlpenglow: { value: number };
  readonly uSkyLut: { value: THREE.Texture | null };
  readonly uHasSkyLut: { value: number };
}

function skyLutOpticalKey(u: SkyLutUniformSource): string {
  const s = u.uSunDir.value;
  const sc = u.uSunColor.value;
  const z = u.uZenith.value;
  const h = u.uHorizon.value;
  return `${s.x},${s.y},${s.z}|${sc.r},${sc.g},${sc.b}|${z.r},${z.g},${z.b}|${h.r},${h.g},${h.b}|${u.uMieHalo.value}|${u.uAlpenglow.value}`;
}

/** Reusable 128x64 equirectangular physical-sky scattering LUT; re-bakes only on input/stage change or context restore. */
function createWorldSkyLut(skyU: SkyLutUniformSource) {
  let target: THREE.WebGLRenderTarget | null = null;
  let lutScene: THREE.Scene | null = null;
  let lutCam: THREE.OrthographicCamera | null = null;
  let geo: THREE.PlaneGeometry | null = null;
  let mat: THREE.ShaderMaterial | null = null;
  let boundRenderer: THREE.WebGLRenderer | null = null;
  let lastKey: string | null = null;
  let contextDirty = false;
  const onContextRestored = (): void => {
    contextDirty = true;
    lastKey = null;
  };
  const detachRenderer = (): void => {
    boundRenderer?.domElement?.removeEventListener('webglcontextrestored', onContextRestored);
    boundRenderer = null;
  };
  const ensureResources = (renderer: THREE.WebGLRenderer): void => {
    if (boundRenderer !== renderer) {
      detachRenderer();
      boundRenderer = renderer;
      renderer.domElement?.addEventListener('webglcontextrestored', onContextRestored);
    }
    if (target && lutScene && lutCam && mat && geo) return;
    target = new THREE.WebGLRenderTarget(SKY_LUT_WIDTH, SKY_LUT_HEIGHT, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      colorSpace: THREE.LinearSRGBColorSpace,
    });
    target.texture.name = 'ashfoxWorldSkyLut';
    geo = new THREE.PlaneGeometry(2, 2);
    mat = new THREE.ShaderMaterial({
      name: 'world_sky_lut_bake',
      defines: { ASHFOX_SKY_LUT_BAKE: 1 },
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
      uniforms: {
        uSunDir: skyU.uSunDir,
        uSunColor: skyU.uSunColor,
        uZenith: skyU.uZenith,
        uHorizon: skyU.uHorizon,
        uMieHalo: skyU.uMieHalo,
        uAlpenglow: skyU.uAlpenglow,
        uSkyLut: { value: null },
        uHasSkyLut: { value: 0 },
      },
      vertexShader: SKY_LUT_VERT,
      fragmentShader: threeAdapter().shaders.worldSkyFrag,
    });
    const quad = new THREE.Mesh(geo, mat);
    quad.frustumCulled = false;
    lutScene = new THREE.Scene();
    lutScene.add(quad);
    lutCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  };
  const bake = (renderer: THREE.WebGLRenderer, force = false): void => {
    const key = skyLutOpticalKey(skyU);
    if (!force && !contextDirty && lastKey === key && target) {
      skyU.uSkyLut.value = target.texture;
      skyU.uHasSkyLut.value = 1;
      return;
    }
    ensureResources(renderer);
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevAutoClear = renderer.autoClear;
    try {
      renderer.autoClear = false;
      renderer.setRenderTarget(target);
      renderer.render(lutScene!, lutCam!);
      lastKey = key;
      contextDirty = false;
      skyU.uSkyLut.value = target!.texture;
      skyU.uHasSkyLut.value = 1;
    } finally {
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
  };
  return {
    get texture(): THREE.Texture | null {
      return target?.texture ?? null;
    },
    get needsRestore(): boolean {
      return contextDirty;
    },
    ensureBaked: (renderer: THREE.WebGLRenderer, force = false): void => bake(renderer, force),
    invalidate: (): void => {
      lastKey = null;
    },
    dispose(): void {
      detachRenderer();
      skyU.uSkyLut.value = null;
      skyU.uHasSkyLut.value = 0;
      target?.dispose();
      target = null;
      mat?.dispose();
      mat = null;
      geo?.dispose();
      geo = null;
      lutScene = null;
      lutCam = null;
      lastKey = null;
      contextDirty = false;
    },
  };
}

function isDedicatedCanopyMesh(mesh: THREE.Mesh): boolean {
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'canopy_mist') {
      return true;
    }
  }
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m && m.name === 'world_canopy');
}

const scaleColor = (c: THREE.Color, v: THREE.Vector3): THREE.Color =>
  c.setRGB(c.r * v.x, c.g * v.y, c.b * v.z);
const setSrgbBytes = (c: THREE.Color, rgb: readonly [number, number, number]): THREE.Color =>
  c.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);

const SKY_ZENITH_SCALE = 0.94;
const SKY_GROUND_SCALE = 0.55;
const CSM_LIGHT_FAR = 900;
const CSM_LIGHT_MARGIN = 120;
const CSM_SHADOW_BIAS = -0.00035;
const CSM_SHADOW_NORMAL_BIAS = 0.045;
const CSM_SHADOW_RADIUS = 2.0;
const SUN_DAY_BASE = 2.97;
const SUN_VIS_MAX_CASCADES = 4;
const SUN_VIS_DEFAULT_ANGULAR_RADIUS_RAD = 0.00465;
const SUN_VIS_MAX_PENUMBRA_M = 2.5;
const SUN_VIS_MIN_PENUMBRA_TEXELS = 0.65;
const SUN_VIS_SHAFT_EXTINCTION = 0.008;
const SUN_VIS_SHAFT_ANISOTROPY_G = 0.72;
const SUN_VIS_SHAFT_MAX_DIST_M = 140;
const SUN_VIS_DEPTH_REJECT_SIGMA_M = 0.35;

const SUN_VIS_TIER_BUDGETS: Readonly<
  Record<LookQualityTier, readonly [number, number, number, number, number]>
> = Object.freeze({
  // [blockerTaps, filterTaps, shaftSteps, maxPenumbraTexels, cloudLayers]
  balanced: [4, 8, 8, 6, 2],
  high: [8, 12, 12, 8, 2],
  ultra: [12, 16, 16, 12, 3],
  mobile: [0, 0, 0, 0, 1],
});

function createSunDepthUniforms(tier: LookQualityTier) {
  const [blockerTaps, filterTaps, shaftSteps, maxPenTexels, cloudLayers] =
    SUN_VIS_TIER_BUDGETS[tier];
  return {
    cloudLayers,
    uniforms: {
      uAshfoxSunDepthAtlas: { value: null as THREE.Texture | null },
      uAshfoxSunVisReady: { value: 0 },
      uAshfoxSunVisTier: { value: new THREE.Vector4(blockerTaps, filterTaps, shaftSteps, 1) },
      uAshfoxSunVisParams: {
        value: new THREE.Vector4(
          SUN_VIS_DEFAULT_ANGULAR_RADIUS_RAD,
          SUN_VIS_MAX_PENUMBRA_M,
          SUN_VIS_MIN_PENUMBRA_TEXELS,
          maxPenTexels,
        ),
      },
      uAshfoxCascadeOrtho: {
        value: Array.from(
          { length: SUN_VIS_MAX_CASCADES },
          () => new THREE.Vector4(40, 40, 0.5, 400),
        ),
      },
      uAshfoxCascadeSplits: { value: new THREE.Vector4(32, 90, 160, 220) },
      uAshfoxCloudShadow: { value: new THREE.Vector4(220, 0, 0, 0) },
      uAshfoxCloudWind: { value: new THREE.Vector4(1, 1, 0, cloudLayers) },
      uAshfoxSunVisDir: { value: new THREE.Vector4(0, 1, 0, 1) },
      uAshfoxSunVisSunColor: { value: new THREE.Color(1, 1, 1) },
      uAshfoxShaftParams: {
        value: new THREE.Vector4(
          SUN_VIS_SHAFT_EXTINCTION,
          SUN_VIS_SHAFT_ANISOTROPY_G,
          SUN_VIS_SHAFT_MAX_DIST_M,
          SUN_VIS_DEPTH_REJECT_SIGMA_M,
        ),
      },
    },
  };
}

/** Preallocated non-compare raw cascade depth atlas for linear PCSS blocker search. */
function createSunDepthAtlas(tier: LookQualityTier) {
  const active = tier !== 'mobile';
  const { uniforms, cloudLayers } = createSunDepthUniforms(tier);
  let atlasTarget: THREE.WebGLRenderTarget | null = null;
  let atlasFbo: WebGLFramebuffer | null = null;
  let atlasTileSize = 0;
  let atlasCascades = 0;
  let boundRenderer: THREE.WebGLRenderer | null = null;
  let syncedOnce = false;
  let pendingDirtyMask = 0b1111;
  let lastCsm: ThreeCsm | null = null;
  const syncedMaps: (THREE.RenderTarget | null)[] = Array.from(
    { length: SUN_VIS_MAX_CASCADES },
    () => null,
  );
  const verifiedSrcMaps = new WeakSet<THREE.RenderTarget>();
  const syncGeo = new THREE.BufferGeometry();
  syncGeo.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([0, 0, 0, 0, 0, 0, 0, 0, 0]), 3),
  );
  syncGeo.setDrawRange(0, 0);
  const syncMat = new THREE.MeshBasicMaterial({
    colorWrite: false,
    depthWrite: false,
    depthTest: false,
  });
  const hook = new THREE.Mesh(syncGeo, syncMat);
  hook.name = 'ashfoxSunDepthSync';
  hook.frustumCulled = false;
  hook.castShadow = false;
  hook.receiveShadow = false;
  hook.renderOrder = -1000;
  hook.userData = { ashfoxRole: 'vfx' };
  hook.visible = active;

  const disposeAtlas = (): void => {
    uniforms.uAshfoxSunDepthAtlas.value = null;
    uniforms.uAshfoxSunVisReady.value = 0;
    atlasTarget?.depthTexture?.dispose();
    atlasTarget?.dispose();
    atlasTarget = null;
    atlasFbo = null;
    atlasTileSize = 0;
    atlasCascades = 0;
    syncedOnce = false;
    syncedMaps.fill(null);
  };

  const ensureAtlas = (renderer: THREE.WebGLRenderer, csm: ThreeCsm): void => {
    if (!active) return;
    const cascades = Math.min(SUN_VIS_MAX_CASCADES, Math.max(1, csm.lights.length));
    const tileSize = Math.max(128, Math.floor(csm.shadowMapSize * 0.5));
    if (
      atlasTarget &&
      boundRenderer === renderer &&
      atlasTileSize === tileSize &&
      atlasCascades === cascades
    ) {
      return;
    }
    disposeAtlas();
    boundRenderer = renderer;
    atlasTileSize = tileSize;
    atlasCascades = cascades;
    const depthTex = new THREE.DepthTexture(tileSize * cascades, tileSize, THREE.UnsignedIntType);
    depthTex.name = 'ashfoxSunDepthAtlas';
    depthTex.format = THREE.DepthFormat;
    depthTex.compareFunction = null;
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    atlasTarget = new THREE.WebGLRenderTarget(tileSize * cascades, tileSize, {
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
      depthTexture: depthTex,
    });
    const gl = renderer.getContext() as WebGL2RenderingContext;
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    try {
      renderer.setRenderTarget(atlasTarget);
      atlasFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) atlasFbo = null;
      else gl.clearBufferfv(gl.DEPTH, 0, [1.0]);
    } finally {
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    uniforms.uAshfoxSunDepthAtlas.value = depthTex;
    uniforms.uAshfoxSunVisTier.value.w = cascades;
    pendingDirtyMask = (1 << cascades) - 1;
  };

  const syncDepth = (renderer: THREE.WebGLRenderer, csm: ThreeCsm, dirtyMask: number): void => {
    if (!active) return;
    ensureAtlas(renderer, csm);
    if (!atlasFbo || !atlasTarget) return;
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (typeof gl.blitFramebuffer !== 'function') return;
    const count = Math.min(SUN_VIS_MAX_CASCADES, csm.lights.length, atlasCascades);
    let synced = 0;
    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    try {
      for (let i = 0; i < count; i++) {
        const srcMap = csm.lights[i]!.shadow.map;
        if (!(srcMap instanceof THREE.WebGLRenderTarget)) continue;
        if (syncedOnce && syncedMaps[i] === srcMap && (dirtyMask & (1 << i)) === 0) continue;
        renderer.setRenderTarget(srcMap);
        const srcFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
        if (!srcFbo) continue;
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, srcFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, atlasFbo);
        let ready = verifiedSrcMaps.has(srcMap);
        if (!ready) {
          ready = gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
          if (ready) verifiedSrcMaps.add(srcMap);
        }
        if (ready) {
          const dstX = i * atlasTileSize;
          gl.blitFramebuffer(
            0,
            0,
            srcMap.width,
            srcMap.height,
            dstX,
            0,
            dstX + atlasTileSize,
            atlasTileSize,
            gl.DEPTH_BUFFER_BIT,
            gl.NEAREST,
          );
          syncedMaps[i] = srcMap;
          synced += 1;
        }
      }
    } finally {
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prevRead);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, prevDraw);
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
    }
    if (synced > 0) {
      syncedOnce = true;
      uniforms.uAshfoxSunVisReady.value = 1;
    }
  };

  hook.onBeforeRender = (r) => {
    if (!active || !lastCsm) return;
    syncDepth(r, lastCsm, pendingDirtyMask);
    pendingDirtyMask = 0;
  };

  const updateUniforms = (
    csm: ThreeCsm | null,
    dirtyMask: number,
    sunDir: THREE.Vector3,
    sunColor: THREE.Color,
    sunIntensity: number,
    altM: number,
    cover: number,
    density: number,
    storm: number,
    clockS: number,
    windBoost: number,
    renderer?: THREE.WebGLRenderer,
  ): void => {
    lastCsm = csm;
    uniforms.uAshfoxCloudShadow.value.set(altM, cover, density, clockS);
    uniforms.uAshfoxCloudWind.value.set(windBoost, windBoost, storm, cloudLayers);
    const daylightGate = Math.min(1, Math.max(0, (sunDir.y + 0.04) / 0.16));
    uniforms.uAshfoxSunVisDir.value.set(sunDir.x, sunDir.y, sunDir.z, daylightGate);
    uniforms.uAshfoxSunVisSunColor.value.copy(sunColor).multiplyScalar(Math.max(0, sunIntensity));
    if (!active || !csm) return;
    if (renderer) ensureAtlas(renderer, csm);
    const count = Math.min(SUN_VIS_MAX_CASCADES, csm.lights.length);
    uniforms.uAshfoxSunVisTier.value.w = count;
    const splits = uniforms.uAshfoxCascadeSplits.value;
    const s = [splits.x, splits.y, splits.z, splits.w];
    for (let i = 0; i < count; i++) {
      const cam = csm.lights[i]!.shadow.camera;
      uniforms.uAshfoxCascadeOrtho.value[i]!.set(
        Math.abs(cam.right - cam.left),
        Math.abs(cam.top - cam.bottom),
        cam.near,
        cam.far,
      );
      const frac = csm.breaks[i];
      if (typeof frac === 'number') s[i] = frac * csm.maxFar;
    }
    splits.set(s[0]!, s[1]!, s[2]!, s[3]!);
    pendingDirtyMask |= dirtyMask | (syncedOnce ? 0 : (1 << count) - 1);
  };

  return {
    uniforms,
    cloudLayers,
    attachToGroup(group: THREE.Group): void {
      if (hook.parent !== group) group.add(hook);
    },
    ensureAtlas,
    update: updateUniforms,
    dispose(): void {
      disposeAtlas();
      hook.removeFromParent();
      syncGeo.dispose();
      syncMat.dispose();
      lastCsm = null;
      boundRenderer = null;
    },
  };
}
export interface AshfoxAerialUniforms {
  readonly uAerialHorizonBase: { value: THREE.Vector3 };
  readonly uAerialHorizonRayleigh: { value: THREE.Vector3 };
  readonly uAerialHorizonMie: { value: THREE.Vector3 };
  readonly uAerialUpperRayleigh: { value: THREE.Vector3 };
  readonly uAerialSunDir: { value: THREE.Vector3 };
  readonly uAerialFogDensity: { value: number };
  readonly uAerialHeightFalloff: { value: number };
  readonly uAerialRefY: { value: number };
  readonly uAerialMistAltitude: { value: number };
  readonly uAerialMistDensity: { value: number };
  readonly uCameraSubterraneanFactor: { value: number };
  readonly uAshfoxUnderwater: { value: number };
  readonly uAshfoxUnderwaterDensity: { value: number };
  readonly uAshfoxUnderwaterTint: { value: THREE.Vector3 };
}

interface AshfoxLightBakeUniforms {
  readonly uAshfoxBlockLightColor: { value: THREE.Color };
  readonly uAshfoxBlockLightGain: { value: number };
  readonly uAshfoxStageLightScale: { value: number };
}

function syncAerialHorizonBasis(
  a: AshfoxAerialUniforms,
  sunY: number,
  sun: THREE.Color,
  zen: THREE.Color,
  hor: THREE.Color,
  mie: number,
  alp: number,
): void {
  const b = evalPhysicalSkyHorizonBasis(
    sunY,
    [sun.r, sun.g, sun.b],
    [zen.r, zen.g, zen.b],
    [hor.r, hor.g, hor.b],
    mie,
    alp,
  );
  a.uAerialHorizonBase.value.set(...b[0]);
  a.uAerialHorizonRayleigh.value.set(...b[1]);
  a.uAerialHorizonMie.value.set(...b[2]);
  a.uAerialUpperRayleigh.value.set(...b[3]);
}

const uVal = <T>(value: T): { value: T } => ({ value });

export function createAerialUniforms(t: AtmoTuningSpec): AshfoxAerialUniforms {
  const sunDir = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  const a: AshfoxAerialUniforms = {
    uAerialHorizonBase: uVal(new THREE.Vector3()),
    uAerialHorizonRayleigh: uVal(new THREE.Vector3()),
    uAerialHorizonMie: uVal(new THREE.Vector3()),
    uAerialUpperRayleigh: uVal(new THREE.Vector3()),
    uAerialSunDir: uVal(sunDir),
    uAerialFogDensity: uVal(t.fallbackFogDensity),
    uAerialHeightFalloff: uVal(t.defaultFogHeightFalloff),
    uAerialRefY: uVal(0),
    uAerialMistAltitude: uVal(0),
    uAerialMistDensity: uVal(0),
    uCameraSubterraneanFactor: uVal(0),
    uAshfoxUnderwater: uVal(0),
    uAshfoxUnderwaterDensity: uVal(0),
    uAshfoxUnderwaterTint: uVal(new THREE.Vector3(...WORLD_WATER_TUNING.underwaterTint)),
  };
  syncAerialHorizonBasis(
    a,
    sunDir.y,
    new THREE.Color(1, 0.96, 0.88),
    new THREE.Color(t.fallbackSkyColor),
    new THREE.Color(t.fallbackHorizonColor),
    t.defaultMieHalo,
    t.defaultAlpenglow,
  );
  return a;
}

function syncWetnessUniforms(wu: AshfoxWetnessUniforms, ctrl: WetnessController): void {
  const st = ctrl.getState();
  wu.uAshfoxSnowIntensity.value = ctrl.getSnowIntensity();
  wu.uAshfoxRainIntensity.value = st.rainIntensity;
  wu.uAshfoxSurfaceWetness.value = st.surfaceWetness;
  wu.uAshfoxPuddleCoverage.value = st.puddleCoverage;
  wu.uAshfoxRippleTime.value = ctrl.getRippleTime();
  wu.uAshfoxWetRipple.value.y = ctrl.getRippleRate();
}

/** Independent stills use the same shadow bounds as a newly constructed CSM. */
function setStillCamera(csm: ThreeCsm, camera: THREE.Camera, lastProjection: THREE.Matrix4): void {
  const projectionChanged = !lastProjection.equals(camera.projectionMatrix);
  csm.camera = camera;
  if (!projectionChanged) return;
  // Three's CSM constructs its frusta before fade is enabled. Match that initial capture
  // footprint while updating the already-bound shaders with the new projection uniforms.
  const fade = csm.fade;
  csm.fade = false;
  csm.updateFrustums();
  const bounds = csm.lights.map(({ shadow: { camera: c } }) => [c.left, c.right, c.top, c.bottom]);
  csm.fade = fade;
  csm.updateFrustums();
  csm.lights.forEach(({ shadow: { camera: c } }, i) => {
    [c.left, c.right, c.top, c.bottom] = bounds[i]!;
    c.updateProjectionMatrix();
  });
  lastProjection.copy(camera.projectionMatrix);
}

interface WorldAtmoMeta {
  readonly seaLevel?: number;
  readonly atmosphere?: WorldAtmosphereWire;
  readonly cameraSpawn?: AshfoxWorldCameraSpawn;
  readonly worldState?: AshfoxWorldStateMeta;
}

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: {
    readonly tuning?: AtmoTuningSpec;
    readonly waterTuning?: WaterTuningSpec;
    readonly wetnessTuning?: WetnessTuningSpec;
    readonly wetnessController?: WetnessController;
    readonly quality?: LookQualityTier;
  },
): AshfoxWorldAtmosphere {
  const tuning = options?.tuning ?? WORLD_ATMO_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  const aerial = createAerialUniforms(tuning);
  const sunVis = createSunDepthAtlas(tier);
  const worldMaterialAerial = { ...aerial, ...sunVis.uniforms };
  const skyU = {
    uZenith: uVal(new THREE.Color(tuning.fallbackSkyColor)),
    uHorizon: uVal(new THREE.Color(tuning.fallbackHorizonColor)),
    uHaze: uVal(new THREE.Color(tuning.fallbackFogColor)),
    uGround: uVal(new THREE.Color(tuning.hemiGroundCoolHex)),
    uSunDir: uVal(new THREE.Vector3(0, 1, 0)),
    uSunColor: uVal(new THREE.Color('#fff5e4')),
    uTime: new WorldFrameClock(),
    uCloudCover: uVal(tuning.defaultCloudCoverage),
    uCloudAltitude: uVal(tuning.defaultCloudAltitude),
    uCloudDensity: uVal(tuning.defaultCloudDensity),
    uCloudContrast: uVal(tuning.defaultCloudContrast),
    uCloudLayers: uVal(qualitySpec.cloudLayers),
    uMieHalo: uVal(tuning.defaultMieHalo),
    uAlpenglow: uVal(tuning.defaultAlpenglow),
    uGradeCool: uVal(new THREE.Vector3(1, 1, 1)),
    uGradeWarm: uVal(new THREE.Vector3(1, 1, 1)),
    uRainHaze: uVal(0),
    uAshfoxUnderwater: aerial.uAshfoxUnderwater,
    uAshfoxUnderwaterTint: aerial.uAshfoxUnderwaterTint,
    uSkyLut: uVal<THREE.Texture | null>(null),
    uHasSkyLut: uVal(0),
  };
  const skyLut = createWorldSkyLut(skyU);
  const skyMat = new THREE.ShaderMaterial({
    name: 'world_sky',
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    fog: false,
    uniforms: skyU,
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 32, 16), skyMat);
  sky.name = 'ashfoxWorldSky';
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  const hemi = new THREE.HemisphereLight('#bcd6f5', tuning.hemiGroundCoolHex, tuning.hemiDayBase);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  sunVis.attachToGroup(group);
  group.visible = false;
  scene.add(group);
  const wTune = options?.wetnessTuning ?? WETNESS_TUNING;
  const ownsWetness = !options?.wetnessController;
  const wetness = options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE);
  const shore = createWorldShoreStore();
  const wetnessUniforms: AshfoxWetnessUniforms = {
    uAshfoxSnowIntensity: uVal(0),
    uAshfoxRainIntensity: uVal(0),
    uAshfoxSurfaceWetness: uVal(0),
    uAshfoxPuddleCoverage: uVal(0),
    uAshfoxRippleTime: uVal(0),
    uAshfoxShoreMap: uVal(shore.emptyTexture),
    uAshfoxShoreBounds: uVal(new THREE.Vector4(0, 0, 0, 0)),
    uAshfoxShoreRange: uVal(new THREE.Vector4(0, 1, 0, 0)),
    uAshfoxWetTuning: uVal(
      new THREE.Vector4(
        wTune.porosityDarkening,
        wTune.roughnessDrop,
        wTune.minWetRoughness,
        wTune.normalFlatten,
      ),
    ),
    uAshfoxWetRipple: uVal(
      new THREE.Vector4(
        wTune.rippleFrequency,
        wTune.rippleSpeed,
        wTune.verticalSheenGain,
        wTune.skyExposureDryCutoff,
      ),
    ),
  };
  syncWetnessUniforms(wetnessUniforms, wetness);
  const lightBake: AshfoxLightBakeUniforms = {
    uAshfoxBlockLightColor: uVal(new THREE.Color('#ffc27a')),
    uAshfoxBlockLightGain: uVal(0),
    uAshfoxStageLightScale: uVal(1),
  };
  const materials = createWorldMaterialStore(worldMaterialAerial, wetnessUniforms, lightBake);
  const readMeta = (): WorldAtmoMeta | undefined =>
    (worldRoot?.userData as { worldMeta?: WorldAtmoMeta } | undefined)?.worldMeta;
  const sceneUd = scene.userData as {
    __ashfoxStage?: string;
    __ashfoxAtmosphereProfile?: boolean;
    __ashfoxAerial?: AshfoxAerialUniforms;
  };
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const skyIrradiance = new THREE.Color('#91b9e4');
  const waterSkyColor = new THREE.Color(tuning.fallbackSkyColor);
  const waterHorizonColor = new THREE.Color(tuning.fallbackHorizonColor);
  const gradeHorizon = new THREE.Vector3(1, 1, 1);
  const gradeMie = new THREE.Vector3(1, 1, 1);
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = new THREE.Color('#7a8a52');
  let stageDaylight = 1;
  const fillColor = new THREE.Color();
  const neutralFill = new THREE.Color(0xffffff);
  const nightSkyFill = new THREE.Color(tuning.nightSkyFillHex);
  const nightBounceFill = new THREE.Color(tuning.nightBounceFillHex);
  let csm: ThreeCsm | null = null;
  const csmProjection = new THREE.Matrix4();
  let sunLight: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  let fog: THREE.FogExp2 | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let envBaker: ThreeSkyEnvironmentBaker | null = null;
  let lastBakedKey: string | null = null;
  let pendingBake = false;
  let savedState: {
    env: THREE.Texture | null;
    envIntensity: number;
    bg: THREE.Scene['background'];
    fog: THREE.Scene['fog'];
    exposure: number | null;
  } | null = null;
  let lastAppliedEv: number | undefined;
  const syncExposure = (): void => {
    const meta = readMeta();
    const ev = meta?.cameraSpawn?.camera?.exposure.targetEv ?? meta?.atmosphere?.exposureEv;
    if (renderer && ev !== undefined && ev !== lastAppliedEv) {
      renderer.toneMappingExposure = 2 ** ev;
      lastAppliedEv = ev;
    }
  };
  let worldRoot: THREE.Object3D | null = null;
  let sunIntensity = SUN_DAY_BASE;
  let environmentIntensity = WORLD_SCENE_ENV_BASE;
  const cascades = new WorldCascades();
  const syncSunVisibility = (): void => {
    const wet = wetness.getState();
    sunVis.update(
      csm,
      cascades.getDirtyMask(),
      sunDir,
      sunColor,
      sunIntensity,
      skyU.uCloudAltitude.value,
      skyU.uCloudCover.value,
      skyU.uCloudDensity.value,
      skyU.uRainHaze.value,
      skyU.uTime.value,
      1 + wet.rainIntensity * 2,
      renderer,
    );
  };
  const clearEnvBake = (pending: boolean, disposeBaker = false): void => {
    envRT?.dispose();
    envRT = null;
    if (disposeBaker) {
      envBaker?.dispose();
      envBaker = null;
    }
    lastBakedKey = null;
    pendingBake = pending;
  };

  const bakeEnvironment = (force = false): void => {
    if (!renderer) return;
    // Capture the effective shader inputs and look bounce tints, not the stage label or weather fog.
    // Cloud animation is frozen at a deterministic time in every environment bake.
    const key = JSON.stringify([
      ...Object.entries(skyMat.uniforms)
        .filter(
          ([name]) =>
            name !== 'uTime' && name !== 'uRainHaze' && name !== 'uSkyLut' && name !== 'uHasSkyLut',
        )
        .map(([name, { value }]) => [
          name,
          value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
        ]),
      ['skyBounce', skyBounceColor.toArray()],
      ['groundBounce', groundBounceColor.toArray()],
    ]);
    if (!force && lastBakedKey === key && envRT) {
      pendingBake = false;
      return;
    }
    envRT?.dispose();
    envRT = null;
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(sky.geometry, skyMat);
    envSky.scale.setScalar(10 / tuning.skyRadius);
    envScene.add(envSky);
    const savedTime = skyU.uTime.value;
    const savedZenith = skyU.uZenith.value.clone();
    const savedGround = skyU.uGround.value.clone();
    const savedHasLut = skyU.uHasSkyLut.value;
    try {
      skyU.uTime.value = 0;
      skyU.uZenith.value.lerp(skyBounceColor, 0.35);
      skyU.uGround.value.lerp(groundBounceColor, 0.45);
      skyU.uHasSkyLut.value = 0;
      envBaker ??= threeAdapter().materialHooks.createSkyEnvironmentBaker(renderer);
      envRT = envBaker.bake(envScene);
      lastBakedKey = key;
      pendingBake = false;
    } finally {
      skyU.uTime.value = savedTime;
      skyU.uZenith.value.copy(savedZenith);
      skyU.uGround.value.copy(savedGround);
      skyU.uHasSkyLut.value = savedHasLut;
    }
  };

  const prepareMeshes = (root: THREE.Object3D, precollected?: readonly THREE.Mesh[]): void => {
    if (root === worldRoot && !('isMesh' in root)) {
      // Direct world children are the unloadable stream roots (or persistent world assets).
      for (const child of root.children) prepareMeshes(child);
      return;
    }
    const meshes = precollected ?? collectRootMeshes(root);
    bindWorldRootPom(
      root,
      worldRoot ?? root,
      { waterTuning: options?.waterTuning, quality: tier },
      meshes,
    );
    syncWorldFloraSunDir(root, sunDir, meshes);
    const bound = new Set<THREE.Material>();
    const usePcss = Boolean(csm && tier !== 'mobile');
    for (const mesh of meshes) {
      if (isDedicatedCanopyMesh(mesh)) {
        mesh.castShadow = false;
        mesh.receiveShadow = false;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (!mat) continue;
          mat.transparent = true;
          mat.depthWrite = false;
          mat.side = THREE.DoubleSide;
        }
        continue;
      }
      materials.prepareMesh(mesh, findEntityWetExposureOwner(mesh) ?? root, csm, usePcss, bound);
    }
  };

  const disposeUnshadowedSun = (): void => {
    if (!sunLight) return;
    sunLight.target.removeFromParent();
    sunLight.removeFromParent();
    sunLight.dispose?.();
    sunLight = null;
  };

  const ensureUnshadowedSun = (): void => {
    if (!sunLight) {
      sunLight = new THREE.DirectionalLight(sunColor, sunIntensity);
      sunLight.name = 'ashfoxWorldSunLight';
      sunLight.castShadow = false;
      group.add(sunLight, sunLight.target);
    }
    sunLight.color.copy(sunColor);
    sunLight.intensity = sunIntensity;
    sunLight.position.copy(lightDir).multiplyScalar(100);
    sunLight.updateMatrixWorld();
  };

  const ensureCsm = (camera?: THREE.Camera): void => {
    if (renderer && !renderer.shadowMap.enabled) {
      ensureUnshadowedSun();
      return;
    }
    disposeUnshadowedSun();
    if (csm || !camera) return;
    csm = threeAdapter().materialHooks.createCsm({
      camera,
      parent: group,
      cascades: qualitySpec.csmCascades,
      maxFar: qualitySpec.csmMaxFar,
      mode: 'custom',
      customSplitsCallback: computeCsmSplits,
      shadowMapSize: qualitySpec.csmMapSize,
      shadowBias: CSM_SHADOW_BIAS,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: CSM_LIGHT_FAR,
      lightMargin: CSM_LIGHT_MARGIN,
    });
    csm.fade = true;
    csmProjection.copy(camera.projectionMatrix);
    csm.lights.forEach((l, idx) => {
      l.shadow.normalBias = CSM_SHADOW_NORMAL_BIAS;
      l.shadow.radius = CSM_SHADOW_RADIUS;
      l.color.copy(sunColor);
      l.intensity = sunIntensity;
      if (idx > 0) {
        l.shadow.autoUpdate = false;
        l.shadow.needsUpdate = true;
      }
    });
    cascades.reset();
    if (renderer) sunVis.ensureAtlas(renderer, csm);
    syncSunVisibility();
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const applyStage = (plain?: AshfoxWorldTimeStage, weatherMult = 1): ResolvedWorldAtmoStage => {
    const meta = readMeta();
    const resolved = resolveWorldAtmoStage(
      plain
        ? { timeStages: [plain], defaultStage: meta?.worldState?.defaultStage ?? plain.stage }
        : meta?.worldState,
      plain?.stage,
      tuning,
      meta?.atmosphere,
    );
    const metaProfile = meta?.worldState?.urbanStageLighting;
    const p = computeWorldStageParams(resolved, weatherMult, metaProfile, tuning);
    const { sun } = p;
    sunDir.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]).normalize();
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    const grade = meta?.atmosphere?.grade;
    if (grade) {
      computeGradeTint(grade.coolRgb, skyU.uGradeCool.value);
      computeGradeTint(grade.warmRgb, skyU.uGradeWarm.value);
    } else {
      skyU.uGradeCool.value.set(1, 1, 1);
      skyU.uGradeWarm.value.set(1, 1, 1);
    }
    skyU.uZenith.value.set(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE);
    skyU.uHorizon.value.set(resolved.horizonColor);
    skyU.uHaze.value.set(resolved.fogColor);
    skyU.uCloudCover.value = resolved.cloudCoverage;
    skyU.uCloudAltitude.value = resolved.cloudAltitude;
    skyU.uCloudDensity.value = resolved.cloudDensity;
    skyU.uCloudContrast.value = resolved.cloudContrast;
    skyU.uMieHalo.value = resolved.mieHalo;
    skyU.uAlpenglow.value = resolved.alpenglow;
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = p.horizonDaylight;
    skyBounceColor.setRGB(...p.skyBounceNorm);
    setSrgbBytes(groundBounceColor, resolved.groundBounceRgb);
    setSrgbBytes(lightBake.uAshfoxBlockLightColor.value, resolved.blockLightRgb);
    lightBake.uAshfoxBlockLightGain.value = computeStageEmissiveGain(
      resolved.stage,
      resolved.nightEmissiveGain,
    );
    sunColor.set(sun.sunHex);
    sunIntensity = sun.sunIntensity;
    lightBake.uAshfoxStageLightScale.value = sun.stageLightScale;
    if (p.nightness > tuning.nightKeyTintThreshold)
      sunColor.lerp(nightSkyFill, p.nightness * tuning.nightKeyTintMix);
    hemi.color
      .copy(skyU.uZenith.value)
      .lerp(skyBounceColor, tuning.hemiSkyBounceMix)
      .lerp(neutralFill, tuning.hemiSkyMixWhite * 0.65)
      .lerp(fillColor.setRGB(...resolved.ambientRgb), sun.daylight * tuning.hemiDayAmbientMix)
      .lerp(nightSkyFill, p.nightness * tuning.nightHemiSkyMix);
    hemi.groundColor
      .copy(groundBounceColor)
      .lerp(
        fillColor.copy(skyU.uHaze.value).multiplyScalar(SKY_GROUND_SCALE),
        tuning.hemiGroundFogMix,
      )
      .lerp(
        fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
        sun.daylight * tuning.hemiGroundDayMix,
      )
      .lerp(nightBounceFill, p.nightness * tuning.nightHemiBounceMix);
    hemi.intensity = p.hemiIntensity;
    environmentIntensity = p.environmentIntensity;
    if (attached && enabled && envRT) scene.environmentIntensity = environmentIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      csm.lights.forEach((l, idx) => {
        l.color.copy(sunColor);
        l.intensity = sunIntensity;
        if (idx > 0) l.shadow.needsUpdate = true;
      });
      cascades.invalidate();
    }
    if (sunLight) ensureUnshadowedSun();
    scaleColor(hemi.color, skyU.uGradeCool.value);
    scaleColor(hemi.groundColor, skyU.uGradeCool.value);
    scaleColor(waterSkyColor.copy(skyU.uZenith.value), skyU.uGradeCool.value);
    scaleColor(waterHorizonColor.copy(skyU.uHorizon.value), skyU.uGradeCool.value);
    skyIrradiance.copy(waterHorizonColor).lerp(waterSkyColor, 0.5);
    skyU.uGround.value
      .copy(skyU.uHaze.value)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, p.groundBounceMix);
    skyU.uSunDir.value.copy(sunDir);
    skyU.uSunColor.value.copy(sunColor).multiplyScalar(p.skySunScale);
    syncAerialHorizonBasis(
      aerial,
      sunDir.y,
      skyU.uSunColor.value,
      skyU.uZenith.value,
      skyU.uHorizon.value,
      resolved.mieHalo,
      resolved.alpenglow,
    );
    skyU.uRainHaze.value = p.rainHaze;
    gradeHorizon.copy(skyU.uGradeCool.value).lerp(skyU.uGradeWarm.value, p.gradeHorizonMix);
    aerial.uAerialHorizonBase.value.multiply(gradeHorizon);
    aerial.uAerialHorizonRayleigh.value.multiply(gradeHorizon);
    aerial.uAerialUpperRayleigh.value.multiply(gradeHorizon);
    gradeMie.copy(gradeHorizon).lerp(skyU.uGradeWarm.value, p.gradeMieMix);
    aerial.uAerialHorizonMie.value.multiply(gradeMie);
    if (p.rainHaze > 0) {
      const mistMix = p.rainHaze * 0.48;
      blendRainMistInto(
        aerial.uAerialHorizonBase.value,
        mistMix,
        0.14 + 0.58 * p.horizonDaylight,
        true,
      );
      blendRainMistInto(aerial.uAerialHorizonRayleigh.value, mistMix, 0, false);
      blendRainMistInto(aerial.uAerialUpperRayleigh.value, mistMix, 0, false);
    }
    aerial.uAerialFogDensity.value = p.fogDensity;
    aerial.uAerialHeightFalloff.value = resolved.fogHeightFalloff;
    aerial.uAerialRefY.value = typeof meta?.seaLevel === 'number' ? meta.seaLevel : 0;
    aerial.uAerialMistAltitude.value = resolved.valleyMistAltitude;
    aerial.uAerialMistDensity.value = resolved.valleyMistDensity;
    sceneUd.__ashfoxStage = resolved.stage;
    sceneUd.__ashfoxAtmosphereProfile = metaProfile;
    gradeMie.set(
      skyU.uHaze.value.r * gradeHorizon.x,
      skyU.uHaze.value.g * gradeHorizon.y,
      skyU.uHaze.value.b * gradeHorizon.z,
    );
    if (p.rainHaze > 0) {
      blendRainMistInto(gradeMie, p.rainHaze * 0.52, 0.16 + 0.58 * p.horizonDaylight, true);
    }
    if (fog) {
      fog.color.setRGB(gradeMie.x, gradeMie.y, gradeMie.z);
      fog.density = p.fogDensity;
    } else {
      fog = new THREE.FogExp2(new THREE.Color(gradeMie.x, gradeMie.y, gradeMie.z), p.fogDensity);
    }
    if (attached && enabled && renderer) {
      renderer.setClearColor(fog.color, 1);
      skyLut.ensureBaked(renderer);
    }
    if (worldRoot) syncWorldFloraSunDir(worldRoot, sunDir);
    syncSunVisibility();
    return resolved;
  };

  const applyEnabled = (): void => {
    const on = attached && enabled;
    group.visible = on;
    if (on) {
      savedState ??= {
        env: scene.environment,
        envIntensity: scene.environmentIntensity,
        bg: scene.background,
        fog: scene.fog,
        exposure: renderer ? renderer.toneMappingExposure : null,
      };
      if (renderer) skyLut.ensureBaked(renderer);
      if (pendingBake || !envRT) bakeEnvironment();
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      sceneUd.__ashfoxAerial = aerial;
      lastAppliedEv = undefined;
      syncExposure();
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (savedState) {
      if (sceneUd.__ashfoxAerial === aerial) delete sceneUd.__ashfoxAerial;
      aerial.uAshfoxUnderwater.value = 0;
      scene.environment = savedState.env;
      scene.environmentIntensity = savedState.envIntensity;
      scene.background = savedState.bg;
      scene.fog = savedState.fog;
      if (renderer && savedState.exposure !== null)
        renderer.toneMappingExposure = savedState.exposure;
      lastAppliedEv = undefined;
      savedState = null;
    }
  };

  const scheduleBake = (force = false): void => {
    if (enabled) {
      if (renderer) skyLut.ensureBaked(renderer, force);
      bakeEnvironment(force);
      applyEnabled();
    } else {
      skyLut.invalidate();
      if (force) lastBakedKey = null;
      pendingBake = true;
    }
  };

  const commitStage = (
    plain: AshfoxWorldTimeStage | undefined,
    weatherMult: number,
    bake: boolean,
  ): void => {
    const resolved = applyStage(plain, weatherMult);
    const lightingStage = plain ? plain.stage : resolved.stage;
    if (worldRoot && lightingStage) getWorldLighting(worldRoot)?.setStage(lightingStage);
    materials.syncEmissive();
    if (bake) scheduleBake(false);
  };

  const api: AshfoxWorldAtmosphere = {
    attach(root, camera) {
      worldRoot = root;
      getWorldLighting(root)?.attachPointShadows(scene);
      fog = null;
      clearEnvBake(true);
      const initial = applyStage();
      if (initial.weather) {
        wetness.setWetness({
          rainIntensity: initial.weather.rain,
          surfaceWetness: initial.weather.wetness,
          puddleCoverage: initial.weather.puddleLevel,
          rippleRate: initial.weather.rippleRate,
        });
        syncWetnessUniforms(wetnessUniforms, wetness);
      }
      if (camera) ensureCsm(camera);
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
    },
    prepareRoot: (root, meshes) => {
      if (attached) prepareMeshes(root, meshes);
    },
    releaseRoot: (root) => materials.releaseRoot(root),
    detach() {
      enabled = false;
      applyEnabled();
      attached = false;
      materials.dispose();
      worldRoot = null;
      fog = null;
      clearEnvBake(false, true);
      skyLut.dispose();
      sunVis.dispose();
      csm?.remove();
      for (const light of csm?.lights ?? []) light.dispose();
      csm?.dispose();
      csm = null;
      disposeUnshadowedSun();
    },
    setEnabled: (next) => {
      enabled = Boolean(next);
      applyEnabled();
      return attached && enabled;
    },
    update(camera, delta = 0) {
      if (!attached || !enabled) return;
      if (renderer && skyLut.needsRestore) skyLut.ensureBaked(renderer, true);
      syncExposure();
      skyU.uTime.advance(delta);
      if (ownsWetness && delta > 0) wetness.update(delta);
      syncWetnessUniforms(wetnessUniforms, wetness);
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta);
      if (!camera) return;
      if (!sky.position.equals(camera.position)) sky.position.copy(camera.position);
      ensureCsm(camera);
      if (csm) {
        cascades.update(csm, camera);
        csmProjection.copy(camera.projectionMatrix);
      }
      syncSunVisibility();
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      if (worldRoot) getWorldLighting(worldRoot)?.reset();
      if (csm) {
        setStillCamera(csm, camera, csmProjection);
        cascades.still(camera);
      }
      this.update(camera, 0);
    },
    setStage(plain, opts) {
      if (attached && plain) commitStage(plain, opts?.weatherMultiplier ?? 1, Boolean(opts?.bake));
    },
    resetStage() {
      if (!attached) return false;
      commitStage(undefined, 1, true);
      return true;
    },
    rebake: () => {
      if (attached) scheduleBake(true);
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSubterraneanFactor: (factor) => {
      aerial.uCameraSubterraneanFactor.value = clamp01(factor);
    },
    setWetness: (partial) => {
      const next = wetness.setWetness(partial);
      syncWetnessUniforms(wetnessUniforms, wetness);
      return next;
    },
    getWetness: () => wetness.getState(),
    setShoreGrid: (grid) => shore.update(grid, wetnessUniforms),
    syncWetness: () => syncWetnessUniforms(wetnessUniforms, wetness),
    getWetnessUniforms: () => wetnessUniforms,
    getWaterEnv: () => {
      const wet = wetness.getState();
      return {
        sunDir,
        sunColor,
        skyColor: waterSkyColor,
        horizonColor: waterHorizonColor,
        aerial: attached && enabled ? aerial : null,
        skyIrradiance,
        daylight: stageDaylight,
        cloudCoverage: skyU.uCloudCover.value,
        cloudDensity: skyU.uCloudDensity.value,
        cloudContrast: skyU.uCloudContrast.value,
        rainIntensity: wet.rainIntensity,
        wetness: wet.surfaceWetness,
        rippleTime: wetness.getRippleTime(),
        rippleRate: wetness.getRippleRate(),
      };
    },
    getSkyColor: () => skyU.uZenith.value,
    getSunDirection: () => sunDir.clone(),
    getSunColor: () => sunColor.clone(),
    dispose() {
      this.detach();
      shore.dispose();
      group.removeFromParent();
      sky.geometry.dispose();
      skyMat.dispose();
    },
  };
  return api;
}
