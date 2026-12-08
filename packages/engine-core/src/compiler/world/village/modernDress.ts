import type { WorldCompiledLane } from '../contract';
import { gridCellIndex, hash2d, type Xz } from './contract';
import { signMounts } from './facade';
import { collectUrbanIntersections, type UrbanIntersection } from './paving';
import { propSpecOf, type WorldPropAsset } from './propCatalog';
import { placeProp, tryMountProp, type DressingCtx, type PropPose } from './propSite';
import { URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { anchorPoses, yardPoint, type BuildingYard } from './yardAnchors';

const ARTERIAL_CYCLE: readonly WorldPropAsset[] = [
  'modern_streetlight',
  'street_tree_grate',
  'modern_bollard',
];
const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const CROSSWALK_SURFACES: ReadonlySet<number> = new Set([
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk,
  URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed,
  URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX,
  URBAN_ROAD_SURFACE_CODES.manholeCover,
]);

const dirDeg = (dx: number, dz: number): number =>
  ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;

const nearIntersection = (
  wx: number,
  wz: number,
  intersections: readonly UrbanIntersection[],
  padM: number,
): boolean =>
  intersections.some(
    (ix) => Math.hypot(wx - ix.node.pos[0], wz - ix.node.pos[1]) <= ix.boxHalf + padM,
  );

const stampTreeGrateSurface = (ctx: DressingCtx, [x, z]: Xz): void => {
  const idx = gridCellIndex(ctx.env, x, z);
  const surf = ctx.env.roadSurface[idx]!;
  if (CROSSWALK_SURFACES.has(surf) || surf === ASPHALT_SURFACE) return;
  ctx.env.roadSurface[idx] = URBAN_ROAD_SURFACE_CODES.treeGrate;
};

const MIN_WIRE_SPAN_M = 2;
const MAX_WIRE_SPAN_M = 24;
const MAX_WIRE_STEP_Y_M = 1;

interface AcceptedPole {
  readonly at: Xz;
  readonly y: number;
}

/** Spans an overhead `utility_wire` between two actual accepted neighboring utility poles. */
export const mountUtilityWireSpan = (
  ctx: DressingCtx,
  a: AcceptedPole,
  b: AcceptedPole,
  id: string,
): boolean => {
  const dy = b.y - a.y;
  if (Math.abs(dy) > MAX_WIRE_STEP_Y_M) return false;
  const [dx, dz] = [b.at[0] - a.at[0], b.at[1] - a.at[1]];
  const span = Math.hypot(dx, dz);
  if (span < MIN_WIRE_SPAN_M || span > MAX_WIRE_SPAN_M) return false;
  const baseSpan = propSpecOf('utility_wire').half[0] * 2;
  const riseY = Math.abs(dy) > 1e-4 ? Math.round(dy * 1000) / 1000 : undefined;
  return tryMountProp(
    ctx,
    {
      id,
      asset: 'utility_wire',
      levelY: (a.y + b.y) * 0.5,
      stretchX: Math.round((span / baseSpan) * 1000) / 1000,
      ...(riseY !== undefined ? { riseY } : {}),
      overheadSpan: true,
    },
    {
      at: [(a.at[0] + b.at[0]) * 0.5, (a.at[1] + b.at[1]) * 0.5],
      facingDeg: (Math.atan2(-dz, dx) * 180) / Math.PI,
    },
  );
};

const isArterialLane = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && (lane.rank === 'avenue' || lane.rank === 'ring');

const isSecondaryOrAlley = (lane: WorldCompiledLane): boolean =>
  lane.targetAlias === undefined && !isArterialLane(lane);

const intersectionSignalPoses = (
  ix: UrbanIntersection,
  edgeWidth: number,
  [ux, uz]: Xz,
): readonly PropPose[] => {
  const [px, pz] = [-uz, ux];
  return [ix.boxHalf + 2.8, ix.boxHalf + 3.4, ix.boxHalf + 4.1].flatMap((along) =>
    ([1, -1] as const).flatMap((side) =>
      [0.85, 1.25, 1.7].map((extra): PropPose => {
        const lat = (edgeWidth * 0.5 + extra) * side;
        return {
          at: [ix.node.pos[0] + ux * along + px * lat, ix.node.pos[1] + uz * along + pz * lat],
          facingDeg: dirDeg(-px * side, -pz * side),
        };
      }),
    ),
  );
};

/** Places traffic signals at 4-way, T-intersections, and arterial corners behind crosswalks. */
const dressUrbanIntersections = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
): void => {
  const maxPerIx = ctx.village.dressing === 'low' ? 2 : 4;
  let seq = 0;
  for (const ix of intersections) {
    const hasArterial = ix.branches.some((b) => b.edge.rank === 'avenue' || b.edge.rank === 'ring');
    if (ix.branches.length < 3 && !hasArterial) continue;
    let placedHere = 0;
    for (const { edge, dir } of ix.branches) {
      if (placedHere >= maxPerIx) break;
      seq += 1;
      const poses = intersectionSignalPoses(ix, edge.width, dir);
      if (
        placeProp(
          ctx,
          { id: `traffic_signal_${seq}`, asset: 'traffic_signal', optional: true },
          poses,
        )
      ) {
        placedHere += 1;
      }
    }
  }
};

