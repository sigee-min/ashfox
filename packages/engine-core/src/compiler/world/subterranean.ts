import { worldLightFixtures } from '../../../../library/sdk/spec/lightFixtures';
import type { SourceSpan } from '../../project/source/contract';
import type {
  WorldCaveLighting,
  WorldCaveSpec,
  WorldSourceUnit,
} from '../../project/world/contract';
import {
  chunkLodSteps,
  subResolution,
  withinWorldHeight,
  WORLD_CAVE_MAX_RASTER_CELLS,
  WORLD_CAVE_MAX_SAMPLES,
  WORLD_HEIGHT_LIMIT,
  WORLD_MAX_CUT_CELLS,
} from '../../project/world/limits';
import { failWorldBounds } from '../../project/world/parseSpec';
import { colliderCoverage, coverageGrid } from './footprint';
import type {
  WorldCaveChamber,
  WorldCaveOpening,
  WorldCavePortal,
  WorldCaveSegment,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldCompiledSettlement,
  WorldLightEnclosure,
  WorldNightLight,
  WorldPlacementBasement,
  WorldRiver,
  WorldSubterraneanSocket,
  WorldWaterfall,
} from './contract';
import {
  radiusBounds as around,
  WorldReachTieredBins,
  WorldSpatialBins,
  type WorldXzBounds,
} from './footprint';
import { gridWorldCoord, type HeightGrid, sampleGridBilinear } from './terrain';
import { clamp, round2 } from '@ashfox/internal-contracts';

export const includeBounds = (a: WorldXzBounds, b: WorldXzBounds): WorldXzBounds => ({
  minX: Math.min(a.minX, b.minX),
  maxX: Math.max(a.maxX, b.maxX),
  minZ: Math.min(a.minZ, b.minZ),
  maxZ: Math.max(a.maxZ, b.maxZ),
});

export const conservativeAround = (x: number, z: number, rx: number, rz = rx): WorldXzBounds => {
  const slack = Number.EPSILON * 4 * Math.max(1, Math.abs(x), Math.abs(z), rx, rz);
  return around(x, z, rx + slack, rz + slack);
};

export const cutPadding = (stepM: number) => (stepM > 1 ? stepM * 0.35 : 0);

export const chamberBounds = (ch: WorldCaveChamber) =>
  conservativeAround(ch.center[0], ch.center[2], ch.rx, ch.rz);

export const segmentBounds = (a: WorldCaveSegment, b: WorldCaveSegment) => {
  const radius = Math.max(0.5, a.radius, b.radius);
  return includeBounds(
    conservativeAround(a.center[0], a.center[2], radius),
    conservativeAround(b.center[0], b.center[2], radius),
  );
};

