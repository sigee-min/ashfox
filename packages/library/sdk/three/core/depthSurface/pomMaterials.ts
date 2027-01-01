/**
 * Per-material 3-variant POM depth-writing material clones.
 */
import * as THREE from 'three';
import { DEPTH_SURFACE_TUNING } from '../../../spec/depthSurface';

interface PomCsmLike {
  readonly shaders: Map<THREE.Material, THREE.WebGLProgramParametersWithUniforms | null>;
}

interface PomDepthUserData {
  pomDepthM?: number;
  __ashfoxCsm?: PomCsmLike | null;
  __ashfoxPomFarVariant?: boolean;
}

/** Where the relief of a pair fades before one of its programs has said so. */
export const POM_DEFAULT_FADE: { readonly start: number; readonly end: number } = {
  start: DEPTH_SURFACE_TUNING.pomDepthSwitchStartM,
  end: DEPTH_SURFACE_TUNING.pomDepthSwitchEndM,
};

export interface PomDepthPair {
  readonly nearMat: THREE.Material;
  readonly midMat: THREE.Material;
  readonly farMat: THREE.Material;
  readonly midFarTuple: [THREE.Material, THREE.Material];
  readonly nearFarTuple: [THREE.Material, THREE.Material];
  readonly nearCompile: THREE.Material['onBeforeCompile'];
  readonly maxReliefDepthM: number;
  fade: typeof POM_DEFAULT_FADE;
}

const POM_DEPTH_STEPS_RE = /#define\s+ASHFOX_POM_STEPS\s+\d+/gu;
const POM_SHADOW_STEPS_RE = /#define\s+ASHFOX_POM_SHADOW_STEPS\s+\d+/gu;
const POM_DEPTH_WRITE_RE = /#define\s+ASHFOX_POM_DEPTH_WRITE\s+\d+/gu;
const POM_FRAG_DEPTH_BLOCK_RE =
  /\/\/ @ashfox:frag-depth-start[\s\S]*?\/\/ @ashfox:frag-depth-end\n?/gu;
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
  const single = ud.pomDepthM;
  return typeof single === 'number' && Number.isFinite(single) && single > 0 ? single : 0;
}

function buildCleanUserData(src: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (!key.startsWith('__ashfox')) out[key] = src[key];
  }
  return out;
}

function cloneVariantMaterial(
  mat: THREE.Material,
  cleanUd: Record<string, unknown>,
  csm: PomCsmLike | null,
  nearCompile: THREE.Material['onBeforeCompile'],
  nearCacheKey: THREE.Material['customProgramCacheKey'],
  cacheSuffix: string,
  transform: (fragmentShader: string) => string,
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
  const midMat = cloneVariantMaterial(
    mat,
    cleanUd,
    csm,
    nearCompile,
    nearCacheKey,
    '|pomMid',
    stripPomDepthWriteOnly,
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
    fade: POM_DEFAULT_FADE,
  };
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
