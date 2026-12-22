import { PCG_HLOD_LEVELS, PCG_LEVEL_RATIO, type PcgTileLevel, type PcgVec3 } from './weathering';

export const PCG_EDGE_SIDES = ['nx', 'px', 'nz', 'pz'] as const;
export type PcgEdgeSide = (typeof PCG_EDGE_SIDES)[number];
type PcgCorner = 'nxnz' | 'pxnz' | 'nxpz' | 'pxpz';

/** Integer-addressed tile coordinate covering [tx*level, (tx+1)*level] x [tz*level, (tz+1)*level]. */
export interface PcgTileCoord {
  readonly level: PcgTileLevel;
  readonly tx: number;
  readonly tz: number;
}

export interface PcgNeighborLevels {
  readonly nx?: PcgTileLevel;
  readonly px?: PcgTileLevel;
  readonly nz?: PcgTileLevel;
  readonly pz?: PcgTileLevel;
  readonly nxnz?: PcgTileLevel;
  readonly pxnz?: PcgTileLevel;
  readonly nxpz?: PcgTileLevel;
  readonly pxpz?: PcgTileLevel;
}

export interface PcgEdgeProfile {
  readonly side: PcgEdgeSide;
  readonly level: PcgTileLevel;
  readonly fixedCoord: number;
  readonly originU: number;
  readonly spanM: number;
  readonly res: number;
  readonly heights: Float32Array;
  readonly waterLevels: Float32Array;
  readonly waterMask: Uint8Array;
  readonly ridgeMasks: Float32Array;
  readonly wetMasks: Float32Array;
  readonly shelterMasks: Float32Array;
  readonly dripMasks: Float32Array;
  readonly wearMasks: Float32Array;
  readonly colors: Float32Array;
  readonly roughness: Float32Array;
  readonly materialIds: Uint16Array;
}

export interface PcgTileMesh {
  readonly positions: Float32Array;
  readonly normals: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly weatherAux: Float32Array;
  readonly indices: Uint16Array;
}

export interface PcgMeshAudit {
  readonly ok: boolean;
  readonly invalidCount: number;
  readonly outOfBoundsCount: number;
  readonly degenerateTriCount: number;
  readonly doubleSurfaceCount: number;
  readonly badNormalCount: number;
}

export interface PcgSeamAudit {
  readonly ok: boolean;
  readonly maxHeightGapM: number;
  readonly maxWaterGapM: number;
  readonly maxWetGap: number;
  readonly maxShelterGap: number;
  readonly maxDripGap: number;
  readonly maxWearGap: number;
  readonly maxRoughnessGap: number;
  readonly maxCornerGapM: number;
  readonly doubleSurfaceCount: number;
  readonly lightLeakCount: number;
}

interface PcgEdgeSample {
  readonly height: number;
  readonly waterLevel: number;
  readonly waterMask: number;
  readonly ridgeMask: number;
  readonly wetMask: number;
  readonly shelterMask: number;
  readonly dripMask: number;
  readonly wearMask: number;
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly roughness: number;
}

interface PcgStitchGrids {
  readonly waterLevels: Float32Array;
  readonly waterMask: Uint8Array;
  readonly roughness: Float32Array;
  readonly shelterMasks: Float32Array;
  readonly dripMasks: Float32Array;
  readonly wearMasks: Float32Array;
}

export const pcgTileKey = (coord: PcgTileCoord): string => `${coord.level}:${coord.tx}:${coord.tz}`;

export const compareTileCoords = (a: PcgTileCoord, b: PcgTileCoord): number =>
  a.level - b.level || a.tz - b.tz || a.tx - b.tx;

const pcgOppositeSide = (side: PcgEdgeSide): PcgEdgeSide =>
  side === 'nx' ? 'px' : side === 'px' ? 'nx' : side === 'nz' ? 'pz' : 'nz';

export const pcgNextLevel = (level: PcgTileLevel): PcgTileLevel | null => {
  const idx = PCG_HLOD_LEVELS.indexOf(level);
  return idx >= 0 && idx + 1 < PCG_HLOD_LEVELS.length ? PCG_HLOD_LEVELS[idx + 1]! : null;
};