export const basementFootprint = (volume: WorldPlacementBasement) => {
  const rad = (volume.facingDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const [hx, hz] = volume.halfExtents;
  const rx = Math.abs(cos) * hx + Math.abs(sin) * hz;
  const rz = Math.abs(sin) * hx + Math.abs(cos) * hz;

  return { bounds: conservativeAround(volume.center[0], volume.center[1], rx, rz), cos, sin };
};

export const colliderCenter = (cell: number) => cell + 0.5;

const reserveCutCoverage = (
  source: WorldSourceUnit,
  caves: readonly WorldCompiledCave[],
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
  file: string,
) => {
  const { chunkSize, chunkQuads } = source.terrain;
  const centered = (step: number, pad: number) =>
    coverageGrid({ origin: -size / 2, step, count: Math.round(size / step) }, pad);
  const grids = [
    colliderCoverage(size),
    centered(chunkSize / subResolution(chunkQuads), 0),
    ...chunkLodSteps({ size, gridSize, chunkSize }).map((step) => centered(step, cutPadding(step))),
  ];
  let remaining = WORLD_MAX_CUT_CELLS;
  const reserve = (
    bounds: WorldXzBounds,
    owner: Pick<WorldCaveSpec, 'span' | 'name'>,
    path: string,
  ) => {
    for (const count of grids) remaining -= count(bounds);
    if (!(remaining >= 0))
      failWorldBounds(
        path,
        owner.span,
        `at most ${WORLD_MAX_CUT_CELLS} cumulative underground cut cells per world`,
        `${owner.name} exceeds the cut coverage budget`,
      );
  };
  caves.forEach((cave, index) => {
    const spec = source.caves[index]!;
    let prev: WorldCaveSegment | undefined;
    for (const segment of cave.segments) {
      if (prev && !segment.breakBefore) reserve(segmentBounds(prev, segment), spec, spec.file);
      prev = segment;
    }
    for (const chamber of cave.chambers) reserve(chamberBounds(chamber), spec, spec.file);
  });
  reserveBasements(source, settlements, file, reserve);
};

const reserveBasements = (
  source: WorldSourceUnit,
  settlements: readonly WorldCompiledSettlement[],
  file: string,
  reserve: (
    bounds: WorldXzBounds,
    owner: Pick<WorldCaveSpec, 'span' | 'name'>,
    path: string,
  ) => void,
) => {
  if (!settlements.length) return;
  const owners = new Map(source.settlements.map((s) => [s.name, s]));
  for (const settlement of settlements) {
    const owner = owners.get(settlement.name);
    if (!owner) continue;
    for (const placement of settlement.placements) {
      for (const volume of placement.subterraneanVolumes ?? [])
        reserve(basementFootprint(volume).bounds, owner, file);
    }
  }
};
type Point = readonly [number, number, number];

const APRON_INSET = 0.6;

const APRON_BLEND = 1.6;

const DOCK_RADIUS = 6;

const rasterBounds = (
  point: Point,
  radius: number,
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  const x = Math.round((point[0] + size * 0.5) / cellSize);
  const z = Math.round((point[2] + size * 0.5) / cellSize);
  const reach = Math.min(gridSize, Math.max(1, Math.ceil(radius / cellSize)));
  return {
    minX: Math.max(0, x - reach),
    maxX: Math.min(gridSize - 1, x + reach),
    minZ: Math.max(0, z - reach),
    maxZ: Math.min(gridSize - 1, z + reach),
  };
};

const createReservation = (gridSize: number, size: number, cellSize: number) => {
  let remaining = WORLD_CAVE_MAX_RASTER_CELLS;
  return (spec: WorldCaveSpec, point: Point, radius: number, label: string, span = spec.span) => {
    const bounds = rasterBounds(point, radius, gridSize, size, cellSize);
    const { minX, maxX, minZ, maxZ } = bounds;
    const count = Math.max(0, maxX - minX + 1) * Math.max(0, maxZ - minZ + 1);
    if (!(count <= remaining)) {
      return failWorldBounds(
        spec.file,
        span,
        `at most ${WORLD_CAVE_MAX_RASTER_CELLS} cumulative cave raster cells per world`,
        `cave ${spec.name} ${label} needs ${count} cells with ${remaining} remaining`,
      );
    }
    remaining -= count;
    return bounds;
  };
};

// Docking can move a footprint. Only Y depends on earlier staged terrain edits.
const reserveCaveRaster = (
  caves: readonly WorldCaveSpec[],
  sockets: Iterable<WorldSubterraneanSocket>,
  gridSize: number,
  size: number,
  cellSize: number,
) => {
  if (!caves.length) return [];
  const bins = new WorldSpatialBins<WorldSubterraneanSocket>(DOCK_RADIUS);
  for (const socket of sockets) bins.addPoint(socket.position[0], socket.position[2], socket);
  const reserve = createReservation(gridSize, size, cellSize);
  return caves.map((spec) => {
    const portals: { readonly bounds: ReturnType<typeof rasterBounds>; readonly reach: number }[] =
      [];
    const portal = (point: Point, radius: number, label: string, span = spec.span) => {
      const [x, , z] = point;
      const socket = bins.findFirst(
        conservativeAround(x, z, DOCK_RADIUS),
        (sk) => Math.hypot(x - sk.position[0], z - sk.position[2]) <= DOCK_RADIUS,
      );
      const reach = radius + (APRON_INSET + APRON_BLEND);
      const bounds = reserve(spec, socket?.position ?? point, reach, label, span);
      portals.push({ bounds, reach });
      return socket;
    };
    const entrance = portal(spec.entrance, spec.radius, 'entrance');
    const exit = spec.exit && portal(spec.exit, spec.radius, 'exit');
    const branches = spec.branches.map(
      (br) => br.exit && portal(br.exit, branchRadius(spec, br), `branch ${br.id}`, br.span),
    );
    const shafts: { readonly index: number; readonly bounds: ReturnType<typeof rasterBounds> }[] =
      [];
    spec.chambers.forEach((ch, index) => {
      if (ch.skylight > 0)
        shafts.push({ index, bounds: reserve(spec, ch.at, ch.skylight, `skylight ${ch.id}`) });
    });
    return { entrance, exit, branches, portals, shafts };
  });
};

type CaveRaster = ReturnType<typeof reserveCaveRaster>[number];
const catmullScalar = (p0: number, p1: number, p2: number, p3: number, t: number): number => {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
};

type CavePoint = readonly [number, number, number];

type CaveSpline = () => Iterable<CavePoint>;

function* sampleCaveSpline(
  controls: readonly CavePoint[],
  spanSteps: readonly number[],
): Iterable<CavePoint> {
  if (controls.length <= 1) {
    yield* controls;
    return;
  }
  for (let i = 0; i < spanSteps.length; i += 1) {
    const c0 = controls[Math.max(0, i - 1)]!;
    const c1 = controls[i]!;
    const c2 = controls[i + 1]!;
    const c3 = controls[Math.min(controls.length - 1, i + 2)]!;
    const steps = spanSteps[i]!;
    const startK = i === 0 ? 0 : 1;
    for (let k = startK; k <= steps; k += 1) {
      const t = k / steps;
      yield [
        catmullScalar(c0[0], c1[0], c2[0], c3[0], t),
        catmullScalar(c0[1], c1[1], c2[1], c3[1], t),
        catmullScalar(c0[2], c1[2], c2[2], c3[2], t),
      ];
    }
  }
}

/** Reserve the exact sample count before evaluating a spline at ~1m intervals. */
const createCaveSplinePlanner = () => {
  let remaining = WORLD_CAVE_MAX_SAMPLES;
  const check = (count: number, file: string, span: SourceSpan, label: string) => {
    if (!(count <= remaining))
      failWorldBounds(
        file,
        span,
        `at most ${WORLD_CAVE_MAX_SAMPLES} cumulative cave spline samples per world`,
        `${label} exceeds the remaining sample budget (${remaining})`,
      );
  };
  const plan = (
    controls: readonly CavePoint[],
    file: string,
    span: SourceSpan,
    label: string,
  ): CaveSpline => {
    const spanSteps: number[] = [];
    let count = Math.min(controls.length, 1);
    for (let i = 1; i < controls.length && count <= remaining; i += 1) {
      const a = controls[i - 1]!;
      const b = controls[i]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])));
      count += steps;
      spanSteps.push(steps);
    }
    check(count, file, span, label);
    remaining -= count;
    return () => sampleCaveSpline(controls, spanSteps);
  };
  return { check, plan };
};

