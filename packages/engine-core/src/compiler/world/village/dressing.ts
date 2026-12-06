import { clamp01 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import { isPointInPlacement } from '../footprint';
import { buildWorldLandUseMask } from '../landUse';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import {
  distToSegment2d,
  gridCellIndex,
  isPointDryAndInBounds,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import {
  isLandUseValidForProp,
  placeLaneLanterns,
  placeLotYardProps,
  placeMarketAndCourtyardProps,
  placePerimeterFences,
  placeRuralHomesteadFences,
  type PropPlacementCtx,
} from './perimeter';

const distToPolyline2d = (
  px: number,
  pz: number,
  pts: readonly (readonly [number, number, number])[],
): number => {
  let best = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const vx = b[0] - a[0];
    const vz = b[2] - a[2];
    const len2 = vx * vx + vz * vz;
    const t = len2 > 1e-6 ? clamp01(((px - a[0]) * vx + (pz - a[2]) * vz) / len2) : 0;
    best = Math.min(best, Math.hypot(px - (a[0] + vx * t), pz - (a[2] + vz * t)));
  }
  return best;
};

const isClearOfPaths = (
  ctx: PropPlacementCtx,
  wx: number,
  wz: number,
  clearance: number,
): boolean => {
  for (const lane of ctx.lanes) {
    if (distToPolyline2d(wx, wz, lane.points) < lane.width * 0.5 + clearance) return false;
  }
  for (const road of ctx.roads) {
    if (road.routeKind === 'ferry') continue;
    if (distToPolyline2d(wx, wz, road.points) < road.width * 0.5 + clearance) return false;
  }
  return true;
};

const isSpotWet = (env: VillageTerrainEnv, wx: number, wz: number): boolean => {
  for (const [dx, dz] of [
    [0, 0],
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const idx = gridCellIndex(env, wx + dx, wz + dz);
    const hCur = Math.round(env.heights[idx]!);
    const hBase = env.baseHeights[idx]!;
    if (
      hCur <= env.seaLevel ||
      hBase <= env.seaLevel + 0.5 ||
      env.riverMask[idx]! >= 0.12 ||
      env.waterLevel[idx]! >= hCur - 0.1 ||
      env.waterLevel[idx]! >= hBase - 0.1
    ) {
      return true;
    }
  }
  return false;
};

const hitsExistingProp = (
  props: readonly WorldVillageProp[],
  wx: number,
  wz: number,
  propRad: number,
  kind: string,
): boolean =>
  props.some((existing) => {
    const minGap = kind === 'fence' && existing.kind === 'fence' ? 1.35 : propRad + 1.2;
    return Math.hypot(wx - existing.position[0], wz - existing.position[2]) < minGap;
  });

const hitsVillageEntry = (
  village: PlannedVillage,
  wx: number,
  wz: number,
  propRad: number,
): boolean => {
  const pad = Math.max(propRad + 0.7, 1.6);
  for (const e of village.entries) {
    if (
      isPointInPlacement(e.placement, wx, wz, pad) ||
      Math.hypot(wx - e.doorThreshold[0], wz - e.doorThreshold[1]) < 2.4 + propRad
    ) {
      return true;
    }
  }
  for (const b of village.synthBuildings) {
    if (
      isPointInPlacement(
        { position: b.position, facingDeg: b.facingDeg, footprint: b.footprint },
        wx,
        wz,
        pad,
      )
    ) {
      return true;
    }
  }
  for (const t of village.fortification?.towers ?? []) {
    if (Math.hypot(wx - t.pos[0], wz - t.pos[1]) < t.radius + propRad + 0.8) return true;
  }
  for (const w of village.fortification?.wallSegments ?? []) {
    if (distToSegment2d([wx, wz], w.start, w.end) < w.thickness * 0.5 + propRad + 0.8) return true;
  }
  return false;
};

const isClearSpot = (
  ctx: PropPlacementCtx,
  wx: number,
  wz: number,
  propRad: number,
  kind: string,
  allowCenter = false,
  allowPlaza = false,
): boolean => {
  if (!isPointDryAndInBounds(ctx.env, wx, wz, 2) || isSpotWet(ctx.env, wx, wz)) return false;
  if (!isLandUseValidForProp(ctx, wx, wz, allowCenter, allowPlaza)) return false;
  if (hitsVillageEntry(ctx.village, wx, wz, propRad)) return false;
  if (!allowCenter && !isClearOfPaths(ctx, wx, wz, propRad + 0.35)) return false;
  return !hitsExistingProp(ctx.props, wx, wz, propRad, kind);
};

const tryAddProp = (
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
): boolean => {
  const rx = Math.round(spec.pos[0] * 2) / 2;
  const rz = Math.round(spec.pos[1] * 2) / 2;
  if (!isClearSpot(ctx, rx, rz, spec.radius, spec.kind, spec.allowCenter, spec.allowPlaza)) {
    return false;
  }
  const y = Math.round(sampleGridBilinear(ctx.env.heights, ctx.env.gridSize, ctx.env.size, rx, rz));
  ctx.props.push({
    id: spec.id,
    kind: spec.kind,
    asset: spec.asset,
    position: [rx, y, rz],
    facingDeg: spec.facingDeg,
    scale: spec.scale,
    ...(spec.emitsLight ? { emitsLight: true } : {}),
  });
  return true;
};

const placeCenterFeature = (ctx: PropPlacementCtx): void => {
  const { center, plazaCenter, mainAxisDeg, regime } = ctx.village;
  if (center === 'none') return;
  const isModern = regime === 'modern_urban';
  if (center === 'market_square') {
    if (isModern) {
      tryAddProp(ctx, {
        id: 'center_planter',
        kind: 'planter',
        asset: 'modern_planter',
        pos: plazaCenter,
        facingDeg: mainAxisDeg,
        scale: 1.2,
        radius: 1.2,
        allowCenter: true,
      });
      return;
    }
    const rad = (mainAxisDeg * Math.PI) / 180;
    const [rx, rz] = [Math.cos(rad), -Math.sin(rad)];
    for (const [i, side] of [-1, 1].entries()) {
      tryAddProp(ctx, {
        id: `center_stall_${i + 1}`,
        kind: 'market_stall',
        asset: 'market_stall',
        pos: [plazaCenter[0] + rx * 3.8 * side, plazaCenter[1] + rz * 3.8 * side],
        facingDeg: side > 0 ? (mainAxisDeg + 270) % 360 : (mainAxisDeg + 90) % 360,
        scale: 1,
        radius: 1.4,
        allowCenter: true,
      });
    }
    return;
  }
  const effectiveCenter = isModern ? 'fountain' : center;
  const assetByCenter = {
    well: 'village_well',
    fountain: 'village_fountain',
    hearth: 'village_hearth',
  } as const;
  tryAddProp(ctx, {
    id: `center_${effectiveCenter}`,
    kind: effectiveCenter,
    asset: assetByCenter[effectiveCenter],
    pos: plazaCenter,
    facingDeg: mainAxisDeg,
    scale: effectiveCenter === 'fountain' ? 1.1 : 1,
    radius: 1.4,
    emitsLight: effectiveCenter === 'hearth',
    allowCenter: true,
  });
};

const tryPlacePlazaPropRing = (
  ctx: PropPlacementCtx,
  count: number,
  ringRadius: number,
  baseAng: number,
  phase: number,
  offsets: readonly number[],
  spec: {
    readonly prefix: string;
    readonly kind: WorldVillageProp['kind'];
    readonly asset: string;
    readonly radius: number;
    readonly emitsLight?: boolean;
  },
): void => {
  for (let i = 0; i < count; i += 1) {
    const base = baseAng + ((i + phase) / count) * Math.PI * 2;
    for (const jitter of offsets) {
      const ang = base + jitter;
      const ok = tryAddProp(ctx, {
        id: `${spec.prefix}_${i + 1}`,
        kind: spec.kind,
        asset: spec.asset,
        pos: [
          ctx.village.plazaCenter[0] + Math.sin(ang) * ringRadius,
          ctx.village.plazaCenter[1] + Math.cos(ang) * ringRadius,
        ],
        facingDeg: ((ang * 180) / Math.PI + 180) % 360,
        scale: 1,
        radius: spec.radius,
        emitsLight: spec.emitsLight,
        allowPlaza: true,
      });
      if (ok) break;
    }
  }
};

const placePlazaLanternsAndBenches = (ctx: PropPlacementCtx): void => {
  const { dressing, plazaRadius, mainAxisDeg, regime } = ctx.village;
  const isModern = regime === 'modern_urban';
  const baseAng = (mainAxisDeg * Math.PI) / 180 + Math.PI / 4;
  const lanternCount = dressing === 'high' ? 6 : dressing === 'medium' ? 4 : 2;
  tryPlacePlazaPropRing(
    ctx,
    lanternCount,
    plazaRadius + 0.8,
    baseAng,
    0,
    [0, 0.22, -0.22, 0.44, -0.44],
    {
      prefix: 'lantern_plaza',
      kind: 'lantern',
      asset: isModern ? 'modern_streetlight' : 'village_lantern',
      radius: 0.65,
      emitsLight: true,
    },
  );
  if (dressing === 'low') return;
  tryPlacePlazaPropRing(
    ctx,
    dressing === 'high' ? 4 : 2,
    plazaRadius - 0.6,
    baseAng,
    0.5,
    [0, 0.24, -0.24, 0.48, -0.48],
    {
      prefix: 'bench_plaza',
      kind: 'bench',
      asset: isModern ? 'modern_bench' : 'village_bench',
      radius: 0.85,
    },
  );
};

const placeEntranceSignposts = (ctx: PropPlacementCtx): void => {
  const { incomingDirections, plazaCenter, radius, dressing, regime } = ctx.village;
  const isModern = regime === 'modern_urban';
  const dirs =
    incomingDirections.length > 0
      ? incomingDirections
      : [
          [
            Math.sin((ctx.village.mainAxisDeg * Math.PI) / 180),
            Math.cos((ctx.village.mainAxisDeg * Math.PI) / 180),
          ] as const,
        ];
  dirs.forEach((dir, idx) => {
    const perp: Xz = [-dir[1], dir[0]];
    const dist = Math.max(12, radius - 4);
    const base: Xz = [plazaCenter[0] + dir[0] * dist, plazaCenter[1] + dir[1] * dist];
    const facing = ((Math.atan2(-dir[0], -dir[1]) * 180) / Math.PI + 360) % 360;
    tryAddProp(ctx, {
      id: `signpost_${idx + 1}`,
      kind: isModern ? 'bollard' : 'signpost',
      asset: isModern ? 'modern_bollard' : 'village_signpost',
      pos: [base[0] + perp[0] * 3.8, base[1] + perp[1] * 3.8],
      facingDeg: facing,
      scale: 1,
      radius: 0.7,
    });
    if (dressing === 'high') {
      tryAddProp(ctx, {
        id: `gate_lantern_${idx + 1}`,
        kind: 'lantern',
        asset: isModern ? 'modern_streetlight' : 'village_lantern',
        pos: [base[0] - perp[0] * 3.8, base[1] - perp[1] * 3.8],
        facingDeg: facing,
        scale: 1,
        radius: 0.65,
        emitsLight: true,
      });
    }
  });
};

const buildParcelMasks = (village: PlannedVillage): WorldVillageExclusionMask[] =>
  village.entries.map((e) => ({
    kind: 'parcel',
    center: [e.placement.position[0], e.placement.position[2]],
    halfSize: [e.placement.footprint[0] * 0.5 + 2.8, e.placement.footprint[1] * 0.5 + 2.8],
    rotationDeg: e.placement.facingDeg,
  }));

const createDressingContext = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  allSettlements?: readonly WorldCompiledSettlement[],
): PropPlacementCtx => {
  const masks = [...buildParcelMasks(village), ...laneMasks];
  const villageSettlement: WorldCompiledSettlement = {
    name: village.name,
    at: village.at,
    radius: village.radius,
    safeZone: village.safeZone,
    padElevation: village.plazaElevation,
    placements: village.entries.map((e) => e.placement),
    village: {
      plan: village.plan,
      center: village.center,
      dressing: village.dressing,
      plazaCenter: village.plazaCenter,
      plazaRadius: village.plazaRadius,
      plazaElevation: village.plazaElevation,
      lanes,
      plinths: [],
      props: [],
      exclusionMasks: masks,
      synthBuildings: village.synthBuildings,
      ...(village.fortification ? { fortification: village.fortification } : {}),
    },
  };
  const settlements = allSettlements
    ? allSettlements.map((s) => (s.name === village.name ? villageSettlement : s))
    : [villageSettlement];
  const pad = Math.max(village.radius, village.safeZone) + 14;
  const landUse = buildWorldLandUseMask({
    gridSize: env.gridSize,
    size: env.size,
    cellSize: env.cellSize,
    heights: env.heights,
    seaLevel: env.seaLevel,
    riverMask: env.riverMask,
    waterLevel: env.waterLevel,
    roadMask: env.roadMask,
    settlements,
    bounds: {
      minX: village.at[0] - pad,
      maxX: village.at[0] + pad,
      minZ: village.at[1] - pad,
      maxZ: village.at[1] + pad,
    },
  });
  return { village, env, lanes, roads, landUse, props: [], masks };
};

/** Places terrain-seated village dressing props and generates scatter exclusion masks. */
export const compileVillageDressing = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
  allSettlements?: readonly WorldCompiledSettlement[],
): {
  readonly props: readonly WorldVillageProp[];
  readonly exclusionMasks: readonly WorldVillageExclusionMask[];
} => {
  const ctx = createDressingContext(village, env, lanes, laneMasks, roads, allSettlements);
  if (
    village.entries.length === 0 &&
    village.synthBuildings.length === 0 &&
    village.center === 'none'
  ) {
    return { props: ctx.props, exclusionMasks: ctx.masks };
  }
  placeCenterFeature(ctx);
  placeEntranceSignposts(ctx);
  placePlazaLanternsAndBenches(ctx);
  placeLaneLanterns(ctx, tryAddProp);
  if (village.regime === 'modern_urban') {
    placeMarketAndCourtyardProps(ctx, tryAddProp);
    return { props: ctx.props, exclusionMasks: ctx.masks };
  }
  placeLotYardProps(ctx, tryAddProp);
  placeMarketAndCourtyardProps(ctx, tryAddProp);
  placeRuralHomesteadFences(ctx, tryAddProp);
  placePerimeterFences(ctx, tryAddProp);
  for (const prop of ctx.props) {
    const idx = gridCellIndex(env, prop.position[0], prop.position[2]);
    if (env.roadMask[idx]! > 0.65 && prop.kind === 'garden') {
      env.roadMask[idx] = 0;
    }
  }
  return { props: ctx.props, exclusionMasks: ctx.masks };
};

/** Re-seats village props on exact quantized voxel column heights. */
export const reseatVillageProps = (
  settlements: readonly WorldCompiledSettlement[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  chunkSize: number,
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    if (!s.village) return s;
    const props = s.village.props.map((prop) => {
      const y = sampleVoxelColumnElevation(
        heights,
        gridSize,
        size,
        chunkSize,
        prop.position[0],
        prop.position[2],
      );
      return { ...prop, position: [prop.position[0], y, prop.position[2]] as const };
    });
    return { ...s, village: { ...s.village, props } };
  });
