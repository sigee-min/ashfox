/**
 * Emits clipped 1/16m street-border polygons and merged exposed curb risers for mixed LOD0 cells.
 * Reuses #3627 contact visibility shading. Homogeneous cells stay in the bitboard greedy mesher.
 */
import {
  aabbContactOcclusion,
  finalizeContactVisibility,
} from '../../../../compiler/structure/mesh/lighting';
import { WORLD_FACE_EDGE } from '../../../../../../../packages/library/sdk/spec/worldManifest';
import type {
  StreetSectionPiece,
  StreetSectionRecord,
  WorldProduct,
} from '../../../../compiler/world/contract';
import {
  CELL_SIDES,
  cellKey,
  forEachPieceEdge,
  pieceWorldPoint,
  sideOfCellEdge,
  triangulateLatticePts,
  worldToCell,
} from '../../../../compiler/world/pcg/streetSection';
import type { TerrainMeshBuffers } from './worldBuffer';
import {
  getLayerLocal,
  type ChunkVoxelVolume,
  type MixedBorderCell,
  type StreetCellBorder,
  type StreetEdgePlan,
  type StreetSideSample,
} from './worldChunkVolume';
import { columnGridIndex, resolveColumnTerrainTile } from './worldColumns';
import { computeCaveQuadSkyAccess, faceSource } from './worldGreedyFace';
import { airCellSkyExposure, SKY_EXPOSURE_MAX, type SkyExposureField } from './worldSkyExposure';
import { sampleContactQuadUv1, type CornerAoSampler } from './worldTerrainAo';

type Vec3 = readonly [number, number, number];
type CurbBox = readonly [number, number, number, number, number, number];
interface CurbRiser {
  x0: number;
  z0: number;
  x1: number;
  z1: number;
  readonly nx: number;
  readonly nz: number;
  readonly bottomY: number;
  readonly topY: number;
  readonly sideLayer: number;
  readonly exposure: number;
}
interface TopPoly {
  readonly piece: StreetSectionPiece;
  readonly ox: number;
  readonly oz: number;
  readonly topY: number;
  readonly topLayer: number;
  readonly exposure: number;
}
const UP: Vec3 = [0, 1, 0];

const terrainLayerAt = (
  v: ChunkVoxelVolume,
  prod: WorldProduct,
  cx: number,
  cz: number,
  y: number,
) => {
  const { heightfield } = prod;
  const [wx, wz] = [v.originX + cx + 0.5, v.originZ + cz + 0.5];
  const tile = resolveColumnTerrainTile(
    heightfield,
    columnGridIndex(heightfield, wx, wz),
    wx,
    wz,
    y - 1,
    prod.source?.terrain.seed ?? 0,
  );
  return v.surface.index(tile);
};

const buildCellSideBorder = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  cx: number,
  cz: number,
  topLy: number,
  topY: number,
  record: StreetSectionRecord,
): StreetCellBorder => {
  const terrainLayer = terrainLayerAt(vol, product, cx, cz, topY);
  const fallback: StreetSideSample = { layer: faceSource(vol, terrainLayer, 0), curbH: 0 };
  const lengths = [0, 1, 2, 3].map(() => new Map<number, number>());
  const best: [StreetSideSample, StreetSideSample, StreetSideSample, StreetSideSample] = [
    fallback,
    fallback,
    fallback,
    fallback,
  ];
  const bestLen = [-1, -1, -1, -1];
  for (const piece of record.pieces) {
    const layer = faceSource(vol, piece.tile ? vol.surface.index(piece.tile) : terrainLayer, 0);
    const key = layer * 1024 + Math.round(piece.curbH * 100);
    forEachPieceEdge(piece, (ax, az, bx, bz) => {
      const side = sideOfCellEdge(ax, az, bx, bz);
      if (side < 0) return;
      const len = (lengths[side]!.get(key) ?? 0) + Math.abs(side <= 1 ? bz - az : bx - ax);
      lengths[side]!.set(key, len);
      if (len > bestLen[side]!) [bestLen[side], best[side]] = [len, { layer, curbH: piece.curbH }];
    });
  }
  return { topLy, sides: best };
};

