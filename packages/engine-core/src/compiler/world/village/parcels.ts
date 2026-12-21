import { districtRoles } from '../../../../../library/sdk/language/world';
import { extractCorridorFaces, type CorridorSegmentInput, type Pt2 } from '../parcelFaces';
import {
  subdivideCorridorFace,
  type OrientedParcel,
  type ParcelSubdivisionResult,
} from '../parcelSplit';
import { resolveSettlementRecipe } from '../settlementThemes';
import { boxHitsStreet } from './clearance';
import { parcelBox } from './siteCheck';
import type { WorldCompiledParcel } from '../contract';
import { placementCorners } from '../footprint';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  measureSiteTerrain,
  sampleBaseHeight,
  type StreetEdge,
  type Xz,
} from './contract';
import { districtAt, districtName } from './districts';
import { DISTRICT_PARCEL_KIND } from './profiles';

import { siteProfile } from './roles';
import { siteBoxAt, type BuildingRequest, type SiteBox, type SitePlanCtx } from './siteCheck';

/** A building site on one side of a street preserving its continuous frontage frame. */
export interface FrontageStation {
  readonly edge: StreetEdge;
  readonly side: -1 | 1;
  readonly at: Xz;
  readonly tangent: Xz;
  /** Continuous unit direction from the street into the parcel. */
  readonly inward: Xz;
}

const TANGENT_SPAN = 4;

/** Shortest unsigned angular difference in degrees `[0, 180]`. */
export const angleDiffDeg = (a: number, b: number): number => {
  const diff = Math.abs(((((a - b) % 360) + 540) % 360) - 180);
  return diff;
};

const stationAt = (edge: StreetEdge, i: number, side: -1 | 1): FrontageStation | null => {
  const a = edge.points[Math.max(0, i - TANGENT_SPAN)]!;
  const b = edge.points[Math.min(edge.points.length - 1, i + TANGENT_SPAN)]!;
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const len = Math.hypot(dx, dz);
  if (len < 1) return null;
  const tangent: Xz = [dx / len, dz / len];
  return {
    edge,
    side,
    at: edge.points[i]!,
    tangent,
    inward: [tangent[1] * side, -tangent[0] * side],
  };
};

/** Every usable frontage station along one side of a street, in walking order. */
export const frontageStations = (edge: StreetEdge, side: -1 | 1): readonly FrontageStation[] =>
  edge.points.flatMap((_, i) => {
    const st = stationAt(edge, i, side);
    return st ? [st] : [];
  });

export const facingOf = (inward: Xz): number =>
  ((Math.atan2(-inward[0], -inward[1]) * 180) / Math.PI + 360) % 360;

const seedFromText = (text: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

const ringBoundarySegments = (center: Xz, radius: number, sides = 16): CorridorSegmentInput[] => {
  const pts: Pt2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const ang = (i / sides) * Math.PI * 2;
    pts.push([center[0] + Math.cos(ang) * radius, center[1] + Math.sin(ang) * radius]);
  }
  return pts.map((a, i) => ({
    id: `boundary_${i}`,
    a,
    b: pts[(i + 1) % pts.length]!,
    kind: 'boundary' as const,
    width: 0,
  }));
};

const slopeSampler =
  (ctx: SitePlanCtx) =>
  (x: number, z: number): Pt2 => {
    const eps = Math.max(1, ctx.env.cellSize);
    const hx0 = sampleBaseHeight(ctx.env, x - eps, z);
    const hx1 = sampleBaseHeight(ctx.env, x + eps, z);
    const hz0 = sampleBaseHeight(ctx.env, x, z - eps);
    const hz1 = sampleBaseHeight(ctx.env, x, z + eps);
    return [(hx1 - hx0) / (2 * eps), (hz1 - hz0) / (2 * eps)];
  };

const plazaRingPolygon = (center: Xz, radius: number, sides = 12): Pt2[] => {
  const out: Pt2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const ang = (i / sides) * Math.PI * 2;
    out.push([center[0] + Math.cos(ang) * radius, center[1] + Math.sin(ang) * radius]);
  }
  return out;
};

