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
import { indexCaveOpenings, clampOverburdenAndWater } from './subExtras';
import {
  buildCavePortals,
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

const gradePortalApron = (
  portal: WorldCavePortal,
  heights: TerrainEdits,
  portalMask: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const half = size * 0.5;
  const gx0 = Math.round((portal.position[0] + half) / cellSize);
  const gz0 = Math.round((portal.position[2] + half) / cellSize);
  const apronR = portal.radius + 2.2;
  const radCells = Math.min(gridSize, Math.max(1, Math.ceil(apronR / cellSize)));
  const targetY = portal.position[1];
  for (
    let nz = Math.max(0, gz0 - radCells);
    nz <= Math.min(gridSize - 1, gz0 + radCells);
    nz += 1
  ) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (
      let nx = Math.max(0, gx0 - radCells);
      nx <= Math.min(gridSize - 1, gx0 + radCells);
      nx += 1
    ) {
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
  cellSize: number,
): void => {
  if (ch.skylight <= 0) return;
  const half = size * 0.5;
  const gx0 = Math.round((ch.center[0] + half) / cellSize);
  const gz0 = Math.round((ch.center[2] + half) / cellSize);
  const radCells = Math.min(gridSize, Math.max(1, Math.ceil(ch.skylight / cellSize)));
  for (
    let nz = Math.max(0, gz0 - radCells);
    nz <= Math.min(gridSize - 1, gz0 + radCells);
    nz += 1
  ) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (
      let nx = Math.max(0, gx0 - radCells);
      nx <= Math.min(gridSize - 1, gx0 + radCells);
      nx += 1
    ) {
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
      ...(spec.waterLevel !== undefined ? { waterLevel: Math.min(spec.waterLevel, cl - 1.5) } : {}),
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
        ...(spec.waterLevel !== undefined
          ? { waterLevel: Math.min(spec.waterLevel, cl - 1.5) }
          : {}),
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
  ...(spec.waterLevel !== undefined ? { waterLevel: spec.waterLevel } : {}),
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
  cellSize: number,
): void => {
  for (const p of portals) gradePortalApron(p, edits, cavePortalMask, gridSize, size, cellSize);
  for (const ch of chambers)
    carveSkylightShaft(ch, edits, cavePortalMask, gridSize, size, cellSize);
};

const planCave = (
  spec: WorldCaveSpec,
  heights: HeightGrid,
  edits: TerrainEdits,
  cavePortalMask: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  sockets: readonly WorldSubterraneanSocket[],
  planSpline: ReturnType<typeof createCaveSplinePlanner>,
): (() => WorldCompiledCave) => {
  const crownH = spec.height ?? DEFAULT_CROWN_HEIGHT[spec.profile];
  const entDock = dockToSocket(spec.entrance, spec.hasExplicitY, heights, gridSize, size, sockets);
  const exitDock = spec.exit
    ? dockToSocket(spec.exit, spec.exitHasY, heights, gridSize, size, sockets)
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
  const branches = spec.branches.map((br) =>
    planBranchSegments(spec, br, crownH, heights, gridSize, size, sockets, planSpline),
  );
  const mainCount = portals.length;
  for (const br of branches) if (br.portal) portals.push(br.portal);
  const chambers = compileChambers(spec, entDock.pos, heights, gridSize, size, portals);
  // Preserve the published main portals, skylights, branch exits ordering.
  const openings = buildCaveOpenings(portals.slice(0, mainCount), chambers);
  openings.push(...buildCaveOpenings(portals.slice(mainCount), []));
  carveCaveOpenings(portals, chambers, edits, cavePortalMask, gridSize, size, cellSize);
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
  const plans = source.caves.map((spec) => {
    const patch = new Map<number, number>();
    const write = (index: number, value: number) => {
      const rounded = Math.fround(value);
      if (rounded === read(index)) return;
      patch.set(index, rounded);
      staged.set(index, rounded);
    };
    const edits = { read, write };
    const emit = planCave(
      spec,
      read,
      edits,
      cavePortalMask,
      gridSize,
      size,
      cellSize,
      sockets,
      planSpline,
    );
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