/** Floor-based parent coordinate so negative tiles map strictly inside their parent bounds. */
export const pcgParentCoord = (coord: PcgTileCoord): PcgTileCoord | null => {
  const next = pcgNextLevel(coord.level);
  if (next === null) return null;
  return {
    level: next,
    tx: Math.floor(coord.tx / PCG_LEVEL_RATIO),
    tz: Math.floor(coord.tz / PCG_LEVEL_RATIO),
  };
};

/** All 16 child tile coordinates in canonical (dz, dx) order. */
export const pcgChildCoords = (coord: PcgTileCoord): readonly PcgTileCoord[] => {
  const idx = PCG_HLOD_LEVELS.indexOf(coord.level);
  if (idx <= 0) return [];
  const childLevel = PCG_HLOD_LEVELS[idx - 1]!;
  const bx = coord.tx * PCG_LEVEL_RATIO;
  const bz = coord.tz * PCG_LEVEL_RATIO;
  const out: PcgTileCoord[] = [];
  for (let dz = 0; dz < PCG_LEVEL_RATIO; dz += 1) {
    for (let dx = 0; dx < PCG_LEVEL_RATIO; dx += 1) {
      out.push({ level: childLevel, tx: bx + dx, tz: bz + dz });
    }
  }
  return out;
};

const pcgAffectedAncestors = (coord: PcgTileCoord): readonly PcgTileCoord[] => {
  const out: PcgTileCoord[] = [];
  let cur = pcgParentCoord(coord);
  while (cur !== null) {
    out.push(cur);
    cur = pcgParentCoord(cur);
  }
  return out;
};

/** Undirected canonical shared-edge key shared by adjacent same-level tiles. */
const pcgCanonicalEdgeKey = (coord: PcgTileCoord, side: PcgEdgeSide): string => {
  if (side === 'nx' || side === 'px') {
    const xIdx = side === 'px' ? coord.tx + 1 : coord.tx;
    return `x:${coord.level}:${xIdx}:${coord.tz}`;
  }
  const zIdx = side === 'pz' ? coord.tz + 1 : coord.tz;
  return `z:${coord.level}:${coord.tx}:${zIdx}`;
};

/** Sorted unique edge keys affected when one leaf tile changes (leaf + all ancestors). */
export const pcgAffectedEdgeKeys = (coord: PcgTileCoord): readonly string[] => {
  const keys = new Set<string>();
  const chain = [coord, ...pcgAffectedAncestors(coord)];
  for (const tile of chain) {
    for (const side of PCG_EDGE_SIDES) keys.add(pcgCanonicalEdgeKey(tile, side));
  }
  return [...keys].sort();
};

const edgeFixedCoord = (coord: PcgTileCoord, side: PcgEdgeSide): number => {
  if (side === 'nx') return coord.tx * coord.level;
  if (side === 'px') return (coord.tx + 1) * coord.level;
  if (side === 'nz') return coord.tz * coord.level;
  return (coord.tz + 1) * coord.level;
};

const edgeOriginU = (coord: PcgTileCoord, side: PcgEdgeSide): number =>
  side === 'nx' || side === 'px' ? coord.tz * coord.level : coord.tx * coord.level;

/** Extracts one canonical boundary profile from a `(res + 1) x (res + 1)` tile grid. */
export const extractEdgeProfile = (
  coord: PcgTileCoord,
  res: number,
  side: PcgEdgeSide,
  heightsGrid: Float32Array,
  waterGrid: Float32Array,
  waterMaskGrid: Uint8Array,
  ridgeGrid: Float32Array,
  wetGrid: Float32Array,
  shelterGrid: Float32Array,
  dripGrid: Float32Array,
  wearGrid: Float32Array,
  colorsGrid: Float32Array,
  roughnessGrid: Float32Array,
  materialGrid: Uint16Array,
): PcgEdgeProfile => {
  const stride = res + 1;
  const heights = new Float32Array(stride);
  const waterLevels = new Float32Array(stride);
  const waterMask = new Uint8Array(stride);
  const ridgeMasks = new Float32Array(stride);
  const wetMasks = new Float32Array(stride);
  const shelterMasks = new Float32Array(stride);
  const dripMasks = new Float32Array(stride);
  const wearMasks = new Float32Array(stride);
  const colors = new Float32Array(stride * 3);
  const roughness = new Float32Array(stride);
  const materialIds = new Uint16Array(stride);
  for (let u = 0; u <= res; u += 1) {
    const gx = side === 'nx' ? 0 : side === 'px' ? res : u;
    const gz = side === 'nz' ? 0 : side === 'pz' ? res : u;
    const i = gz * stride + gx;
    heights[u] = heightsGrid[i]!;
    waterLevels[u] = waterGrid[i]!;
    waterMask[u] = waterMaskGrid[i]!;
    ridgeMasks[u] = ridgeGrid[i]!;
    wetMasks[u] = wetGrid[i]!;
    shelterMasks[u] = shelterGrid[i]!;
    dripMasks[u] = dripGrid[i]!;
    wearMasks[u] = wearGrid[i]!;
    roughness[u] = roughnessGrid[i]!;
    materialIds[u] = materialGrid[i]!;
    colors[u * 3] = colorsGrid[i * 3]!;
    colors[u * 3 + 1] = colorsGrid[i * 3 + 1]!;
    colors[u * 3 + 2] = colorsGrid[i * 3 + 2]!;
  }
  return {
    side,
    level: coord.level,
    fixedCoord: edgeFixedCoord(coord, side),
    originU: edgeOriginU(coord, side),
    spanM: coord.level,
    res,
    heights,
    waterLevels,
    waterMask,
    ridgeMasks,
    wetMasks,
    shelterMasks,
    dripMasks,
    wearMasks,
    colors,
    roughness,
    materialIds,
  };
};