interface LaneSample {
  readonly at: Xz;
  readonly dir: Xz;
  readonly dist: number;
  readonly totalLen: number;
}

const sampleLanePoints = (lane: WorldCompiledLane, stepM: number): readonly LaneSample[] => {
  let totalLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    totalLen += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  if (totalLen < stepM * 0.6) return [];
  const out: LaneSample[] = [];
  let acc = 0;
  let nextAt = stepM * 0.5;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
    const segLen = Math.hypot(vx, vz);
    if (segLen < 1e-4) continue;
    const dir: Xz = [vx / segLen, vz / segLen];
    while (nextAt <= acc + segLen) {
      const t = (nextAt - acc) / segLen;
      out.push({ at: [a[0] + vx * t, a[2] + vz * t], dir, dist: nextAt, totalLen });
      nextAt += stepM;
    }
    acc += segLen;
  }
  return out;
};

const curbPoses = (
  sample: LaneSample,
  laneWidth: number,
  halfDepth: number,
  side: 1 | -1,
  faceAlong = false,
): readonly PropPose[] => {
  const [ux, uz] = sample.dir;
  const [px, pz] = [-uz, ux];
  const base = laneWidth * 0.5 + 0.18 + halfDepth;
  const facingDeg = faceAlong ? dirDeg(ux, uz) : dirDeg(-px * side, -pz * side);
  return [base, base + 0.35, base + 0.75, base + 1.15].map((off) => ({
    at: [sample.at[0] + px * off * side, sample.at[1] + pz * off * side] as const,
    facingDeg,
  }));
};

const dressMidBlockBusStop = (
  ctx: DressingCtx,
  lane: WorldCompiledLane,
  sample: LaneSample,
  seq: number,
): boolean => {
  const shelterHalf = propSpecOf('bus_shelter').half[1];
  const binHalf = propSpecOf('urban_trash_bin').half[1];
  for (const side of [1, -1] as const) {
    const placed = placeProp(
      ctx,
      { id: `bus_shelter_${seq}`, asset: 'bus_shelter', optional: true },
      curbPoses(sample, lane.width, shelterHalf, side),
    );
    if (!placed) continue;
    const binSample: LaneSample = {
      ...sample,
      at: [sample.at[0] + sample.dir[0] * 2.1, sample.at[1] + sample.dir[1] * 2.1],
    };
    placeProp(
      ctx,
      { id: `urban_trash_bin_bus_${seq}`, asset: 'urban_trash_bin', optional: true },
      curbPoses(binSample, lane.width, binHalf, side),
    );
    return true;
  }
  return false;
};