const clampCavePt = (
  pt: readonly [number, number, number],
  size: number,
): readonly [number, number, number] => {
  const h = size * 0.5 - 1;
  return [clamp(pt[0], -h, h), pt[1], clamp(pt[2], -h, h)];
};

const branchRadius = (spec: WorldCaveSpec, br: WorldCaveSpec['branches'][number]) =>
  br.radius ?? Math.max(2.2, spec.radius * 0.78);

const dockToSocket = (
  pt: readonly [number, number, number],
  hasY: boolean,
  heights: HeightGrid,
  gridSize: number,
  size: number,
  sk: WorldSubterraneanSocket | undefined,
): { readonly pos: readonly [number, number, number]; readonly socketId?: string } => {
  if (sk)
    return {
      pos: [sk.position[0], hasY ? pt[1] : sk.position[1], sk.position[2]],
      socketId: `${sk.placementAlias}.${sk.id}`,
    };
  if (hasY) return { pos: pt };
  return { pos: [pt[0], sampleGridBilinear(heights, gridSize, size, pt[0], pt[2]) - 0.5, pt[2]] };
};

const buildCavePortals = (
  spec: WorldCaveSpec,
  entPos: readonly [number, number, number],
  entSock: string | undefined,
  exitPos: readonly [number, number, number] | undefined,
  exitSock: string | undefined,
  firstTarget: readonly [number, number, number],
  lastPrev: readonly [number, number, number],
  crownH: number,
): { readonly portals: WorldCavePortal[]; readonly dir: readonly [number, number] } => {
  const edx = firstTarget[0] - entPos[0];
  const edz = firstTarget[2] - entPos[2];
  const eLen = Math.hypot(edx, edz) || 1;
  const dir: readonly [number, number] = [edx / eLen, edz / eLen];
  const portals: WorldCavePortal[] = [
    {
      id: `${spec.name}:entrance`,
      kind: 'entrance',
      position: entPos,
      outwardDir: [-dir[0], -dir[1]],
      radius: spec.radius,
      height: crownH,
      ...(entSock ? { dockedSocketId: entSock } : {}),
    },
  ];
  if (exitPos) {
    const xdx = exitPos[0] - lastPrev[0];
    const xdz = exitPos[2] - lastPrev[2];
    const xLen = Math.hypot(xdx, xdz) || 1;
    portals.push({
      id: `${spec.name}:exit`,
      kind: 'exit',
      position: exitPos,
      outwardDir: [xdx / xLen, xdz / xLen],
      radius: spec.radius,
      height: crownH,
      ...(exitSock ? { dockedSocketId: exitSock } : {}),
    });
  }
  return { portals, dir };
};