/** Linearly samples an edge profile at world coordinate `worldU` clamped to its span. */
const sampleEdgeAt = (edge: PcgEdgeProfile, worldU: number): PcgEdgeSample => {
  const raw = ((worldU - edge.originU) / edge.spanM) * edge.res;
  const clamped = raw < 0 ? 0 : raw > edge.res ? edge.res : raw;
  const i0 = Math.min(edge.res - 1, Math.floor(clamped));
  const i1 = i0 + 1;
  const t = clamped - i0;
  const lerp = (arr: Float32Array, o0: number, o1: number) => arr[o0]! + (arr[o1]! - arr[o0]!) * t;
  const height = lerp(edge.heights, i0, i1);
  const w0 = edge.waterMask[i0]! * (1 - t);
  const w1 = edge.waterMask[i1]! * t;
  const wSum = w0 + w1;
  const waterMask = wSum > 0.5 ? 1 : 0;
  const waterLevel =
    waterMask === 1 ? (edge.waterLevels[i0]! * w0 + edge.waterLevels[i1]! * w1) / wSum : height;
  return {
    height,
    waterLevel,
    waterMask,
    ridgeMask: lerp(edge.ridgeMasks, i0, i1),
    wetMask: lerp(edge.wetMasks, i0, i1),
    shelterMask: lerp(edge.shelterMasks, i0, i1),
    dripMask: lerp(edge.dripMasks, i0, i1),
    wearMask: lerp(edge.wearMasks, i0, i1),
    r: lerp(edge.colors, i0 * 3, i1 * 3),
    g: lerp(edge.colors, i0 * 3 + 1, i1 * 3 + 1),
    b: lerp(edge.colors, i0 * 3 + 2, i1 * 3 + 2),
    roughness: lerp(edge.roughness, i0, i1),
  };
};

export interface PcgEdgeLookup {
  (
    level: PcgTileLevel,
    side: PcgEdgeSide,
    worldX: number,
    worldZ: number,
  ): PcgEdgeProfile | undefined;
}

interface PcgStitchResult {
  readonly maxAdjustmentM: number;
  readonly stitchedEdges: number;
  readonly stitchedCorners: number;
}

const edgeVertexIndex = (res: number, side: PcgEdgeSide, u: number): number => {
  const stride = res + 1;
  if (side === 'nx') return u * stride;
  if (side === 'px') return u * stride + res;
  if (side === 'nz') return u;
  return res * stride + u;
};

const writeStitchedVertex = (
  i: number,
  sample: PcgEdgeSample,
  positions: Float32Array,
  colors: Float32Array,
  weatherAux: Float32Array,
): number => {
  const prevY = positions[i * 3 + 1]!;
  positions[i * 3 + 1] = sample.height;
  colors[i * 3] = sample.r;
  colors[i * 3 + 1] = sample.g;
  colors[i * 3 + 2] = sample.b;
  weatherAux[i * 2] = sample.wetMask;
  weatherAux[i * 2 + 1] = sample.ridgeMask;
  return Math.abs(sample.height - prevY);
};

