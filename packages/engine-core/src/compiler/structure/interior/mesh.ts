import { readCell } from '../bricks';
import { boxYawCosSin, rotateBoxCorner, rotatedBoxBounds16 } from './propFootprint';
import { bakeRoomSurfaceLighting } from './contactAo';
import { appendPackedBatch, readableMeshBatch } from '../mesh/atlasDemote';
import { type BatchDraft, BatchStore, createBatchDraft } from '../mesh/batch';
import type { CompiledModel } from '../../../model/compiled';
import {
  CUBE_FACE_DIRECTIONS,
  CUBE_FACE_FRAMES,
  type CubeFaceDirection,
} from '../../../model/scene';
import { linearTintFromHex } from '../../../textures/colorSpace';
import { clamp01 } from '@ashfox/internal-contracts';
import {
  SUBVOXEL_UNITS_PER_BLOCK,
  type CompiledInteriorRoom,
  type StructureBakedBatch,
  type StructureGrid,
  type StructureLightingField,
  type StructurePropInstance,
  type SubVoxelBoxIR,
} from '../contract';
import { failEval, DIRS6, northForwardInstanceYaw } from '../spatial';

const EPS = 1e-6;

const FLUSH_EPS = 1e-4;

interface RoomMeshCtx {
  readonly glazing?: boolean;
  readonly grid: StructureGrid;
  readonly reads?: Set<number>;
  readonly hw: number;
  readonly hd: number;
  readonly maxY: number;
  readonly floorY: number;
  readonly faceNeighbors?: FaceNeighborLookup;
  readonly faces?: Set<string>;
  readonly lighting?: ReturnType<typeof bakeRoomSurfaceLighting>;
}

const isSolidOpaqueVoxel = (
  { grid, maxY, reads }: RoomMeshCtx,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= maxY || z < 0 || z >= d) return false;
  const idx = (y * d + z) * w + x;
  reads?.add(idx);
  const v = readCell(grid.voxels,idx);
  return v > 0 && (grid.customTags.get(idx) ?? null) === null && grid.states[v]!.descriptor.solidOpaque;
};

