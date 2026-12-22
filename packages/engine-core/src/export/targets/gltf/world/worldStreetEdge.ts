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
  cellKey,
  createEmptyBounds2d,
  expandBounds2d,
  pieceWorldPoint,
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

const UP_NORMAL: readonly [number, number, number] = [0, 1, 0];

interface CurbOcclusionBox {
  readonly x0: number;
  readonly y0: number;
  readonly z0: number;
  readonly x1: number;
  readonly y1: number;
  readonly z1: number;
}

interface CurbRiserSegment {
  readonly x0: number;
  readonly z0: number;
  x1: number;
  z1: number;
  readonly normalX: number;
  readonly normalZ: number;
  readonly bottomY: number;
  readonly topY: number;
  readonly baseY: number;
  readonly sideLayer: number;
  readonly exposure: number;
}

interface TopPolygonEmit {
  readonly piece: StreetSectionPiece;
  readonly originX: number;
  readonly originZ: number;
  readonly topY: number;
  readonly topLayer: number;
  readonly exposure: number;
}

const isColumnWet = (vol: ChunkVoxelVolume, cx: number, cz: number): boolean =>
  vol.wetCol[(cz + 1) * vol.stride + (cx + 1)] === 1;

const columnTopY = (vol: ChunkVoxelVolume, cx: number, cz: number): number =>
  vol.colTops[(cz + 1) * vol.stride + (cx + 1)]!;

const STREET_LATTICE_MAX = 16;
const TOP_EDGE_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, 1],
  [0, -1],
];

const resolveCellTerrainLayer = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  cx: number,
  cz: number,
  topY: number,
): number => {
  const heightfield = product.heightfield;
  const seed = product.source?.terrain.seed ?? 0;
  const worldX = vol.originX + cx + 0.5;
  const worldZ = vol.originZ + cz + 0.5;
  const tile = resolveColumnTerrainTile(
    heightfield,
    columnGridIndex(heightfield, worldX, worldZ),
    worldX,
    worldZ,
    topY - 1,
    seed,
  );
  return vol.surface.index(tile);
};

const dominantSideSample = (
  spans: readonly (readonly [StreetSideSample, number])[],
  fallback: StreetSideSample,
): StreetSideSample => {
  if (spans.length === 0) return fallback;
  const totals = new Map<string, { readonly sample: StreetSideSample; len: number }>();
  for (const [sample, len] of spans) {
    const key = `${sample.layer}:${sample.curbH}`;
    const entry = totals.get(key);
    if (entry) entry.len += len;
    else totals.set(key, { sample, len });
  }
  let best = fallback;
  let bestLen = -1;
  for (const entry of totals.values()) {
    if (entry.len > bestLen) {
      bestLen = entry.len;
      best = entry.sample;
    }
  }
  return best;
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
  const terrainLayer = resolveCellTerrainLayer(vol, product, cx, cz, topY);
  const fallback: StreetSideSample = { layer: faceSource(vol, terrainLayer, 0), curbH: 0 };
  const sideSpans: [StreetSideSample, number][][] = [[], [], [], []];
  for (const piece of record.pieces) {
    const tileLayer = piece.tile ? vol.surface.index(piece.tile) : terrainLayer;
    const sample: StreetSideSample = {
      layer: faceSource(vol, tileLayer, 0),
      curbH: piece.curbH,
    };
    const count = piece.pts.length / 2;
    for (let i = 0; i < count; i += 1) {
      const next = (i + 1) % count;
      const ax = piece.pts[i * 2]!;
      const az = piece.pts[i * 2 + 1]!;
      const bx = piece.pts[next * 2]!;
      const bz = piece.pts[next * 2 + 1]!;
      if (ax === 0 && bx === 0 && az !== bz) sideSpans[0]!.push([sample, Math.abs(bz - az)]);
      else if (ax === STREET_LATTICE_MAX && bx === STREET_LATTICE_MAX && az !== bz)
        sideSpans[1]!.push([sample, Math.abs(bz - az)]);
      else if (az === STREET_LATTICE_MAX && bz === STREET_LATTICE_MAX && ax !== bx)
        sideSpans[2]!.push([sample, Math.abs(bx - ax)]);
      else if (az === 0 && bz === 0 && ax !== bx) sideSpans[3]!.push([sample, Math.abs(bx - ax)]);
    }
  }
  return {
    topLy,
    sides: [
      dominantSideSample(sideSpans[0]!, fallback),
      dominantSideSample(sideSpans[1]!, fallback),
      dominantSideSample(sideSpans[2]!, fallback),
      dominantSideSample(sideSpans[3]!, fallback),
    ],
  };
};

