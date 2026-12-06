import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { TERRAIN_ATLAS_SPEC, sheetUvToArrayLayer } from './worldAtlas';
import { borderWallBottom } from './worldBorder';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { columnGridIndex, type ChunkColumnScratch } from './worldColumns';
import {
  FALLBACK_STRATA,
  STRATA_INDICES,
  buildStrataBandsForSpan,
  collectExposedRiserSpans,
  type RiserDir,
  type RiserGrid,
} from './worldRisers';
import {
  computePointSkyAccess,
  isBuriedInsideBuildingFootprint,
  sampleColumnSkyLight,
} from './worldSkyLight';
import { aoQuadUv1, computeRiserCornerAo, computeTopCornerAo } from './worldTerrainAo';

const quantAo = (v: number, steps: number): number => Math.round(clamp01(v) * steps);
const dequantAo = (q: number, steps: number): number => q / steps;

const decodeAoU = (u: number): number => clamp01((u * 16 - 0.5) / 15);

/** Remaps legacy atlas-sheet quads (`bridge`, `plinth`, `cave`) onto `Texture2DArray` layer UVs. */
export const convertSheetQuadsToArray = (buf: TerrainMeshBuffers, startVertex: number): void => {
  const uv = buf.uvs;
  const uv1 = buf.uv1;
  if (!uv1) return;
  const { cols, rows } = TERRAIN_ATLAS_SPEC;
  const vCount = buf.positions.length / 3;
  for (let base = startVertex; base + 3 < vCount; base += 4) {
    let su = 0;
    let sv = 0;
    for (let k = 0; k < 4; k += 1) {
      su += uv[(base + k) * 2]!;
      sv += uv[(base + k) * 2 + 1]!;
    }
    const { layer } = sheetUvToArrayLayer(su * 0.25, sv * 0.25);
    const cx = layer % cols;
    const cy = Math.floor(layer / cols);
    const layerV = clamp01(layer / 255);
    for (let k = 0; k < 4; k += 1) {
      const ui = (base + k) * 2;
      uv[ui] = uv[ui]! * cols - cx;
      uv[ui + 1] = uv[ui + 1]! * rows - cy;
      uv1[ui + 1] = layerV;
    }
  }
};

interface TopCellData {
  readonly heights: Float32Array;
  readonly layers: Uint16Array;
  readonly q0: Uint8Array;
  readonly q1: Uint8Array;
  readonly q2: Uint8Array;
  readonly q3: Uint8Array;
  readonly flip: Uint8Array;
  readonly visited: Uint8Array;
}

const writeCellAo = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  computeAo: boolean,
  aoSteps: number,
  lx: number,
  lz: number,
  out: TopCellData,
): void => {
  const idx = lz * n + lx;
  const [wx, wz, h] = [
    originX + (lx + 0.5) * stepM,
    originZ + (lz + 0.5) * stepM,
    out.heights[idx]!,
  ];
  if (computeAo) {
    const ao = computeTopCornerAo(product, scratch, n, originX, originZ, stepM, lx, lz);
    out.q0[idx] = quantAo(decodeAoU(ao.uv1[0]!), aoSteps);
    out.q1[idx] = quantAo(decodeAoU(ao.uv1[2]!), aoSteps);
    out.q2[idx] = quantAo(decodeAoU(ao.uv1[4]!), aoSteps);
    out.q3[idx] = quantAo(decodeAoU(ao.uv1[6]!), aoSteps);
    out.flip[idx] = ao.flip ? 1 : 0;
    return;
  }
  const sky = quantAo(
    sampleColumnSkyLight(product, columnGridIndex(product.heightfield, wx, wz), wx, wz, h),
    aoSteps,
  );
  out.q0[idx] = sky;
  out.q1[idx] = sky;
  out.q2[idx] = sky;
  out.q3[idx] = sky;
};

const buildTopCellData = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  computeAo: boolean,
): TopCellData => {
  const total = n * n;
  const out: TopCellData = {
    heights: new Float32Array(total),
    layers: new Uint16Array(total),
    q0: new Uint8Array(total),
    q1: new Uint8Array(total),
    q2: new Uint8Array(total),
    q3: new Uint8Array(total),
    flip: new Uint8Array(total),
    visited: new Uint8Array(total),
  };
  const [aoSteps, insetM] = [computeAo ? 5 : 3, stepM <= 1 ? 1.0 : 1.0 + 0.5 * stepM];
  for (let lz = 0; lz < n; lz += 1) {
    const wz = originZ + (lz + 0.5) * stepM;
    for (let lx = 0; lx < n; lx += 1) {
      const idx = lz * n + lx;
      const [wx, h] = [originX + (lx + 0.5) * stepM, scratch.heights[idx]!];
      out.heights[idx] = h;
      out.layers[idx] = scratch.slots[idx]!;
      if (isBuriedInsideBuildingFootprint(product, wx, wz, h, insetM)) {
        out.visited[idx] = 1;
        continue;
      }
      writeCellAo(product, scratch, n, originX, originZ, stepM, computeAo, aoSteps, lx, lz, out);
    }
  }
  return out;
};