const branchExitPortal = (
  spec: WorldCaveSpec,
  br: WorldCaveSpec['branches'][number],
  ex: { readonly pos: readonly [number, number, number]; readonly socketId?: string },
  prev: readonly [number, number, number],
  bRadius: number,
  bHeight: number,
): WorldCavePortal => {
  const d = Math.hypot(ex.pos[0] - prev[0], ex.pos[2] - prev[2]) || 1;
  return {
    id: `${spec.name}:${br.id}:exit`,
    kind: 'branch_exit',
    position: ex.pos,
    outwardDir: [(ex.pos[0] - prev[0]) / d, (ex.pos[2] - prev[2]) / d],
    radius: bRadius,
    height: bHeight,
    ...(ex.socketId ? { dockedSocketId: ex.socketId } : {}),
  };
};

const planBranchSegments = (
  spec: WorldCaveSpec,
  br: WorldCaveSpec['branches'][number],
  crownH: number,
  heights: HeightGrid,
  gridSize: number,
  size: number,
  sk: WorldSubterraneanSocket | undefined,
  planSpline: ReturnType<typeof createCaveSplinePlanner>,
) => {
  const label = `branch ${spec.name}.${br.id}`;
  planSpline.check(1 + br.path.length + Number(!!br.exit), spec.file, br.span, label);
  const fromY = br.fromHasY
    ? br.from[1]
    : sampleGridBilinear(heights, gridSize, size, br.from[0], br.from[2]) - 4.0;
  const fromPt: readonly [number, number, number] = [br.from[0], fromY, br.from[2]];
  const bRadius = branchRadius(spec, br);
  const bHeight = br.height ?? Math.max(3.0, crownH * 0.85);
  const ex = br.exit ? dockToSocket(br.exit, br.exitHasY, heights, gridSize, size, sk) : undefined;
  const ctrls = [
    fromPt,
    ...br.path.map((p, idx) =>
      p.hasY ? p.pos : ([p.pos[0], fromY - idx * 0.5, p.pos[2]] as const),
    ),
    ...(ex ? [ex.pos] : []),
  ];
  const sample = planSpline.plan(ctrls, spec.file, br.span, label);
  const portal = ex
    ? branchExitPortal(spec, br, ex, ctrls[ctrls.length - 2]!, bRadius, bHeight)
    : undefined;
  return { sample, portal, branchId: br.id, radius: bRadius, height: bHeight };
};
const LIGHT_COLOR: Readonly<Record<WorldCaveLighting, string>> = {
  torch: '#ff9d47',
  lantern: '#ffd28a',
  crystal: '#62e0ff',
  strip: '#e6f2ff',
  none: '#000000',
};

