import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldLandUseMask,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import { landUseAt } from '../landUse';
import { sampleGridBilinear } from '../noise';
import type { PlannedVillage, VillageTerrainEnv, Xz } from './contract';

export interface PropPlacementCtx {
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly landUse: WorldLandUseMask;
  readonly props: WorldVillageProp[];
  readonly masks: WorldVillageExclusionMask[];
}

type AddVillagePropFn = (
  ctx: PropPlacementCtx,
  spec: {
    readonly id: string;
    readonly kind: string;
    readonly asset: string;
    readonly pos: Xz;
    readonly facingDeg: number;
    readonly scale: number;
    readonly radius: number;
    readonly emitsLight?: boolean;
    readonly allowCenter?: boolean;
    readonly allowPlaza?: boolean;
  },
) => boolean;

const localToWorld = (
  center: readonly [number, number, number],
  facingDeg: number,
  lx: number,
  lz: number,
): Xz => {
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  return [center[0] + c * lx + s * lz, center[2] - s * lx + c * lz];
};

const snapHalf = (v: number): number => Math.round(v * 2) / 2;

const sampledHeightAt = (env: VillageTerrainEnv, wx: number, wz: number): number =>
  Math.round(sampleGridBilinear(env.heights, env.gridSize, env.size, wx, wz));

const alignedFenceStep = (tangent: Xz): Xz => {
  const mag = Math.hypot(tangent[0], tangent[1]);
  if (mag < 1e-4) return [1.5, 0];
  const [nx, nz] = [tangent[0] / mag, tangent[1] / mag];
  let sx = snapHalf(nx * 1.5);
  let sz = snapHalf(nz * 1.5);
  if (Math.hypot(sx, sz) < 1.4) {
    sx = snapHalf(nx * 2.0);
    sz = snapHalf(nz * 2.0);
  }
  return [sx, sz];
};

const addFenceRun = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  prefix: string,
  origin: Xz,
  tangent: Xz,
  facingDeg: number,
  segments: number,
): void => {
  const [sx, sz] = alignedFenceStep(tangent);
  const bx = snapHalf(origin[0]);
  const bz = snapHalf(origin[1]);
  const refY = sampledHeightAt(ctx.env, bx, bz);
  const alignedDeg = ((Math.atan2(-sz, sx) * 180) / Math.PI + 360) % 360;
  for (let i = 0; i < segments; i += 1) {
    const off = i - (segments - 1) * 0.5;
    const fx = snapHalf(bx + sx * off);
    const fz = snapHalf(bz + sz * off);
    if (Math.abs(sampledHeightAt(ctx.env, fx, fz) - refY) > 1) continue;
    addProp(ctx, {
      id: `${prefix}_${i + 1}`,
      kind: 'fence',
      asset: 'village_fence',
      pos: [fx, fz],
      facingDeg: Math.hypot(sx, sz) > 0 ? alignedDeg : facingDeg,
      scale: 1,
      radius: 0.72,
    });
  }
};

const hasNearbyLantern = (
  ctx: PropPlacementCtx,
  wx: number,
  wz: number,
  minDist: number,
): boolean =>
  ctx.props.some(
    (p) => p.kind === 'lantern' && Math.hypot(wx - p.position[0], wz - p.position[2]) < minDist,
  );

const dressLotHighDetails = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  entry: PlannedVillage['entries'][number],
  idx: number,
): void => {
  const p = entry.placement;
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  const rad = (p.facingDeg * Math.PI) / 180;
  const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
  const yardLampPos = localToWorld(p.position, p.facingDeg, hw + 1.35, hd + 1.15);
  if (
    Math.abs(sampledHeightAt(ctx.env, yardLampPos[0], yardLampPos[1]) - p.padElevation) <= 1 &&
    !hasNearbyLantern(ctx, yardLampPos[0], yardLampPos[1], 6.5)
  ) {
    addProp(ctx, {
      id: `lantern_yard_${p.alias}`,
      kind: 'lantern',
      asset: 'village_lantern',
      pos: yardLampPos,
      facingDeg: p.facingDeg,
      scale: 1,
      radius: 0.65,
      emitsLight: true,
    });
  }
  const backPos = localToWorld(p.position, p.facingDeg, 0, -hd - 1.5);
  addFenceRun(ctx, addProp, `wall_${p.alias}`, backPos, [rx, rz], (p.facingDeg + 180) % 360, 2);
  const gardenPos = localToWorld(p.position, p.facingDeg, -hw - 1.8, hd * 0.35);
  if (
    addProp(ctx, {
      id: `garden_${p.alias}`,
      kind: 'garden',
      asset: 'village_garden',
      pos: gardenPos,
      facingDeg: p.facingDeg,
      scale: 1,
      radius: 1.3,
    })
  ) {
    ctx.masks.push({
      kind: 'garden',
      center: gardenPos,
      halfSize: [2.2, 2.2],
      rotationDeg: p.facingDeg,
    });
  }
  if (idx === 0) {
    addProp(ctx, {
      id: `cart_${p.alias}`,
      kind: 'cart',
      asset: 'village_cart',
      pos: localToWorld(p.position, p.facingDeg, hw + 2.0, hd + 1.0),
      facingDeg: (p.facingDeg + 45) % 360,
      scale: 1,
      radius: 1.2,
    });
  }
};