const isUniformCellAo = (d: TopCellData, i: number): boolean =>
  d.q0[i] === d.q1[i] && d.q1[i] === d.q2[i] && d.q2[i] === d.q3[i];

const canExtendTopX = (d: TopCellData, start: number, cand: number): boolean => {
  if (d.visited[cand]) return false;
  if (d.heights[cand] !== d.heights[start] || d.layers[cand] !== d.layers[start]) return false;
  if (isUniformCellAo(d, start) && isUniformCellAo(d, cand) && d.q0[start] === d.q0[cand]) {
    return true;
  }
  return (
    d.q0[start] === d.q3[start] &&
    d.q1[start] === d.q2[start] &&
    d.q0[cand] === d.q0[start] &&
    d.q3[cand] === d.q0[start] &&
    d.q1[cand] === d.q1[start] &&
    d.q2[cand] === d.q1[start]
  );
};

const canExtendTopRow = (d: TopCellData, start: number, rowStart: number, w: number): boolean => {
  const rowEdgeConstant = d.q0[start] === d.q1[start] && d.q3[start] === d.q2[start];
  if (w > 1 && !isUniformCellAo(d, start)) return false;
  if (w === 1 && !rowEdgeConstant && !isUniformCellAo(d, start)) return false;
  for (let dx = 0; dx < w; dx += 1) {
    const c = rowStart + dx;
    const s = start + dx;
    if (d.visited[c]) return false;
    if (d.heights[c] !== d.heights[s] || d.layers[c] !== d.layers[s]) return false;
    if (d.q0[c] !== d.q0[s] || d.q1[c] !== d.q1[s] || d.q2[c] !== d.q2[s] || d.q3[c] !== d.q3[s]) {
      return false;
    }
  }
  return true;
};

const emitTopCellRect = (
  d: TopCellData,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  aoSteps: number,
  lx: number,
  lz: number,
  buf: TerrainMeshBuffers,
): void => {
  const start = lz * n + lx;
  let w = 1;
  while (lx + w < n && canExtendTopX(d, start, start + w)) w += 1;
  let hCells = 1;
  while (lz + hCells < n && canExtendTopRow(d, start, (lz + hCells) * n + lx, w)) hCells += 1;
  for (let dz = 0; dz < hCells; dz += 1) {
    for (let dx = 0; dx < w; dx += 1) d.visited[(lz + dz) * n + lx + dx] = 1;
  }
  const [x0, z0, uW, uH] = [originX + lx * stepM, originZ + lz * stepM, w * stepM, hCells * stepM];
  const [x1, z1, y] = [x0 + uW, z0 + uH, d.heights[start]!];
  const uv1 = aoQuadUv1(
    dequantAo(d.q0[start]!, aoSteps),
    dequantAo(d.q1[start]!, aoSteps),
    dequantAo(d.q2[start]!, aoSteps),
    dequantAo(d.q3[start]!, aoSteps),
    d.layers[start]!,
  );
  pushTerrainQuad(
    buf,
    [x0, y, z0, x0, y, z1, x1, y, z1, x1, y, z0],
    [0, 1, 0],
    [0, 0, 0, uH, uW, uH, uW, 0],
    uv1,
    d.flip[start] === 1,
  );
};

/** Emits 2D greedy-merged coplanar top quads sharing `(tileLayerIndex, quantizedSkyAo)`. */
export const emitGreedyTopFaces = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  buf: TerrainMeshBuffers,
  computeAo = true,
): void => {
  const aoSteps = computeAo ? 5 : 3;
  const d = buildTopCellData(product, scratch, n, originX, originZ, stepM, computeAo);
  for (let lz = 0; lz < n; lz += 1) {
    for (let lx = 0; lx < n; lx += 1) {
      const start = lz * n + lx;
      if (!d.visited[start]) {
        emitTopCellRect(d, n, originX, originZ, stepM, aoSteps, lx, lz, buf);
      }
    }
  }
};

