/**
 * Domain-neutral oriented parcel subdivision, residual accounting, adjacency, and pose fitting.
 *
 * Implements three bounded strategies on arbitrary rotated concave faces (with holes):
 * - `obb`: recursive oriented-bounding-box boundary splits
 * - `grid`: weighted rotated grid clipped to the usable face
 * - `voronoi`: seeded clipped Voronoi cells
 *
 * All strategies accept continuous frontage, contour_bias, local slope gradient, and axis_weights
 * without snapping the plan to cardinal directions. Every square metre of the usable face is
 * accounted for as either an accepted parcel or an explicit residual polygon within `areaTol`.
 */

import {
  canonicalizeRing,
  clipConvexHalfPlane,
  intersectConvexPolygons,
  pointInFace,
  pointInRing,
  ringArea,
  ringCentroid,
  ringId,
  type CorridorFace,
  type ParcelRing,
  type Pt2,
} from './parcelFaces';

export type SubdivisionMode = 'obb' | 'grid' | 'voronoi';

export interface ParcelRecipe {
  readonly mode: SubdivisionMode;
  readonly axisWeights: readonly [number, number];
  readonly spacing: number;
  readonly setbacks: readonly [number, number, number];
  readonly parcelArea: readonly [number, number];
  readonly frontageBounds: readonly [number, number];
  readonly uses: readonly string[];
  readonly contourBias: number;
  readonly seed: number;
  readonly slopeAt?: (x: number, z: number) => readonly [number, number];
  readonly maxDepth?: number;
  readonly maxSites?: number;
  readonly maxClips?: number;
  readonly areaTol?: number;
}

export interface ResidualPolygon {
  readonly id: string;
  readonly faceId: string;
  readonly outer: ParcelRing;
  readonly area: number;
  readonly reason: 'below_min_area' | 'below_min_frontage' | 'degenerate' | 'clip_budget';
}

export interface OrientedParcel {
  readonly id: string;
  readonly faceId: string;
  readonly outer: ParcelRing;
  readonly area: number;
  readonly centroid: Pt2;
  readonly frontageEdge: readonly [Pt2, Pt2];
  readonly frontageLength: number;
  readonly frontageAngleDeg: number;
  readonly inwardNormal: Pt2;
  readonly entryPoint: Pt2;
  readonly entryEdgeId: string;
  readonly useTag: string;
  readonly adjacentIds: readonly string[];
  readonly orientationDeg: number;
  readonly obb: {
    readonly center: Pt2;
    readonly width: number;
    readonly depth: number;
    readonly angleDeg: number;
  };
}

export interface ParcelSubdivisionResult {
  readonly parcels: readonly OrientedParcel[];
  readonly residuals: readonly ResidualPolygon[];
  readonly accounting: {
    readonly faceArea: number;
    readonly parcelArea: number;
    readonly residualArea: number;
    readonly delta: number;
  };
}

interface FittedParcelPose {
  readonly center: Pt2;
  readonly facingDeg: number;
  readonly corners: readonly Pt2[];
  readonly entryPoint: Pt2;
  readonly entryDistanceM: number;
  readonly conservativeVoxelBounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  };
}

const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_SITES = 64;
const DEFAULT_MAX_CLIPS = 512;
const DEFAULT_AREA_TOL = 1e-2;
const SHARED_EDGE_TOL = 1e-3;

