import { clamp01 } from '@ashfox/internal-contracts';
import type {
  WorldCompiledLane,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldVillageExclusionMask,
  WorldVillageProp,
} from '../contract';
import { isPointInPlacement } from '../footprint';
import { sampleGridBilinear, sampleVoxelColumnElevation } from '../noise';
import {
  gridCellIndex,
  isPointDryAndInBounds,
  type PlannedVillage,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

interface PropPlacementCtx {
  readonly village: PlannedVillage;
  readonly env: VillageTerrainEnv;
  readonly lanes: readonly WorldCompiledLane[];
  readonly roads: readonly WorldCompiledRoad[];
  readonly props: WorldVillageProp[];
  readonly masks: WorldVillageExclusionMask[];
}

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

const isClearSpot = (
  ctx: PropPlacementCtx,
  wx: number,
  wz: number,
  propRad: number,
  allowCenter = false,
): boolean => {
  if (!isPointDryAndInBounds(ctx.env, wx, wz, 2) || isSpotWet(ctx.env, wx, wz)) return false;
  for (const e of ctx.village.entries) {
    if (isPointInPlacement(e.placement, wx, wz, propRad + 0.7)) return false;
    if (Math.hypot(wx - e.doorThreshold[0], wz - e.doorThreshold[1]) < 2.2 + propRad) return false;
  }
  if (!allowCenter && !isClearOfPaths(ctx, wx, wz, propRad + 0.35)) return false;
  for (const existing of ctx.props) {
    if (Math.hypot(wx - existing.position[0], wz - existing.position[2]) < propRad + 1.2) {
      return false;
    }
  }
  return true;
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
  },
): boolean => {
  if (!isClearSpot(ctx, spec.pos[0], spec.pos[1], spec.radius, spec.allowCenter)) return false;
  const y = Math.round(
    sampleGridBilinear(ctx.env.heights, ctx.env.gridSize, ctx.env.size, spec.pos[0], spec.pos[1]),
  );
  ctx.props.push({
    id: spec.id,
    kind: spec.kind,
    asset: spec.asset,
    position: [Math.round(spec.pos[0] * 2) / 2, y, Math.round(spec.pos[1] * 2) / 2],
    facingDeg: spec.facingDeg,
    scale: spec.scale,
    ...(spec.emitsLight ? { emitsLight: true } : {}),
  });
  return true;
};

const placeCenterFeature = (ctx: PropPlacementCtx): void => {
  const { center, plazaCenter, mainAxisDeg } = ctx.village;
  if (center === 'none') return;
  if (center === 'market_square') {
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
  const assetByCenter = {
    well: 'village_well',
    fountain: 'village_fountain',
    hearth: 'village_hearth',
  } as const;
  tryAddProp(ctx, {
    id: `center_${center}`,
    kind: center,
    asset: assetByCenter[center],
    pos: plazaCenter,
    facingDeg: mainAxisDeg,
    scale: center === 'fountain' ? 1.1 : 1,
    radius: 1.4,
    emitsLight: center === 'hearth',
    allowCenter: true,
  });
};

const placePlazaLanternsAndBenches = (ctx: PropPlacementCtx): void => {
  const { dressing, plazaCenter, plazaRadius } = ctx.village;
  const lanternCount = dressing === 'high' ? 6 : dressing === 'medium' ? 4 : 2;
  const ringR = plazaRadius + 0.6;
  for (let i = 0; i < lanternCount; i += 1) {
    const ang = (i / lanternCount) * Math.PI * 2 + 0.35;
    tryAddProp(ctx, {
      id: `lantern_plaza_${i + 1}`,
      kind: 'lantern',
      asset: 'village_lantern',
      pos: [plazaCenter[0] + Math.sin(ang) * ringR, plazaCenter[1] + Math.cos(ang) * ringR],
      facingDeg: ((ang * 180) / Math.PI + 180) % 360,
      scale: 1,
      radius: 0.65,
      emitsLight: true,
    });
  }
  if (dressing === 'low') return;
  const benchCount = dressing === 'high' ? 4 : 2;
  for (let i = 0; i < benchCount; i += 1) {
    const ang = (i / benchCount) * Math.PI * 2 + 0.9;
    tryAddProp(ctx, {
      id: `bench_plaza_${i + 1}`,
      kind: 'bench',
      asset: 'village_bench',
      pos: [
        plazaCenter[0] + Math.sin(ang) * (plazaRadius - 0.5),
        plazaCenter[1] + Math.cos(ang) * (plazaRadius - 0.5),
      ],
      facingDeg: ((ang * 180) / Math.PI + 180) % 360,
      scale: 1,
      radius: 0.85,
    });
  }
};

const placeEntranceSignposts = (ctx: PropPlacementCtx): void => {
  const { incomingDirections, plazaCenter, radius, dressing } = ctx.village;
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
      kind: 'signpost',
      asset: 'village_signpost',
      pos: [base[0] + perp[0] * 3.8, base[1] + perp[1] * 3.8],
      facingDeg: facing,
      scale: 1,
      radius: 0.7,
    });
    if (dressing === 'high') {
      tryAddProp(ctx, {
        id: `gate_lantern_${idx + 1}`,
        kind: 'lantern',
        asset: 'village_lantern',
        pos: [base[0] - perp[0] * 3.8, base[1] - perp[1] * 3.8],
        facingDeg: facing,
        scale: 1,
        radius: 0.65,
        emitsLight: true,
      });
    }
  });
};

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