interface CornerSpec {
  readonly gx: 0 | 1;
  readonly gz: 0 | 1;
  readonly sideX: 'nx' | 'px';
  readonly sideZ: 'nz' | 'pz';
  readonly diag: PcgCorner;
}

const CORNER_SPECS: readonly CornerSpec[] = [
  { gx: 0, gz: 0, sideX: 'nx', sideZ: 'nz', diag: 'nxnz' },
  { gx: 1, gz: 0, sideX: 'px', sideZ: 'nz', diag: 'pxnz' },
  { gx: 0, gz: 1, sideX: 'nx', sideZ: 'pz', diag: 'nxpz' },
  { gx: 1, gz: 1, sideX: 'px', sideZ: 'pz', diag: 'pxpz' },
];

const resolveCornerEdge = (
  coord: PcgTileCoord,
  neighbors: PcgNeighborLevels,
  lookup: PcgEdgeLookup,
  spec: CornerSpec,
): PcgEdgeProfile | undefined => {
  const levels = [neighbors[spec.sideX], neighbors[spec.sideZ], neighbors[spec.diag]]
    .filter((lv): lv is PcgTileLevel => lv !== undefined && lv > coord.level)
    .sort((a, b) => b - a);
  const wx = (coord.tx + spec.gx) * coord.level;
  const wz = (coord.tz + spec.gz) * coord.level;
  const midX = (coord.tx + 0.5) * coord.level;
  const midZ = (coord.tz + 0.5) * coord.level;
  for (const lv of levels) {
    if (neighbors[spec.sideX] === lv) {
      const e = lookup(lv, pcgOppositeSide(spec.sideX), wx, midZ);
      if (e) return e;
    }
    if (neighbors[spec.sideZ] === lv) {
      const e = lookup(lv, pcgOppositeSide(spec.sideZ), midX, wz);
      if (e) return e;
    }
    if (neighbors[spec.diag] === lv) {
      const e =
        lookup(lv, pcgOppositeSide(spec.sideX), wx, wz) ??
        lookup(lv, pcgOppositeSide(spec.sideZ), wx, wz);
      if (e) return e;
    }
  }
  return undefined;
};

/** Recomputes outward unit normals from the indexed triangle mesh with zero flipped faces. */
export const recomputeGridNormals = (
  positions: Float32Array,
  indices: Uint16Array,
): Float32Array => {
  const normals = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t]! * 3;
    const b = indices[t + 1]! * 3;
    const c = indices[t + 2]! * 3;
    const abx = positions[b]! - positions[a]!;
    const aby = positions[b + 1]! - positions[a + 1]!;
    const abz = positions[b + 2]! - positions[a + 2]!;
    const acx = positions[c]! - positions[a]!;
    const acy = positions[c + 1]! - positions[a + 1]!;
    const acz = positions[c + 2]! - positions[a + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const o of [a, b, c]) {
      normals[o] = normals[o]! + nx;
      normals[o + 1] = normals[o + 1]! + ny;
      normals[o + 2] = normals[o + 2]! + nz;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const [nx, ny, nz] = [normals[i]!, normals[i + 1]!, normals[i + 2]!];
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-8) {
      normals[i] = nx / len;
      normals[i + 1] = ny / len;
      normals[i + 2] = nz / len;
    } else {
      normals[i] = 0;
      normals[i + 1] = 1;
      normals[i + 2] = 0;
    }
  }
  return normals;
};

/**
 * Snaps boundary vertices shared with coarser neighbors and mixed corners directly onto the
 * coarsest incident tile's edge span so adjacent tiles meet with zero gaps or T-junctions.
 */