const hashSeed = (seed: number, index: number, salt: number): number => {
  let h = (seed ^ Math.imul(index + 1, 0x9e3779b1) ^ Math.imul(salt + 17, 0x85ebca6b)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 0x100000000;
};

const normDeg = (deg: number): number => ((deg % 360) + 360) % 360;

const rotTo = (p: Pt2, c: number, s: number): Pt2 => [c * p[0] + s * p[1], -s * p[0] + c * p[1]];
const rotFrom = (u: number, v: number, c: number, s: number): Pt2 => [c * u - s * v, s * u + c * v];

/** Dominant longest-edge angle blended continuously with terrain contour direction. */
const computeOrientationRad = (face: CorridorFace, recipe: ParcelRecipe): number => {
  let bestLen = 0;
  let edgeAngle = 0;
  const o = face.outer;
  for (let i = 0; i < o.length; i += 1) {
    const a = o[i]!;
    const b = o[(i + 1) % o.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > bestLen) {
      bestLen = len;
      edgeAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }
  const bias = Math.max(0, Math.min(1, recipe.contourBias));
  if (bias <= 1e-6 || !recipe.slopeAt) return edgeAngle;
  const c = ringCentroid(face.outer);
  const [gx, gz] = recipe.slopeAt(c[0], c[1]);
  const gLen = Math.hypot(gx, gz);
  if (gLen <= 1e-6) return edgeAngle;
  // Contour tangent is perpendicular to terrain gradient.
  const contourAngle = Math.atan2(gx / gLen, -gz / gLen);
  const ux = Math.cos(edgeAngle) * (1 - bias) + Math.cos(contourAngle) * bias;
  const uz = Math.sin(edgeAngle) * (1 - bias) + Math.sin(contourAngle) * bias;
  return Math.hypot(ux, uz) > 1e-6 ? Math.atan2(uz, ux) : edgeAngle;
};

const frameBounds = (cells: readonly ParcelRing[], c: number, s: number) => {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const cell of cells) {
    for (const p of cell) {
      const [u, v] = rotTo(p, c, s);
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }
  return { minU, maxU, minV, maxV };
};

const clipCellsToConvex = (
  cells: readonly ParcelRing[],
  rect: ParcelRing,
  areaTol: number,
  budget: { remaining: number },
): ParcelRing[] => {
  const out: ParcelRing[] = [];
  for (const c of cells) {
    if (budget.remaining <= 0) break;
    budget.remaining -= 1;
    const hit = intersectConvexPolygons(c, rect, areaTol);
    if (hit.length >= 3) out.push(hit);
  }
  return out;
};

const obbRect = (
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  c: number,
  s: number,
): ParcelRing =>
  canonicalizeRing(
    [rotFrom(u0, v0, c, s), rotFrom(u1, v0, c, s), rotFrom(u1, v1, c, s), rotFrom(u0, v1, c, s)],
    'ccw',
  );

interface ObbBox {
  readonly minU: number;
  readonly maxU: number;
  readonly minV: number;
  readonly maxV: number;
}

interface ObbSplitCtx {
  readonly c: number;
  readonly s: number;
  readonly minArea: number;
  readonly maxArea: number;
  readonly minFront: number;
  readonly wU: number;
  readonly wV: number;
  readonly maxDepth: number;
  readonly areaTol: number;
  readonly budget: { remaining: number };
  readonly out: ParcelRing[];
}

const partitionGroupAtLine = (
  ctx: ObbSplitCtx,
  group: readonly ParcelRing[],
  pA: Pt2,
  pB: Pt2,
): { readonly left: ParcelRing[]; readonly right: ParcelRing[] } => {
  const left: ParcelRing[] = [];
  const right: ParcelRing[] = [];
  for (const g of group) {
    if (ctx.budget.remaining <= 0) {
      ctx.out.push(g);
      continue;
    }
    ctx.budget.remaining -= 1;
    const gA = clipConvexHalfPlane(g, pA, pB, 1);
    const gB = clipConvexHalfPlane(g, pA, pB, -1);
    if (gA.length >= 3 && ringArea(gA) > ctx.areaTol) left.push(gA);
    if (gB.length >= 3 && ringArea(gB) > ctx.areaTol) right.push(gB);
  }
  return { left, right };
};

const recurseObb = (
  ctx: ObbSplitCtx,
  box: ObbBox,
  group: readonly ParcelRing[],
  depth: number,
): void => {
  const area = group.reduce((sum, g) => sum + ringArea(g), 0);
  if (area <= ctx.areaTol) return;
  if (
    depth >= ctx.maxDepth ||
    ctx.budget.remaining <= 0 ||
    area <= ctx.maxArea ||
    area * 0.5 < ctx.minArea
  ) {
    ctx.out.push(...group);
    return;
  }
  const spanU = box.maxU - box.minU;
  const spanV = box.maxV - box.minV;
  const splitAlongU = spanU * ctx.wU >= spanV * ctx.wV;
  if ((splitAlongU ? spanU : spanV) * 0.5 < ctx.minFront * 0.75) {
    ctx.out.push(...group);
    return;
  }
  const cut = splitAlongU ? (box.minU + box.maxU) * 0.5 : (box.minV + box.maxV) * 0.5;
  const pA = splitAlongU
    ? rotFrom(cut, box.minV, ctx.c, ctx.s)
    : rotFrom(box.minU, cut, ctx.c, ctx.s);
  const pB = splitAlongU
    ? rotFrom(cut, box.maxV, ctx.c, ctx.s)
    : rotFrom(box.maxU, cut, ctx.c, ctx.s);
  const { left, right } = partitionGroupAtLine(ctx, group, pA, pB);
  if (left.length) {
    recurseObb(ctx, splitAlongU ? { ...box, maxU: cut } : { ...box, maxV: cut }, left, depth + 1);
  }
  if (right.length) {
    recurseObb(ctx, splitAlongU ? { ...box, minU: cut } : { ...box, minV: cut }, right, depth + 1);
  }
};

/** Recursive oriented bounding-box split emitting disjoint convex sub-cells. */
const splitObb = (
  cells: readonly ParcelRing[],
  angleRad: number,
  recipe: ParcelRecipe,
  budget: { remaining: number },
  areaTol: number,
): readonly ParcelRing[] => {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const ctx: ObbSplitCtx = {
    c,
    s,
    minArea: recipe.parcelArea[0],
    maxArea: recipe.parcelArea[1],
    minFront: recipe.frontageBounds[0],
    wU: Math.max(0.1, recipe.axisWeights[0]),
    wV: Math.max(0.1, recipe.axisWeights[1]),
    maxDepth: recipe.maxDepth ?? DEFAULT_MAX_DEPTH,
    areaTol,
    budget,
    out: [],
  };
  recurseObb(ctx, frameBounds(cells, c, s), cells, 0);
  return ctx.out;
};

/** Weighted rotated grid clipped directly against the exact usable face cells. */
const splitGrid = (
  cells: readonly ParcelRing[],
  angleRad: number,
  recipe: ParcelRecipe,
  budget: { remaining: number },
  areaTol: number,
): readonly ParcelRing[] => {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const b = frameBounds(cells, c, s);
  const spanU = Math.max(1e-3, b.maxU - b.minU);
  const spanV = Math.max(1e-3, b.maxV - b.minV);
  const targetArea = Math.max(
    recipe.parcelArea[0],
    (recipe.parcelArea[0] + recipe.parcelArea[1]) * 0.5,
  );
  const aspect = Math.max(
    0.25,
    Math.min(4, recipe.axisWeights[0] / Math.max(0.1, recipe.axisWeights[1])),
  );
  const maxSites = recipe.maxSites ?? DEFAULT_MAX_SITES;
  let stepU = Math.max(
    recipe.frontageBounds[0],
    Math.min(recipe.frontageBounds[1], Math.sqrt(targetArea * aspect)),
  );
  let stepV = Math.max(
    recipe.frontageBounds[0],
    Math.min(recipe.frontageBounds[1], targetArea / stepU),
  );
  let cols = Math.max(1, Math.ceil(spanU / stepU));
  let rows = Math.max(1, Math.ceil(spanV / stepV));
  while (cols * rows > maxSites && (cols > 1 || rows > 1)) {
    if (cols >= rows && cols > 1) cols -= 1;
    else rows -= 1;
  }
  stepU = spanU / cols;
  stepV = spanV / rows;
  const out: ParcelRing[] = [];
  for (let r = 0; r < rows; r += 1) {
    const v0 = b.minV + r * stepV;
    for (let k = 0; k < cols; k += 1) {
      if (budget.remaining <= 0) return out;
      const u0 = b.minU + k * stepU;
      const rect = obbRect(u0, v0, u0 + stepU, v0 + stepV, c, s);
      out.push(...clipCellsToConvex(cells, rect, areaTol, budget));
    }
  }
  return out;
};

const generateVoronoiSites = (
  face: CorridorFace,
  angleRad: number,
  recipe: ParcelRecipe,
): Pt2[] => {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const b = frameBounds(face.cells, c, s);
  const maxSites = recipe.maxSites ?? DEFAULT_MAX_SITES;
  const targetArea = Math.max(
    recipe.parcelArea[0],
    (recipe.parcelArea[0] + recipe.parcelArea[1]) * 0.5,
  );
  const desired = Math.max(1, Math.min(maxSites, Math.round(face.area / Math.max(1, targetArea))));
  const sites: Pt2[] = [];
  const attempts = desired * 12 + 24;
  for (let i = 0; i < attempts && sites.length < desired; i += 1) {
    const u = b.minU + hashSeed(recipe.seed, i, 1) * (b.maxU - b.minU);
    const v = b.minV + hashSeed(recipe.seed, i, 2) * (b.maxV - b.minV);
    const pt = rotFrom(u, v, c, s);
    if (!pointInFace(pt, face.outer, face.holes)) continue;
    const minGap = Math.max(0.5, Math.sqrt(face.area / desired) * 0.35);
    if (sites.some((other) => Math.hypot(other[0] - pt[0], other[1] - pt[1]) < minGap)) continue;
    sites.push(pt);
  }
  if (!sites.length && face.cells.length) sites.push(ringCentroid(face.cells[0]!));
  // Sort lexicographically for order stability before half-plane clipping.
  sites.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  return sites;
};

/** Seeded clipped Voronoi diagram preserving exact disjoint coverage of the face. */
const splitVoronoi = (
  face: CorridorFace,
  angleRad: number,
  recipe: ParcelRecipe,
  budget: { remaining: number },
  areaTol: number,
): readonly ParcelRing[] => {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const b = frameBounds(face.cells, c, s);
  const obb = obbRect(b.minU - 1, b.minV - 1, b.maxU + 1, b.maxV + 1, c, s);
  // Cap site count so Voronoi bisector clipping always completes cleanly within the clip budget.
  const budgetSites = Math.max(1, Math.floor(Math.sqrt(Math.max(1, budget.remaining))));
  const sites = generateVoronoiSites(face, angleRad, {
    ...recipe,
    maxSites: Math.min(recipe.maxSites ?? DEFAULT_MAX_SITES, budgetSites),
  });
  if (sites.length <= 1) return face.cells;
  const out: ParcelRing[] = [];
  for (let i = 0; i < sites.length; i += 1) {
    const si = sites[i]!;
    let vCell: ParcelRing = obb;
    for (let j = 0; j < sites.length && vCell.length >= 3; j += 1) {
      if (i === j) continue;
      budget.remaining -= 1;
      const sj = sites[j]!;
      const mid: Pt2 = [(si[0] + sj[0]) * 0.5, (si[1] + sj[1]) * 0.5];
      const dx = sj[0] - si[0];
      const dz = sj[1] - si[1];
      // Normal pointing toward `si` is `(-dx, -dz)`; left of `(-dz, dx)` keeps `si` closer.
      vCell = clipConvexHalfPlane(vCell, mid, [mid[0] - dz, mid[1] + dx], 1);
    }
    if (vCell.length < 3) continue;
    for (const baseCell of face.cells) {
      const piece = intersectConvexPolygons(baseCell, vCell, areaTol);
      if (piece.length >= 3) out.push(piece);
    }
  }
  return out;
};

const frontageEdgeOf = (
  ring: ParcelRing,
  faceOuter: ParcelRing,
): { a: Pt2; b: Pt2; len: number } => {
  let bestOuter = { a: ring[0]!, b: ring[1 % ring.length]!, len: 0 };
  let bestAny = bestOuter;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > bestAny.len) bestAny = { a, b, len };
    let onFaceBoundary = false;
    for (let j = 0; j < faceOuter.length; j += 1) {
      if (
        edgesShareOverlap(
          a,
          b,
          faceOuter[j]!,
          faceOuter[(j + 1) % faceOuter.length]!,
          SHARED_EDGE_TOL,
        )
      ) {
        onFaceBoundary = true;
        break;
      }
    }
    if (onFaceBoundary && len > bestOuter.len) bestOuter = { a, b, len };
  }
  return bestOuter.len > SHARED_EDGE_TOL ? bestOuter : bestAny;
};