const sideEdgeKind = (vol: ChunkVoxelVolume, self: StreetSideSample, nb: StreetSideSample) => {
  if (self.layer === nb.layer) {
    if (Math.abs(self.curbH - nb.curbH) < 1e-4) return WORLD_FACE_EDGE.kindContinue;
    return self.curbH < nb.curbH ? WORLD_FACE_EDGE.kindConcave : WORLD_FACE_EDGE.kindConvex;
  }
  return !vol.surfaceFlags[self.layer]?.natural && vol.surfaceFlags[nb.layer]?.natural
    ? WORLD_FACE_EDGE.kindGroundContact
    : WORLD_FACE_EDGE.kindMaterialChange;
};

/** Reclassifies same-height dry top-face contacts using visible `streetSections` boundary tiles. */
export const resolveTopFaceEdgeWord = (
  vol: ChunkVoxelVolume,
  streetEdge: StreetEdgePlan | undefined,
  cx: number,
  ly: number,
  cz: number,
  rawLayer: number,
  rawEdgeWord: number,
): number => {
  const borders = streetEdge?.sideBorders;
  if (!borders?.size) return rawEdgeWord;
  const selfKey = (cz + 1) * vol.stride + (cx + 1);
  const selfB = borders.get(selfKey);
  const selfOn = selfB?.topLy === ly;
  let word = rawEdgeWord;
  for (let side = 0; side < 4; side += 1) {
    const [dx, dz] = CELL_SIDES[side]!;
    const nbB = borders.get(selfKey + dx + dz * vol.stride);
    const nbOn = nbB?.topLy === ly;
    if (!selfOn && !nbOn) continue;
    const shift = side * WORLD_FACE_EDGE.bitsPerEdge;
    const kind = (rawEdgeWord >>> shift) & 7;
    if (kind !== 0 && kind !== 3 && kind !== 4) continue;
    const beside = getLayerLocal(vol, cx + dx, ly, cz + dz);
    if (beside < 0 || (ly + 1 < vol.height && getLayerLocal(vol, cx + dx, ly + 1, cz + dz) >= 0))
      continue;
    const sSample = selfOn
      ? selfB!.sides[side]!
      : { layer: faceSource(vol, rawLayer, 0), curbH: 0 };
    const nSample = nbOn ? nbB!.sides[side ^ 1]! : { layer: faceSource(vol, beside, 0), curbH: 0 };
    word = (word & ~(7 << shift)) | (sideEdgeKind(vol, sSample, nSample) << shift);
  }
  return word;
};

/** Collects mixed LOD0 cells (plus halo neighbor side borders) for top-face replacement and seams. */
export const prepareStreetEdgePlan = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
): StreetEdgePlan | null => {
  const sections = product.streetSections;
  if (vol.stepM !== 1 || !Object.keys(sections).length) return null;
  const replaced = new Map<number, number>();
  const sideBorders = new Map<number, StreetCellBorder>();
  const cells: MixedBorderCell[] = [];
  for (let cz = -1; cz <= vol.n; cz += 1) {
    for (let cx = -1; cx <= vol.n; cx += 1) {
      const col = (cz + 1) * vol.stride + (cx + 1);
      const topY = vol.colTops[col]!;
      const topLy = topY - 1 - vol.minY;
      if (vol.wetCol[col] === 1 || topLy < 0 || topLy >= vol.height) continue;
      if (
        getLayerLocal(vol, cx, topLy, cz) < 0 ||
        (topLy + 1 < vol.height && getLayerLocal(vol, cx, topLy + 1, cz) >= 0)
      )
        continue;
      const record =
        sections[cellKey(worldToCell(vol.originX + cx + 0.5), worldToCell(vol.originZ + cz + 0.5))];
      if (!record?.pieces.length) continue;
      sideBorders.set(col, buildCellSideBorder(vol, product, cx, cz, topLy, topY, record));
      if (cx >= 0 && cx < vol.n && cz >= 0 && cz < vol.n) {
        replaced.set(cz * vol.n + cx, topLy);
        cells.push({ cx, cz, topLy, topY, record });
      }
    }
  }
  return !cells.length && !sideBorders.size
    ? null
    : { replaced, sideBorders, quadSlots: [], cells };
};

