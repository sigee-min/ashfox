import { WORLD_CAVE_MAX_RASTER_CELLS } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import { clamp } from '@ashfox/internal-contracts';
import type {
  WorldCaveProfile,
  WorldCaveSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import type {
  WorldCaveChamber,
  WorldCaveOpening,
  WorldCavePortal,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledSettlement,
  WorldSubterraneanSocket,
} from './contract';
import { type HeightGrid, gridWorldCoord, sampleGridBilinear } from './noise';
import { localWater, indexCaveOpenings, clampOverburdenAndWater } from './subExtras';
import {
  buildCavePortals,
  planDock,
  branchRadius,
  clampCavePt,
  createCaveSplinePlanner,
  dockToSocket,
  planBranchSegments,
} from './subPortals';

const DEFAULT_CROWN_HEIGHT: Readonly<Record<WorldCaveProfile, number>> = {
  karst_cavern: 4.5,
  timbered_mine: 3.6,
  masonry_vault: 4.2,
  bored_tunnel: 4.8,
};

const collectSubSockets = (
  settlements: readonly WorldCompiledSettlement[],
): readonly WorldSubterraneanSocket[] =>
  settlements.flatMap((s) => s.placements.flatMap((p) => p.subterraneanSockets ?? []));

const resolveSplineControls = (
  spec: WorldCaveSpec,
  entrance: readonly [number, number, number],
  exit: readonly [number, number, number] | undefined,
  heights: HeightGrid,
  gridSize: number,
  size: number,
): readonly (readonly [number, number, number])[] => {
  const pts: (readonly [number, number, number])[] = [entrance];
  const rawWaypoints = spec.path.map((p, idx) => {
    const h = sampleGridBilinear(heights, gridSize, size, p.pos[0], p.pos[2]);
    return p.hasY
      ? p.pos
      : ([p.pos[0], Math.min(h - 4.5, entrance[1] - (idx + 1) * 1.4), p.pos[2]] as const);
  });
  if (spec.connectRoads && exit) {
    const totalDx = exit[0] - entrance[0];
    const totalDz = exit[2] - entrance[2];
    const totalLen = Math.max(1, Math.hypot(totalDx, totalDz));
    for (let i = 0; i < rawWaypoints.length; i += 1) {
      const p = spec.path[i]!;
      const wp = rawWaypoints[i]!;
      const along =
        ((wp[0] - entrance[0]) * totalDx + (wp[2] - entrance[2]) * totalDz) / (totalLen * totalLen);
      const t = clamp(along, 0.05, 0.95);
      const lineY = entrance[1] + (exit[1] - entrance[1]) * t;
      pts.push([wp[0], p.hasY ? wp[1] : lineY, wp[2]]);
    }
    pts.push(exit);
    return pts;
  }
  return [...pts, ...rawWaypoints, ...(exit ? [exit] : [])];
};

interface TerrainEdits {
  readonly read: (index: number) => number;
  readonly write: (index: number, value: number) => void;
}

const APRON_MARGIN = 2.2;

const planRasters = (
  source: WorldSourceUnit,
  sockets: readonly WorldSubterraneanSocket[],
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  let remaining = WORLD_CAVE_MAX_RASTER_CELLS;
  return source.caves.map((spec) => {
    const reserve = (point: readonly [number, number, number], radius: number) => {
      const gx = Math.round((point[0] + size / 2) / cellSize);
      const gz = Math.round((point[2] + size / 2) / cellSize);
      const r = Math.min(gridSize, Math.max(1, Math.ceil(radius / cellSize)));
      const x0 = Math.max(0, gx - r),
        x1 = Math.min(gridSize - 1, gx + r);
      const z0 = Math.max(0, gz - r),
        z1 = Math.min(gridSize - 1, gz + r);
      remaining -= Math.max(0, x1 - x0 + 1) * Math.max(0, z1 - z0 + 1);
      if (!(remaining >= 0))
        failWorldBounds(
          spec.file,
          spec.span,
          `at most ${WORLD_CAVE_MAX_RASTER_CELLS} cumulative cave raster cells per world`,
          `cave ${spec.name} exceeds the raster budget`,
        );
      return { x0, x1, z0, z1 };
    };
    const aprons: RasterBounds[] = [];
    const portal = (pt: WorldCaveSpec['entrance'], radius: number) => {
      const dock = planDock(pt, sockets);
      aprons.push(reserve(dock.position, radius + APRON_MARGIN));
      return dock;
    };
    const entrance = portal(spec.entrance, spec.radius);
    const exit = spec.exit && portal(spec.exit, spec.radius);
    const branches = spec.branches.map((br) => br.exit && portal(br.exit, branchRadius(spec, br)));
    const shafts = spec.chambers.map((ch) =>
      ch.skylight > 0 ? reserve(ch.at, ch.skylight) : undefined,
    );
    return { spec, entrance, exit, branches, aprons, shafts };
  });
};

interface RasterBounds {
  readonly x0: number;
  readonly x1: number;
  readonly z0: number;
  readonly z1: number;
}
type CavePlan = ReturnType<typeof planRasters>[number];

const gradePortalApron = (
  portal: WorldCavePortal,
  heights: TerrainEdits,
  portalMask: Uint8Array,
  gridSize: number,
  size: number,
  { x0, x1, z0, z1 }: RasterBounds,
): void => {
  const apronR = portal.radius + APRON_MARGIN;
  const targetY = portal.position[1];
  for (let nz = z0; nz <= z1; nz++) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (let nx = x0; nx <= x1; nx++) {
      const [dx, dz] = [
        gridWorldCoord(nx, gridSize, size) - portal.position[0],
        wz - portal.position[2],
      ];
      if (dx * portal.outwardDir[0] + dz * portal.outwardDir[1] < -1.1) continue;
      const d = Math.hypot(dx, dz);
      if (d > apronR) continue;
      const idx = nz * gridSize + nx;
      if (d <= portal.radius + 0.6) {
        portalMask[idx] = (portalMask[idx]! | 1) as number;
        heights.write(idx, Math.min(heights.read(idx), targetY));
      } else {
        const blend = (d - (portal.radius + 0.6)) / 1.6;
        heights.write(
          idx,
          heights.read(idx) * blend + Math.min(heights.read(idx), targetY) * (1 - blend),
        );
      }
    }
  }
};

