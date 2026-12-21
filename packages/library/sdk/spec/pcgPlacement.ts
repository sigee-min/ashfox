/**
 * Closed PCG placement and cross-cell owner reference contract (Layer 1 spec SSOT).
 *
 * Placement records carry zero geometry: they bind a stable ID, half-open owner
 * cell, archetype digest, local metric transform, unit quaternion rotation, seed,
 * variant ID, XZ footprint, skirt depth, collision bounds and nearby `interior_props`
 * references. Non-owner cells overlapped by the footprint store only a reference to
 * the owner cell. Record size and validation cost are independent of mesh size.
 */

import { wireRequired, type WireTable } from './wire.ts';
import {
  assertPcgCoord2,
  assertPcgDigest,
  assertPcgSafePath,
  assertPcgU32,
  checkPcgRecord,
  failPcg,
  pcgBoundsXzOverlaps,
  pcgCellBounds,
  pcgCompareCoord,
  pcgFloorDiv,
  pcgNormZero,
  pcgPointInBoundsXz,
  pcgValidateBounds3,
  type PcgBoundsXz,
  type PcgCoord2,
  type PcgQuat,
  type PcgVec3,
} from './pcgTile.ts';

export const PCG_COLLISION_MODES = Object.freeze(['none', 'aabb', 'mesh', 'compound'] as const);
export type PcgCollisionMode = (typeof PCG_COLLISION_MODES)[number];

export interface PcgLocalTransform {
  readonly position: PcgVec3;
  readonly scale: PcgVec3;
}

export interface PcgCollisionSpec {
  readonly mode: PcgCollisionMode;
  readonly boundsMin: PcgVec3;
  readonly boundsMax: PcgVec3;
}

export interface PcgInteriorPropRef {
  readonly id: string;
  readonly archetypeHash: string;
  readonly path: string;
  readonly maxDistanceM: number;
}

export interface PcgPlacement {
  readonly id: string;
  readonly ownerCell: PcgCoord2;
  readonly archetypeHash: string;
  readonly localTransform: PcgLocalTransform;
  readonly rotation: PcgQuat;
  readonly seed: number;
  readonly variantId: number;
  readonly footprint: PcgBoundsXz;
  readonly skirt: number;
  readonly collision: PcgCollisionSpec;
  readonly interiorPropsRefs: readonly PcgInteriorPropRef[];
}

export interface PcgPlacementRef {
  readonly id: string;
  readonly ownerCell: PcgCoord2;
}

export const PCG_LOCAL_TRANSFORM_WIRE = {
  position: wireRequired('vec3'),
  scale: wireRequired('vec3'),
} as const satisfies WireTable;

export const PCG_FOOTPRINT_WIRE = {
  minX: wireRequired('finite'),
  minZ: wireRequired('finite'),
  maxX: wireRequired('finite'),
  maxZ: wireRequired('finite'),
} as const satisfies WireTable;

export const PCG_COLLISION_WIRE = {
  mode: wireRequired('enum', PCG_COLLISION_MODES),
  boundsMin: wireRequired('vec3'),
  boundsMax: wireRequired('vec3'),
} as const satisfies WireTable;

export const PCG_INTERIOR_PROP_REF_WIRE = {
  id: wireRequired('text'),
  archetypeHash: wireRequired('text'),
  path: wireRequired('text'),
  maxDistanceM: wireRequired('positive'),
} as const satisfies WireTable;

export const PCG_PLACEMENT_WIRE = {
  id: wireRequired('text'),
  ownerCell: wireRequired('list'),
  archetypeHash: wireRequired('text'),
  localTransform: wireRequired('record'),
  rotation: wireRequired('list'),
  seed: wireRequired('index'),
  variantId: wireRequired('index'),
  footprint: wireRequired('record'),
  skirt: wireRequired('nonneg'),
  collision: wireRequired('record'),
  interiorPropsRefs: wireRequired('list'),
} as const satisfies WireTable;

export const PCG_PLACEMENT_REF_WIRE = {
  id: wireRequired('text'),
  ownerCell: wireRequired('list'),
} as const satisfies WireTable;

const PCG_QUAT_TOL = 1e-4;

const readUnitQuat = (value: unknown, label: string): PcgQuat => {
  if (!Array.isArray(value) || value.length !== 4) failPcg(`${label} must be a 4-tuple quaternion`);
  if (!value.every((n: unknown) => typeof n === 'number' && Number.isFinite(n)))
    failPcg(`${label} must contain finite numbers`);
  const [x, y, z, w] = value as [number, number, number, number];
  const norm = Math.sqrt(x * x + y * y + z * z + w * w);
  if (Math.abs(norm - 1) > PCG_QUAT_TOL) failPcg(`${label} must be a unit quaternion`);
  return [pcgNormZero(x), pcgNormZero(y), pcgNormZero(z), pcgNormZero(w)];
};

const readInteriorPropRefs = (value: unknown, label: string): readonly PcgInteriorPropRef[] => {
  if (!Array.isArray(value)) failPcg(`${label} must be an array`);
  const out: PcgInteriorPropRef[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const rec = checkPcgRecord(value[i], PCG_INTERIOR_PROP_REF_WIRE, `${label}[${i}]`);
    const id = rec.id as string;
    if (i > 0 && out[i - 1]!.id >= id) failPcg(`${label} must be sorted and unique by id`);
    out.push({
      id,
      archetypeHash: assertPcgDigest(rec.archetypeHash, `${label}[${i}].archetypeHash`),
      path: assertPcgSafePath(rec.path, `${label}[${i}].path`),
      maxDistanceM: rec.maxDistanceM as number,
    });
  }
  return out;
};

