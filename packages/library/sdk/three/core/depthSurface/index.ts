/**
 * Zero-alloc-per-frame pre-water linear color + depth snapshot pool,
 * 3-variant per-tile depth-writing POM selector, decoupled depth-only POM
 * pre-pass (keeping early-Z/HSR active on the heavy PBR shader), and SSR
 * handoff binder for Three.js WebGL2 (Look P2-C).
 */
import * as THREE from 'three';
import {
  DEPTH_SURFACE_TUNING,
  evalEffectivePomReliefM,
  selectPomDepthVariant,
  shouldUseDepthWritePom,
} from '../../../spec/depthSurface';
import { setSharedPomProjScale } from '../atlasPom';

export interface WaterSnapshotStats {
  readonly width: number;
  readonly height: number;
  readonly allocations: number;
  readonly captures: number;
  readonly estimatedBytes: number;
  readonly disposed: boolean;
}

export interface WaterSsrHandoff {
  readonly texture: THREE.Texture | null;
  readonly weight?: number;
}

interface PomCsmLike {
  readonly shaders: Map<THREE.Material, THREE.WebGLProgramParametersWithUniforms | null>;
}

interface PomLayerMeta {
  readonly borderLayer?: number;
}

interface PomDepthUserData {
  ashfoxTerrainArray?: {
    readonly pomDepthM?: readonly number[];
    readonly layers?: readonly PomLayerMeta[];
    readonly rects?: unknown;
  };
  pomDepthM?: number;
  __ashfoxCsm?: PomCsmLike | null;
  __ashfoxPomFarVariant?: boolean;
}

interface PomTileEntry {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly maxReliefDepthM: number;
  readonly indices: Uint16Array | Uint32Array;
}

interface PomTilePartition {
  readonly tiles: readonly PomTileEntry[];
  readonly variantFlags: Uint8Array;
  nearCount: number;
  midCount: number;
  farCount: number;
  hasPacked: boolean;
}

interface CapturedPomUniforms {
  uAshfoxTerrainOrmhArr?: THREE.IUniform;
  uAshfoxHasOrmhArr?: THREE.IUniform;
  uAshfoxPomDepth?: THREE.IUniform;
  uAshfoxTerrainUvScale?: THREE.IUniform;
  uAshfoxPomFadeStart?: THREE.IUniform;
  uAshfoxPomFadeEnd?: THREE.IUniform;
  uAshfoxPomProjScale?: THREE.IUniform;
  pomMaxSteps: number;
  pomStepScale: number;
  pomMaxRefine: number;
  isAtlas: boolean;
}

interface PomDepthPair {
  readonly nearMat: THREE.Material;
  readonly midMat: THREE.Material;
  readonly farMat: THREE.Material;
  readonly midFarTuple: [THREE.Material, THREE.Material];
  readonly nearFarTuple: [THREE.Material, THREE.Material];
  readonly nearCompile: THREE.Material['onBeforeCompile'];
  readonly maxReliefDepthM: number;
  readonly captured: CapturedPomUniforms;
  depthOnlyMat: THREE.ShaderMaterial | null;
  depthOnlyTried: boolean;
}

interface NearSplitDraw {
  readonly mesh: THREE.Mesh;
  readonly pair: PomDepthPair;
  readonly partition: PomTilePartition;
}

const POM_DEPTH_STEPS_RE = /#define\s+ASHFOX_POM_STEPS\s+\d+/gu;
const POM_SHADOW_STEPS_RE = /#define\s+ASHFOX_POM_SHADOW_STEPS\s+\d+/gu;
const POM_DEPTH_WRITE_RE = /#define\s+ASHFOX_POM_DEPTH_WRITE\s+\d+/gu;
const POM_FRAG_DEPTH_BLOCK_RE =
  /\/\/ @ashfox:frag-depth-start[\s\S]*?\/\/ @ashfox:frag-depth-end\n?/gu;
const POM_STEPS_MATCH_RE = /#define\s+ASHFOX_POM_STEPS\s+(\d+)/u;

const POM_TILE_SIZE_M = 2;
const POM_TILE_SPLIT_MIN_SPAN_M = 16;

const VARIANT_NEAR = 0;
const VARIANT_MID = 1;
const VARIANT_FAR = 2;

const pomPairByNear = new WeakMap<THREE.Material, PomDepthPair | null>();
const pomPairByAny = new WeakMap<THREE.Material, PomDepthPair>();
const pomTilesByGeo = new WeakMap<THREE.BufferGeometry, PomTilePartition | null>();
const pomCompiledByRenderer = new WeakMap<THREE.WebGLRenderer, WeakSet<THREE.Material>>();

const pomRestores: Array<{ mesh: THREE.Mesh; mat: THREE.Material }> = [];
const groupRestores: THREE.BufferGeometry[] = [];
const drawRangeRestores: Array<{ geo: THREE.BufferGeometry; start: number; count: number }> = [];
const hiddenMeshesTmp: THREE.Object3D[] = [];
const nearDrawsTmp: NearSplitDraw[] = [];
const nearSetTmp = new Set<THREE.Object3D>();
const nearAncestorsTmp = new Set<THREE.Object3D>();
const depthOnlyScene = new THREE.Scene();
const depthProxyPool: THREE.Mesh[] = [];
const idleProxyGeo = new THREE.BufferGeometry();
const idleProxyMat = new THREE.Material();

const scratchBox = new THREE.Box3();
const scratchPoint = new THREE.Vector3();
const scratchRes = new THREE.Vector2();
const scratchTileBox = new THREE.Box3();
let isPrewarmingPomVariants = false;

function stripPomDepthWriteOnly(fragmentShader: string): string {
  return fragmentShader
    .replace(POM_DEPTH_WRITE_RE, '#define ASHFOX_POM_DEPTH_WRITE 0')
    .replace(POM_FRAG_DEPTH_BLOCK_RE, '');
}

function stripPomFragDepthForFar(fragmentShader: string): string {
  return fragmentShader
    .replace(POM_DEPTH_STEPS_RE, '#define ASHFOX_POM_STEPS 0')
    .replace(POM_SHADOW_STEPS_RE, '#define ASHFOX_POM_SHADOW_STEPS 0')
    .replace(POM_DEPTH_WRITE_RE, '#define ASHFOX_POM_DEPTH_WRITE 0')
    .replace(POM_FRAG_DEPTH_BLOCK_RE, '');
}