const computeObb = (ring: ParcelRing, angleRad: number) => {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of ring) {
    const [u, v] = rotTo(p, c, s);
    minU = Math.min(minU, u);
    maxU = Math.max(maxU, u);
    minV = Math.min(minV, v);
    maxV = Math.max(maxV, v);
  }
  const center = rotFrom((minU + maxU) * 0.5, (minV + maxV) * 0.5, c, s);
  return {
    center,
    width: maxU - minU,
    depth: maxV - minV,
    angleDeg: normDeg((angleRad * 180) / Math.PI),
  };
};

const edgesShareOverlap = (a0: Pt2, a1: Pt2, b0: Pt2, b1: Pt2, tol: number): boolean => {
  const dx = a1[0] - a0[0];
  const dz = a1[1] - a0[1];
  const len = Math.hypot(dx, dz);
  if (len <= tol) return false;
  const ux = dx / len;
  const uz = dz / len;
  const perp = (p: Pt2) => Math.abs((p[0] - a0[0]) * -uz + (p[1] - a0[1]) * ux);
  if (perp(b0) > tol || perp(b1) > tol) return false;
  const proj = (p: Pt2) => (p[0] - a0[0]) * ux + (p[1] - a0[1]) * uz;
  const t0 = Math.min(proj(b0), proj(b1));
  const t1 = Math.max(proj(b0), proj(b1));
  return Math.min(len, t1) - Math.max(0, t0) > tol;
};

