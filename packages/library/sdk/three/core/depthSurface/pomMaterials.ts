/**
 * Per-material 3-variant POM depth-writing material clones and depth-only shader builder.
 */
import * as THREE from 'three';
import { DEPTH_SURFACE_TUNING } from '../../../spec/depthSurface';
import { makeRemapGlslHelper } from '../worldWaterPom';

export interface PomCsmLike {
  readonly shaders: Map<THREE.Material, THREE.WebGLProgramParametersWithUniforms | null>;
}

export interface PomLayerMeta {
  readonly borderLayer?: number;
}

export interface PomDepthUserData {
  ashfoxTerrainArray?: {
    readonly pomDepthM?: readonly number[];
    readonly layers?: readonly PomLayerMeta[];
    readonly rects?: unknown;
  };
  pomDepthM?: number;
  __ashfoxCsm?: PomCsmLike | null;
  __ashfoxPomFarVariant?: boolean;
}

export interface CapturedPomUniforms {
  uAshfoxTerrainOrmhArr?: THREE.IUniform;
  uAshfoxHasOrmhArr?: THREE.IUniform;
  uAshfoxLayerRemap?: THREE.IUniform;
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

export interface PomDepthPair {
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

const POM_DEPTH_STEPS_RE = /#define\s+ASHFOX_POM_STEPS\s+\d+/gu;
const POM_SHADOW_STEPS_RE = /#define\s+ASHFOX_POM_SHADOW_STEPS\s+\d+/gu;
const POM_DEPTH_WRITE_RE = /#define\s+ASHFOX_POM_DEPTH_WRITE\s+\d+/gu;
const POM_FRAG_DEPTH_BLOCK_RE =
  /\/\/ @ashfox:frag-depth-start[\s\S]*?\/\/ @ashfox:frag-depth-end\n?/gu;
const POM_STEPS_MATCH_RE = /#define\s+ASHFOX_POM_STEPS\s+(\d+)/u;
const ATLAS_COUNT_RE = /#define\s+ASHFOX_ATLAS_COUNT\s+(\d+)/gu;
const ATLAS_COUNT_ONCE_RE = /#define\s+ASHFOX_ATLAS_COUNT\s+(\d+)/u;
const ATLAS_KEY_RE = /\|layers:(\d+)\|/u;
const ATLAS_CAP_BUCKET = 16;

const atlasRectCapacity = (count: number): number =>
  Math.max(ATLAS_CAP_BUCKET, Math.ceil(count / ATLAS_CAP_BUCKET) * ATLAS_CAP_BUCKET);

const normalizeAtlasKey = (key: string): string =>
  key.replace(ATLAS_KEY_RE, (match, raw: string) => {
    const count = Number(raw);
    return count > 0 ? `|layers:cap${atlasRectCapacity(count)}|` : match;
  });

function normalizeAtlasRectCapacity(shader: THREE.WebGLProgramParametersWithUniforms): void {
  const rectsUniform = shader.uniforms.uAshfoxRects as { value?: THREE.Vector4[] } | undefined;
  const match = ATLAS_COUNT_ONCE_RE.exec(shader.fragmentShader);
  if (!rectsUniform?.value || !match) return;
  const rawCount = Number(match[1]);
  const cap = atlasRectCapacity(rawCount);
  if (cap <= rawCount) return;
  const padded = rectsUniform.value.slice();
  while (padded.length < cap) padded.push(new THREE.Vector4(0, 0, 1, 1));
  // Fresh uniform box per variant avoids aliasing uAshfoxRects across source materials.
  shader.uniforms.uAshfoxRects = { value: padded };
  const defineNext = `#define ASHFOX_ATLAS_COUNT ${cap}`;
  shader.vertexShader = shader.vertexShader.replace(ATLAS_COUNT_RE, defineNext);
  shader.fragmentShader = shader.fragmentShader.replace(ATLAS_COUNT_RE, defineNext);
}

const pomPairByNear = new WeakMap<THREE.Material, PomDepthPair | null>();
const pomPairByAny = new WeakMap<THREE.Material, PomDepthPair>();

const stripPomDepthWriteOnly = (fs: string): string =>
  fs
    .replace(POM_DEPTH_WRITE_RE, '#define ASHFOX_POM_DEPTH_WRITE 0')
    .replace(POM_FRAG_DEPTH_BLOCK_RE, '');

const stripPomFragDepthForFar = (fs: string): string =>
  stripPomDepthWriteOnly(fs)
    .replace(POM_DEPTH_STEPS_RE, '#define ASHFOX_POM_STEPS 0')
    .replace(POM_SHADOW_STEPS_RE, '#define ASHFOX_POM_SHADOW_STEPS 0');

function readMaxReliefDepthM(mat: THREE.Material): number {
  const ud = mat.userData as PomDepthUserData | undefined;
  if (
    !ud ||
    ud.__ashfoxPomFarVariant ||
    mat.transparent ||
    !mat.depthWrite ||
    !(mat.customProgramCacheKey?.() ?? '').includes('|pom:')
  ) {
    return 0;
  }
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

export function readFadeUniformRange(pair: PomDepthPair): { start: number; end: number } {
  const fs = pair.captured.uAshfoxPomFadeStart?.value;
  const fe = pair.captured.uAshfoxPomFadeEnd?.value;
  return {
    start:
      typeof fs === 'number' && Number.isFinite(fs)
        ? fs
        : DEPTH_SURFACE_TUNING.pomDepthSwitchStartM,
    end:
      typeof fe === 'number' && Number.isFinite(fe) && fe > 0
        ? fe
        : DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
  };
}

function buildCleanUserData(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (!key.startsWith('__ashfox')) out[key] = src[key];
  }
  return out;
}

const POM_UNIFORM_KEYS = [
  'uAshfoxTerrainOrmhArr',
  'uAshfoxHasOrmhArr',
  'uAshfoxLayerRemap',
  'uAshfoxPomDepth',
  'uAshfoxTerrainUvScale',
  'uAshfoxPomFadeStart',
  'uAshfoxPomFadeEnd',
  'uAshfoxPomProjScale',
] as const;

function capturePomUniformsFromShader(
  pair: PomDepthPair,
  shader: THREE.WebGLProgramParametersWithUniforms,
): void {
  const u = shader.uniforms as Record<string, THREE.IUniform | undefined>;
  const cap = pair.captured;
  for (const k of POM_UNIFORM_KEYS) cap[k] = u[k];
  cap.isAtlas = Boolean(u.uAshfoxRects);
  const match = POM_STEPS_MATCH_RE.exec(shader.fragmentShader);
  const baseSteps = match ? Number(match[1]) : 0;
  [cap.pomMaxSteps, cap.pomStepScale, cap.pomMaxRefine] =
    baseSteps <= 0
      ? [0, 1, 0]
      : baseSteps <= 6
        ? [12, 0.9, 2]
        : baseSteps <= 8
          ? [20, 1.0, 2]
          : [32, 1.1, 3];
}

export function buildDepthOnlyPomMaterial(pair: PomDepthPair): THREE.ShaderMaterial | null {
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
  const hasRemap = Boolean(cap.uAshfoxLayerRemap);
  const remapPars = hasRemap ? makeRemapGlslHelper('uLayerRemap', 'ashfoxMapPomLayer') : '';
  return new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    uniforms: {
      ...(hasRemap ? { uLayerRemap: cap.uAshfoxLayerRemap! } : {}),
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
out vec3 vWPos; out vec3 vWN; out vec2 vUv; out float vLayer; out vec3 vTView; out float vViewZ; flat out vec2 vProjZ;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWPos = wp.xyz;
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  vWN = wn;
  vUv = uv * uUvScale;
  vLayer = uv1.y * 255.0;
  vec3 an = abs(wn);
  vec3 T; vec3 B;
  if (an.y >= an.x && an.y >= an.z) { T = vec3(1.0, 0.0, 0.0); B = vec3(0.0, 0.0, 1.0); }
  else if (an.x >= an.z) { T = vec3(0.0, 0.0, wn.x >= 0.0 ? -1.0 : 1.0); B = vec3(0.0, -1.0, 0.0); }
  else { T = vec3(wn.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0); B = vec3(0.0, -1.0, 0.0); }
  vec3 cv = cameraPosition - wp.xyz;
  vTView = vec3(dot(cv, T), dot(cv, B), dot(cv, wn));
  vec4 mv = viewMatrix * wp;
  vViewZ = -mv.z;
  vProjZ = vec2(projectionMatrix[2][2], projectionMatrix[3][2]);
  gl_Position = projectionMatrix * mv;
}`,
    fragmentShader: `
precision highp float;
${remapPars}
uniform highp sampler2DArray uOrmh;
uniform float uHasOrmh;
uniform vec4 uDepths[64];
uniform float uFadeStart; uniform float uFadeEnd; uniform float uProjScale; uniform int uIsOrtho; uniform int uRevDepth;
in vec3 vWPos; in vec3 vWN; in vec2 vUv; in float vLayer; in vec3 vTView; in float vViewZ; flat in vec2 vProjZ;
out vec4 outCol;
void main() {
  float off = 0.0;
  if (uHasOrmh > 0.5) {
    float dist = length(vTView);
    float maxLayer = float(max(textureSize(uOrmh, 0).z - 1, 0));
    float srcLayer = clamp(floor(vLayer + 0.5), 0.0, 255.0);
    int li = int(srcLayer);
    float layer = ${hasRemap ? 'clamp(ashfoxMapPomLayer(srcLayer), 0.0, maxLayer)' : 'min(srcLayer, maxLayer)'};
    float depthM = uDepths[li / 4][li % 4];
    float distFade = 1.0 - smoothstep(uFadeStart, max(uFadeEnd, uFadeStart + 0.001), dist);
    float dispPx = uProjScale <= 0.0 ? 2.0 : (max(depthM, 0.0) * uProjScale / (uIsOrtho != 0 ? 1.0 : max(dist, 0.001)));
    float dispFade = smoothstep(0.5, 1.5, dispPx);
    vec3 localPos = fract(vWPos);
    vec3 edge = mix(min(localPos, 1.0 - localPos), vec3(0.5), step(vec3(0.9999), abs(vWN)));
    vec2 texSizeF = vec2(max(textureSize(uOrmh, 0).xy, ivec2(1)));
    float fade = distFade * dispFade * smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * texSizeF.x);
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
          int steps = clamp(int(ceil(footPx >= 1.0 ? travelPx / footPx : travelPx * ${stepScale})), footPx >= 1.25 ? 2 : 3, ${maxSteps});
          float coarseStride = 2.0 / float(steps);
          vec2 advance = travel * coarseStride;
          float hi = 1.0; float lo = 0.0; float above = max(1.0 - h0, 0.00001); float below = 0.0;
          int coarseMax = (steps + 1) / 2;
          for (int i = 1; i <= ${coarseMax}; ++i) {
            if (i > coarseMax) break;
            hi = min(1.0, float(i) * coarseStride);
            below = hi - (1.0 - textureLod(uOrmh, vec3(fract(local + advance * float(i)), layer), 0.0).a);
            if (below >= 0.0) { lo = max(0.0, hi - coarseStride); break; }
            above = -below; lo = hi;
          }
          int refineSteps = (footPx >= 1.0 || travelPx < 2.5) ? 1 : ${maxRefine + 1};
          for (int b = 0; b < ${maxRefine + 1}; ++b) {
            if (b >= refineSteps) break;
            float mid = 0.5 * (lo + hi);
            float md = mid - (1.0 - textureLod(uOrmh, vec3(fract(local + travel * mid), layer), 0.0).a);
            if (md >= 0.0) { hi = mid; below = md; } else { lo = mid; above = -md; }
          }
          float hit = clamp(mix(lo, hi, above / max(above + below, 0.00001)), 0.0, 1.0);
          off = min(hit * scale / safeVz, min(scale * 4.0, 0.25));
        }
      }
    }
  }
  float zNew = max(vViewZ, 0.001) + off;
  float ndcZ = (vProjZ.x * (-zNew) + vProjZ.y) / (uIsOrtho != 0 ? 1.0 : zNew);
  gl_FragDepth = clamp(uRevDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
  outCol = vec4(0.0);
}`,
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
  variant.customProgramCacheKey = () =>
    `${normalizeAtlasKey(nearCacheKey.call(mat))}${cacheSuffix}`;
  variant.onBeforeCompile = function (shader, renderer) {
    const prevNearShader = csm?.shaders.get(mat);
    nearCompile.call(mat, shader, renderer);
    if (csm) {
      if (prevNearShader !== undefined) csm.shaders.set(mat, prevNearShader);
      else csm.shaders.delete(mat);
      csm.shaders.set(variant, shader);
    }
    onShader?.(shader);
    normalizeAtlasRectCapacity(shader);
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

export function getOrCreatePomDepthPair(mat: THREE.Material): PomDepthPair | null {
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

export function syncVariantDynamicProps(pair: PomDepthPair): void {
  const src = pair.nearMat as THREE.MeshStandardMaterial;
  if (!src.isMeshStandardMaterial) return;
  for (const dst of [pair.midMat, pair.farMat]) {
    const std = dst as THREE.MeshStandardMaterial;
    if (!std.isMeshStandardMaterial) continue;
    std.emissive.copy(src.emissive);
    std.emissiveIntensity = src.emissiveIntensity;
  }
}