function readMaxReliefDepthM(mat: THREE.Material): number {
  const ud = mat.userData as PomDepthUserData | undefined;
  if (!ud || ud.__ashfoxPomFarVariant) return 0;
  const key = mat.customProgramCacheKey?.() ?? '';
  if (!key.includes('|pom:')) return 0;
  const depths = ud.ashfoxTerrainArray?.pomDepthM;
  if (Array.isArray(depths) && depths.length > 0) {
    let maxD = 0;
    for (let i = 0; i < depths.length; i += 1) {
      const d = depths[i];
      if (typeof d === 'number' && Number.isFinite(d) && d > maxD) maxD = d;
    }
    return maxD;
  }
  const single = ud.pomDepthM;
  return typeof single === 'number' && Number.isFinite(single) && single > 0 ? single : 0;
}

function readFadeUniformRange(pair: PomDepthPair): { start: number; end: number } {
  const fs = pair.captured.uAshfoxPomFadeStart?.value;
  const fe = pair.captured.uAshfoxPomFadeEnd?.value;
  const start =
    typeof fs === 'number' && Number.isFinite(fs) ? fs : DEPTH_SURFACE_TUNING.pomDepthSwitchStartM;
  const end =
    typeof fe === 'number' && Number.isFinite(fe) && fe > 0
      ? fe
      : DEPTH_SURFACE_TUNING.pomDepthSwitchEndM;
  return { start, end };
}

function buildCleanUserData(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (!key.startsWith('__ashfox')) out[key] = src[key];
  }
  return out;
}

function capturePomUniformsFromShader(
  pair: PomDepthPair,
  shader: THREE.WebGLProgramParametersWithUniforms,
): void {
  const u = shader.uniforms as Record<string, THREE.IUniform | undefined>;
  pair.captured.uAshfoxTerrainOrmhArr = u.uAshfoxTerrainOrmhArr;
  pair.captured.uAshfoxHasOrmhArr = u.uAshfoxHasOrmhArr;
  pair.captured.uAshfoxPomDepth = u.uAshfoxPomDepth;
  pair.captured.uAshfoxTerrainUvScale = u.uAshfoxTerrainUvScale;
  pair.captured.uAshfoxPomFadeStart = u.uAshfoxPomFadeStart;
  pair.captured.uAshfoxPomFadeEnd = u.uAshfoxPomFadeEnd;
  pair.captured.uAshfoxPomProjScale = u.uAshfoxPomProjScale;
  pair.captured.isAtlas = Boolean(u.uAshfoxRects);
  const match = POM_STEPS_MATCH_RE.exec(shader.fragmentShader);
  const baseSteps = match ? Number(match[1]) : 0;
  if (baseSteps <= 0) {
    pair.captured.pomMaxSteps = 0;
    pair.captured.pomStepScale = 1;
    pair.captured.pomMaxRefine = 0;
  } else if (baseSteps <= 6) {
    pair.captured.pomMaxSteps = 12;
    pair.captured.pomStepScale = 0.9;
    pair.captured.pomMaxRefine = 2;
  } else if (baseSteps <= 8) {
    pair.captured.pomMaxSteps = 20;
    pair.captured.pomStepScale = 1.0;
    pair.captured.pomMaxRefine = 2;
  } else {
    pair.captured.pomMaxSteps = 32;
    pair.captured.pomStepScale = 1.1;
    pair.captured.pomMaxRefine = 3;
  }
}