const makeCurbAoSampler =
  (sampleOcc: CornerAoSampler, boxes: readonly CurbBox[]): CornerAoSampler =>
  (px, py, pz, n) => {
    let occ = sampleOcc(px, py, pz, n);
    for (let i = 0; i < boxes.length && occ < 1; i += 1) {
      const [x0, y0, z0, x1, y1, z1] = boxes[i]!;
      if (
        Math.abs(px - (x0 + x1) * 0.5) > (x1 - x0) * 0.5 + 0.65 ||
        Math.abs(pz - (z0 + z1) * 0.5) > (z1 - z0) * 0.5 + 0.65 ||
        Math.abs(py - y1) > 0.65
      )
        continue;
      occ += aabbContactOcclusion(x0, y0, z0, x1, y1, z1, px, py, pz, n[0], n[1], n[2]);
    }
    return finalizeContactVisibility(occ);
  };

const putAttr = (
  arr: number[] | undefined,
  idx: number,
  stride: number,
  vals: readonly number[],
  replace: boolean,
) => {
  if (!arr) return;
  if (replace) arr.splice(idx * stride, stride, ...vals);
  else arr.push(...vals);
};

const emitFace = (
  buf: TerrainMeshBuffers,
  slot: number | undefined,
  corners: readonly number[],
  normal: Vec3,
  uvs: readonly number[],
  uv1: readonly number[],
  sky: readonly number[] | undefined,
  exposure: number,
  n: 3 | 4,
): void => {
  const rep = slot !== undefined;
  const base = rep ? slot * 4 : buf.positions.length / 3;
  for (let v = 0; v < n; v += 1) {
    putAttr(buf.positions, base + v, 3, corners.slice(v * 3, v * 3 + 3), rep);
    putAttr(buf.normals, base + v, 3, normal, rep);
    putAttr(buf.uvs, base + v, 2, uvs.slice(v * 2, v * 2 + 2), rep);
    putAttr(buf.uv1, base + v, 2, uv1.slice(v * 2, v * 2 + 2), rep);
    putAttr(buf.skyAccess, base + v, 1, [sky?.[v] ?? 1], rep);
    putAttr(buf.skyExposure, base + v, 1, [exposure], rep);
    putAttr(buf.faceEdge, base + v, 2, [0, 0], rep);
    putAttr(buf.faceSt, base + v, 2, [0, 0], rep);
  }
  if (buf.lightBake && buf.lightSampler) {
    const sample: number[] = [];
    buf.lightSampler(n === 4 ? corners : [...corners, ...corners.slice(6, 9)], normal, sample);
    if (n === 3) sample.length -= 4;
    if (rep) buf.lightBake.splice(base * 4, sample.length, ...sample);
    else buf.lightBake.push(...sample);
  }
  const idx =
    n === 4 ? [base, base + 1, base + 2, base, base + 2, base + 3] : [base, base + 1, base + 2];
  if (rep) buf.indices.splice(slot * 6, 6, ...idx);
  else buf.indices.push(...idx);
};