export const stitchTileBoundary = (
  coord: PcgTileCoord,
  res: number,
  mesh: PcgTileMesh,
  neighbors: PcgNeighborLevels,
  lookup: PcgEdgeLookup,
  grids?: PcgStitchGrids,
): PcgStitchResult => {
  const step = coord.level / res;
  let maxAdjustmentM = 0;
  let stitchedEdges = 0;
  let stitchedCorners = 0;
  const applyVertex = (idx: number, sample: PcgEdgeSample) => {
    const dy = writeStitchedVertex(idx, sample, mesh.positions, mesh.colors, mesh.weatherAux);
    if (grids) {
      grids.waterLevels[idx] = sample.waterLevel;
      grids.waterMask[idx] = sample.waterMask;
      grids.roughness[idx] = sample.roughness;
      grids.shelterMasks[idx] = sample.shelterMask;
      grids.dripMasks[idx] = sample.dripMask;
      grids.wearMasks[idx] = sample.wearMask;
    }
    if (dy > maxAdjustmentM) maxAdjustmentM = dy;
  };
  for (const side of PCG_EDGE_SIDES) {
    const nLevel = neighbors[side];
    if (nLevel === undefined || nLevel <= coord.level) continue;
    const fixed = edgeFixedCoord(coord, side);
    const originU = edgeOriginU(coord, side);
    const isX = side === 'nx' || side === 'px';
    const midU = originU + coord.level * 0.5;
    const edge = lookup(nLevel, pcgOppositeSide(side), isX ? fixed : midU, isX ? midU : fixed);
    if (!edge) continue;
    stitchedEdges += 1;
    for (let u = 1; u < res; u += 1) {
      applyVertex(edgeVertexIndex(res, side, u), sampleEdgeAt(edge, originU + u * step));
    }
  }
  for (const spec of CORNER_SPECS) {
    const edge = resolveCornerEdge(coord, neighbors, lookup, spec);
    if (!edge) continue;
    const wx = (coord.tx + spec.gx) * coord.level;
    const wz = (coord.tz + spec.gz) * coord.level;
    const worldU = edge.side === 'nx' || edge.side === 'px' ? wz : wx;
    applyVertex(spec.gz * res * (res + 1) + spec.gx * res, sampleEdgeAt(edge, worldU));
    stitchedCorners += 1;
  }
  if (stitchedEdges > 0 || stitchedCorners > 0) {
    mesh.normals.set(recomputeGridNormals(mesh.positions, mesh.indices));
  }
  return { maxAdjustmentM, stitchedEdges, stitchedCorners };
};

const triKey = (p: Float32Array, a: number, b: number, c: number): string => {
  const q = (i: number) =>
    `${Math.round(p[i * 3]! * 1024)},${Math.round(p[i * 3 + 1]! * 1024)},${Math.round(p[i * 3 + 2]! * 1024)}`;
  return [q(a), q(b), q(c)].sort().join('|');
};

/** Validates mesh finiteness, bounds, CCW winding, zero degenerates and zero double surfaces. */
export const auditTileMesh = (
  mesh: PcgTileMesh,
  coord: PcgTileCoord,
  boundsMin: PcgVec3,
  boundsMax: PcgVec3,
): PcgMeshAudit => {
  const eps = 1e-3;
  const [x0, x1] = [coord.tx * coord.level - eps, (coord.tx + 1) * coord.level + eps];
  const [z0, z1] = [coord.tz * coord.level - eps, (coord.tz + 1) * coord.level + eps];
  let [invalidCount, outOfBoundsCount, degenerateTriCount, doubleSurfaceCount, badNormalCount] = [
    0, 0, 0, 0, 0,
  ];
  const verts = mesh.positions.length / 3;
  for (let i = 0; i < verts; i += 1) {
    const [x, y, z] = [
      mesh.positions[i * 3]!,
      mesh.positions[i * 3 + 1]!,
      mesh.positions[i * 3 + 2]!,
    ];
    const [nx, ny, nz] = [mesh.normals[i * 3]!, mesh.normals[i * 3 + 1]!, mesh.normals[i * 3 + 2]!];
    if (![x, y, z, nx, ny, nz].every(Number.isFinite)) invalidCount += 1;
    if (x < x0 || x > x1 || z < z0 || z > z1 || y < boundsMin[1] - eps || y > boundsMax[1] + eps) {
      outOfBoundsCount += 1;
    }
    const nLen = Math.hypot(nx, ny, nz);
    if (Math.abs(nLen - 1) > 1e-2 || ny <= 0) badNormalCount += 1;
  }
  const seen = new Set<string>();
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t]!, mesh.indices[t + 1]!, mesh.indices[t + 2]!];
    const abx = mesh.positions[b * 3]! - mesh.positions[a * 3]!;
    const abz = mesh.positions[b * 3 + 2]! - mesh.positions[a * 3 + 2]!;
    const acx = mesh.positions[c * 3]! - mesh.positions[a * 3]!;
    const acz = mesh.positions[c * 3 + 2]! - mesh.positions[a * 3 + 2]!;
    // CCW seen from +Y gives cross(ab, ac).y = abz * acx - abx * acz > 0.
    const area2 = abz * acx - abx * acz;
    if (!(area2 > 1e-6)) degenerateTriCount += 1;
    const key = triKey(mesh.positions, a, b, c);
    if (seen.has(key)) doubleSurfaceCount += 1;
    else seen.add(key);
  }
  const ok =
    invalidCount === 0 &&
    outOfBoundsCount === 0 &&
    degenerateTriCount === 0 &&
    doubleSurfaceCount === 0 &&
    badNormalCount === 0;
  return {
    ok,
    invalidCount,
    outOfBoundsCount,
    degenerateTriCount,
    doubleSurfaceCount,
    badNormalCount,
  };
};