function buildDepthOnlyPomMaterial(pair: PomDepthPair): THREE.ShaderMaterial | null {
  const cap = pair.captured;
  if (
    cap.isAtlas ||
    cap.pomMaxSteps <= 0 ||
    !cap.uAshfoxTerrainOrmhArr ||
    !cap.uAshfoxPomDepth ||
    !cap.uAshfoxTerrainUvScale
  ) {
    return null;
  }
  const coarseMax = Math.ceil(cap.pomMaxSteps / 2);
  const maxSteps = cap.pomMaxSteps;
  const maxRefine = cap.pomMaxRefine;
  const stepScale = cap.pomStepScale.toFixed(2);
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      uOrmh: cap.uAshfoxTerrainOrmhArr,
      uHasOrmh: cap.uAshfoxHasOrmhArr ?? { value: 1 },
      uDepths: cap.uAshfoxPomDepth,
      uUvScale: cap.uAshfoxTerrainUvScale,
      uFadeStart: cap.uAshfoxPomFadeStart ?? { value: DEPTH_SURFACE_TUNING.pomDepthSwitchStartM },
      uFadeEnd: cap.uAshfoxPomFadeEnd ?? { value: DEPTH_SURFACE_TUNING.pomDepthSwitchEndM },
      uProjScale: cap.uAshfoxPomProjScale ?? { value: 0 },
      uIsOrtho: { value: 0 },
      uRevDepth: { value: 0 },
    },
    vertexShader: `
      uniform float uUvScale;
      in vec2 uv1;
      out vec3 vWPos;
      out vec3 vWN;
      out vec2 vUv;
      out float vLayer;
      out vec3 vTView;
      out float vViewZ;
      flat out vec2 vProjZ;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWPos = wp.xyz;
        vec3 wn = normalize(mat3(modelMatrix) * normal);
        vWN = wn;
        vUv = uv * uUvScale;
        vLayer = uv1.y * 255.0;
        vec3 an = abs(wn);
        vec3 T;
        vec3 B;
        if (an.y >= an.x && an.y >= an.z) {
          T = vec3(1.0, 0.0, 0.0);
          B = vec3(0.0, 0.0, 1.0);
        } else if (an.x >= an.z) {
          T = vec3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0);
          B = vec3(0.0, -1.0, 0.0);
        } else {
          T = vec3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
          B = vec3(0.0, -1.0, 0.0);
        }
        vec3 cv = cameraPosition - wp.xyz;
        vTView = vec3(dot(cv, T), dot(cv, B), dot(cv, wn));
        vec4 mv = viewMatrix * wp;
        vViewZ = -mv.z;
        vProjZ = vec2(projectionMatrix[2][2], projectionMatrix[3][2]);
        gl_Position = projectionMatrix * mv;
      }
    `,
    fragmentShader: `
      precision highp float;
      uniform highp sampler2DArray uOrmh;
      uniform float uHasOrmh;
      uniform vec4 uDepths[64];
      uniform float uFadeStart;
      uniform float uFadeEnd;
      uniform float uProjScale;
      uniform int uIsOrtho;
      uniform int uRevDepth;
      in vec3 vWPos;
      in vec3 vWN;
      in vec2 vUv;
      in float vLayer;
      in vec3 vTView;
      in float vViewZ;
      flat in vec2 vProjZ;
      out vec4 outCol;
      void main() {
        float off = 0.0;
        if (uHasOrmh > 0.5) {
          float dist = length(vTView);
          float maxLayer = float(max(textureSize(uOrmh, 0).z - 1, 0));
          float layer = clamp(floor(vLayer + 0.5), 0.0, maxLayer);
          int li = clamp(int(layer), 0, 255);
          float depthM = uDepths[li / 4][li % 4];
          float distFade = 1.0 - smoothstep(uFadeStart, max(uFadeEnd, uFadeStart + 0.001), dist);
          float dispPx = uProjScale <= 0.0
            ? 2.0
            : (max(depthM, 0.0) * uProjScale / (uIsOrtho != 0 ? 1.0 : max(dist, 0.001)));
          float dispFade = smoothstep(0.5, 1.5, dispPx);
          vec3 localPos = fract(vWPos);
          vec3 edge = min(localPos, 1.0 - localPos);
          edge = mix(edge, vec3(0.5), step(vec3(0.9999), abs(vWN)));
          vec2 texSizeF = vec2(max(textureSize(uOrmh, 0).xy, ivec2(1)));
          float edgeFade = smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * texSizeF.x);
          float fade = distFade * dispFade * edgeFade;
          vec3 tv = vTView / max(dist, 0.0001);
          float scale = depthM * smoothstep(0.10, 0.35, tv.z) * fade;
          if (scale > 0.0) {
            float safeVz = max(tv.z, 0.15);
            vec2 travel = -tv.xy * (scale / safeVz);
            float travelPx = length(travel * texSizeF);
            if (travelPx >= 0.25) {
              vec2 local = fract(vUv);
              float h0 = textureLod(uOrmh, vec3(local, layer), 0.0).a;
              if (h0 < 0.998) {
                float footPx = max(length(dFdx(vUv)), length(dFdy(vUv))) * max(texSizeF.x, texSizeF.y);
                int minSteps = footPx >= 1.25 ? 2 : 3;
                float desired = footPx >= 1.0 ? travelPx / footPx : travelPx * ${stepScale};
                int steps = clamp(int(ceil(desired)), minSteps, ${maxSteps});
                float coarseStride = 2.0 / float(steps);
                vec2 advance = travel * coarseStride;
                float hi = 1.0;
                float lo = 0.0;
                float above = max(1.0 - h0, 0.00001);
                float below = 0.0;
                int coarseMax = (steps + 1) / 2;
                for (int i = 1; i <= ${coarseMax}; ++i) {
                  if (i > coarseMax) break;
                  hi = min(1.0, float(i) * coarseStride);
                  float h = textureLod(uOrmh, vec3(fract(local + advance * float(i)), layer), 0.0).a;
                  below = hi - (1.0 - h);
                  if (below >= 0.0) {
                    lo = max(0.0, hi - coarseStride);
                    break;
                  }
                  above = -below;
                  lo = hi;
                }
                int refineSteps = (footPx >= 1.0 || travelPx < 2.5) ? 1 : ${maxRefine + 1};
                for (int b = 0; b < ${maxRefine + 1}; ++b) {
                  if (b >= refineSteps) break;
                  float mid = 0.5 * (lo + hi);
                  float md = mid - (1.0 - textureLod(uOrmh, vec3(fract(local + travel * mid), layer), 0.0).a);
                  if (md >= 0.0) {
                    hi = mid;
                    below = md;
                  } else {
                    lo = mid;
                    above = -md;
                  }
                }
                float hit = clamp(mix(lo, hi, above / max(above + below, 0.00001)), 0.0, 1.0);
                float raw = hit * scale / safeVz;
                off = min(raw, min(scale * 4.0, 0.25));
              }
            }
          }
        }
        float zNew = max(vViewZ, 0.001) + off;
        float clipZ = vProjZ.x * (-zNew) + vProjZ.y;
        float clipW = uIsOrtho != 0 ? 1.0 : zNew;
        float ndcZ = clipZ / clipW;
        gl_FragDepth = clamp(uRevDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
        outCol = vec4(0.0);
      }
    `,
    colorWrite: false,
    depthWrite: true,
    depthTest: true,
  });
}

function cloneVariantMaterial(
  mat: THREE.Material,
  cleanUd: Record<string, unknown>,
  csm: PomCsmLike | null,
  nearCompile: THREE.Material['onBeforeCompile'],
  nearCacheKey: THREE.Material['customProgramCacheKey'],
  cacheSuffix: string,
  transform: (fragmentShader: string) => string,
  onShader?: (shader: THREE.WebGLProgramParametersWithUniforms) => void,
): THREE.Material {
  const origUd = mat.userData;
  let variant: THREE.Material;
  mat.userData = {};
  try {
    variant = mat.clone();
  } finally {
    mat.userData = origUd;
  }
  variant.userData = { ...cleanUd, __ashfoxPomFarVariant: true };
  if (mat.defines) variant.defines = { ...mat.defines };
  variant.customProgramCacheKey = () => `${nearCacheKey.call(mat)}${cacheSuffix}`;
  variant.onBeforeCompile = function (shader, renderer) {
    const prevNearShader = csm?.shaders.get(mat);
    nearCompile.call(mat, shader, renderer);
    if (csm) {
      if (prevNearShader !== undefined) csm.shaders.set(mat, prevNearShader);
      else csm.shaders.delete(mat);
      csm.shaders.set(variant, shader);
    }
    onShader?.(shader);
    shader.fragmentShader = transform(shader.fragmentShader);
  };
  return variant;
}

function disposePomPair(pair: PomDepthPair): void {
  pomPairByNear.delete(pair.nearMat);
  pomPairByAny.delete(pair.nearMat);
  pomPairByAny.delete(pair.midMat);
  pomPairByAny.delete(pair.farMat);
  const oldCsm = (pair.nearMat.userData as PomDepthUserData | undefined)?.__ashfoxCsm;
  oldCsm?.shaders.delete(pair.midMat);
  oldCsm?.shaders.delete(pair.farMat);
  pair.midMat.dispose();
  pair.farMat.dispose();
  pair.depthOnlyMat?.dispose();
  pair.depthOnlyMat = null;
}

