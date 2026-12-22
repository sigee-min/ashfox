/**
 * Canonical PCG chunk binary sidecar encoders/validators reusing existing
 * `column_top_u16`, `nav_bitmask_u8`, `ASUB` v1, `AGIB` v1, and `ARAY` v1 wire
 * layouts, plus terrain GLB packing and fail-closed orphan-pair validation.
 */

import {
  WORLD_HEIGHT_BIN_LAYOUT,
  type WorldHeightBinFormat,
} from '../../../../../../../library/sdk/spec/worldManifest';
import { type PcgArtifactKind } from '../../../../../../../library/sdk/spec/pcgTile';
import { PCG_OCCUPANCY_FLAGS } from '../../../../../compiler/world/pcg/ownership';
import { encodeSingleMeshGlb } from './artifacts';
import type { PcgTileMesh } from './seams';

/** Encodes a tile heightfield as canonical little-endian `column_top_u16` bytes. */
export const encodePcgHeightSidecar = (
  heights: Float32Array,
  samplesPerAxis: number,
  spacing: number,
  decodeMin: number,
  decodeMax: number,
): { readonly bytes: Uint8Array; readonly format: WorldHeightBinFormat } => {
  const count = samplesPerAxis * samplesPerAxis;
  if (heights.length !== count) {
    throw new Error(`PCG height sidecar: expected ${count} samples, got ${heights.length}`);
  }
  const safeMax = Math.max(decodeMin + 1, decodeMax);
  const span = safeMax - decodeMin;
  const bytes = new Uint8Array(count * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < count; i += 1) {
    const u = Math.round(Math.max(0, Math.min(1, (heights[i]! - decodeMin) / span)) * 65535);
    view.setUint16(i * 2, u, true);
  }
  return {
    bytes,
    format: {
      layout: WORLD_HEIGHT_BIN_LAYOUT,
      samplesPerAxis,
      spacing,
      decodeMin,
      decodeMax: safeMax,
    },
  };
};

const isWalkableFlag = (occ: number): boolean =>
  ((occ & PCG_OCCUPANCY_FLAGS.WATER) === 0 || (occ & PCG_OCCUPANCY_FLAGS.BRIDGE) !== 0) &&
  (occ & PCG_OCCUPANCY_FLAGS.PARCEL) === 0;

/** Encodes a bit-packed 2.5D walkability mask matching `encodeChunkNavBin`. */
export const encodePcgNavSidecar = (
  occupancyFlags: Uint8Array,
  navRes: number,
): { readonly bytes: Uint8Array; readonly navRes: number } => {
  const bits = navRes * navRes;
  if (occupancyFlags.length !== bits) {
    throw new Error(`PCG nav sidecar: expected ${bits} flags, got ${occupancyFlags.length}`);
  }
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  for (let i = 0; i < bits; i += 1) {
    if (isWalkableFlag(occupancyFlags[i]!)) {
      bytes[i >> 3]! |= 1 << (i & 7);
    }
  }
  return { bytes, navRes };
};

/** Queries one cell's walkability bit from a canonical `nav_bitmask_u8` sidecar. */
export const decodePcgNavWalkable = (
  bytes: Uint8Array,
  navRes: number,
  lx: number,
  lz: number,
): boolean => {
  const expected = Math.ceil((navRes * navRes) / 8);
  if (bytes.byteLength !== expected) {
    throw new Error(`PCG nav sidecar: expected ${expected} bytes, got ${bytes.byteLength}`);
  }
  if (lx < 0 || lz < 0 || lx >= navRes || lz >= navRes) return false;
  const bitIdx = lz * navRes + lx;
  return ((bytes[bitIdx >> 3]! >>> (bitIdx & 7)) & 1) === 1;
};

/** Encodes a terrain or HLOD tile mesh into a canonical glTF 2.0 GLB (zero building geometry). */
export const encodePcgTileMeshGlb = (
  name: string,
  mesh: PcgTileMesh,
  level: number,
  hash: number,
): Uint8Array =>
  encodeSingleMeshGlb(
    name,
    {
      positions: mesh.positions,
      normals: mesh.normals,
      uvs: mesh.uvs,
      colors: mesh.colors,
      indices: mesh.indices,
    },
    { ashfoxRole: 'terrain', ashfoxLevel: level, ashfoxTileHash: hash >>> 0 },
  );

/**
 * Validates chunk or HLOD artifact presence and rejects orphan pairs
 * (`gi` <-> `ray`, `height` <-> `nav`, `sub` -> `height`).
 */
export const validatePcgArtifactSet = (
  kinds: ReadonlySet<PcgArtifactKind>,
  isChunk: boolean,
  label: string,
): void => {
  if (isChunk) {
    for (const req of ['mesh', 'height', 'nav'] as const) {
      if (!kinds.has(req)) {
        throw new Error(`PCG artifact set '${label}' missing required chunk artifact '${req}'`);
      }
    }
  } else if (!kinds.has('mesh')) {
    throw new Error(`PCG artifact set '${label}' missing required HLOD artifact 'mesh'`);
  }
  const pairs: ReadonlyArray<readonly [PcgArtifactKind, PcgArtifactKind]> = [
    ['height', 'nav'],
    ['nav', 'height'],
    ['gi', 'ray'],
    ['ray', 'gi'],
    ['sub', 'height'],
  ];
  for (const [a, b] of pairs) {
    if (kinds.has(a) && !kinds.has(b)) {
      throw new Error(`PCG artifact set '${label}' has orphan '${a}' without paired '${b}'`);
    }
  }
};
