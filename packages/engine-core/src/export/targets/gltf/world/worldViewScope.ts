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

interface FrustumPlane {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly d: number;
}

interface ViewFrustum3D {
  readonly camX: number;
  readonly camY: number;
  readonly camZ: number;
  readonly planes: readonly FrustumPlane[];
}

interface Aabb3D {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minZ: number;
  readonly maxZ: number;
}

const makePlane = (
  nx: number,
  ny: number,
  nz: number,
  cam: readonly [number, number, number],
): FrustumPlane => ({
  nx,
  ny,
  nz,
  d: -(nx * cam[0] + ny * cam[1] + nz * cam[2]),
});

const buildViewFrustum = (view: WorldViewFrustum): ViewFrustum3D => {
  const [camX, camY, camZ] = view.camPos;
  const dx = view.lookAt[0] - camX;
  const dy = view.lookAt[1] - camY;
  const dz = view.lookAt[2] - camZ;
  const len = Math.hypot(dx, dy, dz);
  if (len <= 1e-6) {
    return { camX, camY, camZ, planes: [] };
  }
  const fx = dx / len;
  const fy = dy / len;
  const fz = dz / len;
  const rLen = Math.hypot(-fz, fx);
  const rx = rLen > 1e-6 ? -fz / rLen : 1;
  const rz = rLen > 1e-6 ? fx / rLen : 0;
  // up = right x forward (ry is 0 in Y-up world space).
  const ux = -rz * fy;
  const uy = rz * fx - rx * fz;
  const uz = rx * fy;
  const rawHalfV = Math.max(1e-3, Math.min(Math.PI * 0.49, ((view.fovDeg * Math.PI) / 180) * 0.5));
  const halfV = Math.min(Math.PI * 0.49, rawHalfV + FRUSTUM_ANGLE_PAD_RAD);
  const halfH = Math.min(
    Math.PI * 0.49,
    Math.atan(Math.tan(rawHalfV) * Math.max(0.25, view.aspect)) + FRUSTUM_ANGLE_PAD_RAD,
  );
  const [cosH, sinH, cosV, sinV] = [
    Math.cos(halfH),
    Math.sin(halfH),
    Math.cos(halfV),
    Math.sin(halfV),
  ];
  const cam = view.camPos;
  return {
    camX,
    camY,
    camZ,
    planes: [
      makePlane(fx, fy, fz, cam),
      makePlane(rx * cosH + fx * sinH, fy * sinH, rz * cosH + fz * sinH, cam),
      makePlane(-rx * cosH + fx * sinH, fy * sinH, -rz * cosH + fz * sinH, cam),
      makePlane(ux * cosV + fx * sinV, uy * cosV + fy * sinV, uz * cosV + fz * sinV, cam),
      makePlane(-ux * cosV + fx * sinV, -uy * cosV + fy * sinV, -uz * cosV + fz * sinV, cam),
    ],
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

const aabbIntersectsFrustum = (box: Aabb3D, frustum: ViewFrustum3D, pad: number): boolean => {
  const x0 = box.minX - pad;
  const x1 = box.maxX + pad;
  const y0 = box.minY - pad;
  const y1 = box.maxY + pad;
  const z0 = box.minZ - pad;
  const z1 = box.maxZ + pad;
  for (const plane of frustum.planes) {
    const px = plane.nx >= 0 ? x1 : x0;
    const py = plane.ny >= 0 ? y1 : y0;
    const pz = plane.nz >= 0 ? z1 : z0;
    if (plane.nx * px + plane.ny * py + plane.nz * pz + plane.d < 0) return false;
  }
  return true;
};

const structurePlacementBox = (
  product: WorldProduct,
  placement: WorldProduct['settlements'][number]['placements'][number],
): Aabb3D => {
  const ref = product.structures?.[placement.structure];
  const height = ref && Number.isFinite(ref.size[1]) ? Math.max(0, ref.size[1]) : 0;
  const halfFootprint =
    placement.footprint &&
    Number.isFinite(placement.footprint[0]) &&
    Number.isFinite(placement.footprint[1])
      ? Math.max(0, placement.footprint[0], placement.footprint[1]) * 0.5
      : 0;
  return {
    minX: placement.position[0] - halfFootprint,
    maxX: placement.position[0] + halfFootprint,
    minY: placement.position[1],
    maxY: placement.position[1] + height,
    minZ: placement.position[2] - halfFootprint,
    maxZ: placement.position[2] + halfFootprint,
  };
};

const heightfieldVerticalBounds = (hf: WorldHeightfield): readonly [number, number] => {
  const rawMinY = Number.isFinite(hf.heightMin) ? hf.heightMin : 0;
  const rawMaxY = Number.isFinite(hf.heightMax) ? hf.heightMax : rawMinY;
  return [Math.min(rawMinY, rawMaxY), Math.max(rawMinY, rawMaxY)];
};

const isChunkVisible = (box: Aabb3D, frustum: ViewFrustum3D, maxDistSq: number): boolean => {
  const containsCam =
    frustum.camX >= box.minX &&
    frustum.camX <= box.maxX &&
    frustum.camZ >= box.minZ &&
    frustum.camZ <= box.maxZ;
  if (containsCam) return true;
  if (
    aabbDistSqXZ(box.minX, box.maxX, box.minZ, box.maxZ, frustum.camX, frustum.camZ) > maxDistSq
  ) {
    return false;
  }
  return aabbIntersectsFrustum(box, frustum, CHUNK_FRUSTUM_PAD_M);
};

/** Selects the `(cx, cz)` chunks visible from a single camera view in canonical `(cz, cx)` order. */
export const selectVisibleWorldChunks = (
  hf: WorldHeightfield,
  view: WorldViewFrustum,
): readonly (readonly [number, number])[] => {
  const frustum = buildViewFrustum(view);
  const maxDist = view.viewRadius ?? Math.hypot(hf.size, hf.size) * 2;
  const maxDistSq = maxDist * maxDist;
  const origin = -hf.size * 0.5;
  const [minY, maxY] = heightfieldVerticalBounds(hf);
  const selected: [number, number][] = [];
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    const minZ = origin + cz * hf.chunkSize;
    const maxZ = minZ + hf.chunkSize;
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const minX = origin + cx * hf.chunkSize;
      const maxX = minX + hf.chunkSize;
      if (isChunkVisible({ minX, maxX, minY, maxY, minZ, maxZ }, frustum, maxDistSq)) {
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
  const frustum = buildViewFrustum(view);
  const maxDistSq = WORLD_INTERIOR_VIEW_RADIUS_M * WORLD_INTERIOR_VIEW_RADIUS_M;
  const visible = new Set<string>();
  for (const settlement of product.settlements) {
    for (const p of settlement.placements) {
      if (visible.has(p.structure)) continue;
      const dx = p.position[0] - frustum.camX;
      const dz = p.position[2] - frustum.camZ;
      if (dx * dx + dz * dz > maxDistSq) continue;
      if (
        aabbIntersectsFrustum(structurePlacementBox(product, p), frustum, BUILDING_FRUSTUM_PAD_M)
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