const isRotatedDownOccluded = (ctx: RoomMeshCtx, box: SubVoxelBoxIR): boolean => {
  if (box.from_16[1] > ctx.floorY + FLUSH_EPS || box.from_16[1] < ctx.floorY - 1.5) return false;
  const yb = Math.floor((ctx.floorY - 0.5) / SUBVOXEL_UNITS_PER_BLOCK);
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const x0 = Math.floor((rx0 + EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const x1 = Math.floor((rx1 - EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const z0 = Math.floor((rz0 + EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const z1 = Math.floor((rz1 - EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (!isSolidOpaqueVoxel(ctx, x, yb, z)) return false;
    }
  }
  return x1 >= x0 && z1 >= z0;
};

type Axis = 0 | 1 | 2;

type FaceNeighborLookup = ReadonlyMap<string, readonly SubVoxelBoxIR[]>;

const faceCellKey = (axis: Axis, front: boolean, at: number, u: number, v: number): string =>
  `${axis}:${front}:${Math.round(at / FLUSH_EPS)}:${u}:${v}`;

const indexOpaqueBoxFaces = (boxes: readonly SubVoxelBoxIR[]): FaceNeighborLookup => {
  const index = new Map<string, SubVoxelBoxIR[]>();
  for (const box of boxes) {
    if (box.layer !== 'opaque' || Math.abs(box.rotation_y_deg ?? 0) > 0.01) continue;
    for (const dir of CUBE_FACE_DIRECTIONS) {
      const {
        axes: [axis, uAxis, vAxis],
        normalSign,
      } = CUBE_FACE_FRAMES[dir];
      indexBoxFace(index, box, axis, uAxis, vAxis, normalSign > 0);
    }
  }
  return index;
};

const indexBoxFace = (
  index: Map<string, SubVoxelBoxIR[]>,
  box: SubVoxelBoxIR,
  axis: Axis,
  uAxis: Axis,
  vAxis: Axis,
  front: boolean,
): void => {
  const at = front ? box.from_16[axis] : box.to_16[axis];
  // Conservative cell bounds preserve the exact EPS-tolerant containment test
  // even for fractional edges at tile boundaries.
  const u0 = Math.floor((box.from_16[uAxis] - EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const u1 = Math.floor((box.to_16[uAxis] + EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const v0 = Math.floor((box.from_16[vAxis] - EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  const v1 = Math.floor((box.to_16[vAxis] + EPS) / SUBVOXEL_UNITS_PER_BLOCK);
  for (let v = v0; v <= v1; v += 1) {
    for (let u = u0; u <= u1; u += 1) {
      const key = faceCellKey(axis, front, at, u, v);
      const boxes = index.get(key);
      if (boxes) boxes.push(box);
      else index.set(key, [box]);
    }
  }
};

const isBoxCoveringSubQuad = (
  ctx: RoomMeshCtx,
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  clampedToY: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean => {
  if (box.layer !== 'opaque' || !ctx.faceNeighbors) return false;
  const {
    axes: [axis, uAxis, vAxis],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  const front = normalSign > 0;
  const at = front ? (axis === 1 ? clampedToY : box.to_16[axis]) : box.from_16[axis];
  if (front && axis === 1 && at >= ctx.maxY * SUBVOXEL_UNITS_PER_BLOCK) return false;
  // Mesh emission splits each subquad at the SUBVOXEL_UNITS_PER_BLOCK-sized tile boundaries, so
  // its lower in-plane corner identifies the single cell to query.
  const key = faceCellKey(
    axis,
    front,
    at,
    Math.floor(a0 / SUBVOXEL_UNITS_PER_BLOCK),
    Math.floor(b0 / SUBVOXEL_UNITS_PER_BLOCK),
  );
  ctx.faces?.add(key);
  return (ctx.faceNeighbors.get(key) ?? []).some(
    (other) =>
      other !== box &&
      (front ? other.from_16[axis] <= at : other.to_16[axis] >= at) &&
      other.from_16[uAxis] <= a0 + EPS &&
      other.to_16[uAxis] >= a1 - EPS &&
      other.from_16[vAxis] <= b0 + EPS &&
      other.to_16[vAxis] >= b1 - EPS,
  );
};

const isVerticalSubQuadOccluded = (
  ctx: RoomMeshCtx,
  box: SubVoxelBoxIR,
  dir: 'up' | 'down',
  clampedToY: number,
  midX: number,
  midZ: number,
): boolean => {
  const bx = Math.floor(midX / SUBVOXEL_UNITS_PER_BLOCK);
  const bz = Math.floor(midZ / SUBVOXEL_UNITS_PER_BLOCK);
  if (dir === 'down') {
    if (box.from_16[1] <= ctx.floorY + FLUSH_EPS && box.from_16[1] >= ctx.floorY - 1.5) {
      return isSolidOpaqueVoxel(
        ctx,
        bx,
        Math.floor((ctx.floorY - 0.5) / SUBVOXEL_UNITS_PER_BLOCK),
        bz,
      );
    }
    const snap = Math.round(box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK);
    if (Math.abs(box.from_16[1] - snap * SUBVOXEL_UNITS_PER_BLOCK) > FLUSH_EPS) return false;
    return isSolidOpaqueVoxel(ctx, bx, snap - 1, bz);
  }
  if (clampedToY <= ctx.floorY + FLUSH_EPS) return false;
  const snap = Math.round(clampedToY / SUBVOXEL_UNITS_PER_BLOCK);
  if (Math.abs(clampedToY - snap * SUBVOXEL_UNITS_PER_BLOCK) > FLUSH_EPS) return false;
  return isSolidOpaqueVoxel(ctx, bx, snap, bz);
};

const isSubQuadOccluded = (
  ctx: RoomMeshCtx,
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  clampedToY: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean => {
  if (isBoxCoveringSubQuad(ctx, box, dir, clampedToY, a0, a1, b0, b1)) return true;
  const midU = (a0 + a1) * 0.5;
  const midV = (b0 + b1) * 0.5;
  if (dir === 'up' || dir === 'down') {
    return isVerticalSubQuadOccluded(ctx, box, dir, clampedToY, midU, midV);
  }
  const {
    axes: [axis],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  const posSide = normalSign > 0;
  const pos16 = posSide ? box.to_16[axis] : box.from_16[axis];
  const snap = Math.round(pos16 / SUBVOXEL_UNITS_PER_BLOCK);
  if (Math.abs(pos16 - snap * SUBVOXEL_UNITS_PER_BLOCK) > FLUSH_EPS) return false;
  const nb = snap + (posSide ? 0 : -1);
  const uCell = Math.floor(midU / SUBVOXEL_UNITS_PER_BLOCK);
  const yCell = Math.floor(midV / SUBVOXEL_UNITS_PER_BLOCK);
  return isSolidOpaqueVoxel(ctx, axis === 2 ? uCell : nb, yCell, axis === 2 ? nb : uCell);
};

interface FaceProjection {
  readonly uMin: number;
  readonly uMax: number;
  readonly vMin: number;
  readonly vMax: number;
  readonly uFlip: boolean;
  readonly vFlip: boolean;
}

const faceProjection = (
  dir: CubeFaceDirection,
  box: SubVoxelBoxIR,
  clampedToY: number,
): FaceProjection => {
  const {
    axes: [, u, v],
    uSign,
    vSign,
  } = CUBE_FACE_FRAMES[dir];
  return {
    uMin: box.from_16[u],
    uMax: box.to_16[u],
    vMin: box.from_16[v],
    vMax: v === 1 ? clampedToY : box.to_16[v],
    uFlip: uSign < 0,
    vFlip: vSign < 0,
  };
};

const splitTileIntervals = (
  min16: number,
  max16: number,
): readonly (readonly [number, number, number])[] => {
  if (max16 - min16 <= EPS) return [];
  const out: [number, number, number][] = [];
  let cur = min16;
  while (cur < max16 - EPS) {
    const tileIdx = Math.floor(cur / SUBVOXEL_UNITS_PER_BLOCK);
    const tileBase = tileIdx * SUBVOXEL_UNITS_PER_BLOCK;
    const next = Math.min(max16, (tileIdx + 1) * SUBVOXEL_UNITS_PER_BLOCK);
    if (next - cur > EPS) out.push([cur, next, tileBase]);
    cur = next;
  }
  return out;
};

const lerpQuad = (v0: number, v1: number, v2: number, v3: number, s: number, t: number): number =>
  (v0 * (1 - s) + v1 * s) * (1 - t) + (v3 * (1 - s) + v2 * s) * t;

const emitSubQuad = (
  batch: BatchDraft,
  pos12: readonly number[],
  col12: readonly number[],
  rnx: number,
  rny: number,
  rnz: number,
  stuv: readonly [number, number, number, number, number, number, number, number],
): void => {
  const [s0, s1, t0, t1, uL, uR, vBot, vTop] = stuv;
  const base = batch.positions.length / 3;
  const corners: readonly (readonly [number, number, number, number])[] = [
    [s0, t0, uL, vBot],
    [s1, t0, uR, vBot],
    [s1, t1, uR, vTop],
    [s0, t1, uL, vTop],
  ];
  for (const [s, t, u, v] of corners) {
    batch.positions.push3(
      lerpQuad(pos12[0]!, pos12[3]!, pos12[6]!, pos12[9]!, s, t),
      lerpQuad(pos12[1]!, pos12[4]!, pos12[7]!, pos12[10]!, s, t),
      lerpQuad(pos12[2]!, pos12[5]!, pos12[8]!, pos12[11]!, s, t),
    );
    batch.normals.push3(rnx, rny, rnz);
    batch.colors.push3(
      clamp01(lerpQuad(col12[0]!, col12[3]!, col12[6]!, col12[9]!, s, t)),
      clamp01(lerpQuad(col12[1]!, col12[4]!, col12[7]!, col12[10]!, s, t)),
      clamp01(lerpQuad(col12[2]!, col12[5]!, col12[8]!, col12[11]!, s, t)),
    );
    batch.uvs.push2(u, v);
  }
  batch.indices.pushQuadIndices(base, false);
};

const buildFaceBuffers = (
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  f: number,
  tint: readonly [number, number, number] | null,
  cos: number,
  sin: number,
  { hw, hd, lighting }: RoomMeshCtx,
  clampedToY: number,
) => {
  const { corners: tbl, normal: nrm } = CUBE_FACE_FRAMES[dir];
  const [rnx, rny, rnz] = rotateBoxCorner(nrm[0], nrm[1], nrm[2], [0, 0, 0], cos, sin);
  const [tr, tg, tb] = tint ?? [1, 1, 1];
  const ao24 = lighting?.contactAo.get(box.id);
  const sky24 = lighting?.skyVisibility.get(box.id);
  const warm = lighting?.warmLight.get(box.id);
  const pos12 = new Array<number>(12);
  const col12 = new Array<number>(12);
  for (let c = 0; c < 4; c += 1) {
    const k = c * 3;
    const cx16 = tbl[k]! ? box.to_16[0] : box.from_16[0];
    const cy16 = tbl[k + 1]! ? clampedToY : box.from_16[1];
    const cz16 = tbl[k + 2]! ? box.to_16[2] : box.from_16[2];
    const [rx, ry, rz] = rotateBoxCorner(cx16, cy16, cz16, box.pivot_16, cos, sin);
    pos12[k] = rx / SUBVOXEL_UNITS_PER_BLOCK - hw;
    pos12[k + 1] = ry / SUBVOXEL_UNITS_PER_BLOCK;
    pos12[k + 2] = rz / SUBVOXEL_UNITS_PER_BLOCK - hd;
    const baseVis = box.lightSource || !ao24 || !sky24 ? 1 : ao24[f * 4 + c]! * sky24[f * 4 + c]!;
    const wo = (f * 4 + c) * 3;
    const wr = warm ? warm[wo]! : 0;
    const wg = warm ? warm[wo + 1]! : 0;
    const wb = warm ? warm[wo + 2]! : 0;
    col12[k] = clamp01((baseVis + wr) * tr);
    col12[k + 1] = clamp01((baseVis + wg) * tg);
    col12[k + 2] = clamp01((baseVis + wb) * tb);
  }
  return { pos12, col12, rnx, rny, rnz };
};

const tileSpanV = (
  b0: number,
  b1: number,
  tileB: number,
  proj: FaceProjection,
): readonly [number, number, number, number] => {
  const dv = proj.vMax - proj.vMin;
  if (proj.vFlip) {
    return [
      (proj.vMax - b1) / dv,
      (proj.vMax - b0) / dv,
      clamp01((b1 - tileB) / SUBVOXEL_UNITS_PER_BLOCK),
      clamp01((b0 - tileB) / SUBVOXEL_UNITS_PER_BLOCK),
    ];
  }
  return [
    (b0 - proj.vMin) / dv,
    (b1 - proj.vMin) / dv,
    clamp01((SUBVOXEL_UNITS_PER_BLOCK - (b0 - tileB)) / SUBVOXEL_UNITS_PER_BLOCK),
    clamp01((SUBVOXEL_UNITS_PER_BLOCK - (b1 - tileB)) / SUBVOXEL_UNITS_PER_BLOCK),
  ];
};

const tileSpanU = (
  a0: number,
  a1: number,
  tileA: number,
  proj: FaceProjection,
): readonly [number, number, number, number] => {
  const du = proj.uMax - proj.uMin;
  if (proj.uFlip) {
    return [
      (proj.uMax - a1) / du,
      (proj.uMax - a0) / du,
      clamp01((SUBVOXEL_UNITS_PER_BLOCK - (a1 - tileA)) / SUBVOXEL_UNITS_PER_BLOCK),
      clamp01((SUBVOXEL_UNITS_PER_BLOCK - (a0 - tileA)) / SUBVOXEL_UNITS_PER_BLOCK),
    ];
  }
  return [
    (a0 - proj.uMin) / du,
    (a1 - proj.uMin) / du,
    clamp01((a0 - tileA) / SUBVOXEL_UNITS_PER_BLOCK),
    clamp01((a1 - tileA) / SUBVOXEL_UNITS_PER_BLOCK),
  ];
};

// Each glass subdivision belongs to the opening cell on its inner side.
// End faces follow the first or last cell of the corresponding pane run.
function paneSupport(box: SubVoxelBoxIR, dir: CubeFaceDirection, tileA: number, tileB: number) {
  const {
    axes: [axis, u, v],
    normalSign,
  } = CUBE_FACE_FRAMES[dir];
  const cell: [number, number, number] = [0, 0, 0];
  cell[axis] =
    normalSign > 0 ? Math.ceil(box.to_16[axis] / 16) - 1 : Math.floor(box.from_16[axis] / 16);
  cell[u] = Math.floor(tileA / 16);
  cell[v] = Math.floor(tileB / 16);
  return cell;
}

const emitFaceQuad = (
  batch: BatchDraft,
  box: SubVoxelBoxIR,
  f: number,
  tint: readonly [number, number, number] | null,
  cos: number,
  sin: number,
  clampedToY: number,
  isRotated: boolean,
  ctx: RoomMeshCtx,
): void => {
  const dir = DIRS6[f]!;
  const proj = faceProjection(dir, box, clampedToY);
  const uSegs = splitTileIntervals(proj.uMin, proj.uMax);
  const vSegs = splitTileIntervals(proj.vMin, proj.vMax);
  if (uSegs.length === 0 || vSegs.length === 0) return;
  let faceBuf: ReturnType<typeof buildFaceBuffers> | null = null;
  for (const [b0, b1, tileB] of vSegs) {
    const [t0, t1, vBot, vTop] = tileSpanV(b0, b1, tileB, proj);
    for (const [a0, a1, tileA] of uSegs) {
      if (!isRotated && isSubQuadOccluded(ctx, box, dir, clampedToY, a0, a1, b0, b1)) continue;
      if (!faceBuf) {
        faceBuf = buildFaceBuffers(box, dir, f, tint, cos, sin, ctx, clampedToY);
      }
      const [s0, s1, uL, uR] = tileSpanU(a0, a1, tileA, proj);
      if (ctx.glazing)
        (batch.owners ??= {})[batch.indices.length / 6] = {
          trim: [paneSupport(box, dir, tileA, tileB)],
        };
      emitSubQuad(batch, faceBuf.pos12, faceBuf.col12, faceBuf.rnx, faceBuf.rny, faceBuf.rnz, [
        s0,
        s1,
        t0,
        t1,
        uL,
        uR,
        vBot,
        vTop,
      ]);
    }
  }
};

const boxSupport = (box: SubVoxelBoxIR, base: number) =>
  [
    Math.floor((box.from_16[0] + box.to_16[0]) / 32),
    Math.ceil(base / 16) - 1,
    Math.floor((box.from_16[2] + box.to_16[2]) / 32),
  ] as const;

const emitBoxQuads = (batch: BatchDraft, box: SubVoxelBoxIR, ctx: RoomMeshCtx): void => {
  if (box.from_16[1] / SUBVOXEL_UNITS_PER_BLOCK >= ctx.maxY) return;
  const clampedToY = Math.min(box.to_16[1], ctx.maxY * SUBVOXEL_UNITS_PER_BLOCK);
  if (clampedToY <= box.from_16[1] + EPS) return;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const tint = linearTintFromHex(box.color_tint);
  const isRotated = Math.abs(box.rotation_y_deg ?? 0) > 0.01;
  const skipMask = box.skip_mask ?? 0;
  for (const dir of DIRS6) {
    const { bit, index } = CUBE_FACE_FRAMES[dir];
    if ((skipMask & bit) !== 0) continue;
    if (dir === 'down' && isRotated && isRotatedDownOccluded(ctx, box)) continue;
    emitFaceQuad(batch, box, index, tint, cos, sin, clampedToY, isRotated, ctx);
  }
};

const emitRoomMounts = (
  room: CompiledInteriorRoom,
  customModels: Readonly<Record<string, CompiledModel>>,
  hw: number,
  hd: number,
  maxY: number,
  out: StructurePropInstance[],
): void => {
  for (const m of room.custom_mounts) {
    if (!Object.hasOwn(customModels, m.asset_alias) || !customModels[m.asset_alias])
      failEval(
        m.asset_alias.split('#')[0]!,
        'structure.missing-model',
        `Room ${room.room_id} mount ${m.id} requires model ${m.asset_alias}`,
      );
    if (m.at_16[1] / SUBVOXEL_UNITS_PER_BLOCK >= maxY) continue;
    out.push({
      occurrence: room.lightScope + ':' + m.id,
      assetKey: m.asset_alias,
      translation: [
        m.at_16[0] / SUBVOXEL_UNITS_PER_BLOCK - hw,
        m.at_16[1] / SUBVOXEL_UNITS_PER_BLOCK,
        m.at_16[2] / SUBVOXEL_UNITS_PER_BLOCK - hd,
      ],
      rotation: northForwardInstanceYaw(m.facing, m.rotation_y_deg),
    });
  }
};

type BoxMesh = {
  readonly batch: BatchDraft;
  readonly reads: Set<number>;
  readonly faces: Set<string>;
};

interface RoomMesh {
  readonly room: CompiledInteriorRoom;
  readonly surface: ReturnType<typeof bakeRoomSurfaceLighting>;
  readonly neighbors: FaceNeighborLookup;
  readonly boxes: Map<SubVoxelBoxIR, BoxMesh>;
}

const roomMeshes = new WeakMap<StructureGrid, Map<CompiledInteriorRoom['input'], RoomMesh>>();

function sameBox(
  old: RoomMesh,
  next: RoomMesh,
  box: SubVoxelBoxIR,
  mesh: BoxMesh,
  base: StructureGrid,
  grid: StructureGrid,
) {
  const previous = old.surface.bake;
  const current = next.surface.bake;
  if (
    previous.receivers.get(box) !== current.receivers.get(box) ||
    previous.sky.get(box) !== current.sky.get(box)
  )
    return false;
  for (const at of mesh.reads) if (readCell(base.voxels,at) !== readCell(grid.voxels,at)) return false;
  for (const key of mesh.faces) {
    const a = old.neighbors.get(key);
    const b = next.neighbors.get(key);
    if (a !== b && (a?.length !== b?.length || a?.some((value, i) => value !== b?.[i])))
      return false;
  }
  return true;
}

function meshRoom(
  room: CompiledInteriorRoom,
  ctx: RoomMeshCtx,
  lighting?: StructureLightingField,
  old?: RoomMesh,
  base?: StructureGrid,
): RoomMesh {
  const surface = bakeRoomSurfaceLighting(room, lighting, old?.surface.bake);
  const neighbors = old?.room === room ? old.neighbors : indexOpaqueBoxFaces(room.ir.boxes);
  const next: RoomMesh = { room, surface, neighbors, boxes: new Map() };
  for (const box of room.ir.boxes) {
    const prior = old?.boxes.get(box);
    if (prior && old && base && sameBox(old, next, box, prior, base, ctx.grid)) {
      next.boxes.set(box, prior);
      continue;
    }
    const layer = box.layer as StructureBakedBatch['layer'];
    const batch = createBatchDraft(layer, box.tile_id);
    const reads = new Set<number>();
    const faces = new Set<string>();
    emitBoxQuads(batch, box, { ...ctx, reads, faces, faceNeighbors: neighbors, lighting: surface });
    const owner = box.leaf
      ? { leaf: box.leaf.id }
      : {
          trim: box.bearings ?? [boxSupport(box, ctx.floorY)],
          ...(layer === 'emissive' ? { fixture: room.lightScope + ':' + box.id } : {}),
        };
    for (let q = 0; q < batch.indices.length / 6; q++) (batch.owners ??= {})[q] = owner;
    next.boxes.set(box, { batch, reads, faces });
  }
  return next;
}

/** Emits 1/16 sub-voxel interior geometry with contact-AO COLOR_0 and translucent windows. */
export const emitInteriorBakedMeshes = (
  grid: StructureGrid,
  batches: BatchStore,
  customModels: Readonly<Record<string, CompiledModel>>,
  maxY: number,
  lighting?: StructureLightingField,
  base?: StructureGrid,
): readonly StructurePropInstance[] => {
  const previous = base && roomMeshes.get(base);
  const current = new Map<CompiledInteriorRoom['input'], RoomMesh>();
  if (maxY === grid.size[1]) roomMeshes.set(grid, current);
  const [hw, hd] = [grid.size[0] / 2, grid.size[2] / 2];
  const extraInstances: StructurePropInstance[] = [];
  for (const room of grid.interiors ?? []) {
    const ctx = {
      grid,
      hw,
      hd,
      maxY,
      floorY: (room.input.bounds_from[1] + 1) * SUBVOXEL_UNITS_PER_BLOCK,
    };
    const mesh = meshRoom(room, ctx, lighting, previous?.get(room.input), base);
    current.set(room.input, mesh);
    for (const { batch } of mesh.boxes.values())
      appendPackedBatch(batches.get(batch.layer, batch.tileId), readableMeshBatch(batch));
    emitRoomMounts(room, customModels, hw, hd, maxY, extraInstances);
  }
  // Glass carries its tint without the room's baked shading or warm light.
  for (const { glazing } of grid.openings) {
    if (!glazing) continue;
    const ctx = { grid, hw, hd, maxY, floorY: glazing.floorY, glazing: true };
    for (const box of glazing.boxes) {
      const batch = batches.get('translucent', box.tile_id);
      emitBoxQuads(batch, box, ctx);
    }
  }
  return extraInstances;
};