const LIGHT_SPEC: Readonly<Record<WorldCaveLighting, readonly [number, number]>> = {
  torch: [12, 1.4],
  lantern: [13, 1.3],
  crystal: [11, 1.15],
  strip: [14, 1.5],
  none: [0, 0],
};

const indexCaveOpenings = (openings: readonly WorldCaveOpening[]) => {
  const bins = new WorldReachTieredBins<{ x: number; z: number; reach: number }>(8);
  // At identical centres the largest disc contains every smaller opening.
  const centers = new Map<number, Map<number, number>>();
  for (const opening of openings) {
    const [x, , z] = opening.position;
    const reach =
      opening.kind === 'skylight' ? opening.radius + 1 : Math.max(5.5, opening.radius * 1.85);
    let row = centers.get(z);
    if (!row) {
      row = new Map();
      centers.set(z, row);
    }
    row.set(x, Math.max(row.get(x) ?? 0, reach));
  }
  for (const [z, row] of centers) {
    for (const [x, reach] of row) bins.add(x, z, reach, { x, z, reach });
  }
  return (wx: number, wz: number) =>
    bins.someNear(
      wx,
      wz,
      0,
      ({ x, z, reach }) =>
        Math.abs(wx - x) <= reach &&
        Math.abs(wz - z) <= reach &&
        Math.hypot(wx - x, wz - z) <= reach,
    );
};

/** Enforces minimum rock overburden `ceilingY <= surfaceBedY - 3.0m` outside portals/skylights. */
const clampOverburdenAndWater = (
  floorY: number,
  ceilingY: number,
  wx: number,
  wz: number,
  heights: HeightGrid,
  gridSize: number,
  size: number,
  nearOpening: ReturnType<typeof indexCaveOpenings>,
): readonly [number, number] => {
  if (nearOpening(wx, wz)) return [floorY, ceilingY];
  const bedY = sampleGridBilinear(heights, gridSize, size, wx, wz);
  const maxCeil = bedY - 3.0;
  const clampedCeil = Math.min(ceilingY, maxCeil);
  const span = Math.max(2.6, Math.min(4.0, ceilingY - floorY));
  const clampedFloor = Math.min(floorY, clampedCeil - span);
  return [clampedFloor, clampedCeil];
};

const resolveCaveWater = (requested: number | undefined, ceiling: number) =>
  requested === undefined ? {} : { waterLevel: Math.min(requested, ceiling - 1.5) };

