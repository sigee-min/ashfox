/**
 * Emits clipped 1/16m street-border polygons and merged exposed curb risers for mixed LOD0 cells.
 * Reuses #3627 contact visibility shading. Homogeneous cells stay in the bitboard greedy mesher.
 */
import {
  aabbContactOcclusion,
  finalizeContactVisibility,
} from '../../../../compiler/structure/mesh/lighting';
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  cellKey,
  STREET_SUB,
  worldToCell,
  type StreetSectionPiece,
  type StreetSectionRecord,
} from '../../../../compiler/world/pcg/streetSection';
import type { TerrainMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { columnGridIndex, resolveColumnTerrainTile } from './worldColumns';
import { computeCaveQuadSkyAccess, faceSource } from './worldGreedyFace';
import { airCellSkyExposure, SKY_EXPOSURE_MAX, type SkyExposureField } from './worldSkyExposure';
import { sampleContactQuadUv1, type CornerAoSampler } from './worldTerrainAo';

const STEP = 1 / STREET_SUB;
const UP: readonly [number, number, number] = [0, 1, 0];

interface MixedCell {
  readonly cx: number;
  readonly cz: number;
  readonly topLy: number;
  readonly topY: number;
  readonly rec: StreetSectionRecord;
}
export interface StreetEdgePlan {
  readonly replaced: Map<number, number>;
  readonly quadSlots: number[];
  readonly cells: readonly MixedCell[];
}
interface CurbBox {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
}
interface RawRiser {
  readonly x0: number;
  readonly z0: number;
  x1: number;
  z1: number;
  readonly nx: number;
  readonly nz: number;
  readonly botY: number;
  readonly topY: number;
  readonly baseY: number;
  readonly sideLayer: number;
  readonly exposure: number;
}
interface TopEmit {
  readonly piece: StreetSectionPiece;
  readonly x0: number;
  readonly z0: number;
  readonly y: number;
  readonly topLayer: number;
  readonly exposure: number;
}

const isWetCell = (vol: ChunkVoxelVolume, cx: number, cz: number): boolean =>
  vol.wetCol[(cz + 1) * vol.stride + (cx + 1)] === 1;
const cellTopY = (vol: ChunkVoxelVolume, cx: number, cz: number): number =>
  vol.colTops[(cz + 1) * vol.stride + (cx + 1)]!;

/** Prepares mixed LOD0 cells to overwrite in place via `emitStreetEdgePlan`. */
export const prepareStreetEdgePlan = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
): StreetEdgePlan | null => {
  if (vol.stepM !== 1) return null;
  const sections = product.curbProfile.sections;
  if (Object.keys(sections).length === 0) return null;
  const replaced = new Map<number, number>();
  const cells: MixedCell[] = [];
  for (let cz = 0; cz < vol.n; cz += 1) {
    for (let cx = 0; cx < vol.n; cx += 1) {
      if (isWetCell(vol, cx, cz)) continue;
      const topY = cellTopY(vol, cx, cz);
      const topLy = topY - 1 - vol.minY;
      if (topLy < 0 || topLy >= vol.height || getLayerLocal(vol, cx, topLy, cz) < 0) continue;
      if (topLy + 1 < vol.height && getLayerLocal(vol, cx, topLy + 1, cz) >= 0) continue;
      const rec =
        sections[cellKey(worldToCell(vol.originX + cx + 0.5), worldToCell(vol.originZ + cz + 0.5))];
      if (!rec?.pieces.length) continue;
      replaced.set(cz * vol.n + cx, topLy);
      cells.push({ cx, cz, topLy, topY, rec });
    }
  }
  return cells.length === 0 ? null : { replaced, quadSlots: [], cells };
};