const emitRiserStrataQuad = (
  g: RiserGrid,
  d: RiserDir,
  fixed: number,
  s0: number,
  s1: number,
  cy0: number,
  cy1: number,
  layer: number,
  qAo0: number,
  qAo1: number,
  qAo2: number,
  qAo3: number,
  flip: boolean,
  buf: TerrainMeshBuffers,
): void => {
  const isX = d.axis === 'x';
  const a = isX === d.sign > 0 ? s1 : s0;
  const b = a === s1 ? s0 : s1;
  const [ax, az, bx, bz] = isX ? [fixed, a, fixed, b] : [a, fixed, b, fixed];
  const uSpan = s1 - s0;
  const hSpan = cy1 - cy0;
  let skyAccess: readonly [number, number, number, number] | undefined;
  if (
    g.product.caves.length > 0 &&
    cy1 <
      g.scratch.heights[
        Math.floor((az - g.originZ) / g.stepM) * g.n + Math.floor((ax - g.originX) / g.stepM)
      ]! -
        0.5
  ) {
    const sBot = computePointSkyAccess(g.product, (ax + bx) * 0.5, cy0, (az + bz) * 0.5, true);
    const sTop = computePointSkyAccess(g.product, (ax + bx) * 0.5, cy1, (az + bz) * 0.5, true);
    skyAccess = [sBot, sBot, sTop, sTop];
  }
  pushTerrainQuad(
    buf,
    [ax, cy0, az, bx, cy0, bz, bx, cy1, bz, ax, cy1, az],
    [isX ? d.sign : 0, 0, isX ? 0 : d.sign],
    [0, hSpan, uSpan, hSpan, uSpan, 0, 0, 0],
    aoQuadUv1(
      dequantAo(qAo0, g.quantized || g.stepM > g.lod0Step ? 3 : 5),
      dequantAo(qAo1, g.quantized || g.stepM > g.lod0Step ? 3 : 5),
      dequantAo(qAo2, g.quantized || g.stepM > g.lod0Step ? 3 : 5),
      dequantAo(qAo3, g.quantized || g.stepM > g.lod0Step ? 3 : 5),
      layer,
    ),
    flip,
    skyAccess,
  );
};

interface RiserBandRun {
  readonly cy0: number;
  readonly cy1: number;
  readonly layer: number;
  readonly q0: number;
  readonly q1: number;
  readonly q2: number;
  readonly q3: number;
  readonly flip: boolean;
}

const pushBandsForInterval = (
  g: RiserGrid,
  d: RiserDir,
  fixed: number,
  along0: number,
  wx: number,
  wz: number,
  top: number,
  strata: readonly [number, number, number],
  yBot: number,
  yTop: number,
  out: RiserBandRun[],
): void => {
  const hf = g.product.heightfield;
  const aoSteps = g.quantized || g.stepM > g.lod0Step ? 3 : 5;
  for (const [cy0, cy1, layer] of buildStrataBandsForSpan(yBot, yTop, top, strata)) {
    if (cy1 <= cy0 + 1e-4) continue;
    if (g.quantized || g.stepM > g.lod0Step) {
      const q = quantAo(
        sampleColumnSkyLight(g.product, columnGridIndex(hf, wx, wz), wx, wz, (cy0 + cy1) * 0.5),
        aoSteps,
      );
      out.push({ cy0, cy1, layer, q0: q, q1: q, q2: q, q3: q, flip: false });
      continue;
    }
    const ao = computeRiserCornerAo(
      g.product,
      d.axis,
      d.sign,
      fixed,
      (d.axis === 'x') === d.sign > 0 ? along0 + g.stepM : along0,
      (d.axis === 'x') === d.sign > 0 ? along0 : along0 + g.stepM,
      cy0,
      cy1,
      g.stepM,
      top,
      layer === strata[2],
    );
    out.push({
      cy0,
      cy1,
      layer,
      q0: quantAo(decodeAoU(ao.uv1[0]!), aoSteps),
      q1: quantAo(decodeAoU(ao.uv1[2]!), aoSteps),
      q2: quantAo(decodeAoU(ao.uv1[4]!), aoSteps),
      q3: quantAo(decodeAoU(ao.uv1[6]!), aoSteps),
      flip: ao.flip,
    });
  }
};

const resolveNeighborTop = (
  g: RiserGrid,
  d: RiserDir,
  inside: boolean,
  nlx: number,
  nlz: number,
  fixed: number,
  along0: number,
  top: number,
): number => {
  if (inside) return g.scratch.heights[nlz * g.n + nlx]!;
  const rawBot = borderWallBottom(
    g.product.heightfield,
    g.lod0Step,
    d.axis,
    d.sign,
    fixed,
    along0,
    along0 + g.stepM,
    top,
  );
  return g.quantized ? Math.floor(rawBot / g.layerM + 1e-9) * g.layerM : rawBot;
};