/** Re-enforces minimum 3.0m overburden against finalized/quantized terrain column heights. */
export const enforceCaveOverburden = (
  caves: readonly WorldCompiledCave[],
  heights: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldCompiledCave[] => {
  if (caves.length === 0) return caves;
  return caves.map((c) => {
    const nearOpening = indexCaveOpenings(c.openings);
    return {
      ...c,
      segments: c.segments.map((sg) => {
        const [fl, cl] = clampOverburdenAndWater(
          sg.floorY,
          sg.ceilingY,
          sg.center[0],
          sg.center[2],
          heights,
          gridSize,
          size,
          nearOpening,
        );
        if (fl === sg.floorY && cl === sg.ceilingY) return sg;
        return {
          ...sg,
          center: [sg.center[0], fl, sg.center[2]],
          floorY: fl,
          ceilingY: cl,
          height: cl - fl,
          ...resolveCaveWater(sg.waterLevel, cl),
        };
      }),
    };
  });
};

type NetworkPoint<T> = { readonly owner: T; readonly point: readonly [number, number, number] };

const indexNetwork = <T extends WorldCompiledRoad | WorldRiver>(network: readonly T[]) => {
  const bins = new WorldSpatialBins<NetworkPoint<T>>(8);
  for (const owner of network)
    for (const point of owner.points) bins.addPoint(point[0], point[2], { owner, point });
  return bins;
};

export const attachRoadSurfacesToCaves = (
  caves: readonly WorldCompiledCave[],
  roads: readonly WorldCompiledRoad[],
): readonly WorldCompiledCave[] => {
  if (caves.length === 0 || roads.length === 0 || !caves.some((c) => c.connectRoads)) return caves;
  const bins = indexNetwork(roads);
  return caves.map((c) => {
    if (!c.connectRoads) return c;
    const [x, , z] = c.entrance;
    const reach = c.radius + 4;
    const hitRoad = bins.findFirst(
      conservativeAround(x, z, reach),
      ({ point }) => Math.hypot(point[0] - x, point[2] - z) <= reach,
    )?.owner;
    if (!hitRoad) return c;
    return {
      ...c,
      portals: c.portals.map((p) => ({ ...p, roadSurface: hitRoad.surface })),
      segments: c.segments.map((s) => (s.branchId ? s : { ...s, roadSurface: hitRoad.surface })),
    };
  });
};

const findChamberRimStream = (
  ch: WorldCaveChamber,
  poolY: number,
  streams: WorldSpatialBins<NetworkPoint<WorldRiver>>,
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
): {
  readonly pt: readonly [number, number, number];
  readonly riverId: string;
  readonly width: number;
} | null => {
  let bestPt: readonly [number, number, number] | null = null;
  let bestDist = Infinity;
  let riverId = 'cenote';
  let width = 2.0;
  const reach = ch.skylight + 3.5;
  const bounds = conservativeAround(ch.center[0], ch.center[2], reach);
  for (const { owner: r, point: p } of streams.query(bounds)) {
    const d = Math.hypot(p[0] - ch.center[0], p[2] - ch.center[2]);
    if (d >= ch.skylight * 0.7 && d <= reach && p[1] - poolY >= 3.0 && d < bestDist) {
      bestDist = d;
      bestPt = p;
      riverId = r.id;
      width = Math.min(4.0, Math.max(1.4, r.width));
    }
  }
  if (!bestPt) {
    const wl = sampleGridBilinear(
      waterLevel,
      gridSize,
      size,
      ch.center[0] + ch.skylight + 0.8,
      ch.center[2],
    );
    if (!Number.isNaN(wl) && wl - poolY >= 3.0) {
      bestPt = [ch.center[0] + ch.skylight + 0.5, wl, ch.center[2]];
    }
  }
  return bestPt ? { pt: bestPt, riverId, width } : null;
};

/** Emits coupled cenote waterfalls when a surface river intersects a chamber `skylight` rim. */
export const detectCenoteWaterfalls = (
  caves: readonly WorldCompiledCave[],
  rivers: readonly WorldRiver[],
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
): readonly WorldWaterfall[] => {
  const out: WorldWaterfall[] = [];
  let streams: WorldSpatialBins<NetworkPoint<WorldRiver>> | undefined;
  for (const cave of caves) {
    for (const ch of cave.chambers) {
      if (ch.skylight <= 0) continue;
      const poolY = ch.waterLevel ?? ch.center[1];
      streams ??= indexNetwork(rivers);
      const hit = findChamberRimStream(ch, poolY, streams, waterLevel, gridSize, size);
      if (!hit) continue;
      const dx = ch.center[0] - hit.pt[0];
      const dz = ch.center[2] - hit.pt[2];
      const len = Math.hypot(dx, dz) || 1;
      const dir: readonly [number, number] = [dx / len, dz / len];
      const rimX = ch.center[0] - dir[0] * Math.max(0.5, ch.skylight - 0.6);
      const rimZ = ch.center[2] - dir[1] * Math.max(0.5, ch.skylight - 0.6);
      out.push({
        id: `cenote_${cave.name}_${ch.id}_fall`,
        riverId: hit.riverId,
        top: [round2(rimX), round2(hit.pt[1]), round2(rimZ)],
        bottom: [round2(rimX + dir[0] * 1.4), round2(poolY), round2(rimZ + dir[1] * 1.4)],
        width: hit.width,
        drop: round2(hit.pt[1] - poolY),
        direction: dir,
        subterranean: true,
      });
    }
  }
  return out;
};

/** The box around a run of tunnel segments: their rings from floor to ceiling. */
const segmentEnclosure = (segments: readonly WorldCaveSegment[]): WorldLightEnclosure => {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const { center, radius, floorY, ceilingY } of segments) {
    min[0] = Math.min(min[0]!, center[0] - radius);
    min[1] = Math.min(min[1]!, floorY);
    min[2] = Math.min(min[2]!, center[2] - radius);
    max[0] = Math.max(max[0]!, center[0] + radius);
    max[1] = Math.max(max[1]!, ceilingY);
    max[2] = Math.max(max[2]!, center[2] + radius);
  }
  return {
    min: [round2(min[0]!), round2(min[1]!), round2(min[2]!)],
    max: [round2(max[0]!), round2(max[1]!), round2(max[2]!)],
  };
};