const dressArterialCurbPair = (
  ctx: DressingCtx,
  laneWidth: number,
  sample: LaneSample,
  idx: number,
  seqStart: number,
): number => {
  let seq = seqStart;
  for (const side of [1, -1] as const) {
    const asset = ARTERIAL_CYCLE[(idx + (side > 0 ? 0 : 1)) % ARTERIAL_CYCLE.length]!;
    const halfDepth = propSpecOf(asset).half[1];
    seq += 1;
    const placed = placeProp(
      ctx,
      { id: `arterial_${asset}_${seq}`, asset, optional: true },
      curbPoses(sample, laneWidth, halfDepth, side),
    );
    if (placed && asset === 'street_tree_grate') stampTreeGrateSurface(ctx, placed.at);
  }
  return seq;
};

/** Alternating streetlights, street trees in grates, bollards, bus shelters, and trash bins. */
const dressArterialBoulevards = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
): void => {
  const stepM =
    ctx.village.dressing === 'high' ? 4.8 : ctx.village.dressing === 'medium' ? 5.8 : 8.5;
  let seq = 0;
  let busSeq = 0;
  for (const lane of ctx.lanes.filter(isArterialLane)) {
    const samples = sampleLanePoints(lane, stepM);
    let placedBus = ctx.village.dressing === 'low';
    for (let idx = 0; idx < samples.length; idx += 1) {
      const sample = samples[idx]!;
      if (nearIntersection(sample.at[0], sample.at[1], intersections, 2.9)) continue;
      const isMid =
        !placedBus &&
        sample.totalLen >= 10 &&
        Math.abs(sample.dist - sample.totalLen * 0.5) <= stepM;
      if (isMid && dressMidBlockBusStop(ctx, lane, sample, (busSeq += 1))) {
        placedBus = true;
        continue;
      }
      seq = dressArterialCurbPair(ctx, lane.width, sample, idx, seq);
    }
  }
};

interface AlleyCounters {
  poleSeq: number;
  wireSeq: number;
  binSeq: number;
}

const dressAlleyLane = (
  ctx: DressingCtx,
  lane: WorldCompiledLane,
  intersections: readonly UrbanIntersection[],
  stepM: number,
  counters: AlleyCounters,
): void => {
  const poleHalf = propSpecOf('utility_pole').half[0];
  const binHalf = propSpecOf('urban_trash_bin').half[1];
  const lanePoles: AcceptedPole[] = [];
  sampleLanePoints(lane, stepM).forEach((sample, idx) => {
    if (nearIntersection(sample.at[0], sample.at[1], intersections, 2.6)) return;
    counters.poleSeq += 1;
    const placed = placeProp(
      ctx,
      { id: `utility_pole_${counters.poleSeq}`, asset: 'utility_pole', optional: true },
      [
        ...curbPoses(sample, lane.width, poleHalf, 1, true),
        ...curbPoses(sample, lane.width, poleHalf, -1, true),
      ],
    );
    if (!placed) return;
    const poleProp = ctx.props[ctx.props.length - 1]!;
    lanePoles.push({ at: [poleProp.position[0], poleProp.position[2]], y: poleProp.position[1] });
    if (ctx.village.dressing === 'low' || idx % 2 !== 0) return;
    counters.binSeq += 1;
    placeProp(
      ctx,
      { id: `urban_trash_bin_alley_${counters.binSeq}`, asset: 'urban_trash_bin', optional: true },
      curbPoses(sample, lane.width, binHalf, -1),
    );
  });
  for (let i = 1; i < lanePoles.length; i += 1) {
    counters.wireSeq += 1;
    mountUtilityWireSpan(ctx, lanePoles[i - 1]!, lanePoles[i]!, `utility_wire_${counters.wireSeq}`);
  }
};