const emitTopPoly = (
  buf: TerrainMeshBuffers,
  vol: ChunkVoxelVolume,
  prod: WorldProduct,
  tp: TopPoly,
  sampleAo: CornerAoSampler,
  takeSlot: () => number | undefined,
): void => {
  const tris = triangulateLatticePts(tp.piece.pts);
  if (tris.length < 3) return;
  const verts = Array.from({ length: tp.piece.pts.length / 2 }, (_, i): Vec3 => {
    const [wx, wz] = pieceWorldPoint(tp.piece, i, tp.ox, tp.oz);
    return [wx, tp.topY, wz];
  });
  const uvs = (pts: readonly Vec3[]) =>
    pts.flatMap((p) => [p[0] - vol.originX, vol.originZ + vol.n - p[2]]);
  const emit = (pts: readonly Vec3[], slot: number | undefined, n: 3 | 4) => {
    const corners = pts.flat();
    const quadC = n === 4 ? corners : [...corners, ...pts[2]!];
    const { uv1 } = sampleContactQuadUv1(quadC, UP, tp.topLayer, sampleAo);
    emitFace(
      buf,
      slot,
      corners,
      UP,
      uvs(pts),
      uv1,
      computeCaveQuadSkyAccess(prod, quadC),
      tp.exposure,
      n,
    );
  };
  let start = 0;
  if (tris.length === 6) {
    const slot = takeSlot();
    const [t0, t1] = [tris.slice(0, 3), tris.slice(3, 6)];
    const shared = t0.filter((v) => t1.includes(v));
    if (slot !== undefined && shared.length === 2) {
      const [opp0, opp1] = [
        t0.find((v) => !shared.includes(v))!,
        t1.find((v) => !shared.includes(v))!,
      ];
      const s = t0.indexOf(opp0);
      emit(
        [opp0, t0[(s + 1) % 3]!, opp1, t0[(s + 2) % 3]!].map((i) => verts[i]!),
        slot,
        4,
      );
      start = 6;
    }
  }
  for (let i = start; i < tris.length; i += 3) {
    emit([verts[tris[i]!]!, verts[tris[i + 1]!]!, verts[tris[i + 2]!]!], undefined, 3);
  }
};

const mergeCollinearRisers = (raw: CurbRiser[]): CurbRiser[] => {
  const same = (a: CurbRiser, b: CurbRiser) =>
    Math.abs(b.nx - a.nx) <= 1e-3 &&
    Math.abs(b.nz - a.nz) <= 1e-3 &&
    Math.abs(b.bottomY - a.bottomY) <= 1e-4 &&
    Math.abs(b.topY - a.topY) <= 1e-4 &&
    b.sideLayer === a.sideLayer &&
    Math.abs(b.exposure - a.exposure) <= 1e-3;
  const near = (x0: number, z0: number, x1: number, z1: number) =>
    Math.hypot(x0 - x1, z0 - z1) < 1e-4;
  const used = new Uint8Array(raw.length);
  const out: CurbRiser[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (used[i]) continue;
    used[i] = 1;
    const cur: CurbRiser = { ...raw[i]! };
    for (let grew = true; grew;) {
      grew = false;
      for (let j = 0; j < raw.length; j += 1) {
        const c = raw[j]!;
        if (used[j] || !same(cur, c)) continue;
        if (near(cur.x1, cur.z1, c.x0, c.z0)) [cur.x1, cur.z1] = [c.x1, c.z1];
        else if (near(c.x1, c.z1, cur.x0, cur.z0)) [cur.x0, cur.z0] = [c.x0, c.z0];
        else continue;
        used[j] = 1;
        grew = true;
      }
    }
    out.push(cur);
  }
  return out;
};

const pieceBounds = (pts: readonly number[]): [number, number, number, number] => {
  let [minX, maxX, minZ, maxZ] = [16, 0, 16, 0];
  for (let i = 0; i < pts.length; i += 2) {
    minX = Math.min(minX, pts[i]!);
    maxX = Math.max(maxX, pts[i]!);
    minZ = Math.min(minZ, pts[i + 1]!);
    maxZ = Math.max(maxZ, pts[i + 1]!);
  }
  return [minX, maxX, minZ, maxZ];
};