function getOrCreatePomDepthPair(mat: THREE.Material): PomDepthPair | null {
  const existing = pomPairByAny.get(mat);
  if (existing) {
    if (existing.nearMat.onBeforeCompile === existing.nearCompile) return existing;
    disposePomPair(existing);
  }
  const cached = pomPairByNear.get(mat);
  if (cached === null) return null;
  if (cached && cached.nearMat.onBeforeCompile === cached.nearCompile) return cached;

  const maxReliefDepthM = readMaxReliefDepthM(mat);
  if (maxReliefDepthM <= 0) {
    pomPairByNear.set(mat, null);
    return null;
  }

  const origUd = mat.userData as Record<string, unknown>;
  const csm = (origUd as PomDepthUserData).__ashfoxCsm ?? null;
  const cleanUd = buildCleanUserData(origUd);
  const nearCompile = mat.onBeforeCompile;
  const nearCacheKey = mat.customProgramCacheKey;

  let pairRef: PomDepthPair | null = null;
  const captureOnce = (shader: THREE.WebGLProgramParametersWithUniforms): void => {
    if (pairRef && !pairRef.captured.uAshfoxTerrainOrmhArr) {
      capturePomUniformsFromShader(pairRef, shader);
    }
  };
  const midMat = cloneVariantMaterial(
    mat,
    cleanUd,
    csm,
    nearCompile,
    nearCacheKey,
    '|pomMid',
    stripPomDepthWriteOnly,
    captureOnce,
  );
  const farMat = cloneVariantMaterial(
    mat,
    cleanUd,
    csm,
    nearCompile,
    nearCacheKey,
    '|pomFar',
    stripPomFragDepthForFar,
  );

  const pair: PomDepthPair = {
    nearMat: mat,
    midMat,
    farMat,
    midFarTuple: [midMat, farMat],
    nearFarTuple: [mat, farMat],
    nearCompile,
    maxReliefDepthM,
    captured: { pomMaxSteps: 0, pomStepScale: 1, pomMaxRefine: 0, isAtlas: false },
    depthOnlyMat: null,
    depthOnlyTried: false,
  };
  pairRef = pair;

  const onNearDispose = (): void => {
    mat.removeEventListener('dispose', onNearDispose);
    disposePomPair(pair);
  };
  mat.addEventListener('dispose', onNearDispose);

  pomPairByNear.set(mat, pair);
  pomPairByAny.set(mat, pair);
  pomPairByAny.set(midMat, pair);
  pomPairByAny.set(farMat, pair);
  return pair;
}

function nearestMeshDistanceM(mesh: THREE.Mesh, cameraPos: THREE.Vector3): number {
  if (mesh instanceof THREE.InstancedMesh) return 0;
  const geo = mesh.geometry;
  if (!geo) return 0;
  if (!geo.boundingBox) geo.computeBoundingBox();
  if (!geo.boundingBox) return 0;
  scratchBox.copy(geo.boundingBox).applyMatrix4(mesh.matrixWorld);
  return scratchBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
}

function markCompiledSet(renderer: THREE.WebGLRenderer): WeakSet<THREE.Material> {
  let set = pomCompiledByRenderer.get(renderer);
  if (!set) {
    set = new WeakSet<THREE.Material>();
    pomCompiledByRenderer.set(renderer, set);
  }
  return set;
}

function syncVariantDynamicProps(
  nearMat: THREE.Material,
  midMat: THREE.Material,
  farMat: THREE.Material,
): void {
  const src = nearMat as THREE.MeshStandardMaterial;
  if (!src.isMeshStandardMaterial) return;
  const mDst = midMat as THREE.MeshStandardMaterial;
  if (mDst.isMeshStandardMaterial) {
    mDst.emissive.copy(src.emissive);
    mDst.emissiveIntensity = src.emissiveIntensity;
  }
  const fDst = farMat as THREE.MeshStandardMaterial;
  if (fDst.isMeshStandardMaterial) {
    fDst.emissive.copy(src.emissive);
    fDst.emissiveIntensity = src.emissiveIntensity;
  }
}

function addProbeMesh(group: THREE.Group, mesh: THREE.Mesh, mat: THREE.Material): void {
  const probe =
    mesh instanceof THREE.InstancedMesh
      ? new THREE.InstancedMesh(mesh.geometry, mat, mesh.count)
      : new THREE.Mesh(mesh.geometry, mat);
  probe.frustumCulled = false;
  probe.castShadow = mesh.castShadow;
  probe.receiveShadow = mesh.receiveShadow;
  probe.layers.mask = mesh.layers.mask;
  group.add(probe);
}

function readVertexReliefDepthM(
  vi: number,
  depths: readonly number[],
  layers: readonly PomLayerMeta[] | undefined,
  atlasLayer: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  uv1: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | undefined,
  fallbackMax: number,
): number {
  let layerIdx = -1;
  if (atlasLayer) {
    const raw = Math.round(atlasLayer.getX(vi));
    if (raw < 0) return 0;
    layerIdx = raw;
  } else if (uv1) {
    layerIdx = Math.min(depths.length - 1, Math.max(0, Math.floor(uv1.getY(vi) * 255 + 0.5)));
  } else {
    return fallbackMax;
  }
  const primary = depths[layerIdx];
  let maxD = typeof primary === 'number' && Number.isFinite(primary) && primary > 0 ? primary : 0;
  const borderIdx = layers?.[layerIdx]?.borderLayer;
  if (typeof borderIdx === 'number' && Number.isInteger(borderIdx) && borderIdx >= 0) {
    const borderD = depths[borderIdx];
    if (typeof borderD === 'number' && Number.isFinite(borderD) && borderD > maxD) {
      maxD = borderD;
    }
  }
  return maxD;
}