const classifyVisibleSideEdge = (
  vol: ChunkVoxelVolume,
  self: StreetSideSample,
  neighbor: StreetSideSample,
): number => {
  if (self.layer === neighbor.layer) {
    if (Math.abs(self.curbH - neighbor.curbH) < 1e-4) return WORLD_FACE_EDGE.kindContinue;
    return self.curbH < neighbor.curbH ? WORLD_FACE_EDGE.kindConcave : WORLD_FACE_EDGE.kindConvex;
  }
  const selfNatural = vol.surfaceFlags[self.layer]?.natural;
  return !selfNatural && vol.surfaceFlags[neighbor.layer]?.natural
    ? WORLD_FACE_EDGE.kindGroundContact
    : WORLD_FACE_EDGE.kindMaterialChange;
};

/**
 * Reclassifies same-height dry top-face contacts using the visible tile placed on the shared
 * boundary by `streetSections`, leaving height steps, water contacts, and side faces untouched.
 */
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
  if (!borders || borders.size === 0) return rawEdgeWord;
  const selfKey = (cz + 1) * vol.stride + (cx + 1);
  const selfBorder = borders.get(selfKey);
  const selfActive = selfBorder?.topLy === ly;
  let word = rawEdgeWord;
  for (let side = 0; side < 4; side += 1) {
    const [dx, dz] = TOP_EDGE_OFFSETS[side]!;
    const nbBorder = borders.get(selfKey + dx + dz * vol.stride);
    const nbActive = nbBorder?.topLy === ly;
    if (!selfActive && !nbActive) continue;
    const shift = side * WORLD_FACE_EDGE.bitsPerEdge;
    const kind = (rawEdgeWord >>> shift) & 7;
    if (
      kind !== WORLD_FACE_EDGE.kindContinue &&
      kind !== WORLD_FACE_EDGE.kindMaterialChange &&
      kind !== WORLD_FACE_EDGE.kindGroundContact
    ) {
      continue;
    }
    const nx = cx + dx;
    const nz = cz + dz;
    const beside = getLayerLocal(vol, nx, ly, nz);
    const front = ly + 1 < vol.height ? getLayerLocal(vol, nx, ly + 1, nz) : -1;
    if (front >= 0 || beside < 0) continue;
    const selfSample: StreetSideSample = selfActive
      ? selfBorder!.sides[side]!
      : { layer: faceSource(vol, rawLayer, 0), curbH: 0 };
    const nbSample: StreetSideSample = nbActive
      ? nbBorder!.sides[side ^ 1]!
      : { layer: faceSource(vol, beside, 0), curbH: 0 };
    const nextKind = classifyVisibleSideEdge(vol, selfSample, nbSample);
    word = (word & ~(7 << shift)) | (nextKind << shift);
  }
  return word;
};