const simplifyPolyline = (points: readonly Xz[], eps = 0.5): Xz[] => {
  if (points.length <= 2) return [...points];
  const out: Xz[] = [points[0]!];
  for (let i = 1; i < points.length - 1; i += 1) {
    const a = out[out.length - 1]!;
    const b = points[i]!;
    const c = points[i + 1]!;
    const abx = b[0] - a[0];
    const abz = b[1] - a[1];
    const acx = c[0] - a[0];
    const acz = c[1] - a[1];
    const acLen = Math.hypot(acx, acz);
    if (acLen < 1e-6) continue;
    const perp = Math.abs(abx * acz - abz * acx) / acLen;
    if (perp > eps) out.push(b);
  }
  out.push(points[points.length - 1]!);
  return out;
};

interface PartitionCacheEntry {
  readonly edgeCount: number;
  readonly key: string;
  readonly value: {
    readonly parcels: readonly OrientedParcel[];
    readonly results: readonly ParcelSubdivisionResult[];
  };
}

const PARTITION_CACHE = new WeakMap<readonly StreetEdge[], PartitionCacheEntry>();

/**
 * Single canonical parcel owner: extracts bounded planar faces from the frozen corridor edges
 * and subdivides them using the settlement's typed `.ashfox` recipe and terrain slope gradient.
 */
export const partitionSettlementCorridors = (
  ctx: SitePlanCtx,
): {
  readonly parcels: readonly OrientedParcel[];
  readonly results: readonly ParcelSubdivisionResult[];
} => {
  const key = `${ctx.spec.name}:${ctx.plazaCenter[0]},${ctx.plazaCenter[1]}:${ctx.edges.length}`;
  const cached = PARTITION_CACHE.get(ctx.edges);
  if (cached && cached.edgeCount === ctx.edges.length && cached.key === key) return cached.value;
  const recipe = resolveSettlementRecipe(
    ctx.spec,
    ctx.theme,
    seedFromText(ctx.spec.name),
    slopeSampler(ctx),
  );
  const segments: CorridorSegmentInput[] = ringBoundarySegments(ctx.spec.at, ctx.spec.radius);
  for (const edge of ctx.edges) {
    const pts = simplifyPolyline(edge.points, 0.5);
    for (let i = 1; i < pts.length; i += 1) {
      segments.push({
        id: `${edge.id}_${i - 1}`,
        parentId: edge.id,
        a: pts[i - 1]!,
        b: pts[i]!,
        kind: 'surface',
        width: edge.width,
        level: 0,
      });
    }
  }
  const protectedAreas =
    ctx.plazaRadius > 0
      ? [
          {
            id: 'plaza',
            kind: 'protected' as const,
            ring: plazaRingPolygon(ctx.plazaCenter, ctx.plazaRadius + 1),
          },
        ]
      : [];
  const extracted = extractCorridorFaces(segments, {
    setbackM: Math.max(0, recipe.setbacks[0] * 0.25),
    protectedAreas,
    source: ctx.spec.name,
  });
  const results = extracted.faces.map((face) => subdivideCorridorFace(face, recipe));
  const value = { parcels: results.flatMap((r) => r.parcels), results };
  PARTITION_CACHE.set(ctx.edges, { edgeCount: ctx.edges.length, key, value });
  return value;
};

/** Front walls step back this far at most to clear a bend before the site is refused. */
export const FRONT_JOGS = [0, 1, 2, 3] as const;

/** Places a building at a street frontage station and its declared setback. */
export const siteOnFrontage = (
  ctx: SitePlanCtx,
  st: FrontageStation,
  req: BuildingRequest,
  jog: number,
): SiteBox => {
  const recipe = resolveSettlementRecipe(ctx.spec, ctx.theme, seedFromText(ctx.spec.name));
  const off =
    st.edge.width * 0.5 +
    1 +
    Math.max(siteProfile(req.building, ctx.zoning.theme).setback_m, recipe.setbacks[0]) +
    jog +
    req.footprint[1] * 0.5;
  return siteBoxAt(
    ctx.env,
    st.at[0] + st.inward[0] * off,
    st.at[1] + st.inward[1] * off,
    req.facingDeg ?? facingOf(st.inward),
    req,
  );
};