const carveSkylightShaft = (
  ch: WorldCaveChamber,
  heights: TerrainEdits,
  portalMask: Uint8Array,
  gridSize: number,
  size: number,
  { x0, x1, z0, z1 }: RasterBounds,
): void => {
  for (let nz = z0; nz <= z1; nz++) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (let nx = x0; nx <= x1; nx++) {
      const d = Math.hypot(gridWorldCoord(nx, gridSize, size) - ch.center[0], wz - ch.center[2]);
      if (d > ch.skylight) continue;
      const idx = nz * gridSize + nx;
      portalMask[idx] = (portalMask[idx]! | 2) as number;
      heights.write(idx, Math.min(heights.read(idx), ch.center[1]));
    }
  }
};

const compileChambers = (
  spec: WorldCaveSpec,
  entPos: readonly [number, number, number],
  heights: HeightGrid,
  gridSize: number,
  size: number,
  portals: readonly WorldCavePortal[],
): readonly WorldCaveChamber[] => {
  if (!spec.chambers.length) return [];
  const nearPortal = indexCaveOpenings(buildCaveOpenings(portals, []));
  return spec.chambers.map((ch) => {
    const nearestH = sampleGridBilinear(heights, gridSize, size, ch.at[0], ch.at[2]);
    const baseY = ch.hasExplicitY ? ch.at[1] : Math.min(entPos[1] - 2, nearestH - ch.size[1] - 4.0);
    const [fl, cl] =
      ch.skylight > 0
        ? [baseY, baseY + ch.size[1]]
        : clampOverburdenAndWater(
            baseY,
            baseY + ch.size[1],
            ch.at[0],
            ch.at[2],
            heights,
            gridSize,
            size,
            nearPortal,
          );
    return {
      id: ch.id,
      center: [ch.at[0], fl, ch.at[2]],
      rx: ch.size[0],
      height: cl - fl,
      rz: ch.size[2],
      skylight: ch.skylight,
      pillars: ch.pillars,
      ...localWater(spec.waterLevel, cl),
    };
  });
};

const buildCaveOpenings = (
  portals: readonly WorldCavePortal[],
  chambers: readonly WorldCaveChamber[],
): WorldCaveOpening[] => [
  ...portals.map((p) => ({ position: p.position, radius: p.radius, kind: 'portal' as const })),
  ...chambers
    .filter((ch) => ch.skylight > 0)
    .map((ch) => ({
      position: [ch.center[0], ch.center[1] + ch.height, ch.center[2]] as const,
      radius: ch.skylight,
      kind: 'skylight' as const,
    })),
];

interface CaveSpan {
  readonly sample: () => Iterable<readonly [number, number, number]>;
  readonly branchId: string | undefined;
  readonly radius: number;
  readonly height: number;
}

const emitSegments = (
  spec: WorldCaveSpec,
  spans: readonly CaveSpan[],
  heights: HeightGrid,
  gridSize: number,
  size: number,
  openings: readonly WorldCaveOpening[],
): WorldCaveSegment[] => {
  const segments: WorldCaveSegment[] = [];
  const nearOpening = indexCaveOpenings(openings);
  for (const { sample, branchId, radius, height } of spans) {
    let breakBefore = true;
    for (const raw of sample()) {
      const p = clampCavePt(raw, size);
      const [fl, cl] = clampOverburdenAndWater(
        p[1],
        p[1] + height,
        p[0],
        p[2],
        heights,
        gridSize,
        size,
        nearOpening,
      );
      segments.push({
        center: [p[0], fl, p[2]],
        radius,
        height: cl - fl,
        floorY: fl,
        ceilingY: cl,
        profile: spec.profile,
        ...(branchId !== undefined ? { branchId, breakBefore } : {}),
        ...localWater(spec.waterLevel, cl),
      });
      breakBefore = false;
    }
  }
  return segments;
};