/** Collects mixed LOD0 cells (plus halo neighbor side borders) for top-face replacement and seams. */
export const prepareStreetEdgePlan = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
): StreetEdgePlan | null => {
  if (vol.stepM !== 1) return null;
  const sections = product.streetSections;
  if (Object.keys(sections).length === 0) return null;
  const replaced = new Map<number, number>();
  const sideBorders = new Map<number, StreetCellBorder>();
  const cells: MixedBorderCell[] = [];
  for (let cz = -1; cz <= vol.n; cz += 1) {
    for (let cx = -1; cx <= vol.n; cx += 1) {
      if (isColumnWet(vol, cx, cz)) continue;
      const topY = columnTopY(vol, cx, cz);
      const topLy = topY - 1 - vol.minY;
      if (topLy < 0 || topLy >= vol.height || getLayerLocal(vol, cx, topLy, cz) < 0) continue;
      if (topLy + 1 < vol.height && getLayerLocal(vol, cx, topLy + 1, cz) >= 0) continue;
      const key = cellKey(worldToCell(vol.originX + cx + 0.5), worldToCell(vol.originZ + cz + 0.5));
      const record = sections[key];
      if (!record?.pieces.length) continue;
      sideBorders.set(
        (cz + 1) * vol.stride + (cx + 1),
        buildCellSideBorder(vol, product, cx, cz, topLy, topY, record),
      );
      if (cx < 0 || cx >= vol.n || cz < 0 || cz >= vol.n) continue;
      replaced.set(cz * vol.n + cx, topLy);
      cells.push({ cx, cz, topLy, topY, record });
    }
  }
  return cells.length === 0 && sideBorders.size === 0
    ? null
    : { replaced, sideBorders, quadSlots: [], cells };
};

// --- Stage: Contact occlusion & buffer writes ---

const makeCurbAoSampler =
  (sampleOcc: CornerAoSampler, boxes: readonly CurbOcclusionBox[]): CornerAoSampler =>
  (px, py, pz, normal) => {
    let occlusion = sampleOcc(px, py, pz, normal);
    for (let i = 0; i < boxes.length && occlusion < 1; i += 1) {
      const box = boxes[i]!;
      const halfSpanX = (box.x1 - box.x0) * 0.5 + 0.65;
      const halfSpanZ = (box.z1 - box.z0) * 0.5 + 0.65;
      if (
        Math.abs(px - (box.x0 + box.x1) * 0.5) > halfSpanX ||
        Math.abs(pz - (box.z0 + box.z1) * 0.5) > halfSpanZ ||
        Math.abs(py - box.y1) > 0.65
      ) {
        continue;
      }
      occlusion += aabbContactOcclusion(
        box.x0,
        box.y0,
        box.z0,
        box.x1,
        box.y1,
        box.z1,
        px,
        py,
        pz,
        normal[0],
        normal[1],
        normal[2],
      );
    }
    return finalizeContactVisibility(occlusion);
  };

const overwriteQuadSlot = (
  buffers: TerrainMeshBuffers,
  slot: number,
  corners: readonly number[],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  skyAccess: readonly number[] | undefined,
  exposure: number,
): void => {
  const baseVertex = slot * 4;
  for (let i = 0; i < 12; i += 1) buffers.positions[baseVertex * 3 + i] = corners[i]!;
  for (let v = 0; v < 4; v += 1) {
    buffers.normals.splice((baseVertex + v) * 3, 3, ...normal);
    if (buffers.skyAccess) buffers.skyAccess[baseVertex + v] = skyAccess ? skyAccess[v]! : 1;
    if (buffers.skyExposure) buffers.skyExposure[baseVertex + v] = exposure;
  }
  for (let i = 0; i < 8; i += 1) {
    buffers.uvs[baseVertex * 2 + i] = uvs[i]!;
    if (buffers.uv1) buffers.uv1[baseVertex * 2 + i] = uv1[i]!;
  }
  buffers.faceEdge?.fill(0, baseVertex * 2, baseVertex * 2 + 8);
  buffers.faceSt?.fill(0, baseVertex * 2, baseVertex * 2 + 8);
  if (buffers.lightBake && buffers.lightSampler) {
    const sampleValues: number[] = [];
    buffers.lightSampler(corners, normal, sampleValues);
    for (let i = 0; i < sampleValues.length; i += 1) {
      buffers.lightBake[baseVertex * 4 + i] = sampleValues[i]!;
    }
  }
  buffers.indices.splice(
    slot * 6,
    6,
    baseVertex,
    baseVertex + 1,
    baseVertex + 2,
    baseVertex,
    baseVertex + 2,
    baseVertex + 3,
  );
};