/** Exact grid cells overlapped by a half-open XZ footprint (floor negatives). */
export const pcgFootprintCells = (footprint: PcgBoundsXz, cellSizeM: number): PcgCoord2[] => {
  const minCx = Math.floor(footprint.minX / cellSizeM);
  const minCz = Math.floor(footprint.minZ / cellSizeM);
  const maxCx = footprint.maxX > footprint.minX ? Math.ceil(footprint.maxX / cellSizeM) - 1 : minCx;
  const maxCz = footprint.maxZ > footprint.minZ ? Math.ceil(footprint.maxZ / cellSizeM) - 1 : minCz;
  const cells: PcgCoord2[] = [];
  for (let cz = minCz; cz <= maxCz; cz += 1) {
    for (let cx = minCx; cx <= maxCx; cx += 1) {
      cells.push([pcgNormZero(cx), pcgNormZero(cz)]);
    }
  }
  return cells;
};

export const pcgComparePlacement = (a: PcgPlacement, b: PcgPlacement): number =>
  pcgCompareCoord(a.ownerCell, b.ownerCell) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const pcgComparePlacementRef = (a: PcgPlacementRef, b: PcgPlacementRef): number =>
  pcgCompareCoord(a.ownerCell, b.ownerCell) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const readPcgPlacement = (
  value: unknown,
  cellCoord: PcgCoord2,
  cellSizeM: number,
  label: string,
): PcgPlacement => {
  const rec = checkPcgRecord(value, PCG_PLACEMENT_WIRE, label);
  const ownerCell = assertPcgCoord2(rec.ownerCell, `${label}.ownerCell`);
  if (ownerCell[0] !== cellCoord[0] || ownerCell[1] !== cellCoord[1])
    failPcg(`${label}.ownerCell (${ownerCell[0]},${ownerCell[1]}) mismatches chunk`);
  const tx = checkPcgRecord(
    rec.localTransform,
    PCG_LOCAL_TRANSFORM_WIRE,
    `${label}.localTransform`,
  );
  const pos = tx.position as PcgVec3;
  const scale = tx.scale as PcgVec3;
  if (pos[0] < 0 || pos[0] >= cellSizeM || pos[2] < 0 || pos[2] >= cellSizeM)
    failPcg(`${label}.localTransform.position must lie in [0, ${cellSizeM}) on X and Z`);
  if (scale[0] <= 0 || scale[1] <= 0 || scale[2] <= 0)
    failPcg(`${label}.localTransform.scale must be strictly positive`);
  const fpRec = checkPcgRecord(rec.footprint, PCG_FOOTPRINT_WIRE, `${label}.footprint`);
  const footprint: PcgBoundsXz = {
    minX: pcgNormZero(fpRec.minX as number),
    minZ: pcgNormZero(fpRec.minZ as number),
    maxX: pcgNormZero(fpRec.maxX as number),
    maxZ: pcgNormZero(fpRec.maxZ as number),
  };
  if (footprint.maxX < footprint.minX || footprint.maxZ < footprint.minZ)
    failPcg(`${label}.footprint has inverted bounds`);
  const ownerBounds = pcgCellBounds(ownerCell[0], ownerCell[1], cellSizeM);
  const zeroArea = footprint.maxX === footprint.minX || footprint.maxZ === footprint.minZ;
  const touches = zeroArea
    ? pcgPointInBoundsXz(footprint.minX, footprint.minZ, ownerBounds)
    : pcgBoundsXzOverlaps(footprint, ownerBounds);
  if (!touches) failPcg(`${label}.footprint does not overlap ownerCell`);
  const colRec = checkPcgRecord(rec.collision, PCG_COLLISION_WIRE, `${label}.collision`);
  const colBounds = pcgValidateBounds3(colRec.boundsMin, colRec.boundsMax, `${label}.collision`);
  return {
    id: rec.id as string,
    ownerCell,
    archetypeHash: assertPcgDigest(rec.archetypeHash, `${label}.archetypeHash`),
    localTransform: {
      position: [pcgNormZero(pos[0]), pcgNormZero(pos[1]), pcgNormZero(pos[2])],
      scale: [pcgNormZero(scale[0]), pcgNormZero(scale[1]), pcgNormZero(scale[2])],
    },
    rotation: readUnitQuat(rec.rotation, `${label}.rotation`),
    seed: assertPcgU32(rec.seed, `${label}.seed`),
    variantId: assertPcgU32(rec.variantId, `${label}.variantId`),
    footprint,
    skirt: pcgNormZero(rec.skirt as number),
    collision: {
      mode: colRec.mode as PcgCollisionMode,
      boundsMin: colBounds.min,
      boundsMax: colBounds.max,
    },
    interiorPropsRefs: readInteriorPropRefs(rec.interiorPropsRefs, `${label}.interiorPropsRefs`),
  };
};

export const readPcgPlacementRef = (
  value: unknown,
  cellCoord: PcgCoord2,
  label: string,
): PcgPlacementRef => {
  const rec = checkPcgRecord(value, PCG_PLACEMENT_REF_WIRE, label);
  const ownerCell = assertPcgCoord2(rec.ownerCell, `${label}.ownerCell`);
  if (ownerCell[0] === cellCoord[0] && ownerCell[1] === cellCoord[1])
    failPcg(`${label} must reference a different ownerCell`);
  return { id: rec.id as string, ownerCell };
};

export const pcgOwnerPageKey = (ownerCell: PcgCoord2, cellsPerPageAxis: number): string =>
  `${pcgFloorDiv(ownerCell[0], cellsPerPageAxis)},${pcgFloorDiv(ownerCell[1], cellsPerPageAxis)}`;