const chamberEnclosure = ({ center: [x, y, z], rx, rz, height }: WorldCaveChamber) => ({
  min: [round2(x - rx), round2(y), round2(z - rz)] as const,
  max: [round2(x + rx), round2(y + height), round2(z + rz)] as const,
});

function* tunnelLights(segments: readonly WorldCaveSegment[], step: number) {
  const half = Math.ceil(step / 2);
  let start = 0;
  while (start < segments.length) {
    let end = start + 1;
    while (end < segments.length && !segments[end]!.breakBefore) end++;
    const first = Math.min(start + 2, end - 1);
    for (let i = first; i < end; i += step) {
      const from = i === first ? start : i - half;
      const to = i + step >= end ? end : i + half + 1;
      yield { i, enclosure: segmentEnclosure(segments.slice(from, to)) };
    }
    start = end;
  }
}

/**
 * Emits always-active 24/7 subterranean light descriptors from cave lighting profiles. Each
 * tunnel light encloses the run of segments around it, the first and last reaching the tunnel
 * ends, and each chamber light its chamber, so the runtime knows when the viewer is in the cave.
 */
export const collectCaveSubterraneanLights = (
  caves: readonly WorldCompiledCave[],
): readonly WorldNightLight[] => {
  const lights: WorldNightLight[] = [];
  for (const c of caves) {
    if (c.lighting === 'none') continue;
    const color = LIGHT_COLOR[c.lighting];
    const [radius, intensity] = LIGHT_SPEC[c.lighting];
    const step = c.lighting === 'strip' ? 8 : 10;
    for (const { i, enclosure } of tunnelLights(c.segments, step)) {
      const sg = c.segments[i]!;
      lights.push({
        id: `sublight_${c.name}_${i}`,
        sourceKind: 'cave',
        fixture: worldLightFixtures.require('cave').id,
        position: [
          round2(sg.center[0]),
          round2(Math.min(sg.ceilingY - 0.5, sg.floorY + 2.6)),
          round2(sg.center[2]),
        ],
        color,
        radius,
        intensity,
        enclosure,
      });
    }
    for (const ch of c.chambers) {
      lights.push({
        id: `sublight_${c.name}_ch_${ch.id}`,
        sourceKind: 'cave',
        fixture: worldLightFixtures.require('cave').id,
        position: [
          round2(ch.center[0]),
          round2(ch.center[1] + Math.min(3.5, ch.height - 0.6)),
          round2(ch.center[2]),
        ],
        color,
        radius: radius + 4,
        intensity: intensity * 1.15,
        enclosure: chamberEnclosure(ch),
      });
    }
  }
  return lights;
};
type Profile = import('../../project/stdlib/records').RecordEntry<'cave_profile'>;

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
  resolve: import('./biome').CivilProfiles['cave'],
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