const makeCurbAoSampler =
  (sampleOcc: CornerAoSampler, boxes: readonly CurbBox[]): CornerAoSampler =>
  (px, py, pz, n) => {
    let occ = sampleOcc(px, py, pz, n);
    for (let i = 0; i < boxes.length && occ < 1; i += 1) {
      const b = boxes[i]!;
      if (
        Math.abs(px - (b.x0 + b.x1) * 0.5) > (b.x1 - b.x0) * 0.5 + 0.65 ||
        Math.abs(pz - (b.z0 + b.z1) * 0.5) > (b.z1 - b.z0) * 0.5 + 0.65 ||
        Math.abs(py - b.y1) > 0.65
      )
        continue;
      occ += aabbContactOcclusion(b.x0, b.y0, b.z0, b.x1, b.y1, b.z1, px, py, pz, n[0], n[1], n[2]);
    }
    return finalizeContactVisibility(occ);
  };

const writeQuadSlot = (
  buf: TerrainMeshBuffers,
  slot: number,
  corners: readonly number[],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  sky: readonly number[] | undefined,
  exposure: number,
): void => {
  const base = slot * 4;
  for (let i = 0; i < 12; i += 1) buf.positions[base * 3 + i] = corners[i]!;
  for (let v = 0; v < 4; v += 1) {
    buf.normals.splice((base + v) * 3, 3, ...normal);
    if (buf.skyAccess) buf.skyAccess[base + v] = sky ? sky[v]! : 1;
    if (buf.skyExposure) buf.skyExposure[base + v] = exposure;
  }
  for (let i = 0; i < 8; i += 1) {
    buf.uvs[base * 2 + i] = uvs[i]!;
    if (buf.uv1) buf.uv1[base * 2 + i] = uv1[i]!;
  }
  buf.faceEdge?.fill(0, base * 2, base * 2 + 8);
  buf.faceSt?.fill(0, base * 2, base * 2 + 8);
  if (buf.lightBake && buf.lightSampler) {
    const tmp: number[] = [];
    buf.lightSampler(corners, normal, tmp);
    for (let i = 0; i < tmp.length; i += 1) buf.lightBake[base * 4 + i] = tmp[i]!;
  }
  buf.indices.splice(slot * 6, 6, base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitQuad = (
  buf: TerrainMeshBuffers,
  slot: number | undefined,
  corners: readonly number[],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  sky: readonly number[] | undefined,
  exposure: number,
): void => {
  if (slot !== undefined) {
    return writeQuadSlot(buf, slot, corners, normal, uvs, uv1, sky, exposure);
  }
  const base = buf.positions.length / 3;
  buf.positions.push(...corners);
  for (let v = 0; v < 4; v += 1) buf.normals.push(...normal);
  buf.uvs.push(...uvs);
  buf.uv1?.push(...uv1);
  buf.skyAccess?.push(...(sky ?? [1, 1, 1, 1]));
  buf.skyExposure?.push(exposure, exposure, exposure, exposure);
  if (buf.lightBake && buf.lightSampler) buf.lightSampler(corners, normal, buf.lightBake);
  buf.faceEdge?.push(0, 0, 0, 0, 0, 0, 0, 0);
  buf.faceSt?.push(0, 0, 0, 0, 0, 0, 0, 0);
  buf.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const pushTri = (
  buf: TerrainMeshBuffers,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  sky: readonly number[] | undefined,
  exposure: number,
): void => {
  const base = buf.positions.length / 3;
  buf.positions.push(...p0, ...p1, ...p2);
  for (let v = 0; v < 3; v += 1) buf.normals.push(...UP);
  buf.uvs.push(...uvs);
  buf.uv1?.push(uv1[0]!, uv1[1]!, uv1[2]!, uv1[3]!, uv1[4]!, uv1[5]!);
  buf.skyAccess?.push(...(sky ? [sky[0]!, sky[1]!, sky[2]!] : [1, 1, 1]));
  buf.skyExposure?.push(exposure, exposure, exposure);
  if (buf.lightBake && buf.lightSampler) {
    buf.lightSampler([...p0, ...p1, ...p2, ...p2], UP, buf.lightBake);
    buf.lightBake.length -= 4;
  }
  buf.faceEdge?.push(0, 0, 0, 0, 0, 0);
  buf.faceSt?.push(0, 0, 0, 0, 0, 0);
  buf.indices.push(base, base + 1, base + 2);
};

const topUvs = (vol: ChunkVoxelVolume, pts: readonly (readonly [number, number, number])[]) =>
  pts.flatMap((p) => [p[0] - vol.originX, vol.originZ + vol.n - p[2]]);

const emitTopPoly = (
  buf: TerrainMeshBuffers,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  t: TopEmit,
  sampleAo: CornerAoSampler,
  takeSlot: () => number | undefined,
): void => {
  const n = t.piece.pts.length / 2;
  if (n < 3) return;
  const verts: (readonly [number, number, number])[] = Array.from({ length: n }, (_, i) => [
    t.x0 + t.piece.pts[2 * i]! * STEP,
    t.y,
    t.z0 + t.piece.pts[2 * i + 1]! * STEP,
  ]);
  let start = 1;
  if (n >= 4) {
    const slot = takeSlot();
    if (slot !== undefined) {
      const quad = [verts[0]!, verts[1]!, verts[2]!, verts[3]!];
      const corners = quad.flat();
      const { uv1 } = sampleContactQuadUv1(corners, UP, t.topLayer, sampleAo);
      emitQuad(
        buf,
        slot,
        corners,
        UP,
        topUvs(vol, quad),
        uv1,
        computeCaveQuadSkyAccess(product, corners),
        t.exposure,
      );
      start = 3;
    }
  }
  for (let i = start; i < n - 1; i += 1) {
    const tri = [verts[0]!, verts[i]!, verts[i + 1]!];
    const qCorners = [...tri[0]!, ...tri[1]!, ...tri[2]!, ...tri[2]!];
    const { uv1 } = sampleContactQuadUv1(qCorners, UP, t.topLayer, sampleAo);
    pushTri(
      buf,
      tri[0]!,
      tri[1]!,
      tri[2]!,
      topUvs(vol, tri),
      uv1,
      computeCaveQuadSkyAccess(product, qCorners),
      t.exposure,
    );
  }
};

const mergeRisers = (raw: RawRiser[]): RawRiser[] => {
  const out: RawRiser[] = [];
  const used = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    if (used[i]) continue;
    used[i] = 1;
    let cur: RawRiser = { ...raw[i]! };
    let grew = true;
    while (grew) {
      grew = false;
      for (let j = 0; j < raw.length; j += 1) {
        const r = raw[j]!;
        if (
          used[j] ||
          Math.abs(r.nx - cur.nx) > 1e-3 ||
          Math.abs(r.nz - cur.nz) > 1e-3 ||
          Math.abs(r.botY - cur.botY) > 1e-4 ||
          Math.abs(r.topY - cur.topY) > 1e-4 ||
          r.sideLayer !== cur.sideLayer ||
          Math.abs(r.exposure - cur.exposure) > 1e-3 ||
          (Math.hypot(cur.x1 - r.x0, cur.z1 - r.z0) >= 1e-4 &&
            Math.hypot(r.x1 - cur.x0, r.z1 - cur.z0) >= 1e-4)
        )
          continue;
        if (Math.hypot(cur.x1 - r.x0, cur.z1 - r.z0) < 1e-4) cur = { ...cur, x1: r.x1, z1: r.z1 };
        else cur = { ...cur, x0: r.x0, z0: r.z0 };
        used[j] = 1;
        grew = true;
      }
    }
    out.push(cur);
  }
  return out;
};

const collectCellPieces = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  field: SkyExposureField,
  cell: MixedCell,
  tops: TopEmit[],
  boxes: CurbBox[],
  risers: RawRiser[],
) => {
  const hf = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  const [x0, z0] = [vol.originX + cell.cx, vol.originZ + cell.cz];
  const terrainLayer = vol.surface.index(
    resolveColumnTerrainTile(
      hf,
      columnGridIndex(hf, x0 + 0.5, z0 + 0.5),
      x0 + 0.5,
      z0 + 0.5,
      cell.topY - 1,
      seed,
    ),
  );
  const exposure =
    airCellSkyExposure(vol, field, cell.cx, cell.topLy + 1, cell.cz) / SKY_EXPOSURE_MAX;
  for (const piece of cell.rec.pieces) {
    const tileLayer = piece.tile ? vol.surface.index(piece.tile) : terrainLayer;
    const y = cell.topY + piece.curbH;
    tops.push({
      piece,
      x0,
      z0,
      y,
      topLayer: faceSource(vol, tileLayer, 0),
      exposure,
    });
    if (piece.curbH <= 0) continue;
    const n = piece.pts.length / 2;
    let [bx0, bz0, bx1, bz1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i += 1) {
      const [wx, wz] = [x0 + piece.pts[2 * i]! * STEP, z0 + piece.pts[2 * i + 1]! * STEP];
      [bx0, bx1, bz0, bz1] = [
        Math.min(bx0, wx),
        Math.max(bx1, wx),
        Math.min(bz0, wz),
        Math.max(bz1, wz),
      ];
    }
    boxes.push({ x0: bx0, y0: cell.topY, z0: bz0, x1: bx1, y1: y, z1: bz1 });
    const mask = piece.riserMask ?? 0;
    const sideLayer = faceSource(vol, tileLayer, 2);
    for (let i = 0; i < n && mask !== 0; i += 1) {
      if ((mask & (1 << i)) === 0) continue;
      const j = (i + 1) % n;
      const [ax, az] = [x0 + piece.pts[2 * i]! * STEP, z0 + piece.pts[2 * i + 1]! * STEP];
      const [bx, bz] = [x0 + piece.pts[2 * j]! * STEP, z0 + piece.pts[2 * j + 1]! * STEP];
      const len = Math.hypot(bx - ax, bz - az);
      if (len >= 1e-4) {
        risers.push({
          x0: ax,
          z0: az,
          x1: bx,
          z1: bz,
          nx: -(bz - az) / len,
          nz: (bx - ax) / len,
          botY: cell.topY,
          topY: y,
          baseY: cell.topY,
          sideLayer,
          exposure,
        });
      }
    }
  }
};

/** Emits clipped mixed-cell polygons and merged continuous curb risers with contact shading. */
export const emitStreetEdgePlan = (
  plan: StreetEdgePlan,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buf: TerrainMeshBuffers,
  field: SkyExposureField,
  sampleOcc: CornerAoSampler,
): void => {
  const [boxes, risers, tops]: [CurbBox[], RawRiser[], TopEmit[]] = [[], [], []];
  for (const cell of plan.cells) collectCellPieces(vol, product, field, cell, tops, boxes, risers);
  const sampleAo = makeCurbAoSampler(sampleOcc, boxes);
  let cursor = 0;
  const takeSlot = () => (cursor < plan.quadSlots.length ? plan.quadSlots[cursor++] : undefined);
  for (const t of tops) emitTopPoly(buf, vol, product, t, sampleAo, takeSlot);
  for (const r of mergeRisers(risers)) {
    const n: readonly [number, number, number] = [r.nx, 0, r.nz];
    const corners = [
      r.x0,
      r.botY,
      r.z0,
      r.x1,
      r.botY,
      r.z1,
      r.x1,
      r.topY,
      r.z1,
      r.x0,
      r.topY,
      r.z0,
    ];
    const len = Math.hypot(r.x1 - r.x0, r.z1 - r.z0);
    const { uv1 } = sampleContactQuadUv1(corners, n, r.sideLayer, sampleAo);
    emitQuad(
      buf,
      takeSlot(),
      corners,
      n,
      [0, r.botY - r.baseY, len, r.botY - r.baseY, len, r.topY - r.baseY, 0, r.topY - r.baseY],
      uv1,
      computeCaveQuadSkyAccess(product, corners),
      r.exposure,
    );
  }
  while (cursor < plan.quadSlots.length) {
    const s = plan.quadSlots[cursor++]!;
    buf.indices.fill(s * 4, s * 6, s * 6 + 6);
  }
};
