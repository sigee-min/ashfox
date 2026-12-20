import { WORLD_HEIGHT_LIMIT, withinWorldHeight } from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import { reserveCutCoverage } from './subCoverage';
import { clamp } from '@ashfox/internal-contracts';
import type { WorldCaveSpec, WorldSourceUnit } from '../../project/world/contract';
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
import { resolveCaveWater, indexCaveOpenings, clampOverburdenAndWater } from './subExtras';
import {
  buildCavePortals,
  clampCavePt,
  createCaveSplinePlanner,
  dockToSocket,
  planBranchSegments,
} from './subPortals';
import { APRON_INSET, APRON_BLEND, type CaveRaster, reserveCaveRaster } from './subRaster';

type Profile = Omit<import('../../project/stdlib/records').RecordEntry<'cave_profile'>, 'value'> & {
  readonly value: WorldCompiledCave['section'];
};

function* subSockets(
  settlements: readonly WorldCompiledSettlement[],
): Iterable<WorldSubterraneanSocket> {
  for (const settlement of settlements) {
    for (const placement of settlement.placements) {
      if (placement.subterraneanSockets) yield* placement.subterraneanSockets;
    }
  }
}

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
    if (p.hasY || (spec.connectRoads && exit)) return p.pos;
    const h = sampleGridBilinear(heights, gridSize, size, p.pos[0], p.pos[2]);
    return [p.pos[0], Math.min(h - 4.5, entrance[1] - (idx + 1) * 1.4), p.pos[2]] as const;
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
  { bounds, reach: apronR }: CaveRaster['portals'][number],
): void => {
  const targetY = portal.position[1];
  for (let nz = bounds.minZ; nz <= bounds.maxZ; nz++) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (let nx = bounds.minX; nx <= bounds.maxX; nx++) {
      const [dx, dz] = [
        gridWorldCoord(nx, gridSize, size) - portal.position[0],
        wz - portal.position[2],
      ];
      if (dx * portal.outwardDir[0] + dz * portal.outwardDir[1] < -1.1) continue;
      const d = Math.hypot(dx, dz);
      if (d > apronR) continue;
      const idx = nz * gridSize + nx;
      if (d <= portal.radius + APRON_INSET) {
        portalMask[idx] = (portalMask[idx]! | 1) as number;
        heights.write(idx, Math.min(heights.read(idx), targetY));
      } else {
        const blend = (d - (portal.radius + APRON_INSET)) / APRON_BLEND;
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
  bounds: CaveRaster['shafts'][number]['bounds'],
): void => {
  for (let nz = bounds.minZ; nz <= bounds.maxZ; nz++) {
    const wz = gridWorldCoord(nz, gridSize, size);
    for (let nx = bounds.minX; nx <= bounds.maxX; nx++) {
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
    if (!withinWorldHeight(fl) || !withinWorldHeight(cl) || cl <= fl) {
      return failWorldBounds(
        spec.file,
        ch.span,
        `chamber ${ch.id} floor < ceiling within [-${WORLD_HEIGHT_LIMIT}, ${WORLD_HEIGHT_LIMIT}]`,
        `floor ${fl}, ceiling ${cl}`,
      );
    }
    return {
      id: ch.id,
      center: [ch.at[0], fl, ch.at[2]],
      rx: ch.size[0],
      height: cl - fl,
      rz: ch.size[2],
      skylight: ch.skylight,
      pillars: ch.pillars,
      ...resolveCaveWater(spec.waterLevel, cl),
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
  profile: Profile,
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
        profile: profile.id,
        ...(branchId !== undefined ? { branchId, breakBefore } : {}),
        ...resolveCaveWater(spec.waterLevel, cl),
      });
      breakBefore = false;
    }
  }
  return segments;
};

const formatCompiledCave = (
  spec: WorldCaveSpec,
  profile: Profile,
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
  profile: profile.id,
  section: profile.value,
  lighting: spec.lighting ?? profile.value.lighting,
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
  raster: CaveRaster,
): void => {
  raster.portals.forEach((footprint, i) =>
    gradePortalApron(portals[i]!, edits, cavePortalMask, gridSize, size, footprint),
  );
  for (const { index, bounds } of raster.shafts)
    carveSkylightShaft(chambers[index]!, edits, cavePortalMask, gridSize, size, bounds);
};

const checkPassage = (
  spec: WorldCaveSpec,
  { id, value }: Profile,
  radius: number,
  height: number,
) => {
  const check = (name: string, size: number, range: readonly number[] | undefined) => {
    if (range && (size < range[0]! || size > range[1]!))
      failWorldBounds(
        spec.file,
        spec.span,
        id + ' ' + name + ' in ' + range.join('..'),
        String(size),
      );
  };
  check('height', height, value.height_range);
  check('radius', radius, value.radius_range);
};

const planCave = (
  spec: WorldCaveSpec,
  profile: Profile,
  heights: HeightGrid,
  edits: TerrainEdits,
  cavePortalMask: Uint8Array,
  gridSize: number,
  size: number,
  raster: CaveRaster,
  planSpline: ReturnType<typeof createCaveSplinePlanner>,
): (() => WorldCompiledCave) => {
  const label = `cave ${spec.name}`;
  planSpline.check(1 + spec.path.length + Number(!!spec.exit), spec.file, spec.span, label);
  const crownH = spec.height ?? profile.value.height;
  checkPassage(spec, profile, spec.radius, crownH);
  const dock = (
    point: WorldCaveSpec['entrance'],
    hasY: boolean,
    socket: WorldSubterraneanSocket | undefined,
  ) => dockToSocket(point, hasY, heights, gridSize, size, socket);
  const entDock = dock(spec.entrance, spec.hasExplicitY, raster.entrance);
  const exitDock = spec.exit && dock(spec.exit, spec.exitHasY, raster.exit);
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
  const sample = planSpline.plan(ctrls, spec.file, spec.span, label);
  const branches = spec.branches.map((br, i) =>
    planBranchSegments(spec, br, crownH, heights, gridSize, size, raster.branches[i], planSpline),
  );
  const mainCount = portals.length;
  for (const br of branches) {
    checkPassage(spec, profile, br.radius, br.height);
    if (br.portal) portals.push(br.portal);
  }
  const chambers = compileChambers(spec, entDock.pos, heights, gridSize, size, portals);
  // Preserve the published main portals, skylights, branch exits ordering.
  const openings = buildCaveOpenings(portals.slice(0, mainCount), chambers);
  openings.push(...buildCaveOpenings(portals.slice(mainCount), []));
  carveCaveOpenings(portals, chambers, edits, cavePortalMask, gridSize, size, raster);
  const spans = [{ sample, branchId: undefined, radius: spec.radius, height: crownH }, ...branches];
  return () =>
    formatCompiledCave(
      spec,
      profile,
      crownH,
      entDock.pos,
      exitDock?.pos,
      dir,
      portals,
      chambers,
      openings,
      emitSegments(spec, profile, spans, heights, gridSize, size, openings),
    );
};

export const compileSubterraneanCaves = (
  resolve: import('./civilProfiles').CivilProfiles['cave'],
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  settlements: readonly WorldCompiledSettlement[] = [],
  file = source.id,
): {
  readonly caves: readonly WorldCompiledCave[];
  readonly cavePortalMask: Uint8Array;
} => {
  const cavePortalMask = new Uint8Array(gridSize * gridSize);
  const sockets = subSockets(settlements);
  const rasters = reserveCaveRaster(source.caves, sockets, gridSize, size, cellSize);
  const planSpline = createCaveSplinePlanner();
  // Replay float32 apron edits in source order so each spline sees only earlier caves.
  const staged = new Map<number, number>();
  const read = (index: number) => staged.get(index) ?? heights[index]!;
  const plans = source.caves.map((spec, i) => {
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
      resolve(spec.file, spec.profile),
      read,
      edits,
      cavePortalMask,
      gridSize,
      size,
      rasters[i]!,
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
  reserveCutCoverage(source, caves, settlements, gridSize, size, file);
  staged.forEach((value, index) => {
    heights[index] = value;
  });
  return { caves, cavePortalMask };
};