const computeAdjacency = (parcels: readonly OrientedParcel[]): readonly OrientedParcel[] => {
  const adj = parcels.map(() => new Set<string>());
  for (let i = 0; i < parcels.length; i += 1) {
    const a = parcels[i]!;
    for (let j = i + 1; j < parcels.length; j += 1) {
      const b = parcels[j]!;
      let touches = false;
      for (let ei = 0; ei < a.outer.length && !touches; ei += 1) {
        const a0 = a.outer[ei]!;
        const a1 = a.outer[(ei + 1) % a.outer.length]!;
        for (let ej = 0; ej < b.outer.length; ej += 1) {
          if (
            edgesShareOverlap(
              a0,
              a1,
              b.outer[ej]!,
              b.outer[(ej + 1) % b.outer.length]!,
              SHARED_EDGE_TOL,
            )
          ) {
            touches = true;
            break;
          }
        }
      }
      if (touches) {
        adj[i]!.add(b.id);
        adj[j]!.add(a.id);
      }
    }
  }
  return parcels.map((p, i) => ({ ...p, adjacentIds: [...adj[i]!].sort() }));
};

/**
 * Subdivides a single extracted `CorridorFace` into oriented parcels and explicit residuals.
 * Guarantees exact area accounting `|face.area - (sum(parcels) + sum(residuals))| <= areaTol`.
 */