const emitQuad = (
  buffers: TerrainMeshBuffers,
  slot: number | undefined,
  corners: readonly number[],
  normal: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  skyAccess: readonly number[] | undefined,
  exposure: number,
): void => {
  if (slot !== undefined) {
    overwriteQuadSlot(buffers, slot, corners, normal, uvs, uv1, skyAccess, exposure);
    return;
  }
  const baseVertex = buffers.positions.length / 3;
  buffers.positions.push(...corners);
  for (let v = 0; v < 4; v += 1) buffers.normals.push(...normal);
  buffers.uvs.push(...uvs);
  buffers.uv1?.push(...uv1);
  buffers.skyAccess?.push(...(skyAccess ?? [1, 1, 1, 1]));
  buffers.skyExposure?.push(exposure, exposure, exposure, exposure);
  if (buffers.lightBake && buffers.lightSampler) {
    buffers.lightSampler(corners, normal, buffers.lightBake);
  }
  buffers.faceEdge?.push(0, 0, 0, 0, 0, 0, 0, 0);
  buffers.faceSt?.push(0, 0, 0, 0, 0, 0, 0, 0);
  buffers.indices.push(
    baseVertex,
    baseVertex + 1,
    baseVertex + 2,
    baseVertex,
    baseVertex + 2,
    baseVertex + 3,
  );
};

const pushTriangle = (
  buffers: TerrainMeshBuffers,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  uvs: readonly number[],
  uv1: readonly number[],
  skyAccess: readonly number[] | undefined,
  exposure: number,
): void => {
  const baseVertex = buffers.positions.length / 3;
  buffers.positions.push(...p0, ...p1, ...p2);
  for (let v = 0; v < 3; v += 1) buffers.normals.push(...UP_NORMAL);
  buffers.uvs.push(...uvs);
  buffers.uv1?.push(uv1[0]!, uv1[1]!, uv1[2]!, uv1[3]!, uv1[4]!, uv1[5]!);
  buffers.skyAccess?.push(
    ...(skyAccess ? [skyAccess[0]!, skyAccess[1]!, skyAccess[2]!] : [1, 1, 1]),
  );
  buffers.skyExposure?.push(exposure, exposure, exposure);
  if (buffers.lightBake && buffers.lightSampler) {
    buffers.lightSampler([...p0, ...p1, ...p2, ...p2], UP_NORMAL, buffers.lightBake);
    buffers.lightBake.length -= 4;
  }
  buffers.faceEdge?.push(0, 0, 0, 0, 0, 0);
  buffers.faceSt?.push(0, 0, 0, 0, 0, 0);
  buffers.indices.push(baseVertex, baseVertex + 1, baseVertex + 2);
};

const topSurfaceUvs = (
  vol: ChunkVoxelVolume,
  points: readonly (readonly [number, number, number])[],
): number[] => points.flatMap((point) => [point[0] - vol.originX, vol.originZ + vol.n - point[2]]);

// --- Stage: Top polygon emission & collinear riser merging ---

