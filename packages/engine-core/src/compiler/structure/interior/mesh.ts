import { clamp01 } from '@ashfox/internal-contracts';
import type { CompiledModel } from '../../../model/compiled';
import type { CubeFaceDirection } from '../../../model/scene';
import { BatchStore, type BatchDraft } from '../mesh/batch';
import type { StructureBakedBatch, StructureGrid, StructurePropInstance } from '../contract';
import { FACE_BASIS, FACE_CORNER_TABLE } from '../mesh/lighting';
import { linearToSrgb } from '../weather/vertexWeather';
import { SUBVOXEL_UNITS_PER_BLOCK, type SubVoxelBoxIR } from './contract';
import {
  buildInteriorOcclusionCtx,
  isRotatedDownOccluded,
  isSubQuadOccluded,
  type RoomMeshCtx,
} from './meshOcclusion';
import type { CompiledInteriorRoom } from './types';
import { parseHexRgb } from '../../../textures/color';
import { bakeSubVoxelColors0, sampleRadiosityAt16 } from './radiosity';
import { buildSunShaftMeshPrimitives } from './sunShaft';
import { boxYawCosSin, rotateBoxCorner } from './zoneRect';

const DIRS6: readonly CubeFaceDirection[] = ['north', 'south', 'east', 'west', 'up', 'down'];
const U = SUBVOXEL_UNITS_PER_BLOCK;
const EPS = 1e-6;

interface FaceProjection {
  readonly uMin: number;
  readonly uMax: number;
  readonly vMin: number;
  readonly vMax: number;
  readonly uFlip: boolean;
  readonly upFace: boolean;
}

const faceProjection = (
  dir: CubeFaceDirection,
  box: SubVoxelBoxIR,
  clampedToY: number,
): FaceProjection => {
  if (dir === 'east' || dir === 'west') {
    return {
      uMin: box.from_16[2],
      uMax: box.to_16[2],
      vMin: box.from_16[1],
      vMax: clampedToY,
      uFlip: dir === 'east',
      upFace: false,
    };
  }
  if (dir === 'north' || dir === 'south') {
    return {
      uMin: box.from_16[0],
      uMax: box.to_16[0],
      vMin: box.from_16[1],
      vMax: clampedToY,
      uFlip: dir === 'north',
      upFace: false,
    };
  }
  return {
    uMin: box.from_16[0],
    uMax: box.to_16[0],
    vMin: box.from_16[2],
    vMax: box.to_16[2],
    uFlip: false,
    upFace: dir === 'up',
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
    const tileIdx = Math.floor(cur / U);
    const tileBase = tileIdx * U;
    const next = Math.min(max16, (tileIdx + 1) * U);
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
  cols72: Float32Array,
  tint: readonly [number, number, number] | null,
  cos: number,
  sin: number,
  hw: number,
  hd: number,
  clampedToY: number,
) => {
  const tbl = FACE_CORNER_TABLE[dir];
  const nrm = FACE_BASIS[dir].normal;
  const [rnx, rny, rnz] = rotateBoxCorner(nrm[0], nrm[1], nrm[2], [0, 0, 0], cos, sin);
  const [tr, tg, tb] = tint ?? [1, 1, 1];
  const pos12 = new Array<number>(12);
  const col12 = new Array<number>(12);
  for (let c = 0; c < 4; c += 1) {
    const k = c * 3;
    const cx16 = tbl[k]! ? box.to_16[0] : box.from_16[0];
    const cy16 = tbl[k + 1]! ? clampedToY : box.from_16[1];
    const cz16 = tbl[k + 2]! ? box.to_16[2] : box.from_16[2];
    const [rx, ry, rz] = rotateBoxCorner(cx16, cy16, cz16, box.pivot_16, cos, sin);
    pos12[k] = rx / U - hw;
    pos12[k + 1] = ry / U;
    pos12[k + 2] = rz / U - hd;
    const colOff = f * 12 + k;
    col12[k] = cols72[colOff]! * tr;
    col12[k + 1] = cols72[colOff + 1]! * tg;
    col12[k + 2] = cols72[colOff + 2]! * tb;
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
  if (proj.upFace) {
    return [
      (proj.vMax - b1) / dv,
      (proj.vMax - b0) / dv,
      clamp01((b1 - tileB) / U),
      clamp01((b0 - tileB) / U),
    ];
  }
  return [
    (b0 - proj.vMin) / dv,
    (b1 - proj.vMin) / dv,
    clamp01((U - (b0 - tileB)) / U),
    clamp01((U - (b1 - tileB)) / U),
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
      clamp01((U - (a1 - tileA)) / U),
      clamp01((U - (a0 - tileA)) / U),
    ];
  }
  return [
    (a0 - proj.uMin) / du,
    (a1 - proj.uMin) / du,
    clamp01((a0 - tileA) / U),
    clamp01((a1 - tileA) / U),
  ];
};

const emitFaceQuad = (
  batch: BatchDraft,
  box: SubVoxelBoxIR,
  f: number,
  cols72: Float32Array,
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
        faceBuf = buildFaceBuffers(box, dir, f, cols72, tint, cos, sin, ctx.hw, ctx.hd, clampedToY);
      }
      const [s0, s1, uL, uR] = tileSpanU(a0, a1, tileA, proj);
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

const emitBoxQuads = (
  batch: BatchDraft,
  box: SubVoxelBoxIR,
  cols72: Float32Array,
  ctx: RoomMeshCtx,
): void => {
  if (box.from_16[1] / U >= ctx.maxY) return;
  const clampedToY = Math.min(box.to_16[1], ctx.maxY * U);
  if (clampedToY <= box.from_16[1] + EPS) return;
  const [cos, sin] = boxYawCosSin(box.rotation_y_deg);
  const tint = parseHexRgb(box.color_tint);
  const isRotated = Math.abs(box.rotation_y_deg ?? 0) > 0.01;
  const skipMask = box.skip_mask ?? 0;
  for (let f = 0; f < 6; f += 1) {
    if ((skipMask & (1 << f)) !== 0) continue;
    if (f === 5 && isRotated && isRotatedDownOccluded(ctx.occ, box, ctx.floorY)) continue;
    emitFaceQuad(batch, box, f, cols72, tint, cos, sin, clampedToY, isRotated, ctx);
  }
};

const emitSunShaftBatch = (
  batches: BatchStore,
  room: CompiledInteriorRoom,
  hw: number,
  hd: number,
  maxY: number,
): void => {
  const visible = room.sun_shafts.filter((s) => s.corners[0][1] < maxY);
  if (visible.length === 0) return;
  const prim = buildSunShaftMeshPrimitives(visible);
  const batch = batches.get('sun_shaft', 'sun_shaft_beam');
  const base = batch.positions.length / 3;
  for (let i = 0; i < prim.positions.length; i += 3) {
    batch.positions.push3(
      prim.positions[i]! - hw,
      Math.min(maxY, prim.positions[i + 1]!),
      prim.positions[i + 2]! - hd,
    );
    batch.normals.push3(prim.normals[i]!, prim.normals[i + 1]!, prim.normals[i + 2]!);
  }
  batch.uvs.pushArray(prim.uvs);
  for (let i = 0; i < prim.colors.length; i += 4) {
    const a = prim.colors[i + 3]!;
    batch.colors.push3(
      clamp01(prim.colors[i]! * a),
      clamp01(prim.colors[i + 1]! * a),
      clamp01(prim.colors[i + 2]! * a),
    );
  }
  batch.indices.pushOffset(prim.indices, base);
};

const BASE_MOUNT_ROT: Readonly<Record<string, number>> = {
  east: 270,
  south: 180,
  west: 90,
  north: 0,
};

/** Converts facing + interior CW yaw_deg into Three.js +Y CCW instance rotation [0|90|180|270]. */
export const mountInstanceRotation = (facing: string, yawDeg: number): 0 | 90 | 180 | 270 => {
  const deg = (BASE_MOUNT_ROT[facing] ?? 0) - yawDeg;
  return ((((Math.round(deg / 90) * 90) % 360) + 360) % 360) as 0 | 90 | 180 | 270;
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
    if (!customModels[m.asset_alias] || m.at_16[1] / U >= maxY) continue;
    const rgb = sampleRadiosityAt16(
      room.radiosity,
      room.input.bounds_from,
      m.at_16[0],
      m.at_16[1],
      m.at_16[2],
    );
    out.push({
      assetKey: m.asset_alias,
      translation: [m.at_16[0] / U - hw, m.at_16[1] / U, m.at_16[2] / U - hd],
      rotation: mountInstanceRotation(m.facing, m.rotation_y_deg),
      lightRgb: [linearToSrgb(rgb[0]), linearToSrgb(rgb[1]), linearToSrgb(rgb[2])],
    });
  }
};