const collectCellPieces = (
  vol: ChunkVoxelVolume,
  prod: WorldProduct,
  field: SkyExposureField,
  cell: MixedBorderCell,
  topPolys: TopPoly[],
  curbBoxes: CurbBox[],
  risers: CurbRiser[],
): void => {
  const [ox, oz] = [vol.originX + cell.cx, vol.originZ + cell.cz];
  const terrainLayer = terrainLayerAt(vol, prod, cell.cx, cell.cz, cell.topY);
  const exposure =
    airCellSkyExposure(vol, field, cell.cx, cell.topLy + 1, cell.cz) / SKY_EXPOSURE_MAX;
  for (const piece of cell.record.pieces) {
    const tileLayer = piece.tile ? vol.surface.index(piece.tile) : terrainLayer;
    const topY = cell.topY + piece.curbH;
    topPolys.push({ piece, ox, oz, topY, topLayer: faceSource(vol, tileLayer, 0), exposure });
    if (piece.curbH <= 0) continue;
    const [minX, maxX, minZ, maxZ] = pieceBounds(piece.pts);
    curbBoxes.push([
      ox + minX / 16,
      cell.topY,
      oz + minZ / 16,
      ox + maxX / 16,
      topY,
      oz + maxZ / 16,
    ]);
    const riserMask = piece.riserMask ?? 0;
    if (!riserMask) continue;
    const sideLayer = faceSource(vol, tileLayer, 2);
    forEachPieceEdge(piece, (lx0, lz0, lx1, lz1, i) => {
      if (!(riserMask & (1 << i))) return;
      const [ax, az, bx, bz] = [ox + lx0 / 16, oz + lz0 / 16, ox + lx1 / 16, oz + lz1 / 16];
      const len = Math.hypot(bx - ax, bz - az);
      if (len < 1e-4) return;
      risers.push({
        x0: ax,
        z0: az,
        x1: bx,
        z1: bz,
        nx: -(bz - az) / len,
        nz: (bx - ax) / len,
        bottomY: cell.topY,
        topY,
        sideLayer,
        exposure,
      });
    });
  }
};

/** Emits clipped mixed-cell polygons and merged continuous curb risers with contact shading. */
export const emitStreetEdgePlan = (
  plan: StreetEdgePlan,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  buffers: TerrainMeshBuffers,
  field: SkyExposureField,
  sampleOcc: CornerAoSampler,
): void => {
  const curbBoxes: CurbBox[] = [];
  const rawRisers: CurbRiser[] = [];
  const topPolys: TopPoly[] = [];
  for (const cell of plan.cells)
    collectCellPieces(vol, product, field, cell, topPolys, curbBoxes, rawRisers);
  const sampleAo = makeCurbAoSampler(sampleOcc, curbBoxes);
  let cursor = 0;
  const takeSlot = () => (cursor < plan.quadSlots.length ? plan.quadSlots[cursor++] : undefined);
  for (const tp of topPolys) emitTopPoly(buffers, vol, product, tp, sampleAo, takeSlot);
  for (const r of mergeCollinearRisers(rawRisers)) {
    const n: Vec3 = [r.nx, 0, r.nz];
    const corners = [
      r.x0,
      r.bottomY,
      r.z0,
      r.x1,
      r.bottomY,
      r.z1,
      r.x1,
      r.topY,
      r.z1,
      r.x0,
      r.topY,
      r.z0,
    ];
    const [len, v1] = [Math.hypot(r.x1 - r.x0, r.z1 - r.z0), r.topY - r.bottomY];
    const { uv1 } = sampleContactQuadUv1(corners, n, r.sideLayer, sampleAo);
    emitFace(
      buffers,
      takeSlot(),
      corners,
      n,
      [0, 0, len, 0, len, v1, 0, v1],
      uv1,
      computeCaveQuadSkyAccess(product, corners),
      r.exposure,
      4,
    );
  }
  while (cursor < plan.quadSlots.length) {
    const s = plan.quadSlots[cursor++]!;
    buffers.indices.fill(s * 4, s * 6, s * 6 + 6);
  }
};
