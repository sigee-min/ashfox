/**
 * World file limits, path rules and the terrain array encoder contract
 * (Layer 1 spec SSOT), shared by `packages/asset-build` and the engine SDKs.
 */

export const WORLD_PART_MAX_BYTES = 16 * 1024 * 1024;
export const WORLD_HOSTED_MAX_FILE_BYTES = 25 * 1024 * 1024;
/** Published files of one bundle, its archives, `catalog.json` and `receipt.json` included. */
export const BUNDLE_MAX_FILES = 2 ** 17;
/** Containers of one regional world; the Rust reader holds the same limit. */
export const REGIONAL_MAX_CONTAINERS = 8192;
export const WORLD_DELIVERY_MAX_FILE_BYTES = 128 * 1024 * 1024;

const DRIVE_PREFIX_RE = /^[A-Za-z]:/u;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/u;

/** True when `rel` is a safe, canonical, world-relative slash-separated path. */
export const isSafeWorldDeliveryPath = (rel: unknown): rel is string => {
  if (typeof rel !== 'string' || rel.length === 0) return false;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('?') || rel.includes('#')) {
    return false;
  }
  if (DRIVE_PREFIX_RE.test(rel) || CONTROL_CHAR_RE.test(rel)) return false;
  return rel.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
};

/** Canonical world-relative path for part `index` of `logicalPath`. */
export const worldDeliveryPartPath = (logicalPath: string, index: number): string =>
  `${logicalPath}.part-${String(index).padStart(3, '0')}.bin`;

export const WORLD_TERRAIN_ARRAYS_ENCODER_ID = 'ktx2-encoder@0.6.0';

interface TerrainArrayProfile {
  readonly codec: 'uastc';
  readonly uastcLevel: number;
  readonly rdoScalar: number;
  readonly zstdLevel: number;
}

export const WORLD_TERRAIN_ARRAY_PROFILE: TerrainArrayProfile = Object.freeze({
  codec: 'uastc',
  uastcLevel: 0,
  rdoScalar: 0,
  zstdLevel: 12,
});