/** Utility pole cadence with pole-to-pole overhead wires along secondary streets & back-alleys + bins. */
const dressSecondaryAndAlleys = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
): void => {
  const stepM =
    ctx.village.dressing === 'high' ? 6.5 : ctx.village.dressing === 'medium' ? 8.0 : 11.0;
  const counters: AlleyCounters = { poleSeq: 0, wireSeq: 0, binSeq: 0 };
  for (const lane of ctx.lanes.filter(isSecondaryOrAlley)) {
    dressAlleyLane(ctx, lane, intersections, stepM, counters);
  }
};

const mountUrbanStorefrontSigns = (ctx: DressingCtx, yard: BuildingYard, flip: 1 | -1): void => {
  const { placement: p, structureRef } = yard.entry;
  const alias = p.alias;
  const awningHalfD = propSpecOf('shop_awning').half[1];
  tryMountProp(
    ctx,
    { id: `shop_awning_${alias}`, asset: 'shop_awning', levelY: p.padElevation },
    { at: yardPoint(yard, yard.doorX, yard.wall.z + awningHalfD), facingDeg: p.facingDeg },
  );
  const vertHalfD = propSpecOf('neon_sign_vertical').half[1];
  const mount = structureRef && signMounts(structureRef)[0];
  const neonVertAt = mount
    ? yardPoint(yard, mount[0], mount[1] + vertHalfD)
    : yardPoint(yard, flip * Math.max(0.8, yard.wall.x - 0.6), yard.wall.z + vertHalfD);
  tryMountProp(
    ctx,
    {
      id: `neon_vert_${alias}`,
      asset: 'neon_sign_vertical',
      levelY: p.padElevation,
    },
    { at: neonVertAt, facingDeg: p.facingDeg },
  );
  const horizHalf = propSpecOf('neon_sign_horizontal').half;
  const horizCandidates: readonly { readonly x: number; readonly dy: number }[] = [
    { x: -flip * Math.max(0.5, yard.wall.x * 0.35), dy: 0.7 },
    { x: yard.doorX, dy: 0.7 },
    { x: -flip * Math.max(yard.wall.x - horizHalf[0], 0), dy: 0 },
  ];
  for (const cand of horizCandidates) {
    if (
      tryMountProp(
        ctx,
        {
          id: `neon_horiz_${alias}`,
          asset: 'neon_sign_horizontal',
          levelY: p.padElevation + cand.dy,
        },
        { at: yardPoint(yard, cand.x, yard.wall.z + horizHalf[1]), facingDeg: p.facingDeg },
      )
    ) {
      break;
    }
  }
};

const dressUrbanFrontage = (ctx: DressingCtx, yard: BuildingYard, flip: 1 | -1): void => {
  mountUrbanStorefrontSigns(ctx, yard, flip);
  if (ctx.village.dressing === 'low') return;
  const { placement: p } = yard.entry;
  const opp: 1 | -1 = flip === 1 ? -1 : 1;
  const cafeHalf = propSpecOf('cafe_table_set').half;
  placeProp(
    ctx,
    {
      id: `cafe_table_${p.alias}`,
      asset: 'cafe_table_set',
      zone: 'paved',
      levelY: p.padElevation,
      optional: true,
    },
    [...anchorPoses(yard, 'front', cafeHalf, flip), ...anchorPoses(yard, 'side', cafeHalf, flip)],
  );
  const vendHalf = propSpecOf('vending_machine').half;
  placeProp(
    ctx,
    { id: `vending_${p.alias}`, asset: 'vending_machine', levelY: p.padElevation, optional: true },
    [...anchorPoses(yard, 'front', vendHalf, opp), ...anchorPoses(yard, 'side', vendHalf, flip)],
  );
};