const formatCompiledCave = (
  spec: WorldCaveSpec,
  crownH: number,
  entPos: readonly [number, number, number],
  exitPos: readonly [number, number, number] | undefined,
  dir: readonly [number, number],
  portals: readonly WorldCavePortal[],
  chambers: readonly WorldCaveChamber[],
  openings: readonly WorldCaveOpening[],
  segments: readonly WorldCaveSegment[],
): WorldCompiledCave => ({
  name: spec.name,
  profile: spec.profile,
  lighting: spec.lighting,
  connectRoads: spec.connectRoads,
  entrance: entPos,
  ...(exitPos ? { exit: exitPos } : {}),
  direction: dir,
  radius: spec.radius,
  height: crownH,
  portals,
  chambers,
  openings,
  segments,
  walkableCells: segments.reduce((s, sg) => s + Math.max(1, Math.round(sg.radius * 2)), 0),
});

const carveCaveOpenings = (
  portals: readonly WorldCavePortal[],
  chambers: readonly WorldCaveChamber[],
  edits: TerrainEdits,
  cavePortalMask: Uint8Array,
  gridSize: number,
  size: number,
  plan: CavePlan,
): void => {
  portals.forEach((p, i) =>
    gradePortalApron(p, edits, cavePortalMask, gridSize, size, plan.aprons[i]!),
  );
  plan.shafts.forEach((bounds, i) => {
    if (bounds) carveSkylightShaft(chambers[i]!, edits, cavePortalMask, gridSize, size, bounds);
  });
};

const planCave = (
  plan: CavePlan,
  heights: HeightGrid,
  edits: TerrainEdits,
  cavePortalMask: Uint8Array,
  gridSize: number,
  size: number,
  planSpline: ReturnType<typeof createCaveSplinePlanner>,
): (() => WorldCompiledCave) => {
  const { spec } = plan;
  const crownH = spec.height ?? DEFAULT_CROWN_HEIGHT[spec.profile];
  const entDock = dockToSocket(
    spec.entrance,
    spec.hasExplicitY,
    heights,
    gridSize,
    size,
    plan.entrance,
  );
  const exitDock =
    spec.exit && plan.exit
      ? dockToSocket(spec.exit, spec.exitHasY, heights, gridSize, size, plan.exit)
      : undefined;
  const ctrls = resolveSplineControls(spec, entDock.pos, exitDock?.pos, heights, gridSize, size);
  const lastPrev = ctrls[Math.max(0, ctrls.length - 2)] ?? entDock.pos;
  const { portals, dir } = buildCavePortals(
    spec,
    entDock.pos,
    entDock.socketId,
    exitDock?.pos,
    exitDock?.socketId,
    ctrls[1] ?? entDock.pos,
    lastPrev,
    crownH,
  );
  const sample = planSpline(ctrls, spec.file, spec.span, `cave ${spec.name}`);
  const branches = spec.branches.map((br, i) =>
    planBranchSegments(spec, br, crownH, heights, gridSize, size, plan.branches[i], planSpline),
  );
  const mainCount = portals.length;
  for (const br of branches) if (br.portal) portals.push(br.portal);
  const chambers = compileChambers(spec, entDock.pos, heights, gridSize, size, portals);
  // Preserve the published main portals, skylights, branch exits ordering.
  const openings = buildCaveOpenings(portals.slice(0, mainCount), chambers);
  openings.push(...buildCaveOpenings(portals.slice(mainCount), []));
  carveCaveOpenings(portals, chambers, edits, cavePortalMask, gridSize, size, plan);
  const spans = [{ sample, branchId: undefined, radius: spec.radius, height: crownH }, ...branches];
  return () =>
    formatCompiledCave(
      spec,
      crownH,
      entDock.pos,
      exitDock?.pos,
      dir,
      portals,
      chambers,
      openings,
      emitSegments(spec, spans, heights, gridSize, size, openings),
    );
};

export const compileSubterraneanCaves = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  settlements: readonly WorldCompiledSettlement[] = [],
): {
  readonly caves: readonly WorldCompiledCave[];
  readonly cavePortalMask: Uint8Array;
} => {
  const cavePortalMask = new Uint8Array(gridSize * gridSize);
  const sockets = collectSubSockets(settlements);
  const planSpline = createCaveSplinePlanner();
  // Replay float32 apron edits in source order so each spline sees only earlier caves.
  const staged = new Map<number, number>();
  const read = (index: number) => staged.get(index) ?? heights[index]!;
  const plans = planRasters(source, sockets, gridSize, size, cellSize).map((plan) => {
    const patch = new Map<number, number>();
    const write = (index: number, value: number) => {
      const rounded = Math.fround(value);
      if (rounded === read(index)) return;
      patch.set(index, rounded);
      staged.set(index, rounded);
    };
    const edits = { read, write };
    const emit = planCave(plan, read, edits, cavePortalMask, gridSize, size, planSpline);
    return { emit, patch };
  });
  staged.clear();
  const caves = plans.map(({ emit, patch }) => {
    const cave = emit();
    patch.forEach((value, index) => staged.set(index, value));
    patch.clear();
    return cave;
  });
  staged.forEach((value, index) => {
    heights[index] = value;
  });
  return { caves, cavePortalMask };
};