function getOrBuildPomTiles(mesh: THREE.Mesh, pair: PomDepthPair): PomTilePartition | null {
  if (mesh instanceof THREE.InstancedMesh) return null;
  const geo = mesh.geometry;
  if (!geo) return null;
  const cached = pomTilesByGeo.get(geo);
  if (cached !== undefined) return cached;
  const index = geo.index;
  const pos = geo.attributes.position;
  if (!index || !pos || geo.groups.length > 0 || index.count < 3) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  if (!geo.boundingBox) geo.computeBoundingBox();
  const bb = geo.boundingBox;
  if (!bb) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  scratchBox.copy(bb).applyMatrix4(mesh.matrixWorld);
  const worldSpanX = scratchBox.max.x - scratchBox.min.x;
  const worldSpanZ = scratchBox.max.z - scratchBox.min.z;
  if (Math.max(worldSpanX, worldSpanZ) <= POM_TILE_SPLIT_MIN_SPAN_M) {
    pomTilesByGeo.set(geo, null);
    return null;
  }
  const localSpanX = Math.max(bb.max.x - bb.min.x, 1e-6);
  const localSpanZ = Math.max(bb.max.z - bb.min.z, 1e-6);
  const stepLocalX = (POM_TILE_SIZE_M / Math.max(worldSpanX, 1e-6)) * localSpanX;
  const stepLocalZ = (POM_TILE_SIZE_M / Math.max(worldSpanZ, 1e-6)) * localSpanZ;

  const buckets = new Map<number, number[]>();
  const triCount = Math.floor(index.count / 3);
  const srcArr = index.array;
  const baseX = bb.min.x;
  const baseZ = bb.min.z;
  for (let t = 0; t < triCount; t += 1) {
    const i0 = srcArr[t * 3]!;
    const i1 = srcArr[t * 3 + 1]!;
    const i2 = srcArr[t * 3 + 2]!;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const gx = Math.floor((cx - baseX) / stepLocalX);
    const gz = Math.floor((cz - baseZ) / stepLocalZ);
    const key = gx * 4096 + gz;
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(i0, i1, i2);
  }
  if (buckets.size <= 1) {
    pomTilesByGeo.set(geo, null);
    return null;
  }

  const ud = pair.nearMat.userData as PomDepthUserData | undefined;
  const depths = ud?.ashfoxTerrainArray?.pomDepthM ?? [];
  const layers = ud?.ashfoxTerrainArray?.layers;
  const atlasLayer = geo.attributes.ashfoxAtlasLayer;
  const uv1 = geo.attributes.uv1;
  const isU32 = srcArr instanceof Uint32Array;

  const tiles: PomTileEntry[] = [];
  for (const list of buckets.values()) {
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    let maxReliefDepthM = 0;
    const indices = isU32 ? new Uint32Array(list) : new Uint16Array(list);
    for (let i = 0; i < list.length; i += 1) {
      const vi = list[i]!;
      const vx = pos.getX(vi);
      const vy = pos.getY(vi);
      const vz = pos.getZ(vi);
      if (vx < minX) minX = vx;
      if (vy < minY) minY = vy;
      if (vz < minZ) minZ = vz;
      if (vx > maxX) maxX = vx;
      if (vy > maxY) maxY = vy;
      if (vz > maxZ) maxZ = vz;
      if (depths.length > 0) {
        const d = readVertexReliefDepthM(vi, depths, layers, atlasLayer, uv1, pair.maxReliefDepthM);
        if (d > maxReliefDepthM) maxReliefDepthM = d;
      } else {
        maxReliefDepthM = pair.maxReliefDepthM;
      }
    }
    tiles.push({ minX, minY, minZ, maxX, maxY, maxZ, maxReliefDepthM, indices });
  }
  const partition: PomTilePartition = {
    tiles,
    variantFlags: new Uint8Array(tiles.length),
    nearCount: 0,
    midCount: 0,
    farCount: 0,
    hasPacked: false,
  };
  pomTilesByGeo.set(geo, partition);
  return partition;
}

function packPomTileGroups(mesh: THREE.Mesh, partition: PomTilePartition): void {
  const geo = mesh.geometry;
  const index = geo.index!;
  const dst = index.array as Uint16Array | Uint32Array;
  let offset = 0;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    if (partition.variantFlags[i] === VARIANT_NEAR) {
      const src = partition.tiles[i]!.indices;
      dst.set(src, offset);
      offset += src.length;
    }
  }
  partition.nearCount = offset;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    if (partition.variantFlags[i] === VARIANT_MID) {
      const src = partition.tiles[i]!.indices;
      dst.set(src, offset);
      offset += src.length;
    }
  }
  partition.midCount = offset - partition.nearCount;
  for (let i = 0; i < partition.tiles.length; i += 1) {
    if (partition.variantFlags[i] === VARIANT_FAR) {
      const src = partition.tiles[i]!.indices;
      dst.set(src, offset);
      offset += src.length;
    }
  }
  partition.farCount = offset - partition.nearCount - partition.midCount;
  index.needsUpdate = true;
  partition.hasPacked = true;
}

function updateMeshPomTiles(
  mesh: THREE.Mesh,
  partition: PomTilePartition,
  pair: PomDepthPair,
  cameraPos: THREE.Vector3,
  heightPx: number,
  proj11: number,
  isOrtho: boolean,
): void {
  let changed = !partition.hasPacked;
  const { start: fadeStart, end: fadeEnd } = readFadeUniformRange(pair);
  const tiles = partition.tiles;
  const flags = partition.variantFlags;
  for (let i = 0; i < tiles.length; i += 1) {
    const tile = tiles[i]!;
    scratchTileBox.min.set(tile.minX, tile.minY, tile.minZ);
    scratchTileBox.max.set(tile.maxX, tile.maxY, tile.maxZ);
    scratchTileBox.applyMatrix4(mesh.matrixWorld);
    const dist = scratchTileBox.clampPoint(cameraPos, scratchPoint).distanceTo(cameraPos);
    const v = selectPomDepthVariant(
      dist,
      tile.maxReliefDepthM,
      heightPx,
      proj11,
      fadeStart,
      fadeEnd,
      isOrtho,
    );
    const code = v === 'near' ? VARIANT_NEAR : v === 'mid' ? VARIANT_MID : VARIANT_FAR;
    if (flags[i] !== code) {
      flags[i] = code;
      changed = true;
    }
  }
  if (changed) packPomTileGroups(mesh, partition);
}

function ensurePairCompiled(
  compiled: WeakSet<THREE.Material>,
  probeRef: { group: THREE.Group | null },
  toMark: THREE.Material[],
  mesh: THREE.Mesh,
  pair: PomDepthPair,
): void {
  if (!compiled.has(pair.midMat)) {
    probeRef.group ??= new THREE.Group();
    addProbeMesh(probeRef.group, mesh, pair.midMat);
    toMark.push(pair.midMat);
  }
  if (!compiled.has(pair.farMat)) {
    probeRef.group ??= new THREE.Group();
    addProbeMesh(probeRef.group, mesh, pair.farMat);
    toMark.push(pair.farMat);
  }
  if (!compiled.has(pair.nearMat)) {
    probeRef.group ??= new THREE.Group();
    addProbeMesh(probeRef.group, mesh, pair.nearMat);
    toMark.push(pair.nearMat);
  }
}

