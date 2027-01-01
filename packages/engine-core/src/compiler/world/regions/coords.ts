import { validRiverWidths } from '../../../math/channels';
/**
 * Ownership: checked metric border conversion, signed tile math, safe-integer keys, and IDs (#3716).
 * Guarantees: floor division for negatives, zero -0, bijective safe-integer keys, stable hashing.
 */

import {
  REGION_TILE_METERS,
  type NormalizedTerrain,
  type RegionEdit,
  type RegionTerrainSpec,
  type SignedTile,
} from './types';

const EPS = 1e-9;
const FNV_LO = 0x84222325;
const FNV_HI = 0xcbf29ce4;
const FNV_PRIME = 0x01000193;

const normalizeZero = (value: number): number => (value === 0 ? 0 : value);
export const floorDiv = (v: number, d: number): number => normalizeZero(Math.floor(v / d));
export const tileOfBlock = (x: number, z: number, tileBlocks: number): SignedTile => ({
  tx: floorDiv(x, tileBlocks),
  tz: floorDiv(z, tileBlocks),
});
export const compareTiles = (a: SignedTile, b: SignedTile): number => a.tx - b.tx || a.tz - b.tz;

const requireFinite = (name: string, value: number): number => {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite`);
  return value;
};

const toWholeBlocks = (name: string, meters: number, blockMeters: number): number => {
  const raw = requireFinite(name, meters) / requireFinite('blockMeters', blockMeters);
  const count = Math.round(raw);
  if (Math.abs(raw - count) > EPS || Math.abs(count * blockMeters - meters) > EPS) {
    throw new RangeError(
      `${name} (${meters}m) must be a multiple of blockMeters (${blockMeters}m)`,
    );
  }
  return normalizeZero(count);
};

const toTicks = (name: string, meters: number, blockMeters: number): number =>
  normalizeZero(Math.round((requireFinite(name, meters) * 2) / blockMeters));

/** Validates block size divides 64 m evenly and returns blocks per tile. */
const checkedTileBlocks = (bm: number): number => {
  if (requireFinite('blockMeters', bm) <= 0) throw new RangeError('blockMeters must be positive');
  const blocks = toWholeBlocks('tile', REGION_TILE_METERS, bm);
  if (blocks < 1) throw new RangeError(`blockMeters (${bm}) must divide ${REGION_TILE_METERS}m`);
  return blocks;
};

/** Converts and validates a terrain spec once at the metric border. */
export const normalizeTerrain = (spec: RegionTerrainSpec): NormalizedTerrain => {
  if (!spec.id) throw new RangeError('terrain.id must be non-empty');
  const bm = spec.blockMeters;
  const tileBlocks = checkedTileBlocks(bm);
  const widthBlocks = toWholeBlocks('widthMeters', spec.widthMeters, bm);
  const depthBlocks = toWholeBlocks('depthMeters', spec.depthMeters, bm);
  const slope = requireFinite('maxBuildSlopeTicks', spec.maxBuildSlopeTicks);
  if (widthBlocks < 1 || depthBlocks < 1 || !Number.isInteger(slope) || slope < 0) {
    throw new RangeError('invalid terrain extent or maxBuildSlopeTicks');
  }
  const riverWidths = spec.riverWidths ?? [1, 8, 40];
  if (!validRiverWidths(riverWidths))
    throw new RangeError('Expected three nondecreasing channel widths from 0.25 to 128 metres');
  const minX = normalizeZero(-Math.floor(widthBlocks / 2));
  const minZ = normalizeZero(-Math.floor(depthBlocks / 2));
  const landforms = (spec.landforms ?? []).map((lf) => {
    if (lf.kind !== 'basin' && lf.kind !== 'ridge') {
      throw new RangeError(`unsupported landform kind: ${String(lf.kind)}`);
    }
    const radiusBlocks = toWholeBlocks('landform.radiusMeters', lf.radiusMeters, bm);
    if (radiusBlocks < 1) throw new RangeError('landform.radiusBlocks must be >= 1');
    return Object.freeze({
      kind: lf.kind,
      x: toWholeBlocks('landform.xMeters', lf.xMeters, bm),
      z: toWholeBlocks('landform.zMeters', lf.zMeters, bm),
      radiusBlocks,
      deltaTicks:
        (lf.kind === 'basin' ? -1 : 1) * toTicks('landform.deltaMeters', lf.deltaMeters, bm),
      retainWater: lf.retainWater ?? true,
    });
  });
  return Object.freeze({
    id: spec.id,
    riverWidths,
    ...(spec.rivers && { rivers: spec.rivers }),
    ...(spec.waterPolicy && { waterPolicy: spec.waterPolicy }),
    sources: spec.sources,
    sourceIndex: spec.sourceIndex,
    blockMeters: bm,
    tileBlocks,
    minTx: floorDiv(minX, tileBlocks),
    minTz: floorDiv(minZ, tileBlocks),
    maxTx: floorDiv(minX + widthBlocks - 1, tileBlocks) + 1,
    maxTz: floorDiv(minZ + depthBlocks - 1, tileBlocks) + 1,
    seaLevelTicks: toTicks('seaLevelMeters', spec.seaLevelMeters, bm),
    baseElevationTicks: toTicks('baseElevationMeters', spec.baseElevationMeters, bm),
    reliefTicks: toTicks('reliefMeters', spec.reliefMeters, bm),
    maxBuildSlopeTicks: slope,
    landforms: Object.freeze(landforms),
  });
};

export const assertTileInDomain = (tile: SignedTile, t: NormalizedTerrain): SignedTile => {
  if (!Number.isInteger(tile.tx) || !Number.isInteger(tile.tz)) {
    throw new RangeError('tile coordinates must be finite integers');
  }
  const tx = normalizeZero(tile.tx);
  const tz = normalizeZero(tile.tz);
  if (tx < t.minTx || tx >= t.maxTx || tz < t.minTz || tz >= t.maxTz) {
    throw new RangeError(`tile (${tx}, ${tz}) is outside domain`);
  }
  return { tx, tz };
};

export const sortEdits = (edits: readonly RegionEdit[]): readonly RegionEdit[] =>
  edits
    .map((e) => {
      if (
        !e.id ||
        ![e.x, e.z, e.radiusBlocks, e.deltaTicks].every(Number.isInteger) ||
        e.radiusBlocks < 0
      ) {
        throw new RangeError(`invalid edit ${e.id}`);
      }
      return Object.freeze({
        id: e.id,
        x: normalizeZero(e.x),
        z: normalizeZero(e.z),
        radiusBlocks: normalizeZero(e.radiusBlocks),
        deltaTicks: normalizeZero(e.deltaTicks),
      });
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : a.x - b.x || a.z - b.z));

export const editOverlaps = (e: RegionEdit, x0: number, z0: number, x1: number, z1: number) =>
  e.x + e.radiusBlocks >= x0 &&
  e.x - e.radiusBlocks < x1 &&
  e.z + e.radiusBlocks >= z0 &&
  e.z - e.radiusBlocks < z1;

const mix = (s: number, v: number): number => {
  const h = Math.imul(s ^ (v | 0), FNV_PRIME);
  return (h ^ (h >>> 15)) >>> 0;
};

export const hashCoords = (seed: number, a: number, b: number, c: number): number =>
  mix(mix(mix(mix(FNV_LO, seed), a), b), c);

export const createHasher = () => {
  let [lo, hi] = [FNV_LO, FNV_HI];
  const addInt = (v: number): void => {
    lo = mix(lo, v | 0);
    hi = mix(hi, (v | 0) ^ lo);
  };
  const addString = (s: string): void => {
    addInt(s.length);
    for (let i = 0; i < s.length; i += 1) addInt(s.charCodeAt(i));
  };
  return {
    addInt,
    addString,
    hex: () => hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0'),
  };
};

export const formatId = (
  terrainId: string,
  seed: number,
  tag: string,
  a: number,
  b: number,
): string => `${terrainId}:${seed}:${tag}:${a},${b}`;