const dressSingleLot = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  entry: PlannedVillage['entries'][number],
  idx: number,
): void => {
  const p = entry.placement;
  const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
  const rad = (p.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.sin(rad), Math.cos(rad)];
  addProp(ctx, {
    id: `crates_${p.alias}`,
    kind: 'crates',
    asset: 'village_crates',
    pos: localToWorld(p.position, p.facingDeg, hw + 1.3, hd * 0.3),
    facingDeg: p.facingDeg,
    scale: 1,
    radius: 0.85,
  });
  const sidePos = localToWorld(p.position, p.facingDeg, -hw - 1.5, -hd * 0.2);
  addFenceRun(ctx, addProp, `fence_${p.alias}`, sidePos, [fx, fz], (p.facingDeg + 90) % 360, 2);
  if (hw >= 4.5) {
    const benchPos = localToWorld(p.position, p.facingDeg, -hw - 1.4, hd * 0.55);
    if (Math.abs(sampledHeightAt(ctx.env, benchPos[0], benchPos[1]) - p.padElevation) <= 1) {
      addProp(ctx, {
        id: `bench_${p.alias}`,
        kind: 'bench',
        asset: 'village_bench',
        pos: benchPos,
        facingDeg: (p.facingDeg + 90) % 360,
        scale: 1,
        radius: 0.85,
      });
    }
  }
  if (ctx.village.dressing === 'high') dressLotHighDetails(ctx, addProp, entry, idx);
};

/** Places building lot yard props (crates, gardens, carts) and side/back perimeter fence runs. */
export const placeLotYardProps = (ctx: PropPlacementCtx, addProp: AddVillagePropFn): void => {
  if (ctx.village.dressing === 'low') return;
  ctx.village.entries.forEach((entry, idx) => dressSingleLot(ctx, addProp, entry, idx));
};

/** Places low perimeter fence runs around the outer ring of medium/high settlements. */
export const placePerimeterFences = (ctx: PropPlacementCtx, addProp: AddVillagePropFn): void => {
  const { dressing, plazaCenter, radius, mainAxisDeg } = ctx.village;
  if (dressing === 'low') return;
  const sectors = dressing === 'high' ? 8 : 4;
  const ringR = Math.max(12, radius - 3.0);
  const segs = dressing === 'high' ? 3 : 2;
  const baseAng = (mainAxisDeg * Math.PI) / 180 + Math.PI / sectors;
  for (let i = 0; i < sectors; i += 1) {
    const ang = baseAng + (i / sectors) * Math.PI * 2;
    const origin: Xz = [
      plazaCenter[0] + Math.sin(ang) * ringR,
      plazaCenter[1] + Math.cos(ang) * ringR,
    ];
    addFenceRun(
      ctx,
      addProp,
      `perim_${i + 1}`,
      origin,
      [Math.cos(ang), -Math.sin(ang)],
      (ang * 180) / Math.PI,
      segs,
    );
  }
};

const tryPlaceLaneLantern = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  seq: number,
  bx: number,
  by: number,
  bz: number,
  nx: number,
  nz: number,
  offset: number,
  side: -1 | 1,
): boolean => {
  const [px, pz] = [nx * side, nz * side];
  const [lx, lz] = [bx + px * offset, bz + pz * offset];
  if (hasNearbyLantern(ctx, lx, lz, 7.5)) return false;
  if (Math.abs(sampledHeightAt(ctx.env, lx, lz) - Math.round(by)) > 1) return false;
  const isModern = ctx.village.regime === 'modern_urban';
  return addProp(ctx, {
    id: `lantern_lane_${seq}`,
    kind: 'lantern',
    asset: isModern ? 'modern_streetlight' : 'village_lantern',
    pos: [lx, lz],
    facingDeg: ((Math.atan2(-px, -pz) * 180) / Math.PI + 360) % 360,
    scale: 1,
    radius: 0.65,
    emitsLight: true,
  });
};