const emitTopPolygon = (
  buffers: TerrainMeshBuffers,
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  topPoly: TopPolygonEmit,
  sampleAo: CornerAoSampler,
  takeSlot: () => number | undefined,
): void => {
  const vertexCount = topPoly.piece.pts.length / 2;
  if (vertexCount < 3) return;
  const vertices: (readonly [number, number, number])[] = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const [wx, wz] = pieceWorldPoint(topPoly.piece, i, topPoly.originX, topPoly.originZ);
    vertices.push([wx, topPoly.topY, wz]);
  }
  let fanStart = 1;
  if (vertexCount >= 4) {
    const slot = takeSlot();
    if (slot !== undefined) {
      const quad = [vertices[0]!, vertices[1]!, vertices[2]!, vertices[3]!];
      const corners = quad.flat();
      const { uv1 } = sampleContactQuadUv1(corners, UP_NORMAL, topPoly.topLayer, sampleAo);
      emitQuad(
        buffers,
        slot,
        corners,
        UP_NORMAL,
        topSurfaceUvs(vol, quad),
        uv1,
        computeCaveQuadSkyAccess(product, corners),
        topPoly.exposure,
      );
      fanStart = 3;
    }
  }
  for (let i = fanStart; i < vertexCount - 1; i += 1) {
    const tri = [vertices[0]!, vertices[i]!, vertices[i + 1]!];
    const quadCorners = [...tri[0]!, ...tri[1]!, ...tri[2]!, ...tri[2]!];
    const { uv1 } = sampleContactQuadUv1(quadCorners, UP_NORMAL, topPoly.topLayer, sampleAo);
    pushTriangle(
      buffers,
      tri[0]!,
      tri[1]!,
      tri[2]!,
      topSurfaceUvs(vol, tri),
      uv1,
      computeCaveQuadSkyAccess(product, quadCorners),
      topPoly.exposure,
    );
  }
};

const canMergeRisers = (current: CurbRiserSegment, candidate: CurbRiserSegment): boolean => {
  if (Math.abs(candidate.normalX - current.normalX) > 1e-3) return false;
  if (Math.abs(candidate.normalZ - current.normalZ) > 1e-3) return false;
  if (Math.abs(candidate.bottomY - current.bottomY) > 1e-4) return false;
  if (Math.abs(candidate.topY - current.topY) > 1e-4) return false;
  if (candidate.sideLayer !== current.sideLayer) return false;
  if (Math.abs(candidate.exposure - current.exposure) > 1e-3) return false;
  const joinsEnd = Math.hypot(current.x1 - candidate.x0, current.z1 - candidate.z0) < 1e-4;
  const joinsStart = Math.hypot(candidate.x1 - current.x0, candidate.z1 - current.z0) < 1e-4;
  return joinsEnd || joinsStart;
};

const mergeCollinearRisers = (rawRisers: CurbRiserSegment[]): CurbRiserSegment[] => {
  const merged: CurbRiserSegment[] = [];
  const used = new Uint8Array(rawRisers.length);
  for (let i = 0; i < rawRisers.length; i += 1) {
    if (used[i]) continue;
    used[i] = 1;
    let current: CurbRiserSegment = { ...rawRisers[i]! };
    let grew = true;
    while (grew) {
      grew = false;
      for (let j = 0; j < rawRisers.length; j += 1) {
        if (used[j]) continue;
        const candidate = rawRisers[j]!;
        if (!canMergeRisers(current, candidate)) continue;
        const joinsEnd = Math.hypot(current.x1 - candidate.x0, current.z1 - candidate.z0) < 1e-4;
        if (joinsEnd) {
          current = { ...current, x1: candidate.x1, z1: candidate.z1 };
        } else {
          current = { ...current, x0: candidate.x0, z0: candidate.z0 };
        }
        used[j] = 1;
        grew = true;
      }
    }
    merged.push(current);
  }
  return merged;
};

// --- Stage: Piece collection & emission entrypoint ---