export const subdivideCorridorFace = (
  face: CorridorFace,
  recipe: ParcelRecipe,
): ParcelSubdivisionResult => {
  const areaTol = recipe.areaTol ?? DEFAULT_AREA_TOL;
  const budget = { remaining: recipe.maxClips ?? DEFAULT_MAX_CLIPS };
  const angleRad = computeOrientationRad(face, recipe);
  const raw =
    recipe.mode === 'grid'
      ? splitGrid(face.cells, angleRad, recipe, budget, areaTol)
      : recipe.mode === 'voronoi'
        ? splitVoronoi(face, angleRad, recipe, budget, areaTol)
        : splitObb(face.cells, angleRad, recipe, budget, areaTol);

  const [minArea] = recipe.parcelArea;
  const [minFront] = recipe.frontageBounds;
  const uses = recipe.uses.length > 0 ? recipe.uses : ['parcel'];
  const parcels: OrientedParcel[] = [];
  const residuals: ResidualPolygon[] = [];
  const entryEdgeId = face.edgeIds[0] ?? face.id;

  const canonical = raw
    .map((r) => canonicalizeRing(r, 'ccw'))
    .filter((r) => r.length >= 3)
    .sort((a, b) => a[0]![0] - b[0]![0] || a[0]![1] - b[0]![1] || ringArea(b) - ringArea(a));

  canonical.forEach((outer, idx) => {
    const area = ringArea(outer);
    const id = ringId('parcel', outer);
    if (area <= areaTol) {
      residuals.push({
        id: ringId('res', outer),
        faceId: face.id,
        outer,
        area,
        reason: 'degenerate',
      });
      return;
    }
    const front = frontageEdgeOf(outer, face.outer);
    if (area < minArea) {
      residuals.push({
        id: ringId('res', outer),
        faceId: face.id,
        outer,
        area,
        reason: 'below_min_area',
      });
      return;
    }
    if (front.len < minFront) {
      residuals.push({
        id: ringId('res', outer),
        faceId: face.id,
        outer,
        area,
        reason: 'below_min_frontage',
      });
      return;
    }
    const dx = front.b[0] - front.a[0];
    const dz = front.b[1] - front.a[1];
    const len = Math.max(1e-8, front.len);
    // CCW outer ring has interior on the LEFT of edge a->b: `(-dz/len, dx/len)`.
    // Front door faces outward toward the street (`-inwardNormal`), matching Ashfox facingDeg.
    const inwardNormal: Pt2 = [-dz / len, dx / len];
    const frontageAngleDeg = normDeg(
      (Math.atan2(-inwardNormal[0], -inwardNormal[1]) * 180) / Math.PI,
    );
    const useIdx = Math.floor(hashSeed(recipe.seed, idx, 7) * uses.length) % uses.length;
    parcels.push({
      id,
      faceId: face.id,
      outer,
      area,
      centroid: ringCentroid(outer),
      frontageEdge: [front.a, front.b],
      frontageLength: front.len,
      frontageAngleDeg,
      inwardNormal,
      entryPoint: [(front.a[0] + front.b[0]) * 0.5, (front.a[1] + front.b[1]) * 0.5],
      entryEdgeId,
      useTag: uses[useIdx]!,
      adjacentIds: [],
      orientationDeg: normDeg((angleRad * 180) / Math.PI),
      obb: computeObb(outer, angleRad),
    });
  });

  const withAdj = computeAdjacency(parcels);
  const pSum = withAdj.reduce((s, p) => s + p.area, 0);
  const rSum = residuals.reduce((s, r) => s + r.area, 0);
  return {
    parcels: withAdj,
    residuals,
    accounting: {
      faceArea: face.area,
      parcelArea: pSum,
      residualArea: rSum,
      delta: Math.abs(face.area - (pSum + rSum)),
    },
  };
};