function selectScenePomDepthVariants(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): boolean {
  if (isPrewarmingPomVariants) return false;
  nearDrawsTmp.length = 0;
  renderer.getDrawingBufferSize(scratchRes);
  const heightPx = scratchRes.y;
  const proj11 = Math.abs(camera.projectionMatrix.elements[5] ?? 0);
  const isOrtho = camera instanceof THREE.OrthographicCamera;
  const revDepth = renderer.capabilities.reversedDepthBuffer ? 1 : 0;
  setSharedPomProjScale(0.5 * heightPx * proj11);

  const compiled = markCompiledSet(renderer);
  const probeRef: { group: THREE.Group | null } = { group: null };
  const toMark: THREE.Material[] = [];
  const depthProbeRef: { group: THREE.Group | null; mats: THREE.Material[] } = {
    group: null,
    mats: [],
  };

  scene.traverseVisible((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.layers.test(camera.layers)) return;
    const raw = obj.material;
    if (Array.isArray(raw)) return;
    const pair = getOrCreatePomDepthPair(raw);
    if (!pair) return;
    ensurePairCompiled(compiled, probeRef, toMark, obj, pair);
    syncVariantDynamicProps(pair.nearMat, pair.midMat, pair.farMat);

    const { start: fadeStart, end: fadeEnd } = readFadeUniformRange(pair);
    const dist = nearestMeshDistanceM(obj, camera.position);
    const chunkVariant = selectPomDepthVariant(
      dist,
      pair.maxReliefDepthM,
      heightPx,
      proj11,
      fadeStart,
      fadeEnd,
      isOrtho,
    );
    if (chunkVariant === 'far') {
      pomRestores.push({ mesh: obj, mat: pair.nearMat });
      obj.material = pair.farMat;
      return;
    }
    const tiles = getOrBuildPomTiles(obj, pair);
    if (!tiles) {
      const next =
        chunkVariant === 'near' &&
        shouldUseDepthWritePom(
          dist,
          evalEffectivePomReliefM(pair.maxReliefDepthM, dist, fadeStart, fadeEnd, isOrtho),
          heightPx,
          proj11,
          fadeEnd,
          isOrtho,
        )
          ? pair.nearMat
          : pair.midMat;
      if (next !== pair.nearMat) {
        pomRestores.push({ mesh: obj, mat: pair.nearMat });
        obj.material = next;
      }
      return;
    }

    updateMeshPomTiles(obj, tiles, pair, camera.position, heightPx, proj11, isOrtho);
    if (tiles.nearCount === 0) {
      pomRestores.push({ mesh: obj, mat: pair.nearMat });
      if (tiles.midCount > 0 && tiles.farCount > 0) {
        const geo = obj.geometry;
        geo.clearGroups();
        geo.addGroup(0, tiles.midCount, 0);
        geo.addGroup(tiles.midCount, tiles.farCount, 1);
        groupRestores.push(geo);
        obj.material = pair.midFarTuple;
      } else {
        obj.material = tiles.midCount > 0 ? pair.midMat : pair.farMat;
      }
      return;
    }

    if (pair.depthOnlyMat && !compiled.has(pair.depthOnlyMat)) {
      depthProbeRef.group ??= new THREE.Group();
      addProbeMesh(depthProbeRef.group, obj, pair.depthOnlyMat);
      depthProbeRef.mats.push(pair.depthOnlyMat);
    }
    if (pair.depthOnlyMat) {
      pair.depthOnlyMat.uniforms.uIsOrtho!.value = isOrtho ? 1 : 0;
      pair.depthOnlyMat.uniforms.uRevDepth!.value = revDepth;
      nearDrawsTmp.push({ mesh: obj, pair, partition: tiles });
    } else {
      // Fallback when depthOnlyMat is unavailable (e.g., atlas POM).
      const geo = obj.geometry;
      geo.clearGroups();
      geo.addGroup(0, tiles.nearCount, 0);
      if (tiles.midCount + tiles.farCount > 0) {
        geo.addGroup(tiles.nearCount, tiles.midCount + tiles.farCount, 1);
      }
      groupRestores.push(geo);
      pomRestores.push({ mesh: obj, mat: pair.nearMat });
      obj.material = pair.nearFarTuple;
    }
  });

  if (probeRef.group) {
    isPrewarmingPomVariants = true;
    try {
      renderer.compile(probeRef.group, camera, scene);
      for (let i = 0; i < toMark.length; i += 1) compiled.add(toMark[i]!);
    } finally {
      isPrewarmingPomVariants = false;
    }
  }

  // Create and pre-warm depthOnlyMat once midMat compilation populated captured uniforms.
  for (let i = 0; i < nearDrawsTmp.length; i += 1) {
    const draw = nearDrawsTmp[i]!;
    if (!draw.pair.depthOnlyTried) {
      draw.pair.depthOnlyTried = true;
      draw.pair.depthOnlyMat = buildDepthOnlyPomMaterial(draw.pair);
      if (draw.pair.depthOnlyMat) {
        depthProbeRef.group ??= new THREE.Group();
        addProbeMesh(depthProbeRef.group, draw.mesh, draw.pair.depthOnlyMat);
        depthProbeRef.mats.push(draw.pair.depthOnlyMat);
      }
    }
  }
  scene.traverseVisible((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.layers.test(camera.layers)) return;
    const raw = obj.material;
    const mat = Array.isArray(raw) ? raw[0] : raw;
    if (!mat) return;
    const pair = pomPairByAny.get(mat);
    if (!pair || pair.depthOnlyTried || !pair.captured.uAshfoxTerrainOrmhArr) return;
    pair.depthOnlyTried = true;
    pair.depthOnlyMat = buildDepthOnlyPomMaterial(pair);
    if (pair.depthOnlyMat) {
      depthProbeRef.group ??= new THREE.Group();
      addProbeMesh(depthProbeRef.group, obj, pair.depthOnlyMat);
      depthProbeRef.mats.push(pair.depthOnlyMat);
    }
  });

  if (depthProbeRef.group) {
    isPrewarmingPomVariants = true;
    try {
      renderer.compile(depthProbeRef.group, camera, depthOnlyScene);
      for (let i = 0; i < depthProbeRef.mats.length; i += 1) compiled.add(depthProbeRef.mats[i]!);
    } finally {
      isPrewarmingPomVariants = false;
    }
  }

  return nearDrawsTmp.length > 0;
}

function releaseDepthProxies(dropPool: boolean): void {
  depthOnlyScene.clear();
  for (let i = 0; i < depthProxyPool.length; i += 1) {
    const proxy = depthProxyPool[i]!;
    proxy.geometry = idleProxyGeo;
    proxy.material = idleProxyMat;
    proxy.layers.mask = 1;
  }
  if (dropPool) depthProxyPool.length = 0;
}

