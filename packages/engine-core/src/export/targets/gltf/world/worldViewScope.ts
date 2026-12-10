import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import type { AshfoxSettingsOverride } from '../../../../settings';
import { chunkLodSteps } from './worldBorder';
import { ensureChunkColumnScratch } from './worldColumns';
import {
  assembleWorldGltfBundle,
  buildWorldChunkArtifact,
  type WorldChunkArtifact,
  type WorldGltfBundle,
} from './worldGltf';

/** Matches `INTERIOR_PROP_CULL_M` (64m) plus building half-extent margin (24m). */
const WORLD_INTERIOR_VIEW_RADIUS_M = 88;
/** Margin around chunk AABBs for trees/shadows leaning across chunk boundaries. */
const CHUNK_FRUSTUM_PAD_M = 32;
/** Margin around settlement building placements for frustum inclusion. */
const BUILDING_FRUSTUM_PAD_M = 24;
/** Angular safety margin (radians) added to horizontal half-FOV. */
const FRUSTUM_ANGLE_PAD_RAD = 0.08;

export interface WorldViewFrustum {
  readonly camPos: readonly [number, number, number];
  readonly lookAt: readonly [number, number, number];
  readonly fovDeg: number;
  readonly aspect: number;
  readonly viewRadius?: number;
}

interface FrustumBasis2D {
  readonly camX: number;
  readonly camZ: number;
  readonly fwdX: number;
  readonly fwdZ: number;
  readonly rightX: number;
  readonly rightZ: number;
  readonly cosH: number;
  readonly sinH: number;
  readonly focusDist: number;
  readonly hasDir: boolean;
}

const buildFrustumBasis = (view: WorldViewFrustum): FrustumBasis2D => {
  const dx = view.lookAt[0] - view.camPos[0];
  const dz = view.lookAt[2] - view.camPos[2];
  const horiz = Math.hypot(dx, dz);
  const halfVFov = ((view.fovDeg * Math.PI) / 180) * 0.5;
  const halfHFov = Math.min(
    Math.PI * 0.49,
    Math.atan(Math.tan(halfVFov) * Math.max(0.25, view.aspect)) + FRUSTUM_ANGLE_PAD_RAD,
  );
  if (horiz <= 1e-4) {
    return {
      camX: view.camPos[0],
      camZ: view.camPos[2],
      fwdX: 0,
      fwdZ: -1,
      rightX: 1,
      rightZ: 0,
      cosH: Math.cos(halfHFov),
      sinH: Math.sin(halfHFov),
      focusDist: Math.abs(view.lookAt[1] - view.camPos[1]),
      hasDir: false,
    };
  }
  const fwdX = dx / horiz;
  const fwdZ = dz / horiz;
  return {
    camX: view.camPos[0],
    camZ: view.camPos[2],
    fwdX,
    fwdZ,
    rightX: -fwdZ,
    rightZ: fwdX,
    cosH: Math.cos(halfHFov),
    sinH: Math.sin(halfHFov),
    focusDist: horiz,
    hasDir: true,
  };
};

const aabbDistSqXZ = (
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  x: number,
  z: number,
): number => {
  const cx = Math.max(minX, Math.min(x, maxX));
  const cz = Math.max(minZ, Math.min(z, maxZ));
  const dx = cx - x;
  const dz = cz - z;
  return dx * dx + dz * dz;
};

const aabbIntersectsFrustum = (
  minX: number,
  maxX: number,
  minZ: number,
  maxZ: number,
  basis: FrustumBasis2D,
  pad: number,
): boolean => {
  if (!basis.hasDir) return true;
  const x0 = minX - pad;
  const x1 = maxX + pad;
  const z0 = minZ - pad;
  const z1 = maxZ + pad;
  const corners: readonly (readonly [number, number])[] = [
    [x0, z0],
    [x1, z0],
    [x0, z1],
    [x1, z1],
  ];
  let inFront = false;
  let inLeft = false;
  let inRight = false;
  for (const [x, z] of corners) {
    const vx = x - basis.camX;
    const vz = z - basis.camZ;
    const f = vx * basis.fwdX + vz * basis.fwdZ;
    const r = vx * basis.rightX + vz * basis.rightZ;
    if (f >= 0) inFront = true;
    if (r * basis.cosH + f * basis.sinH >= 0) inLeft = true;
    if (-r * basis.cosH + f * basis.sinH >= 0) inRight = true;
  }
  return inFront && inLeft && inRight;
};

/** Selects the `(cx, cz)` chunks visible from a single camera view in canonical `(cz, cx)` order. */
export const selectVisibleWorldChunks = (
  hf: WorldHeightfield,
  view: WorldViewFrustum,
): readonly (readonly [number, number])[] => {
  const basis = buildFrustumBasis(view);
  const maxDist = view.viewRadius ?? Math.hypot(hf.size, hf.size) * 2;
  const maxDistSq = maxDist * maxDist;
  const origin = -hf.size * 0.5;
  const selected: [number, number][] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    const minZ = origin + cz * hf.chunkSize;
    const maxZ = minZ + hf.chunkSize;
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const minX = origin + cx * hf.chunkSize;
      const maxX = minX + hf.chunkSize;
      const containsCam =
        basis.camX >= minX && basis.camX <= maxX && basis.camZ >= minZ && basis.camZ <= maxZ;
      if (containsCam) {
        selected.push([cx, cz]);
        continue;
      }
      if (aabbDistSqXZ(minX, maxX, minZ, maxZ, basis.camX, basis.camZ) > maxDistSq) continue;
      if (aabbIntersectsFrustum(minX, maxX, minZ, maxZ, basis, CHUNK_FRUSTUM_PAD_M)) {
        selected.push([cx, cz]);
      }
    }
  }
  return selected;
};

/** Selects settlement structure IDs whose interior props can be visible from a single camera view. */
export const selectVisibleSettlementStructures = (
  product: WorldProduct,
  view: WorldViewFrustum,
): ReadonlySet<string> => {
  const basis = buildFrustumBasis(view);
  const maxDistSq = WORLD_INTERIOR_VIEW_RADIUS_M * WORLD_INTERIOR_VIEW_RADIUS_M;
  const visible = new Set<string>();
  for (const settlement of product.settlements) {
    for (const p of settlement.placements) {
      if (visible.has(p.structure)) continue;
      const dx = p.position[0] - basis.camX;
      const dz = p.position[2] - basis.camZ;
      if (dx * dx + dz * dz > maxDistSq) continue;
      if (
        aabbIntersectsFrustum(
          p.position[0],
          p.position[0],
          p.position[2],
          p.position[2],
          basis,
          BUILDING_FRUSTUM_PAD_M,
        )
      ) {
        visible.add(p.structure);
      }
    }
  }
  return visible;
};

/** Builds a view-scoped world GLB bundle containing only the chunks visible from `view`. */
export const buildWorldViewGltfBundle = (
  product: WorldProduct,
  view: WorldViewFrustum,
  settings?: AshfoxSettingsOverride,
): WorldGltfBundle => {
  const hf = product.heightfield;
  const n = Math.max(1, Math.round(hf.chunkSize / chunkLodSteps(hf)[0]!));
  const scratch = ensureChunkColumnScratch(null, n * n);
  const coords = selectVisibleWorldChunks(hf, view);
  const chunks: WorldChunkArtifact[] = [];
  for (const [cx, cz] of coords) {
    chunks.push(buildWorldChunkArtifact(product, cx, cz, scratch, settings));
  }
  return assembleWorldGltfBundle(product, chunks, undefined, undefined, settings, {
    partial: true,
  });
};
