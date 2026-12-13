import type { WorldCompiledParcel } from '../contract';
import { placementCorners, placementsOverlap } from '../footprint';
import {
  clampAboveNeighborWater,
  gridCellIndex,
  measureSiteTerrain,
  type StreetEdge,
  type Xz,
} from './contract';
import { districtAt, districtName } from './districts';
import { DISTRICT_PARCEL_KIND } from './profiles';
import { CIVIL_REGIME_PROFILES } from './regime';
import { buildingRoleProfile } from './roles';
import {
  boxHitsStreet,
  parcelBox,
  siteBoxAt,
  type BuildingRequest,
  type SiteBox,
  type SitePlanCtx,
} from './siteCheck';

/** A building site on one side of a street, squared to the nearest cardinal direction. */
export interface FrontageStation {
  readonly edge: StreetEdge;
  readonly side: -1 | 1;
  readonly at: Xz;
  readonly tangent: Xz;
  /** Cardinal direction from the street into the lots. */
  readonly inward: Xz;
}

const TANGENT_SPAN = 4;
/** Past this slant a cardinal front would show its corner to the street. */
const MAX_SLANT = 0.7;

const stationAt = (edge: StreetEdge, i: number, side: -1 | 1): FrontageStation | null => {
  const a = edge.points[Math.max(0, i - TANGENT_SPAN)]!;
  const b = edge.points[Math.min(edge.points.length - 1, i + TANGENT_SPAN)]!;
  const [dx, dz] = [b[0] - a[0], b[1] - a[1]];
  const [major, minor] = [
    Math.max(Math.abs(dx), Math.abs(dz)),
    Math.min(Math.abs(dx), Math.abs(dz)),
  ];
  if (major < 1 || minor / major > MAX_SLANT) return null;
  const tangent: Xz = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx), 0] : [0, Math.sign(dz)];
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

/** Front walls step back this far at most to clear a bend before the site is refused. */
export const FRONT_JOGS = [0, 1, 2, 3] as const;

/** Squares a building up to a street station at its role's setback. */
export const siteOnFrontage = (
  ctx: SitePlanCtx,
  st: FrontageStation,
  req: BuildingRequest,
  jog: number,
): SiteBox => {
  const off =
    st.edge.width * 0.5 +
    1 +
    buildingRoleProfile(req.role, ctx.zoning.regime).setbackM +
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

/** Lot outline in the building's frame: side yards, back yard, and a one-metre forecourt. */
const lotShape = (site: SiteBox, sideM: number, backM: number) => {
  const rad = (site.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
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
  const prof = buildingRoleProfile(site.role, ctx.zoning.regime);
  const isFree = (shape: LotShape): boolean => {
    const box = parcelBox(shape);
    return (
      !ctx.parcels.some((p) => placementsOverlap(box, parcelBox(p))) &&
      !boxHitsStreet(box, ctx.edges, 0)
    );
  };
  for (const sideM of [prof.sideYardM, Math.min(1, prof.sideYardM), 0]) {
    for (const backM of [prof.backYardM, 3, 2, 1, 0]) {
      if (backM > prof.backYardM) continue;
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
  if (ctx.regime === 'castle_citadel') {
    const step =
      district === 'citadel_acropolis'
        ? 8
        : district === 'civic_plaza'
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
  const maxDelta = Math.max(
    1,
    Math.round(distPlaza * CIVIL_REGIME_PROFILES[ctx.regime].maxGradeSlope),
  );
  const bounded = Math.max(
    ctx.plazaElevation - maxDelta,
    Math.min(ctx.plazaElevation + maxDelta, tilted),
  );
  return clampAboveNeighborWater(ctx.env, idx, Math.max(ctx.env.seaLevel + 2, bounded));
};

/** Cuts the lot for one chosen building: its footprint plus the yards its role keeps. */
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
    districtName: districtName(ctx.zoning, districtRole),
    parcelKind: DISTRICT_PARCEL_KIND[districtRole],
    ...(occupiedBy ? { occupiedBy } : {}),
  };
};