function restorePomState(): void {
  for (let i = 0; i < hiddenMeshesTmp.length; i += 1) {
    hiddenMeshesTmp[i]!.visible = true;
  }
  hiddenMeshesTmp.length = 0;
  for (let i = 0; i < pomRestores.length; i += 1) {
    const entry = pomRestores[i]!;
    entry.mesh.material = entry.mat;
  }
  pomRestores.length = 0;
  for (let i = 0; i < groupRestores.length; i += 1) {
    groupRestores[i]!.clearGroups();
  }
  groupRestores.length = 0;
  for (let i = 0; i < drawRangeRestores.length; i += 1) {
    const dr = drawRangeRestores[i]!;
    dr.geo.setDrawRange(dr.start, dr.count);
  }
  drawRangeRestores.length = 0;
  nearDrawsTmp.length = 0;
  nearSetTmp.clear();
  nearAncestorsTmp.clear();
  releaseDepthProxies(false);
}

function renderDecoupledNearScene(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  shadowAutoUpdate: boolean,
  shadowNeedsUpdate: boolean,
): void {
  nearSetTmp.clear();
  nearAncestorsTmp.clear();
  for (let i = 0; i < nearDrawsTmp.length; i += 1) {
    const m = nearDrawsTmp[i]!.mesh;
    nearSetTmp.add(m);
    for (let cur = m.parent; cur; cur = cur.parent) nearAncestorsTmp.add(cur);
  }

  // Pass 1: shade ONLY near tiles with midMat (zero gl_FragDepth -> early-Z/HSR ON).
  scene.traverseVisible((obj) => {
    if (obj instanceof THREE.Light) return;
    if (
      (obj instanceof THREE.Mesh ||
        obj instanceof THREE.Line ||
        obj instanceof THREE.Points ||
        obj instanceof THREE.Sprite) &&
      !nearSetTmp.has(obj) &&
      !nearAncestorsTmp.has(obj)
    ) {
      hiddenMeshesTmp.push(obj);
      obj.visible = false;
    }
  });
  for (let i = 0; i < nearDrawsTmp.length; i += 1) {
    const d = nearDrawsTmp[i]!;
    const geo = d.mesh.geometry;
    drawRangeRestores.push({ geo, start: geo.drawRange.start, count: geo.drawRange.count });
    geo.clearGroups();
    geo.setDrawRange(0, d.partition.nearCount);
    groupRestores.push(geo);
    pomRestores.push({ mesh: d.mesh, mat: d.pair.nearMat });
    d.mesh.material = d.pair.midMat;
  }
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.needsUpdate = false;
  renderer.clear(true, true, false);
  renderer.render(scene, camera);

  // Pass 2: clear depth only and write exact displaced POM depth via tiny depthOnlyMat.
  scene.background = null;
  renderer.autoClear = false;
  depthOnlyScene.clear();
  for (let i = 0; i < nearDrawsTmp.length; i += 1) {
    const d = nearDrawsTmp[i]!;
    let proxy = depthProxyPool[i];
    if (!proxy) {
      proxy = new THREE.Mesh(d.mesh.geometry, d.pair.depthOnlyMat!);
      proxy.matrixAutoUpdate = false;
      proxy.frustumCulled = false;
      depthProxyPool.push(proxy);
    } else {
      proxy.geometry = d.mesh.geometry;
      proxy.material = d.pair.depthOnlyMat!;
    }
    proxy.layers.mask = d.mesh.layers.mask;
    proxy.matrixWorld.copy(d.mesh.matrixWorld);
    proxy.matrix.copy(d.mesh.matrixWorld);
    depthOnlyScene.add(proxy);
  }
  renderer.clear(false, true, false);
  renderer.render(depthOnlyScene, camera);

  // Pass 3: render remaining opaque scene (mid/far terrain + buildings/props/flora) against displaced depth.
  for (let i = 0; i < hiddenMeshesTmp.length; i += 1) {
    hiddenMeshesTmp[i]!.visible = true;
  }
  hiddenMeshesTmp.length = 0;
  for (let i = 0; i < nearDrawsTmp.length; i += 1) {
    const d = nearDrawsTmp[i]!;
    const { nearCount, midCount, farCount } = d.partition;
    if (midCount + farCount === 0) {
      hiddenMeshesTmp.push(d.mesh);
      d.mesh.visible = false;
      continue;
    }
    const geo = d.mesh.geometry;
    geo.clearGroups();
    if (midCount > 0 && farCount > 0) {
      geo.setDrawRange(0, Infinity);
      geo.addGroup(nearCount, midCount, 0);
      geo.addGroup(nearCount + midCount, farCount, 1);
      d.mesh.material = d.pair.midFarTuple;
    } else if (midCount > 0) {
      geo.setDrawRange(nearCount, midCount);
      d.mesh.material = d.pair.midMat;
    } else {
      geo.setDrawRange(nearCount, farCount);
      d.mesh.material = d.pair.farMat;
    }
  }
  renderer.shadowMap.autoUpdate = shadowAutoUpdate;
  renderer.shadowMap.needsUpdate = shadowNeedsUpdate;
  renderer.render(scene, camera);
}

export class ThreeWaterSnapshotPool {
  private target?: THREE.WebGLRenderTarget;
  private width = 0;
  private height = 0;
  private allocations = 0;
  private captures = 0;
  private disposed = false;

  private readonly savedVisibility: boolean[] = [];
  private readonly invProjTmp = new THREE.Matrix4();
  private readonly resTmp = new THREE.Vector2();
  private blitScene?: THREE.Scene;
  private blitCam?: THREE.OrthographicCamera;
  private blitMat?: THREE.ShaderMaterial;
  private blitGeo?: THREE.BufferGeometry;

  getStats(): WaterSnapshotStats {
    return {
      width: this.width,
      height: this.height,
      allocations: this.allocations,
      captures: this.captures,
      // RGBA16F (8 bytes/px) + DEPTH_COMPONENT24/32 (4 bytes/px)
      estimatedBytes: this.target ? this.width * this.height * 12 : 0,
      disposed: this.disposed,
    };
  }

  getTexture(): THREE.Texture | null {
    return this.target?.texture ?? null;
  }

  getDepthTexture(): THREE.DepthTexture | null {
    return this.target?.depthTexture ?? null;
  }