const dressUrbanAlleyWalls = (ctx: DressingCtx, yard: BuildingYard, flip: 1 | -1): void => {
  const { placement: p } = yard.entry;
  const alias = p.alias;
  const opp: 1 | -1 = flip === 1 ? -1 : 1;
  const acHalf = propSpecOf('ac_outdoor_unit').half;
  placeProp(
    ctx,
    { id: `ac_unit_${alias}`, asset: 'ac_outdoor_unit', levelY: p.padElevation, optional: true },
    [...anchorPoses(yard, 'side', acHalf, flip), ...anchorPoses(yard, 'back', acHalf, flip)],
  );
  if (ctx.village.dressing === 'high') {
    placeProp(
      ctx,
      {
        id: `ac_unit_b_${alias}`,
        asset: 'ac_outdoor_unit',
        levelY: p.padElevation,
        optional: true,
      },
      [...anchorPoses(yard, 'back', acHalf, opp), ...anchorPoses(yard, 'side', acHalf, opp)],
    );
  }
  const pipesHalf = propSpecOf('alley_pipes').half;
  placeProp(
    ctx,
    { id: `alley_pipes_${alias}`, asset: 'alley_pipes', levelY: p.padElevation, optional: true },
    [...anchorPoses(yard, 'side', pipesHalf, opp), ...anchorPoses(yard, 'back', pipesHalf, flip)],
  );
  const dumpsterHalf = propSpecOf('alley_dumpster').half;
  placeProp(
    ctx,
    {
      id: `alley_dumpster_${alias}`,
      asset: 'alley_dumpster',
      levelY: p.padElevation,
      optional: true,
    },
    [
      ...anchorPoses(yard, 'back', dumpsterHalf, flip),
      ...anchorPoses(yard, 'side', dumpsterHalf, opp),
      ...anchorPoses(yard, 'yard', dumpsterHalf, flip),
    ],
  );
};

const PARKED_CYCLE: readonly WorldPropAsset[] = [
  'parked_sedan',
  'delivery_scooter',
  'parked_van',
  'parked_sedan',
];

/** Places curbside parked sedans, vans, and delivery scooters clear of crosswalks and driveways. */
const dressCurbsideVehicles = (
  ctx: DressingCtx,
  intersections: readonly UrbanIntersection[],
): void => {
  if (ctx.village.dressing === 'low') return;
  const stepM = ctx.village.dressing === 'high' ? 11.5 : 14.5;
  let seq = 0;
  for (const lane of ctx.lanes) {
    if (lane.targetAlias !== undefined || lane.width < 3.4) continue;
    const samples = sampleLanePoints(lane, stepM);
    for (let idx = 0; idx < samples.length; idx += 1) {
      const sample = samples[idx]!;
      if (nearIntersection(sample.at[0], sample.at[1], intersections, 4.8)) continue;
      const asset = PARKED_CYCLE[(seq + idx) % PARKED_CYCLE.length]!;
      const halfAcross = propSpecOf(asset).half[0];
      const side: 1 | -1 = (idx & 1) === 0 ? 1 : -1;
      seq += 1;
      placeProp(
        ctx,
        { id: `${asset}_${seq}`, asset, zone: 'paved', optional: true },
        curbPoses(sample, lane.width, halfAcross, side, true),
      );
    }
  }
};

/** Deterministic, collision-checked street, frontage, and back-alley dressing for `modern_urban`. */
export const dressModernUrban = (ctx: DressingCtx, yards: readonly BuildingYard[]): void => {
  const intersections = collectUrbanIntersections(ctx.village);
  dressUrbanIntersections(ctx, intersections);
  dressArterialBoulevards(ctx, intersections);
  dressSecondaryAndAlleys(ctx, intersections);
  dressCurbsideVehicles(ctx, intersections);
  for (const yard of yards) {
    const [x, , z] = yard.entry.placement.position;
    const flip: 1 | -1 = hash2d(x, z, 701) < 0.5 ? 1 : -1;
    dressUrbanFrontage(ctx, yard, flip);
    dressUrbanAlleyWalls(ctx, yard, flip);
  }
};