const collectCellPieces = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  field: SkyExposureField,
  cell: MixedBorderCell,
  topPolys: TopPolygonEmit[],
  curbBoxes: CurbOcclusionBox[],
  risers: CurbRiserSegment[],
): void => {
  const originX = vol.originX + cell.cx;
  const originZ = vol.originZ + cell.cz;
  const terrainLayer = resolveCellTerrainLayer(vol, product, cell.cx, cell.cz, cell.topY);
  const exposure =
    airCellSkyExposure(vol, field, cell.cx, cell.topLy + 1, cell.cz) / SKY_EXPOSURE_MAX;
  for (const piece of cell.record.pieces) {
    const tileLayer = piece.tile ? vol.surface.index(piece.tile) : terrainLayer;
    const topY = cell.topY + piece.curbH;
    topPolys.push({
      piece,
      originX,
      originZ,
      topY,
      topLayer: faceSource(vol, tileLayer, 0),
      exposure,
    });
    if (piece.curbH <= 0) continue;
    const vertexCount = piece.pts.length / 2;
    const bounds = createEmptyBounds2d();
    for (let i = 0; i < vertexCount; i += 1) {
      const [wx, wz] = pieceWorldPoint(piece, i, originX, originZ);
      expandBounds2d(bounds, wx, wz);
    }
    curbBoxes.push({
      x0: bounds[0],
      y0: cell.topY,
      z0: bounds[2],
      x1: bounds[1],
      y1: topY,
      z1: bounds[3],
    });
    const riserMask = piece.riserMask ?? 0;
    if (riserMask === 0) continue;
    const sideLayer = faceSource(vol, tileLayer, 2);
    for (let i = 0; i < vertexCount; i += 1) {
      if ((riserMask & (1 << i)) === 0) continue;
      const nextIndex = (i + 1) % vertexCount;
      const [ax, az] = pieceWorldPoint(piece, i, originX, originZ);
      const [bx, bz] = pieceWorldPoint(piece, nextIndex, originX, originZ);
      const edgeLen = Math.hypot(bx - ax, bz - az);
      if (edgeLen < 1e-4) continue;
      risers.push({
        x0: ax,
        z0: az,
        x1: bx,
        z1: bz,
        normalX: -(bz - az) / edgeLen,
        normalZ: (bx - ax) / edgeLen,
        bottomY: cell.topY,
        topY,
        baseY: cell.topY,
        sideLayer,
        exposure,
      });
    }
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
  const curbBoxes: CurbOcclusionBox[] = [];
  const rawRisers: CurbRiserSegment[] = [];
  const topPolys: TopPolygonEmit[] = [];
  for (const cell of plan.cells) {
    collectCellPieces(vol, product, field, cell, topPolys, curbBoxes, rawRisers);
  }
  const sampleAo = makeCurbAoSampler(sampleOcc, curbBoxes);
  let slotCursor = 0;
  const takeSlot = () =>
    slotCursor < plan.quadSlots.length ? plan.quadSlots[slotCursor++] : undefined;
  for (const topPoly of topPolys) {
    emitTopPolygon(buffers, vol, product, topPoly, sampleAo, takeSlot);
  }
  for (const riser of mergeCollinearRisers(rawRisers)) {
    const normal: readonly [number, number, number] = [riser.normalX, 0, riser.normalZ];
    const corners = [
      riser.x0,
      riser.bottomY,
      riser.z0,
      riser.x1,
      riser.bottomY,
      riser.z1,
      riser.x1,
      riser.topY,
      riser.z1,
      riser.x0,
      riser.topY,
      riser.z0,
    ];
    const length = Math.hypot(riser.x1 - riser.x0, riser.z1 - riser.z0);
    const v0 = riser.bottomY - riser.baseY;
    const v1 = riser.topY - riser.baseY;
    const { uv1 } = sampleContactQuadUv1(corners, normal, riser.sideLayer, sampleAo);
    emitQuad(
      buffers,
      takeSlot(),
      corners,
      normal,
      [0, v0, length, v0, length, v1, 0, v1],
      uv1,
      computeCaveQuadSkyAccess(product, corners),
      riser.exposure,
    );
  }
  while (slotCursor < plan.quadSlots.length) {
    const unusedSlot = plan.quadSlots[slotCursor++]!;
    buffers.indices.fill(unusedSlot * 4, unusedSlot * 6, unusedSlot * 6 + 6);
  }
};