const collectCellRiserBands = (
  g: RiserGrid,
  d: RiserDir,
  u: number,
  v: number,
  fixed: number,
): readonly RiserBandRun[] => {
  const [lx, lz] = d.axis === 'x' ? [u, v] : [v, u];
  const idx = lz * g.n + lx;
  const [top, nlx, nlz] = [g.scratch.heights[idx]!, lx + d.dx, lz + d.dz];
  const inside = nlx >= 0 && nlz >= 0 && nlx < g.n && nlz < g.n;
  const along0 = (d.axis === 'x' ? g.originZ : g.originX) + v * g.stepM;
  const wx = d.axis === 'x' ? g.originX + (lx + 0.5) * g.stepM : along0 + g.stepM * 0.5;
  const wz = d.axis === 'x' ? along0 + g.stepM * 0.5 : g.originZ + (lz + 0.5) * g.stepM;
  const [outerWx, outerWz] = [wx + d.dx * g.stepM, wz + d.dz * g.stepM];
  const neighborTop = resolveNeighborTop(g, d, inside, nlx, nlz, fixed, along0, top);
  const exposed = collectExposedRiserSpans(g, wx, wz, outerWx, outerWz, top, neighborTop);
  if (exposed.length === 0) return [];
  const strata = STRATA_INDICES[g.scratch.tiles[idx]!] ?? FALLBACK_STRATA;
  const [riserInset, faceWx, faceWz] = [
    g.stepM <= 1 ? 1.0 : 1.0 + 0.5 * g.stepM,
    (wx + outerWx) * 0.5,
    (wz + outerWz) * 0.5,
  ];
  const out: RiserBandRun[] = [];
  for (const [yBot, yTop] of exposed) {
    if (yTop <= yBot + 1e-4 || (inside && yTop <= g.product.heightfield.oceanFloor - 1)) continue;
    if (!isBuriedInsideBuildingFootprint(g.product, faceWx, faceWz, yTop, riserInset)) {
      pushBandsForInterval(g, d, fixed, along0, wx, wz, top, strata, yBot, yTop, out);
    }
  }
  return out;
};

const bandsEqual = (a: RiserBandRun, b: RiserBandRun): boolean =>
  a.layer === b.layer &&
  a.flip === b.flip &&
  a.q0 === b.q0 &&
  a.q1 === b.q1 &&
  a.q2 === b.q2 &&
  a.q3 === b.q3 &&
  Math.abs(a.cy0 - b.cy0) <= 1e-4 &&
  Math.abs(a.cy1 - b.cy1) <= 1e-4;

const measureRiserRunSpan = (
  cellBands: readonly (readonly RiserBandRun[])[],
  used: readonly Uint8Array[],
  v: number,
  b: RiserBandRun,
): number => {
  if (b.q0 !== b.q1 || b.q2 !== b.q3) return 1;
  let span = 1;
  while (v + span < cellBands.length) {
    const match = cellBands[v + span]!.findIndex(
      (nb, ni) => !used[v + span]![ni] && bandsEqual(nb, b),
    );
    if (match < 0) break;
    used[v + span]![match] = 1;
    span += 1;
  }
  return span;
};

/** Emits greedy-merged strata risers plus watertight voxel cave floor/ceiling faces. */
export const emitGreedyRisers = (
  g: RiserGrid,
  d: RiserDir,
  u: number,
  buf: TerrainMeshBuffers,
): void => {
  const fixed = (d.axis === 'x' ? g.originX : g.originZ) + (u + (d.sign > 0 ? 1 : 0)) * g.stepM;
  const alongStart = d.axis === 'x' ? g.originZ : g.originX;
  const cellBands = Array.from({ length: g.n }, (_, v) => collectCellRiserBands(g, d, u, v, fixed));
  const used = cellBands.map((b) => new Uint8Array(b.length));
  for (let v = 0; v < g.n; v += 1) {
    const list = cellBands[v]!;
    for (let bi = 0; bi < list.length; bi += 1) {
      if (used[v]![bi]) continue;
      used[v]![bi] = 1;
      const b = list[bi]!;
      const span = measureRiserRunSpan(cellBands, used, v, b);
      emitRiserStrataQuad(
        g,
        d,
        fixed,
        alongStart + v * g.stepM,
        alongStart + (v + span) * g.stepM,
        b.cy0,
        b.cy1,
        b.layer,
        b.q0,
        b.q1,
        b.q2,
        b.q3,
        b.flip,
        buf,
      );
    }
  }
};