const placeLotYardProps = (ctx: PropPlacementCtx): void => {
  const { dressing, entries } = ctx.village;
  if (dressing === 'low') return;
  entries.forEach((entry, idx) => {
    const p = entry.placement;
    const [hw, hd] = [p.footprint[0] * 0.5, p.footprint[1] * 0.5];
    const cratePos = localToWorld(p.position, p.facingDeg, hw + 1.3, hd * 0.3);
    tryAddProp(ctx, {
      id: `crates_${p.alias}`,
      kind: 'crates',
      asset: 'village_crates',
      pos: cratePos,
      facingDeg: p.facingDeg,
      scale: 1,
      radius: 0.85,
    });
    const fencePos = localToWorld(p.position, p.facingDeg, -hw - 1.3, -hd * 0.2);
    tryAddProp(ctx, {
      id: `fence_${p.alias}`,
      kind: 'fence',
      asset: 'village_fence',
      pos: fencePos,
      facingDeg: (p.facingDeg + 90) % 360,
      scale: 1,
      radius: 0.9,
    });
    if (dressing !== 'high') return;
    const gardenPos = localToWorld(p.position, p.facingDeg, -hw - 1.8, hd * 0.35);
    if (
      tryAddProp(ctx, {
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
      const cartPos = localToWorld(p.position, p.facingDeg, hw + 2.0, hd + 1.0);
      tryAddProp(ctx, {
        id: `cart_${p.alias}`,
        kind: 'cart',
        asset: 'village_cart',
        pos: cartPos,
        facingDeg: (p.facingDeg + 45) % 360,
        scale: 1,
        radius: 1.2,
      });
    }
  });
};

const placeLaneLanterns = (ctx: PropPlacementCtx): void => {
  if (ctx.village.dressing === 'low') return;
  ctx.lanes.forEach((lane, idx) => {
    if (lane.points.length < 4) return;
    if (ctx.village.dressing === 'medium' && idx % 2 === 1) return;
    const mid = lane.points[Math.floor(lane.points.length * 0.55)]!;
    const next =
      lane.points[Math.min(lane.points.length - 1, Math.floor(lane.points.length * 0.55) + 1)]!;
    const dx = next[0] - mid[0];
    const dz = next[2] - mid[2];
    const len = Math.hypot(dx, dz) || 1;
    const [px, pz] = [-dz / len, dx / len];
    tryAddProp(ctx, {
      id: `lantern_lane_${idx + 1}`,
      kind: 'lantern',
      asset: 'village_lantern',
      pos: [mid[0] + px * (lane.width * 0.5 + 0.9), mid[2] + pz * (lane.width * 0.5 + 0.9)],
      facingDeg: ((Math.atan2(-px, -pz) * 180) / Math.PI + 360) % 360,
      scale: 1,
      radius: 0.65,
      emitsLight: true,
    });
  });
};

const buildParcelMasks = (village: PlannedVillage): WorldVillageExclusionMask[] =>
  village.entries.map((e) => ({
    kind: 'parcel',
    center: [e.placement.position[0], e.placement.position[2]],
    halfSize: [e.placement.footprint[0] * 0.5 + 2.8, e.placement.footprint[1] * 0.5 + 2.8],
    rotationDeg: e.placement.facingDeg,
  }));

/** Places terrain-seated village dressing props and generates scatter exclusion masks. */
export const compileVillageDressing = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  lanes: readonly WorldCompiledLane[],
  laneMasks: readonly WorldVillageExclusionMask[],
  roads: readonly WorldCompiledRoad[],
): {
  readonly props: readonly WorldVillageProp[];
  readonly exclusionMasks: readonly WorldVillageExclusionMask[];
} => {
  const ctx: PropPlacementCtx = {
    village,
    env,
    lanes,
    roads,
    props: [],
    masks: [...buildParcelMasks(village), ...laneMasks],
  };
  placeCenterFeature(ctx);
  placeEntranceSignposts(ctx);
  placePlazaLanternsAndBenches(ctx);
  placeLaneLanterns(ctx);
  placeLotYardProps(ctx);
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