const placeLanternsOnLane = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  lane: WorldCompiledLane,
  spacing: number,
  seqStart: number,
): number => {
  if (lane.points.length < 3) return seqStart;
  let [seq, arc, nextMark] = [seqStart, 0, lane.targetAlias ? spacing * 0.6 : spacing * 0.9];
  const offset = lane.width * 0.5 + 1.25;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
    const len = Math.hypot(dx, dz);
    if (len < 1e-3) continue;
    arc += len;
    if (arc < nextMark) continue;
    nextMark += spacing;
    seq += 1;
    const [nx, nz] = [-dz / len, dx / len];
    const side: -1 | 1 = seq % 2 === 0 ? 1 : -1;
    if (!tryPlaceLaneLantern(ctx, addProp, seq, b[0], b[1], b[2], nx, nz, offset, side)) {
      tryPlaceLaneLantern(ctx, addProp, seq, b[0], b[1], b[2], nx, nz, offset, -side as -1 | 1);
    }
  }
  return seq;
};

/** Places street-side lanterns at disciplined arc-length intervals along paved lanes. */
export const placeLaneLanterns = (ctx: PropPlacementCtx, addProp: AddVillagePropFn): void => {
  const { dressing } = ctx.village;
  if (dressing === 'low') return;
  const spacing = dressing === 'high' ? 11 : 15;
  let seq = 0;
  for (const lane of ctx.lanes) {
    seq = placeLanternsOnLane(ctx, addProp, lane, spacing, seq);
  }
};

export const isLandUseValidForProp = (
  ctx: PropPlacementCtx,
  wx: number,
  wz: number,
  allowCenter: boolean,
  allowPlaza: boolean,
): boolean => {
  const lu = landUseAt(ctx.landUse, wx, wz);
  if (lu === 'building_footprint' || lu === 'water') return false;
  if (allowCenter) return true;
  if (lu === 'village_road') return false;
  return allowPlaza ? lu === 'village_plaza' || lu === 'village_yard' : lu === 'village_yard';
};

const placeParcelFeature = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
  parcel: PlannedVillage['parcels'][number],
  isModern: boolean,
  marketIdx: number,
): number => {
  if (parcel.parcelKind === 'courtyard') {
    addProp(ctx, {
      id: isModern ? `courtyard_planter_${parcel.id}` : `courtyard_well_${parcel.id}`,
      kind: isModern ? 'planter' : 'well',
      asset: isModern ? 'modern_planter' : 'village_well',
      pos: parcel.center,
      facingDeg: 0,
      scale: 0.9,
      radius: 1.2,
    });
    return marketIdx;
  }
  if (parcel.districtRole !== 'market_ward') return marketIdx;
  const next = marketIdx + 1;
  if (next % 2 === 1) {
    const [a, b] = parcel.frontageEdge;
    addProp(ctx, {
      id: isModern ? `street_planter_${parcel.id}` : `market_stall_${parcel.id}`,
      kind: isModern ? 'planter' : 'market_stall',
      asset: isModern ? 'modern_planter' : 'market_stall',
      pos: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5],
      facingDeg: parcel.streetFacingDeg,
      scale: 1,
      radius: 1.3,
    });
  }
  return next;
};

/** Places market stalls/crates on market_ward frontages and wells/benches in shared block courtyards. */
export const placeMarketAndCourtyardProps = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
): void => {
  if (ctx.village.dressing === 'low') return;
  const isModern = ctx.village.regime === 'modern_urban';
  let marketIdx = 0;
  for (const parcel of ctx.village.parcels) {
    marketIdx = placeParcelFeature(ctx, addProp, parcel, isModern, marketIdx);
  }
};

/** Places dry-stone/timber fences, gardens, woodpiles, and carts bounding wide rural homestead lots. */
export const placeRuralHomesteadFences = (
  ctx: PropPlacementCtx,
  addProp: AddVillagePropFn,
): void => {
  if (ctx.village.dressing === 'low') return;
  for (const parcel of ctx.village.parcels) {
    if (parcel.parcelKind !== 'rural_homestead' && parcel.parcelKind !== 'farmland_plot') continue;
    const pts = parcel.boundary;
    for (let i = 0; i < pts.length; i += 1) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 4) continue;
      const segs = Math.min(4, Math.max(2, Math.floor(len / 4.5)));
      addFenceRun(
        ctx,
        addProp,
        `rural_fence_${parcel.id}_${i}`,
        [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5],
        [b[0] - a[0], b[1] - a[1]],
        parcel.streetFacingDeg,
        segs,
      );
    }
    if (parcel.parcelKind === 'rural_homestead') {
      const rad = (parcel.streetFacingDeg * Math.PI) / 180;
      const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
      addProp(ctx, {
        id: `rural_wood_${parcel.id}`,
        kind: 'crates',
        asset: 'village_crates',
        pos: [
          parcel.center[0] + rx * (parcel.width * 0.25),
          parcel.center[1] + rz * (parcel.width * 0.25),
        ],
        facingDeg: parcel.streetFacingDeg,
        scale: 1,
        radius: 0.9,
      });
    }
  }
};