/** Lot outline in the building's continuous frame: side yards, back yard, and a one-metre forecourt. */
const lotShape = (site: SiteBox, sideM: number, backM: number) => {
  const rad = (site.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  const front = 1;
  const shift = (front - backM) * 0.5;
  return {
    center: [site.position[0] + fx * shift, site.position[2] + fz * shift] as Xz,
    streetFacingDeg: site.facingDeg,
    width: site.footprint[0] + sideM * 2,
    depth: site.footprint[1] + backM + front,
  };
};

type LotShape = ReturnType<typeof lotShape>;

/** Largest yard the neighbours and streets leave room for; the footprint alone always fits. */
const fitLotShape = (ctx: SitePlanCtx, site: SiteBox): LotShape => {
  const prof = siteProfile(site.building, ctx.zoning.theme);
  const isFree = (shape: LotShape): boolean => {
    const box = parcelBox(shape);
    return !ctx.local.hitsParcel(box) && !boxHitsStreet(box, ctx.edges, 0);
  };
  for (const sideM of [prof.side_yard_m, Math.min(1, prof.side_yard_m), 0]) {
    for (const backM of [prof.back_yard_m, 3, 2, 1, 0]) {
      if (backM > prof.back_yard_m) continue;
      const shape = lotShape(site, sideM, backM);
      if (isFree(shape)) return shape;
    }
  }
  return {
    center: [site.position[0], site.position[2]],
    streetFacingDeg: site.facingDeg,
    width: site.footprint[0],
    depth: site.footprint[1],
  };
};

const lotElevation = (
  ctx: SitePlanCtx,
  shape: LotShape,
  front: Xz,
  district: WorldCompiledParcel['districtRole'],
): number => {
  const [cx, cz] = shape.center;
  const idx = gridCellIndex(ctx.env, cx, cz);
  const explicit = ctx.spec.flatten.elevation;
  if (explicit !== undefined) {
    return clampAboveNeighborWater(ctx.env, idx, Math.round(explicit));
  }
  const ground = measureSiteTerrain(ctx.env, cx, cz, shape.streetFacingDeg, [
    shape.width,
    shape.depth,
  ]);
  const rise = Math.round(ground.meanH) - ctx.plazaElevation;
  if (ctx.theme?.features.terraces) {
    const step =
      district === districtRoles.high
        ? 8
        : district === districtRoles.plaza
          ? 4
          : Math.max(0, Math.min(4, rise));
    return clampAboveNeighborWater(ctx.env, idx, ctx.plazaElevation + step);
  }
  const frontElev = ctx.nearestStreet(front).elev;
  const tilted = Math.max(
    frontElev - 2,
    Math.min(frontElev + 2, Math.round(Math.max(ctx.env.seaLevel + 2, ctx.gradeAt(shape.center)))),
  );
  const distPlaza = Math.hypot(cx - ctx.plazaCenter[0], cz - ctx.plazaCenter[1]);
  const maxDelta = Math.max(1, Math.round(distPlaza * ctx.theme.grade));
  const bounded = Math.max(
    ctx.plazaElevation - maxDelta,
    Math.min(ctx.plazaElevation + maxDelta, tilted),
  );
  return clampAboveNeighborWater(ctx.env, idx, Math.max(ctx.env.seaLevel + 2, bounded));
};

/** Cuts the lot for one chosen building: its footprint plus the yards its site reserves. */
export const cutLot = (
  ctx: SitePlanCtx,
  site: SiteBox,
  id: string,
  street: Pick<StreetEdge, 'id' | 'rank'>,
  occupiedBy?: string,
): WorldCompiledParcel => {
  const shape = fitLotShape(ctx, site);
  const boundary = placementCorners(parcelBox(shape));
  const frontageEdge = [boundary[3]!, boundary[2]!] as const;
  const front: Xz = [
    (frontageEdge[0][0] + frontageEdge[1][0]) * 0.5,
    (frontageEdge[0][1] + frontageEdge[1][1]) * 0.5,
  ];
  const districtRole = districtAt(ctx.zoning, shape.center, street.rank);
  return {
    ...shape,
    id,
    streetId: street.id,
    boundary,
    frontageEdge,
    elevation: lotElevation(ctx, shape, front, districtRole),
    districtRole,
    districtName: ctx.zoning.select?.(site.position)?.id ?? districtName(ctx.zoning, districtRole),
    parcelKind: DISTRICT_PARCEL_KIND[districtRole],
    ...(occupiedBy ? { occupiedBy } : {}),
  };
};