/** Emits 1/16 sub-voxel interior geometry, 2-bounce COLOR_0 radiosity, translucent windows, and sun shafts. */
export const emitInteriorBakedMeshes = (
  grid: StructureGrid,
  batches: BatchStore,
  customModels: Readonly<Record<string, CompiledModel>>,
  maxY: number,
): readonly StructurePropInstance[] => {
  const interiors = grid.interiors;
  if (!interiors || interiors.length === 0) return [];
  const [hw, hd] = [grid.size[0] / 2, grid.size[2] / 2];
  const occ = buildInteriorOcclusionCtx(grid, maxY);
  const extraInstances: StructurePropInstance[] = [];
  for (const room of interiors) {
    const colorsMap = bakeSubVoxelColors0(
      room.input,
      room.ir,
      room.radiosity,
      room.radiosity_config,
    );
    const partitions = room.ir.boxes.filter(
      (b) =>
        b.layer === 'opaque' &&
        (b.semantic_tag ?? '').startsWith('partition_') &&
        Math.abs(b.rotation_y_deg ?? 0) <= 0.01,
    );
    const roomCtx: RoomMeshCtx = {
      occ,
      hw,
      hd,
      maxY,
      floorY: (room.input.bounds_from[1] + 1) * U,
      partitions,
    };
    for (const box of room.ir.boxes) {
      const cols = colorsMap.get(box.id);
      if (!cols) continue;
      const layer = box.layer as StructureBakedBatch['layer'];
      const tileId =
        layer === 'translucent' && box.tile_id === 'glass' ? 'stained_glass' : box.tile_id;
      emitBoxQuads(batches.get(layer, tileId), box, cols, roomCtx);
    }
    emitSunShaftBatch(batches, room, hw, hd, maxY);
    emitRoomMounts(room, customModels, hw, hd, maxY, extraInstances);
  }
  return extraInstances;
};

/** Returns true when a voxel glass_pane cell is already covered by a translucent window pane. */
export const isCoveredByTranslucentWindow = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean =>
  (grid.interiors ?? []).some((room) =>
    room.window_panes.some(
      (pane) =>
        x >= Math.floor(pane.box.from_16[0] / U) &&
        x <= Math.floor((pane.box.to_16[0] - 0.01) / U) &&
        y >= Math.floor(pane.box.from_16[1] / U) &&
        y <= Math.floor((pane.box.to_16[1] - 0.01) / U) &&
        z >= Math.floor(pane.box.from_16[2] / U) &&
        z <= Math.floor((pane.box.to_16[2] - 0.01) / U),
    ),
  );