  ensureSize(width: number, height: number): boolean {
    if (this.disposed) return false;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.target && this.width === w && this.height === h) return false;
    this.target?.dispose();
    const target = new THREE.WebGLRenderTarget(w, h, {
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    const depthTex = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
    depthTex.minFilter = THREE.NearestFilter;
    depthTex.magFilter = THREE.NearestFilter;
    depthTex.wrapS = THREE.ClampToEdgeWrapping;
    depthTex.wrapT = THREE.ClampToEdgeWrapping;
    target.depthTexture = depthTex;
    this.target = target;
    this.width = w;
    this.height = h;
    this.allocations += 1;
    return true;
  }

  /**
   * Captures the pre-water linear HDR color and depth snapshot with water meshes
   * temporarily hidden to guarantee zero read/write texture feedback.
   */
  capture(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    waterMeshes: readonly THREE.Object3D[],
  ): void {
    if (this.disposed) return;
    renderer.getDrawingBufferSize(this.resTmp);
    this.ensureSize(this.resTmp.x, this.resTmp.y);
    const target = this.target;
    if (!target) return;

    const prevTarget = renderer.getRenderTarget();
    const prevFace = renderer.getActiveCubeFace();
    const prevMip = renderer.getActiveMipmapLevel();
    const prevToneMapping = renderer.toneMapping;
    const prevExposure = renderer.toneMappingExposure;
    const prevShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const prevShadowNeedsUpdate = renderer.shadowMap.needsUpdate;
    const prevBackground = scene.background;
    const prevAutoClear = renderer.autoClear;
    let hiddenWaterCount = 0;
    try {
      this.savedVisibility.length = waterMeshes.length;
      for (let i = 0; i < waterMeshes.length; i += 1) {
        const m = waterMeshes[i]!;
        this.savedVisibility[i] = m.visible;
        m.visible = false;
        hiddenWaterCount = i + 1;
      }
      renderer.toneMapping = THREE.NoToneMapping;
      renderer.toneMappingExposure = 1;
      renderer.setRenderTarget(target);
      const hasNearSplit = selectScenePomDepthVariants(renderer, scene, camera);
      if (hasNearSplit && this.captures > 0) {
        renderDecoupledNearScene(
          renderer,
          scene,
          camera,
          prevShadowAutoUpdate,
          prevShadowNeedsUpdate,
        );
      } else {
        renderer.clear(true, true, false);
        renderer.render(scene, camera);
      }
      this.captures += 1;
    } finally {
      restorePomState();
      renderer.autoClear = prevAutoClear;
      scene.background = prevBackground;
      renderer.shadowMap.autoUpdate = prevShadowAutoUpdate;
      renderer.shadowMap.needsUpdate = prevShadowNeedsUpdate;
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
      renderer.setRenderTarget(prevTarget, prevFace, prevMip);
      for (let i = 0; i < hiddenWaterCount; i += 1) {
        waterMeshes[i]!.visible = this.savedVisibility[i]!;
      }
    }
  }

  /**
   * Binds the captured snapshot and optional #3035 SSR buffer in place onto
   * water shader materials without allocating per frame.
   */
  bindMaterials(
    materials: readonly THREE.ShaderMaterial[],
    camera: THREE.Camera,
    ssr?: WaterSsrHandoff,
  ): void {
    if (this.disposed || !this.target) return;
    this.invProjTmp.copy(camera.projectionMatrixInverse);
    this.resTmp.set(this.width, this.height);
    const hasSsr = Boolean(ssr?.texture);
    const ssrWeight = ssr?.weight ?? 1;

    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 1;
      if (u.uSceneColorMap) u.uSceneColorMap.value = this.target.texture;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = this.target.depthTexture;
      if (u.uSceneProjectionInverse) {
        (u.uSceneProjectionInverse.value as THREE.Matrix4).copy(this.invProjTmp);
      }
      if (u.uResolution) (u.uResolution.value as THREE.Vector2).copy(this.resTmp);
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = hasSsr ? 1 : 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = hasSsr ? ssr!.texture : null;
      if (u.uSsrWeight) u.uSsrWeight.value = ssrWeight;
    }
  }

  /** Clears snapshot bindings so disposed textures are never sampled. */
  unbindMaterials(materials: readonly THREE.ShaderMaterial[]): void {
    for (let i = 0; i < materials.length; i += 1) {
      const u = materials[i]!.uniforms;
      if (u.uHasSceneDepth) u.uHasSceneDepth.value = 0;
      if (u.uSceneColorMap) u.uSceneColorMap.value = null;
      if (u.uSceneDepthMap) u.uSceneDepthMap.value = null;
      if (u.uHasExternalSsr) u.uHasExternalSsr.value = 0;
      if (u.uSsrColorMap) u.uSsrColorMap.value = null;
    }
  }

  /**
   * Copies the captured linear color + depth snapshot to the active framebuffer with a
   * prewarmed fullscreen triangle so opaque POM terrain is rendered exactly once per frame.
   */
  presentOpaque(renderer: THREE.WebGLRenderer): void {
    if (this.disposed || !this.target) return;
    if (!this.blitScene) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute(
        'position',
        new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3),
      );
      const mat = new THREE.ShaderMaterial({
        uniforms: {
          uColor: { value: this.target.texture },
          uDepth: { value: this.target.depthTexture },
        },
        glslVersion: THREE.GLSL3,
        vertexShader:
          'out vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }',
        fragmentShader:
          'uniform sampler2D uColor; uniform sampler2D uDepth; in vec2 vUv; out vec4 outColor; void main() { outColor = texture(uColor, vUv); gl_FragDepth = texture(uDepth, vUv).r; }',
        depthTest: true,
        depthFunc: THREE.AlwaysDepth,
        depthWrite: true,
        toneMapped: false,
      });
      this.blitGeo = geo;
      this.blitMat = mat;
      this.blitCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      this.blitScene = new THREE.Scene();
      const quad = new THREE.Mesh(geo, mat);
      quad.frustumCulled = false;
      this.blitScene.add(quad);
    }
    this.blitMat!.uniforms.uColor!.value = this.target.texture;
    this.blitMat!.uniforms.uDepth!.value = this.target.depthTexture;
    renderer.render(this.blitScene, this.blitCam!);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    releaseDepthProxies(true);
    this.blitMat?.dispose();
    this.blitGeo?.dispose();
    this.blitScene = undefined;
    this.blitCam = undefined;
    this.blitMat = undefined;
    this.blitGeo = undefined;
    this.target?.depthTexture?.dispose();
    this.target?.dispose();
    this.target = undefined;
    this.width = 0;
    this.height = 0;
  }
}