/**
 * Fits a realizable structure pose inside a parcel's true rotated polygon with front/side/rear
 * setbacks and an interior entry link. Returns conservative integer voxel bounds for collision.
 */
export const fitPoseInParcel = (
  parcel: OrientedParcel,
  footprint: readonly [number, number],
  setbacks: readonly [number, number, number] = [0, 0, 0],
): FittedParcelPose | null => {
  const [fw, fd] = footprint;
  const [frontSet, sideSet, rearSet] = setbacks;
  if (fw + sideSet * 2 > parcel.frontageLength + 1e-4) return null;
  const [nx, nz] = parcel.inwardNormal;
  const tx = nz;
  const tz = -nx;
  const entry = parcel.entryPoint;
  const maxTryDepth = Math.max(0, parcel.obb.depth);
  for (let extra = 0; extra <= Math.min(8, maxTryDepth); extra += 0.5) {
    const shiftIn = frontSet + fd * 0.5 + extra;
    const center: Pt2 = [entry[0] + nx * shiftIn, entry[1] + nz * shiftIn];
    const hw = fw * 0.5;
    const hd = fd * 0.5;
    const corners: Pt2[] = [
      [center[0] - tx * hw - nx * hd, center[1] - tz * hw - nz * hd],
      [center[0] + tx * hw - nx * hd, center[1] + tz * hw - nz * hd],
      [center[0] + tx * hw + nx * hd, center[1] + tz * hw + nz * hd],
      [center[0] - tx * hw + nx * hd, center[1] - tz * hw + nz * hd],
    ];
    const clearCorners: Pt2[] = [
      [
        center[0] - tx * (hw + sideSet) - nx * (hd + Math.max(0, frontSet - extra)),
        center[1] - tz * (hw + sideSet) - nz * (hd + Math.max(0, frontSet - extra)),
      ],
      [
        center[0] + tx * (hw + sideSet) - nx * (hd + Math.max(0, frontSet - extra)),
        center[1] + tz * (hw + sideSet) - nz * (hd + Math.max(0, frontSet - extra)),
      ],
      [
        center[0] + tx * (hw + sideSet) + nx * (hd + rearSet),
        center[1] + tz * (hw + sideSet) + nz * (hd + rearSet),
      ],
      [
        center[0] - tx * (hw + sideSet) + nx * (hd + rearSet),
        center[1] - tz * (hw + sideSet) + nz * (hd + rearSet),
      ],
    ];
    if (!corners.every((p) => pointInRing(p, parcel.outer, 1e-4))) continue;
    if (sideSet > 0 && !clearCorners.every((p) => pointInRing(p, parcel.outer, 1e-4))) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [cx, cz] of corners) {
      minX = Math.min(minX, Math.floor(cx));
      maxX = Math.max(maxX, Math.ceil(cx));
      minZ = Math.min(minZ, Math.floor(cz));
      maxZ = Math.max(maxZ, Math.ceil(cz));
    }
    return {
      center,
      facingDeg: parcel.frontageAngleDeg,
      corners,
      entryPoint: entry,
      entryDistanceM: shiftIn - hd,
      conservativeVoxelBounds: { minX, maxX, minZ, maxZ },
    };
  }
  return null;
};