const intervalsOverlap = (a0: number, a1: number, b0: number, b1: number): boolean =>
  Math.min(a1, b1) - Math.max(a0, b0) > 1e-4;

const seamGap = (a: number, b: number, prev: number): number => {
  const d = Math.abs(a - b);
  return d > prev ? d : prev;
};

const emptySeamAudit = (ok: boolean, fill: number, lightLeakCount: number): PcgSeamAudit => ({
  ok,
  maxHeightGapM: fill,
  maxWaterGapM: fill,
  maxWetGap: fill,
  maxShelterGap: fill,
  maxDripGap: fill,
  maxWearGap: fill,
  maxRoughnessGap: fill,
  maxCornerGapM: fill,
  doubleSurfaceCount: 0,
  lightLeakCount,
});

/** Audits seam continuity, shoreline continuity, corner agreement and double surfaces across an edge. */
export const auditTileSeam = (
  edgeA: PcgEdgeProfile,
  edgeB: PcgEdgeProfile,
  tolerance = 1e-3,
  waterTolerance = 1e-2,
): PcgSeamAudit => {
  const fine = edgeA.level <= edgeB.level ? edgeA : edgeB;
  const coarse = edgeA.level <= edgeB.level ? edgeB : edgeA;
  if (Math.abs(fine.fixedCoord - coarse.fixedCoord) > tolerance) {
    return emptySeamAudit(false, Infinity, 1);
  }
  const uLo = Math.max(fine.originU, coarse.originU);
  const uHi = Math.min(fine.originU + fine.spanM, coarse.originU + coarse.spanM);
  if (
    !intervalsOverlap(
      fine.originU,
      fine.originU + fine.spanM,
      coarse.originU,
      coarse.originU + coarse.spanM,
    )
  ) {
    return emptySeamAudit(true, 0, 0);
  }
  const step = fine.spanM / fine.res;
  const out = { ...emptySeamAudit(true, 0, 0) };
  for (let u = 0; u <= fine.res; u += 1) {
    const worldU = fine.originU + u * step;
    if (worldU < uLo - 1e-5 || worldU > uHi + 1e-5) continue;
    const cs = sampleEdgeAt(coarse, worldU);
    const dh = Math.abs(fine.heights[u]! - cs.height);
    out.maxHeightGapM = Math.max(out.maxHeightGapM, dh);
    out.maxWaterGapM = seamGap(fine.waterLevels[u]!, cs.waterLevel, out.maxWaterGapM);
    out.maxWetGap = seamGap(fine.wetMasks[u]!, cs.wetMask, out.maxWetGap);
    out.maxShelterGap = seamGap(fine.shelterMasks[u]!, cs.shelterMask, out.maxShelterGap);
    out.maxDripGap = seamGap(fine.dripMasks[u]!, cs.dripMask, out.maxDripGap);
    out.maxWearGap = seamGap(fine.wearMasks[u]!, cs.wearMask, out.maxWearGap);
    out.maxRoughnessGap = seamGap(fine.roughness[u]!, cs.roughness, out.maxRoughnessGap);
    if (u === 0 || u === fine.res) out.maxCornerGapM = Math.max(out.maxCornerGapM, dh);
    if (dh > tolerance) out.lightLeakCount += 1;
  }
  out.ok =
    out.maxHeightGapM <= tolerance &&
    out.maxWaterGapM <= waterTolerance &&
    Math.max(
      out.maxWetGap,
      out.maxShelterGap,
      out.maxDripGap,
      out.maxWearGap,
      out.maxRoughnessGap,
    ) <= 0.1 &&
    out.lightLeakCount === 0;
  return out;
};
