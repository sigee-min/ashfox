import {
  AMBIENCE_REVERB_SPACES,
  type AmbienceAcousticSpace,
  type AmbiencePresetId,
  type AmbienceReverbSpace,
  ambienceWeatherRegion,
  type WorldAmbienceBed,
  type WorldAmbienceEmitter,
  type WorldAmbienceEnclosure,
  type WorldAmbiencePresetWire,
  type WorldAmbienceWire,
} from '../../../../../library/sdk/spec/ambience';
import {
  type AmbientPresetId,
  effectRules,
  environment,
  weatherResponse,
  WORLD_AMBIENT_TUNING,
  type WorldAmbientPreset,
  type WorldAmbientPresetMap,
} from '../../../../../library/sdk/spec/ambient';
import type { WorldAmbientEmitter } from '../../../../../library/sdk/spec/worldManifest';
import type { Vec3 } from '../../../model/identity';
import type { IntVec3 } from '../../../project/structure/contract';
import { tagMatcher } from '../../assets/tagQuery';
import type {
  PlayableLight,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../structure/contract';
import { voxelAt } from '../../structure/gridQuery';
import { structureFrameOffset } from '../../structure/meta/frame';
import {
  ambienceReverbAssetId,
  type AmbienceWaterRule,
  type AmbientAreaKind,
  type AmbientAreaRule,
  projectAmbienceLayerWire,
  type ResolvedWorldAmbience,
  type ResolvedWorldAmbient,
} from '../ambientDesign';
import type {
  BoulevardSection,
  WorldAnimal,
  WorldCompiledCave,
  WorldCompiledPoi,
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldLightEnclosure,
  WorldLivingState,
  WorldRiver,
  WorldScatterInstance,
  WorldStructureRef,
  WorldWaterfall,
  WorldWeatherPresetSpec,
} from '../contract';
import { resolveTreeAsset } from '../flora';
import { placedBox, placementWorldPoint } from '../footprint';
import { worldChunkIndex, worldChunkOrigin, worldGridIndex } from '../walkability';
import { type EnclosureIndex, indexEnclosures } from './clearance';
import { collectShorePaths, type ShoreMasks } from './lanes';
import type { LitBuilding } from './contract';
import { clamp01, compareText, round2 } from '@ashfox/internal-contracts';

interface BoundsDraft {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  count: number;
}

const roundPoint = (p: Vec3): Vec3 => [round2(p[0]), round2(p[1]), round2(p[2])];

const chunkKey = (hf: WorldHeightfield, x: number, z: number): string =>
  `${worldChunkIndex(hf, x)}_${worldChunkIndex(hf, z)}`;

const addBoundsPoint = <K>(
  map: Map<K, BoundsDraft>,
  key: K,
  x: number,
  y: number,
  z: number,
): void => {
  const cur = map.get(key);
  if (!cur) {
    map.set(key, { minX: x, minY: y, minZ: z, maxX: x, maxY: y, maxZ: z, count: 1 });
    return;
  }
  cur.minX = Math.min(cur.minX, x);
  cur.minY = Math.min(cur.minY, y);
  cur.minZ = Math.min(cur.minZ, z);
  cur.maxX = Math.max(cur.maxX, x);
  cur.maxY = Math.max(cur.maxY, y);
  cur.maxZ = Math.max(cur.maxZ, z);
  cur.count += 1;
};
type PointXZ = BoulevardSection['from'];

type GradeSample = BoulevardSection['gradeProfile'][number];

type ClipPlane = BedVolume['clipPlanes'][number];

const BED_HEIGHT_M = 10;

const frontagePoint = ([[x0, z0], [x1, z1]]: readonly [PointXZ, PointXZ], t: number): PointXZ => [
  x0 + (x1 - x0) * t,
  z0 + (z1 - z0) * t,
];

const through = ([nx, ny, nz]: Vec3, [x, y, z]: Vec3): ClipPlane => [
  nx,
  ny,
  nz,
  nx * x + ny * y + nz * z,
];

const corridorVolume = (
  { axis: [ax, az], right: [rx, rz], frontage, length }: BoulevardSection,
  start: GradeSample,
  end: GradeSample,
): BedVolume => {
  const [left, right] = frontage.polylines;
  const [lx0, lz0] = frontagePoint(left, start.station / length);
  const [rx0, rz0] = frontagePoint(right, start.station / length);
  const [lx1, lz1] = frontagePoint(left, end.station / length);
  const [rx1, rz1] = frontagePoint(right, end.station / length);
  const slope = (end.y - start.y) / (end.station - start.station);
  const low = (value: number): number => Math.floor(value * 100) / 100;
  const high = (value: number): number => Math.ceil(value * 100) / 100;
  return {
    // These limits pass through the enclosure carver, which rounds to centimetres.
    min: [
      low(Math.min(lx0, rx0, lx1, rx1)),
      low(Math.min(start.y, end.y)),
      low(Math.min(lz0, rz0, lz1, rz1)),
    ],
    max: [
      high(Math.max(lx0, rx0, lx1, rx1)),
      high(Math.max(start.y, end.y) + BED_HEIGHT_M),
      high(Math.max(lz0, rz0, lz1, rz1)),
    ],
    clipPlanes: [
      through([-ax, 0, -az], [lx0, 0, lz0]),
      through([ax, 0, az], [lx1, 0, lz1]),
      through([-rx, 0, -rz], [lx0, 0, lz0]),
      through([rx, 0, rz], [rx0, 0, rz0]),
      through([ax * slope, -1, az * slope], [lx0, start.y, lz0]),
      through([-ax * slope, 1, -az * slope], [lx0, start.y + BED_HEIGHT_M, lz0]),
    ],
  };
};

/** Creates one oriented volume over each linear segment of the compiled grade. */
const boulevardBedVolumes = (boulevard: BoulevardSection): readonly BedVolume[] =>
  boulevard.gradeProfile
    .slice(1)
    .map((end, i) => corridorVolume(boulevard, boulevard.gradeProfile[i]!, end));
interface CollectedEnclosures {
  readonly enclosures: readonly WorldAmbienceEnclosure[];
  readonly firstByBuilding: ReadonlyMap<string, number>;
  readonly spatial: EnclosureIndex;
}

type BedVolume = Pick<WorldAmbienceBed, 'min' | 'max' | 'clipPlanes'>;

interface Aabb3 {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface EnclosureDraft {
  readonly id: string;
  readonly min: Vec3;
  readonly max: Vec3;
  readonly space: AmbienceAcousticSpace;
  readonly openness: number;
  readonly buildingKey?: string;
}

const CLEARANCE_M = 0.1;

const MIN_BED_SPAN_M = 3;

const MAX_CARVED_STRIPS = 4;

const MAX_WORK_PIECES = 24;

const roundBox = (min: Vec3, max: Vec3): Aabb3 => ({
  min: [round2(min[0]), round2(min[1]), round2(min[2])],
  max: [round2(max[0]), round2(max[1]), round2(max[2])],
});

const openingWallArea = (op: StructureOpeningMeta): number => {
  const dx = Math.abs(op.to[0] - op.from[0]) + 1;
  const dy = Math.abs(op.to[1] - op.from[1]) + 1;
  const dz = Math.abs(op.to[2] - op.from[2]) + 1;
  const width = op.wall === 'north' || op.wall === 'south' ? dx : dz;
  return Math.max(1, width) * Math.max(1, dy);
};

const roomOpenness = (room: StructureRoomMeta, openArea: number): number => {
  const w = Math.max(1, room.to[0] - room.from[0] + 1);
  const h = Math.max(1, room.to[1] - room.from[1] + 1);
  const d = Math.max(1, room.to[2] - room.from[2] + 1);
  const wallArea = 2 * (w + d) * h;
  return round2(clamp01(openArea / Math.max(1, wallArea)));
};

const roomWorldBox = (building: LitBuilding, room: StructureRoomMeta): Aabb3 => {
  const [dx, dy, dz] = structureFrameOffset(building.grid);
  const box = placedBox(building.placement, {
    from: [room.from[0] + dx, room.from[1] + dy, room.from[2] + dz],
    to: [room.to[0] + 1 + dx, room.to[1] + 1 + dy, room.to[2] + 1 + dz],
  });
  return roundBox(box.min, box.max);
};

const gridAcoustics = (grid: StructureGrid) => {
  const areas = new Map<string, number>();
  const enclosed = grid.rooms.filter((room) => room.enclosed);
  const names = new Set(enclosed.map((room) => room.name));
  const links: [string, string][] = [];
  for (const op of grid.openings) {
    if (op.connectsRooms) {
      const [a, b] = op.connectsRooms;
      if (a !== b && names.has(a) && names.has(b)) links.push([a, b]);
      continue;
    }
    const factor = op.kind === 'window' || op.kind === 'bay_window' ? 0.35 : 0.75;
    areas.set(op.room, (areas.get(op.room) ?? 0) + openingWallArea(op) * factor);
  }
  const rooms = enclosed.map((room) => ({
    room,
    openness: roomOpenness(room, areas.get(room.name) ?? 0),
  }));
  return { rooms, links };
};

const collectBuildingDrafts = (
  settlements: readonly WorldCompiledSettlement[],
  buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>,
  drafts: EnclosureDraft[],
  edges: [string, string][],
): void => {
  const byGrid = new Map<StructureGrid, ReturnType<typeof gridAcoustics>>();
  for (const s of settlements) {
    for (const b of buildingsBySettlement.get(s.name) ?? []) {
      const buildingKey = `${s.name}/${b.placement.alias}`;
      const local = byGrid.get(b.grid) ?? gridAcoustics(b.grid);
      byGrid.set(b.grid, local);
      const idOf = (name: string) => `${buildingKey}/${name}`;
      for (const { room, openness } of local.rooms) {
        drafts.push({
          id: idOf(room.name),
          ...roomWorldBox(b, room),
          space: room.acousticSpace,
          openness,
          buildingKey,
        });
      }
      for (const [from, to] of local.links) edges.push([idOf(from), idOf(to)]);
    }
  }
};

const collectCaveDrafts = (
  caves: readonly WorldCompiledCave[],
  drafts: EnclosureDraft[],
  edges: [string, string][],
): void => {
  for (const cave of caves) {
    if (cave.chambers.length > 0) {
      let prevId: string | undefined;
      for (const ch of cave.chambers) {
        const id = `cave/${cave.name}/${ch.id}`;
        const box = roundBox(
          [ch.center[0] - ch.rx, ch.center[1], ch.center[2] - ch.rz],
          [ch.center[0] + ch.rx, ch.center[1] + ch.height, ch.center[2] + ch.rz],
        );
        drafts.push({
          id,
          min: box.min,
          max: box.max,
          space: 'stone_hall',
          openness: round2(clamp01(ch.skylight * 0.6)),
        });
        if (prevId) edges.push([prevId, id]);
        prevId = id;
      }
      continue;
    }
    if (cave.segments.length === 0) continue;
    let [minX, minY, minZ] = [Infinity, Infinity, Infinity];
    let [maxX, maxY, maxZ] = [-Infinity, -Infinity, -Infinity];
    for (const seg of cave.segments) {
      minX = Math.min(minX, seg.center[0] - seg.radius);
      maxX = Math.max(maxX, seg.center[0] + seg.radius);
      minY = Math.min(minY, seg.floorY);
      maxY = Math.max(maxY, seg.ceilingY);
      minZ = Math.min(minZ, seg.center[2] - seg.radius);
      maxZ = Math.max(maxZ, seg.center[2] + seg.radius);
    }
    const box = roundBox([minX, minY, minZ], [maxX, maxY, maxZ]);
    drafts.push({
      id: `cave/${cave.name}/tunnel`,
      min: box.min,
      max: box.max,
      space: 'stone_hall',
      openness: round2(clamp01(cave.portals.length / Math.max(4, cave.segments.length))),
    });
  }
};

/** Collects sorted indoor acoustic enclosures from compiled structure rooms and caves. */
const collectAmbienceEnclosures = (
  settlements: readonly WorldCompiledSettlement[],
  buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>,
  caves: readonly WorldCompiledCave[],
): CollectedEnclosures => {
  const drafts: EnclosureDraft[] = [];
  const edges: [string, string][] = [];
  collectBuildingDrafts(settlements, buildingsBySettlement, drafts, edges);
  collectCaveDrafts(caves, drafts, edges);
  drafts.sort((a, b) => compareText(a.id, b.id));

  const indexByRoomKey = new Map<string, number>();
  drafts.forEach((d, i) => indexByRoomKey.set(d.id, i));
  const adjSets = drafts.map(() => new Set<number>());
  for (const [aId, bId] of edges) {
    const a = indexByRoomKey.get(aId);
    const b = indexByRoomKey.get(bId);
    if (a === undefined || b === undefined || a === b) continue;
    adjSets[a]!.add(b);
    adjSets[b]!.add(a);
  }

  const enclosures: WorldAmbienceEnclosure[] = [];
  const firstByBuilding = new Map<string, number>();
  drafts.forEach((d, i) => {
    const enclosure: WorldAmbienceEnclosure = Object.freeze({
      id: d.id,
      min: d.min,
      max: d.max,
      space: d.space,
      openness: d.openness,
      adjacent: Object.freeze([...adjSets[i]!].sort((x, y) => x - y)),
    });
    enclosures.push(enclosure);
    if (d.buildingKey && !firstByBuilding.has(d.buildingKey)) firstByBuilding.set(d.buildingKey, i);
  });
  return { enclosures, firstByBuilding, spatial: indexEnclosures(enclosures) };
};

const boxVolume = (min: Vec3, max: Vec3): number =>
  (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]);

/** Returns the smallest enclosure index containing `point`, or `-1` when outdoors. */
const enclosureIndexAt = (enclosures: EnclosureIndex, [x, y, z]: Vec3): number => {
  let best = -1;
  let bestVol = Infinity;
  for (const {
    order: i,
    value: { min, max },
  } of enclosures.at(x, z) ?? []) {
    if (x < min[0] || x > max[0] || y < min[1] || y > max[1] || z < min[2] || z > max[2]) continue;
    const vol = boxVolume(min, max);
    if (vol < bestVol) {
      bestVol = vol;
      best = i;
    }
  }
  return best;
};

const boxesOverlap = (a: Aabb3, b: Aabb3, margin = CLEARANCE_M): boolean =>
  a.min[0] <= b.max[0] + margin &&
  a.max[0] >= b.min[0] - margin &&
  a.min[1] <= b.max[1] + margin &&
  a.max[1] >= b.min[1] - margin &&
  a.min[2] <= b.max[2] + margin &&
  a.max[2] >= b.min[2] - margin;

const subtractBoxXZ = (box: Aabb3, cut: Aabb3, minSpan: number): readonly Aabb3[] => {
  if (!boxesOverlap(box, cut)) return [box];
  const [x0, y0, z0] = box.min;
  const [x1, y1, z1] = box.max;
  const cx0 = Math.max(x0, round2(cut.min[0] - CLEARANCE_M));
  const cx1 = Math.min(x1, round2(cut.max[0] + CLEARANCE_M));
  const cz0 = Math.max(z0, round2(cut.min[2] - CLEARANCE_M));
  const cz1 = Math.min(z1, round2(cut.max[2] + CLEARANCE_M));
  const strips: Aabb3[] = [];
  const push = (ax0: number, az0: number, ax1: number, az1: number): void => {
    const span = Math.min(ax1 - ax0, az1 - az0);
    if (span > 0 && span >= minSpan) {
      strips.push(roundBox([ax0, y0, az0], [ax1, y1, az1]));
    }
  };
  push(x0, z0, cx0, z1);
  push(cx1, z0, x1, z1);
  push(cx0, z0, cx1, cz0);
  push(cx0, cz1, cx1, z1);
  return strips;
};

const boxAreaXZ = (b: Aabb3): number => (b.max[0] - b.min[0]) * (b.max[2] - b.min[2]);

const compareCarvedPieces = (a: Aabb3, b: Aabb3): number =>
  boxAreaXZ(b) - boxAreaXZ(a) || a.min[0] - b.min[0] || a.min[2] - b.min[2];

/**
 * Carves an outdoor ambience bed AABB around every intersecting indoor enclosure so outdoor
 * `beds[]` never overlap any `enclosures[]` volume while preserving open courtyards/plazas.
 */
const carveBedAgainstEnclosures = (
  { min, max, clipPlanes }: BedVolume,
  enclosures: EnclosureIndex,
): readonly Aabb3[] => {
  const source = roundBox(min, max);
  const hits = enclosures
    .query({
      minX: source.min[0] - CLEARANCE_M,
      maxX: source.max[0] + CLEARANCE_M,
      minZ: source.min[2] - CLEARANCE_M,
      maxZ: source.max[2] + CLEARANCE_M,
    })
    .filter((e) => boxesOverlap(source, e));
  if (hits.length === 0) return [source];

  // Clip planes partition a continuous bed. Pruning its individual AABBs can create gaps.
  const isBoxBed = clipPlanes.length === 0;
  const minSpan = isBoxBed ? MIN_BED_SPAN_M : 0;
  let pieces: Aabb3[] = [source];
  for (const cut of hits) {
    const next: Aabb3[] = [];
    for (const p of pieces) next.push(...subtractBoxXZ(p, cut, minSpan));
    if (next.length === 0) return [];
    if (isBoxBed && next.length > MAX_WORK_PIECES) {
      next.sort(compareCarvedPieces);
      next.length = MAX_WORK_PIECES;
    }
    pieces = next;
  }
  const clean = pieces.filter((p) => hits.every((e) => !boxesOverlap(p, e, 0)));
  clean.sort(compareCarvedPieces);
  return isBoxBed ? clean.slice(0, MAX_CARVED_STRIPS) : clean;
};
const RIVER_SAMPLE_STEP_M = 16;

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const simplifyRiver = (points: readonly Vec3[]): readonly Vec3[] => {
  const out = [roundPoint(points[0]!)];
  let last = points[0]!;
  for (const point of points.slice(1, -1)) {
    if (Math.hypot(point[0] - last[0], point[2] - last[2]) < RIVER_SAMPLE_STEP_M) continue;
    out.push(roundPoint(point));
    last = point;
  }
  out.push(roundPoint(points[points.length - 1]!));
  return out;
};

const pathBounds = (points: readonly Vec3[]): { min: Vec3; max: Vec3 } => {
  const min: [number, number, number] = [...points[0]!];
  const max: [number, number, number] = [...min];
  for (const p of points) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], p[axis]);
      max[axis] = Math.max(max[axis], p[axis]);
    }
  }
  return { min, max };
};

const emitPath = (
  rule: AmbienceWaterRule,
  ambience: ResolvedWorldAmbience,
  points: readonly Vec3[],
  seed: string,
  gainScale: number,
): WorldAmbienceEmitter => {
  const fields = {
    preset: rule.preset,
    gainScale,
    seed,
    stageMask: ambience.presets[rule.preset].stageMask,
    enclosure: -1,
  };
  if (rule.shape === 'polyline') return { ...fields, shape: 'polyline', points };
  if (rule.shape === 'box') return { ...fields, shape: 'box', ...pathBounds(points) };
  return { ...fields, shape: 'point', position: points[Math.floor(points.length / 2)]! };
};

const waterfallEmitter = (
  wf: WorldWaterfall,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
): WorldAmbienceEmitter => {
  const rule = ambience.waterRules.waterfall;
  const seed = `water_waterfall_${wf.id}`;
  const gainScale = round2(clamp(0.85 + wf.drop * 0.05, 0.85, 1.75));
  if (rule.shape !== 'point') {
    return emitPath(rule, ambience, [roundPoint(wf.top), roundPoint(wf.bottom)], seed, gainScale);
  }
  const position = roundPoint([
    (wf.top[0] + wf.bottom[0]) * 0.5,
    wf.bottom[1] + Math.min(2, wf.drop * 0.35),
    (wf.top[2] + wf.bottom[2]) * 0.5,
  ]);
  return {
    preset: rule.preset,
    shape: 'point',
    position,
    gainScale,
    seed,
    stageMask: ambience.presets[rule.preset].stageMask,
    enclosure: enclosureIndexAt(enclosures, position),
  };
};

/** Resolves water ambience geometry from river paths, falls, and the hydrology shoreline masks. */
const collectWaterAmbienceEmitters = (
  hf: WorldHeightfield,
  rivers: readonly WorldRiver[],
  waterfalls: readonly WorldWaterfall[],
  shoreMasks: ShoreMasks,
  enclosures: EnclosureIndex,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const { riverHighFlow, riverLowFlow } = ambience.waterRules;
  for (const river of rivers) {
    if (river.points.length < 2) continue;
    const rule = river.maxFlow >= riverHighFlow.minFlow ? riverHighFlow : riverLowFlow;
    const points = rule.shape === 'polyline' ? simplifyRiver(river.points) : river.points;
    out.push(
      emitPath(
        rule,
        ambience,
        points,
        `water_river_${river.id}`,
        round2(clamp(0.75 + river.width * 0.05, 0.75, 1.45)),
      ),
    );
  }
  for (const wf of waterfalls) out.push(waterfallEmitter(wf, ambience, enclosures));
  for (const { kind, points, seed } of collectShorePaths(hf, shoreMasks)) {
    out.push(emitPath(ambience.waterRules[kind], ambience, points, seed, 1));
  }
};
const SAMPLES_PER_AXIS = 8;

const MIN_BIOME_SAMPLES = 6;

const HIGHLAND_DELTA_M = 18;

const MAX_PRESET_WIND_SPEED = Math.max(
  ...Object.values(environment.profiles).map(({ windSpeed }) => windSpeed),
);

const boxBedVolume = (min: Vec3, max: Vec3): BedVolume => ({ min, max, clipPlanes: [] });

const emitCarvedBed = (
  preset: AmbiencePresetId,
  region: string,
  volume: BedVolume,
  gainScale: number,
  stageMask: number,
  seedPrefix: string,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  emitPieces(
    preset,
    region,
    volume,
    gainScale,
    stageMask,
    seedPrefix,
    carveBedAgainstEnclosures(volume, enclosures),
    out,
  );
};

const emitPieces = (
  preset: AmbiencePresetId,
  region: string,
  volume: BedVolume,
  gainScale: number,
  stageMask: number,
  seedPrefix: string,
  pieces: ReturnType<typeof carveBedAgainstEnclosures>,
  out: WorldAmbienceBed[],
): void => {
  pieces.forEach((box, i) => {
    out.push({
      preset,
      region,
      min: box.min,
      max: box.max,
      clipPlanes: volume.clipPlanes,
      gainScale,
      stageMask,
      seed: pieces.length === 1 ? seedPrefix : `${seedPrefix}_${i}`,
    });
  });
};

const sampleChunkAudioBiomes = (
  hf: WorldHeightfield,
  cx: number,
  cz: number,
  origin: number,
  step: number,
  ambience: ResolvedWorldAmbience,
  hasHighland: boolean,
): Map<string, BoundsDraft> => {
  const drafts = new Map<string, BoundsDraft>();
  const z0 = worldChunkOrigin(hf, cz);
  const x0 = worldChunkOrigin(hf, cx);
  for (let iz = 0; iz < SAMPLES_PER_AXIS; iz += 1) {
    const wz = z0 + (iz + 0.5) * step;
    const row = worldGridIndex(hf, wz, origin) * hf.gridSize;
    for (let ix = 0; ix < SAMPLES_PER_AXIS; ix += 1) {
      const wx = x0 + (ix + 0.5) * step;
      const idx = row + worldGridIndex(hf, wx, origin);
      const biome = hf.biomeProfiles[hf.biomes[idx]!]!.id;
      const h = hf.heights[idx]!;
      if (ambience.biomeRules[biome]) addBoundsPoint(drafts, biome, wx, h, wz);
      if (hasHighland && h >= hf.seaLevel + HIGHLAND_DELTA_M) {
        addBoundsPoint(drafts, '__highland__', wx, h, wz);
      }
    }
  }
  return drafts;
};

const emitChunkAudioBeds = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<string, BoundsDraft>,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const highlandEntries = ambience.areaKindRules.open_highland ?? [];
  for (const [biomeKey, b] of drafts) {
    if (b.count < MIN_BIOME_SAMPLES) continue;
    const entries =
      biomeKey === '__highland__' ? highlandEntries : (ambience.biomeRules[biomeKey] ?? []);
    const region = biomeKey === '__highland__' ? 'open_highland' : biomeKey;
    for (const entry of entries) {
      emitCarvedBed(
        entry.preset,
        region,
        boxBedVolume(
          [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
          [Math.round(b.maxX), Math.round(b.maxY + 12), Math.round(b.maxZ)],
        ),
        1,
        entry.stageMask,
        `bed_${cx}_${cz}_${region}_${entry.preset}`,
        enclosures,
        out,
      );
    }
  }
};

/** Collects carved outdoor biome and highland beds from `AreaRules`. */
const collectBiomeAndHighlandBeds = (
  hf: WorldHeightfield,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  const hasHighland = (ambience.areaKindRules.open_highland?.length ?? 0) > 0;
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      const drafts = sampleChunkAudioBiomes(hf, cx, cz, origin, step, ambience, hasHighland);
      emitChunkAudioBeds(cx, cz, drafts, ambience, enclosures, out);
    }
  }
};

const emitSquareAreaBeds = (
  entries: readonly { readonly preset: AmbiencePresetId; readonly stageMask: number }[],
  region: string,
  seedPrefix: string,
  cx: number,
  y0: number,
  cz: number,
  r: number,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  for (const entry of entries) {
    emitCarvedBed(
      entry.preset,
      region,
      boxBedVolume(
        [Math.round(cx - r), Math.round(y0), Math.round(cz - r)],
        [Math.round(cx + r), Math.round(y0 + 10), Math.round(cz + r)],
      ),
      1,
      entry.stageMask,
      `${seedPrefix}_${entry.preset}`,
      enclosures,
      out,
    );
  }
};

const emitOneSettlementBeds = (
  s: WorldCompiledSettlement,
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const tag = s.theme?.tag ?? '';
  const v = s.village;
  const isModern = ambience.layout.broad.some((candidate) => candidate === tag);
  const hasPlaza = Boolean(v?.props.some((p) => ambience.layout.plazas.includes(p.kind)));
  const [cx, cz] = v ? v.plazaCenter : s.at;
  const y0 = v ? v.plazaElevation : s.padElevation;
  if (hasPlaza && v) {
    emitSquareAreaBeds(
      ambience.areaKindRules.plaza ?? [],
      `plaza:${s.name}`,
      `bed_plaza_${s.name}`,
      cx,
      y0,
      cz,
      Math.max(6, v.plazaRadius + 6),
      enclosures,
      out,
    );
  }
  const entries = ambience.settlementKindRules[tag] ?? [];
  if (entries.length === 0 || (!isModern && !hasPlaza)) return;
  const r = isModern ? Math.max(12, s.radius * 0.75) : Math.max(8, (v?.plazaRadius ?? 6) + 10);
  emitSquareAreaBeds(
    entries,
    `settlement:${s.name}`,
    `bed_settlement_${s.name}`,
    cx,
    y0,
    cz,
    r,
    enclosures,
    out,
  );
};

/** Collects carved outdoor plaza and settlement beds from `AreaRules`. */
const collectSettlementBeds = (
  settlements: readonly WorldCompiledSettlement[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  for (const s of settlements) emitOneSettlementBeds(s, ambience, enclosures, out);
};

/** Collects carved beds over authored boulevard corridors. */
const collectBoulevardBeds = (
  boulevards: readonly BoulevardSection[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const entries = ambience.areaKindRules.boulevard ?? [];
  if (entries.length === 0) return;
  for (const boulevard of boulevards) {
    boulevardBedVolumes(boulevard).forEach((volume, segment) => {
      for (const { preset, stageMask } of entries) {
        emitCarvedBed(
          preset,
          `boulevard:${boulevard.name}`,
          volume,
          1,
          stageMask,
          `bed_boulevard_${boulevard.name}_${preset}_${segment}`,
          enclosures,
          out,
        );
      }
    });
  }
};

const weatherBedScales = (
  weatherPresets: readonly WorldWeatherPresetSpec[],
): ReadonlyMap<string, number> => {
  const scales = new Map<string, number>();
  for (const weather of weatherPresets) {
    scales.set(weather.preset, Math.max(scales.get(weather.preset) ?? 0, weather.precipIntensity));
    scales.set(
      'wind',
      Math.max(scales.get('wind') ?? 0, Math.min(weather.windSpeed / MAX_PRESET_WIND_SPEED, 1)),
    );
  }
  return scales;
};

const weatherLayers = (
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambience: ResolvedWorldAmbience,
) =>
  Array.from(weatherBedScales(weatherPresets)).flatMap(([condition, scale]) => {
    const preset = ambience.weatherRules[condition];
    const gainScale = round2(scale);
    if (!preset || gainScale <= 0) return [];
    const stageMask = ambience.presets[preset].stageMask;
    return [
      {
        preset,
        region: ambienceWeatherRegion(condition),
        gainScale,
        stageMask,
        seed: `bed_weather_${condition}`,
      },
    ];
  });

/** Collects carved outdoor weather beds from `WeatherRules`. */
const collectWeatherBeds = (
  hf: WorldHeightfield,
  weatherPresets: readonly WorldWeatherPresetSpec[],
  ambience: ResolvedWorldAmbience,
  enclosures: EnclosureIndex,
  out: WorldAmbienceBed[],
): void => {
  const layers = weatherLayers(weatherPresets, ambience);
  if (!layers.length) return;
  const low = worldChunkOrigin(hf, 0);
  const bottom = Math.round(hf.seaLevel);
  const top = Math.round(hf.heightMax + 24);
  if (enclosures.size === 0) {
    const high = worldChunkOrigin(hf, hf.chunksPerAxis);
    for (const { preset, region, gainScale, stageMask, seed } of layers) {
      out.push({
        preset,
        region,
        ...boxBedVolume([low, bottom, low], [high, top, high]),
        gainScale,
        stageMask,
        seed: `${seed}_${preset}`,
      });
    }
    return;
  }
  for (let cz = 0; cz < hf.chunksPerAxis; cz++) {
    const z = worldChunkOrigin(hf, cz);
    for (let cx = 0; cx < hf.chunksPerAxis; cx++) {
      const x = worldChunkOrigin(hf, cx);
      const volume = boxBedVolume([x, bottom, z], [x + hf.chunkSize, top, z + hf.chunkSize]);
      const pieces = carveBedAgainstEnclosures(volume, enclosures);
      for (const { preset, region, gainScale, stageMask, seed } of layers) {
        emitPieces(
          preset,
          region,
          volume,
          gainScale,
          stageMask,
          `${seed}_${cx}_${cz}`,
          pieces,
          out,
        );
      }
    }
  }
};
interface AmbienceCollectInput {
  readonly ambience: ResolvedWorldAmbience;
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly boulevards: readonly BoulevardSection[];
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly pois: readonly WorldCompiledPoi[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly rivers: readonly WorldRiver[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly shoreMasks: ShoreMasks;
  readonly caves: readonly WorldCompiledCave[];
  readonly animals: readonly WorldAnimal[];
  readonly weatherPresets: readonly WorldWeatherPresetSpec[];
}

type PropPose = Pick<WorldCompiledPoi, 'asset' | 'position' | 'facingDeg' | 'scale'> & {
  readonly stretchX?: number;
};

const MAX_AUDIO_EMITTERS_PER_CHUNK = 24;

const isReverbSpace = (space: string): space is AmbienceReverbSpace =>
  (AMBIENCE_REVERB_SPACES as readonly string[]).includes(space);

const pushPropAudio = (
  prop: PropPose,
  key: string,
  enclosures: EnclosureIndex,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  for (const rule of ambience.propRules[prop.asset] ?? []) {
    const [x, y, z] = rule.offset;
    const pos = placementWorldPoint(prop, [
      x * prop.scale * (prop.stretchX ?? 1),
      y * prop.scale,
      z * prop.scale,
    ]);
    out.push({
      preset: rule.preset,
      shape: 'point',
      position: pos,
      gainScale: 1,
      seed: `prop_${key}_${rule.preset}`,
      stageMask: ambience.presets[rule.preset].stageMask,
      enclosure: enclosureIndexAt(enclosures, pos),
    });
  }
};

const collectPropAudio = (
  input: AmbienceCollectInput,
  enclosures: EnclosureIndex,
  out: WorldAmbienceEmitter[],
): void => {
  for (const s of input.settlements) {
    for (const prop of s.village?.props ?? []) {
      pushPropAudio(prop, `${s.name}_${prop.id}`, enclosures, input.ambience, out);
    }
  }
  for (const poi of input.pois) {
    pushPropAudio(poi, `poi_${poi.name}`, enclosures, input.ambience, out);
  }
  input.scatters.forEach((prop, i) => {
    if (!input.ambience.propRules[prop.asset]) return;
    pushPropAudio(
      { ...prop, facingDeg: (prop.rotationY * 180) / Math.PI },
      `scatter_${prop.scatterName}_${i}`,
      enclosures,
      input.ambience,
      out,
    );
  });
};

const emitBuildingAndHearth = (
  settlementName: string,
  b: LitBuilding,
  collected: CollectedEnclosures,
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const { spatial, firstByBuilding } = collected;
  const buildingKey = `${settlementName}/${b.placement.alias}`;
  const first = firstByBuilding.get(buildingKey) ?? -1;
  const room = collected.enclosures[first];
  const sound = ambience.layout.buildings.find((rule) =>
    tagMatcher(rule.query)(b.placement.building?.tags ?? []),
  );
  const buildingPreset = sound?.preset;
  const fire = b.lights.find((l) => ambience.lightPresets[l.kind]);
  const emitHearth = fire && !sound?.exclusive && ambience.lightPresets[fire.kind];
  if (!buildingPreset && !emitHearth) return;
  const anchor: Vec3 = fire
    ? placementWorldPoint(b.placement, fire.position)
    : room
      ? [
          (room.min[0] + room.max[0]) * 0.5,
          (room.min[1] + room.max[1]) * 0.5,
          (room.min[2] + room.max[2]) * 0.5,
        ]
      : placementWorldPoint(b.placement, [0, 1.6, 0]);
  const enc = enclosureIndexAt(spatial, anchor);
  const enclosure = enc >= 0 ? enc : first;
  if (buildingPreset) {
    out.push({
      preset: buildingPreset,
      shape: 'point',
      position: anchor,
      gainScale: 1,
      seed: `role_${settlementName}_${b.placement.alias}_${buildingPreset}`,
      stageMask: ambience.presets[buildingPreset].stageMask,
      enclosure,
    });
  }
  if (emitHearth) {
    out.push({
      preset: emitHearth,
      shape: 'point',
      position: anchor,
      gainScale: 1,
      seed: `hearth_${settlementName}_${b.placement.alias}`,
      stageMask: ambience.presets[emitHearth].stageMask,
      enclosure,
    });
  }
};

const collectRoomAndRoleAudio = (
  input: AmbienceCollectInput,
  collected: CollectedEnclosures,
  out: WorldAmbienceEmitter[],
): void => {
  const { ambience, settlements, buildingsBySettlement } = input;
  for (const [index, room] of collected.enclosures.entries()) {
    const tonePreset = ambience.structureSpaceRules[room.space];
    if (!tonePreset) continue;
    out.push({
      preset: tonePreset,
      shape: 'box',
      min: room.min,
      max: room.max,
      gainScale: 1,
      seed: `room_${room.id}`,
      stageMask: ambience.presets[tonePreset].stageMask,
      enclosure: index,
    });
  }
  for (const s of settlements) {
    for (const b of buildingsBySettlement.get(s.name) ?? []) {
      emitBuildingAndHearth(s.name, b, collected, ambience, out);
    }
  }
};

const collectFarmyardAudio = (
  animals: readonly WorldAnimal[],
  ambience: ResolvedWorldAmbience,
  out: WorldAmbienceEmitter[],
): void => {
  const rules = ambience.areaKindRules.farmyard ?? [];
  if (rules.length === 0) return;
  const byYard = new Map<string, Vec3[]>();
  for (const a of animals) {
    const key = `${a.settlement}/${a.yard}`;
    const list = byYard.get(key) ?? [];
    list.push(a.loops[0]!.points[0]!);
    byYard.set(key, list);
  }
  for (const [key, pts] of byYard) {
    const mean = (axis: 0 | 1 | 2): number => pts.reduce((acc, p) => acc + p[axis], 0) / pts.length;
    const position = roundPoint([mean(0), mean(1) + 0.5, mean(2)]);
    for (const { preset, stageMask } of rules) {
      out.push({
        preset,
        stageMask,
        position,
        shape: 'point',
        gainScale: 1,
        seed: `farm_${key}_${preset}`,
        enclosure: -1,
      });
    }
  }
};

const audioAnchor = (e: WorldAmbienceEmitter): Vec3 =>
  e.shape === 'point'
    ? e.position
    : e.shape === 'box'
      ? [(e.min[0] + e.max[0]) * 0.5, (e.min[1] + e.max[1]) * 0.5, (e.min[2] + e.max[2]) * 0.5]
      : e.points[0]!;

const compareAudioEmitters = (a: WorldAmbienceEmitter, b: WorldAmbienceEmitter): number => {
  const pa = a.enclosure >= 0 ? 0 : a.shape === 'polyline' ? 1 : 2;
  const pb = b.enclosure >= 0 ? 0 : b.shape === 'polyline' ? 1 : 2;
  if (pa !== pb) return pa - pb;
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const [ax, ay, az] = audioAnchor(a);
  const [bx, by, bz] = audioAnchor(b);
  return ax - bx || az - bz || ay - by || compareText(a.seed, b.seed);
};

const compareBeds = (a: WorldAmbienceBed, b: WorldAmbienceBed): number =>
  compareText(a.preset, b.preset) ||
  compareText(a.region, b.region) ||
  a.min[0] - b.min[0] ||
  a.min[2] - b.min[2] ||
  compareText(a.seed, b.seed);

const capAudioPerChunk = (
  hf: WorldHeightfield,
  sorted: readonly WorldAmbienceEmitter[],
): readonly WorldAmbienceEmitter[] => {
  const counts = new Map<string, number>();
  const kept: WorldAmbienceEmitter[] = [];
  for (const e of sorted) {
    const [x, , z] = audioAnchor(e);
    const key = chunkKey(hf, x, z);
    const count = counts.get(key) ?? 0;
    if (e.enclosure < 0 && e.shape === 'point' && count >= MAX_AUDIO_EMITTERS_PER_CHUNK) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

/**
 * Collects the closed declarative `WorldAmbienceWire` section from resolved `std/core/ambience`
 * presets/rules, compiled structure rooms, hydrology, settlements, props, and weather.
 */
/** Collects deterministic, fail-closed world audio ambience emitters, enclosures, beds, and presets. */
export const collectWorldAmbience = (input: AmbienceCollectInput): WorldAmbienceWire => {
  const collected = collectAmbienceEnclosures(
    input.settlements,
    input.buildingsBySettlement,
    input.caves,
  );
  const emitters: WorldAmbienceEmitter[] = [];
  collectWaterAmbienceEmitters(
    input.heightfield,
    input.rivers,
    input.waterfalls,
    input.shoreMasks,
    collected.spatial,
    input.ambience,
    emitters,
  );
  collectRoomAndRoleAudio(input, collected, emitters);
  collectPropAudio(input, collected.spatial, emitters);
  collectFarmyardAudio(input.animals, input.ambience, emitters);
  emitters.sort(compareAudioEmitters);
  const cappedEmitters = capAudioPerChunk(input.heightfield, emitters);

  const beds: WorldAmbienceBed[] = [];
  collectBiomeAndHighlandBeds(input.heightfield, input.ambience, collected.spatial, beds);
  collectSettlementBeds(input.settlements, input.ambience, collected.spatial, beds);
  collectBoulevardBeds(input.boulevards, input.ambience, collected.spatial, beds);
  collectWeatherBeds(
    input.heightfield,
    input.weatherPresets,
    input.ambience,
    collected.spatial,
    beds,
  );
  beds.sort(compareBeds);

  const usedPresets = new Set<AmbiencePresetId>();
  for (const e of cappedEmitters) usedPresets.add(e.preset);
  for (const b of beds) usedPresets.add(b.preset);
  const presets: Record<AmbiencePresetId, WorldAmbiencePresetWire> = {};
  for (const id of [...usedPresets].sort(compareText)) {
    presets[id] = {
      layers: input.ambience.presets[id].layers.map(projectAmbienceLayerWire),
    };
  }

  const reverb: Partial<Record<AmbienceReverbSpace, string>> = {};
  for (const enc of collected.enclosures) {
    if (isReverbSpace(enc.space)) reverb[enc.space] = ambienceReverbAssetId(enc.space);
  }
  const hasReverb = Object.keys(reverb).length > 0;
  return {
    emitters: cappedEmitters,
    enclosures: collected.enclosures,
    beds,
    presets,
    ...(hasReverb ? { reverb } : {}),
  };
};
interface AmbientCollectContext {
  readonly ambient: ResolvedWorldAmbient;
  readonly heightfield: WorldHeightfield;
  readonly settlements: readonly WorldCompiledSettlement[];
  readonly pois: readonly WorldCompiledPoi[];
  readonly scatters: readonly WorldScatterInstance[];
  readonly buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>;
  readonly sunlitRooms: readonly WorldLightEnclosure[];
}

type Grid = NonNullable<WorldStructureRef['grid']>;

type BiomeSample = readonly [coordinate: number, gridIndex: number];

interface Vent {
  readonly at: Vec3;
  readonly radius: number;
}

const FIRE_SPACING_M = 2;

const FLUE_CLEARANCE_M = 0.2;

// Keep regional effects at a stable density as terrain streaming chunks get smaller.
const MIN_AREA_SIZE_M = 64;

const MIN_SHORE_SAMPLES = 4;

const columnTop = (grid: Grid, x: number, z: number): number => {
  let y = grid.size[1] - 1;
  while (y >= 0 && voxelAt(grid, x, y, z) < 1) y -= 1;
  return y;
};

const chimneyVent = (grid: Grid, [tx, ty, tz]: IntVec3): Vent => {
  const inStack = (x: number, z: number): boolean => voxelAt(grid, x, ty, z) > 0;
  const span = (dx: number, dz: number): number => {
    let n = 0;
    while (n < 3 && inStack(tx + dx * (n + 1), tz + dz * (n + 1))) n += 1;
    return n;
  };
  const [west, east, north, south] = [span(-1, 0), span(1, 0), span(0, -1), span(0, 1)];
  let top = ty;
  for (let x = tx - west; x <= tx + east; x += 1) {
    for (let z = tz - north; z <= tz + south; z += 1) top = Math.max(top, columnTop(grid, x, z));
  }
  const [ox, oy, oz] = structureFrameOffset(grid);
  return {
    at: [
      tx + (east - west + 1) * 0.5 + ox,
      top + 1 + FLUE_CLEARANCE_M + oy,
      tz + (south - north + 1) * 0.5 + oz,
    ],
    radius: Math.min(west + east + 1, north + south + 1) * 0.35,
  };
};

const openFireVents = (grid: Grid, fires: readonly PlayableLight[]): readonly Vent[] => {
  const [ox, oy, oz] = structureFrameOffset(grid);
  const vents: Vent[] = [];
  for (const { position: at } of fires) {
    const [x, y, z] = [Math.floor(at[0] - ox), Math.floor(at[1] - oy), Math.floor(at[2] - oz)];
    if (columnTop(grid, x, z) > y) continue;
    if (vents.some((v) => Math.hypot(v.at[0] - at[0], v.at[2] - at[2]) < FIRE_SPACING_M)) continue;
    vents.push({ at: [at[0], at[1] + 0.4, at[2]], radius: 0.35 });
  }
  return vents;
};

const buildingVents = ({ grid }: LitBuilding, fires: readonly PlayableLight[]): readonly Vent[] => {
  if (fires.length === 0) return [];
  return grid.chimneyTops?.map((top) => chimneyVent(grid, top)) ?? openFireVents(grid, fires);
};

const collectChimneyEmitters = (
  settlement: WorldCompiledSettlement,
  buildings: readonly LitBuilding[],
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const preset = ambient.structureChimneyPreset;
  const stageMask = ambient.presets[preset].stageMask;
  for (const b of buildings) {
    const { alias, building } = b.placement;
    const rateScale = tagMatcher(ambient.layout.boosted)(building?.tags ?? [])
      ? ambient.layout.rate
      : 1;
    const fires = b.lights.filter((l) => l.kind === ambient.layout.light);
    const hearthLight = fires[0];
    const lightRef = hearthLight ? `${settlement.name}/${alias}/${hearthLight.id}` : undefined;
    buildingVents(b, fires).forEach(({ at, radius }, i) => {
      const point = {
        shape: 'point' as const,
        position: roundPoint(placementWorldPoint(b.placement, at)),
        rateScale,
        seed: `smoke_${settlement.name}_${alias}_${i + 1}`,
        stageMask,
        ...(lightRef ? { lightRef } : {}),
      };
      out.push(
        ambient.presets[preset].requiresRadius
          ? { ...point, preset, radius: round2(radius) }
          : { ...point, preset },
      );
    });
  }
};

const collectPropEmitters = (
  prop: PropPose,
  key: string,
  lightRef: string | undefined,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
  allowSmoke = false,
): void => {
  for (const { preset, offset } of ambient.propRules[prop.asset] ?? []) {
    if (!allowSmoke && ambient.presets[preset].requiresRadius) continue;
    const [x, y, z] = offset;
    const point = {
      shape: 'point' as const,
      position: roundPoint(
        placementWorldPoint(prop, [
          x * prop.scale * (prop.stretchX ?? 1),
          y * prop.scale,
          z * prop.scale,
        ]),
      ),
      rateScale: 1,
      seed: ambient.presets[preset].requiresRadius ? `smoke_${key}` : `prop_${key}_${preset}`,
      stageMask: ambient.presets[preset].stageMask,
      ...(lightRef && ambient.presets[preset].attachLight ? { lightRef } : {}),
    };
    out.push(
      ambient.presets[preset].requiresRadius
        ? { ...point, preset, radius: 0.35 }
        : { ...point, preset },
    );
  }
};

interface BiomeGroup {
  readonly rule: AmbientAreaRule;
  seed: string;
}

const biomeGroups = (
  hf: WorldHeightfield,
  layout: ResolvedWorldAmbient['layout'],
  byKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
) => {
  const groups = new Map<AmbientAreaRule['preset'], Map<number, BiomeGroup>>();
  const rules = hf.biomeProfiles.map(({ id }) => {
    const kind = layout.terrain.find(([biome]) => biome === id)?.[1];
    const rule = kind && byKind.get(kind);
    if (!rule) return undefined;
    const masks = groups.get(rule.preset) ?? new Map<number, BiomeGroup>();
    const group = masks.get(rule.stageMask) ?? { rule, seed: rule.preset };
    masks.set(rule.stageMask, group);
    groups.set(rule.preset, masks);
    return { dry: layout.dry.includes(rule.kind), group };
  });
  // Keep the original seed for presets that need only one mask.
  for (const [preset, masks] of groups) {
    if (masks.size === 1) continue;
    for (const [mask, group] of masks) group.seed = `${preset}_${mask}`;
  }
  return rules;
};

const sampleChunkBiomes = (
  hf: WorldHeightfield,
  xs: readonly BiomeSample[],
  zs: readonly BiomeSample[],
  rules: ReturnType<typeof biomeGroups>,
): Map<BiomeGroup, BoundsDraft> => {
  const drafts = new Map<BiomeGroup, BoundsDraft>();
  for (const [wz, gz] of zs) {
    const row = gz * hf.gridSize;
    for (const [wx, gx] of xs) {
      const idx = row + gx;
      const sample = rules[hf.biomes[idx]!];
      if (!sample) continue;
      const h = hf.heights[idx]!;
      if (sample.dry && h <= hf.seaLevel + 1) continue;
      addBoundsPoint(drafts, sample.group, wx, h, wz);
    }
  }
  return drafts;
};

const emitChunkBiomeDrafts = (
  cx: number,
  cz: number,
  drafts: ReadonlyMap<BiomeGroup, BoundsDraft>,
  presets: ResolvedWorldAmbient['presets'],
  out: WorldAmbientEmitter[],
): void => {
  for (const [{ rule, seed }, b] of drafts) {
    const { preset, stageMask } = rule;
    const { surface, height: lift } = presets[preset];
    const minSamples = surface ? MIN_SHORE_SAMPLES : MIN_BIOME_SAMPLES;
    if (b.count < minSamples) continue;

    out.push({
      preset,
      shape: surface ? 'surface' : 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY + lift), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `area_${cx}_${cz}_${seed}`,
      stageMask,
    });
  }
};

const collectBiomeAreaEmitters = (
  hf: WorldHeightfield,
  ruleByKind: ReadonlyMap<AmbientAreaKind, AmbientAreaRule>,
  ambient: ResolvedWorldAmbient,
  out: WorldAmbientEmitter[],
): void => {
  const { presets } = ambient;
  const rules = biomeGroups(hf, ambient.layout, ruleByKind);
  const origin = worldChunkOrigin(hf, 0);
  const step = hf.chunkSize / SAMPLES_PER_AXIS;
  const samples = Array.from({ length: hf.chunksPerAxis }, (_, chunk) =>
    Array.from({ length: SAMPLES_PER_AXIS }, (_, i): BiomeSample => {
      const coord = worldChunkOrigin(hf, chunk) + (i + 0.5) * step;
      return [coord, worldGridIndex(hf, coord, origin)];
    }),
  );
  for (let cz = 0; cz < hf.chunksPerAxis; cz += 1) {
    for (let cx = 0; cx < hf.chunksPerAxis; cx += 1) {
      emitChunkBiomeDrafts(
        cx,
        cz,
        sampleChunkBiomes(hf, samples[cx]!, samples[cz]!, rules),
        presets,
        out,
      );
    }
  }
};

const collectSunDustEmitters = (
  hf: WorldHeightfield,
  settlements: readonly WorldCompiledSettlement[],
  sunlitRooms: readonly WorldLightEnclosure[],
  rule: AmbientAreaRule | undefined,
  out: WorldAmbientEmitter[],
): void => {
  if (!rule) return;
  const byChunk = new Map<string, BoundsDraft>();
  const addBox = (min: Vec3, max: Vec3): void => {
    const key = chunkKey(hf, (min[0] + max[0]) * 0.5, (min[2] + max[2]) * 0.5);
    addBoundsPoint(byChunk, key, ...min);
    addBoundsPoint(byChunk, key, ...max);
  };
  for (const room of sunlitRooms) addBox(room.min, room.max);
  for (const s of settlements) {
    const v = s.village;
    if (!v) continue;
    const [px, pz] = v.plazaCenter;
    if (byChunk.has(chunkKey(hf, px, pz))) continue;
    const r = Math.max(4, Math.min(12, v.plazaRadius));
    addBox([px - r, v.plazaElevation, pz - r], [px + r, v.plazaElevation + 5, pz + r]);
  }
  for (const [key, b] of byChunk) {
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: [Math.round(b.minX), Math.round(b.minY), Math.round(b.minZ)],
      max: [Math.round(b.maxX), Math.round(b.maxY), Math.round(b.maxZ)],
      rateScale: 1,
      seed: `dust_${key}`,
      stageMask: rule.stageMask,
    });
  }
};

const emitFlowerRegions = (
  hf: WorldHeightfield,
  flowers: ReadonlyMap<string, BoundsDraft>,
  rule: AmbientAreaRule,
  out: WorldAmbientEmitter[],
): void => {
  for (const [key, b] of flowers) {
    const cx = worldChunkIndex(hf, b.minX);
    const cz = worldChunkIndex(hf, b.minZ);
    const x0 = worldChunkOrigin(hf, cx);
    const z0 = worldChunkOrigin(hf, cz);
    out.push({
      preset: rule.preset,
      shape: 'box',
      min: [
        Math.max(x0, Math.floor(b.minX - 2)),
        Math.floor(b.minY),
        Math.max(z0, Math.floor(b.minZ - 2)),
      ],
      max: [
        Math.min(x0 + hf.chunkSize, Math.ceil(b.maxX + 2)),
        Math.ceil(b.maxY + 6),
        Math.min(z0 + hf.chunkSize, Math.ceil(b.maxZ + 2)),
      ],
      rateScale: 1,
      seed: `petal_${key}`,
      stageMask: rule.stageMask,
    });
  }
};

const collectSettlementEffects = (
  ctx: AmbientCollectContext,
  attach: (prop: PropPose, key: string, lightRef?: string, allowSmoke?: boolean) => void,
  out: WorldAmbientEmitter[],
): void => {
  const { ambient } = ctx;
  for (const s of ctx.settlements) {
    collectChimneyEmitters(s, ctx.buildingsBySettlement.get(s.name) ?? [], ambient, out);
    for (const prop of s.village?.props ?? []) {
      attach(
        prop,
        `${s.name}_${prop.id}`,
        prop.emitsLight ? `light_${s.name}_${prop.id}` : undefined,
        true,
      );
    }
  }
};

const collectPlacedEffects = (
  ctx: AmbientCollectContext,
  rule: AmbientAreaRule | undefined,
  out: WorldAmbientEmitter[],
): void => {
  const { ambient, heightfield: hf } = ctx;
  const flowers = new Map<string, BoundsDraft>();
  const flower = (prop: Pick<PropPose, 'asset' | 'position'>): void => {
    const asset = prop.asset.includes('/')
      ? (resolveTreeAsset(ambient.growth, prop.asset) ?? prop.asset)
      : prop.asset;
    if (!ambient.layout.flowers.includes(asset)) return;
    addBoundsPoint(flowers, chunkKey(hf, prop.position[0], prop.position[2]), ...prop.position);
  };
  const attach = (prop: PropPose, key: string, lightRef?: string, allowSmoke = false): void => {
    collectPropEmitters(prop, key, lightRef, ambient, out, allowSmoke);
    flower(prop);
  };
  collectSettlementEffects(ctx, attach, out);
  for (const poi of ctx.pois) {
    const lit = ambient.fixtures[poi.asset]?.emitsLight;
    attach(poi, `poi_${poi.name}`, lit ? `light_poi_${poi.name}` : undefined);
  }
  ctx.scatters.forEach((prop, i) => {
    flower(prop);
    if (!ambient.propRules[prop.asset]) return;
    collectPropEmitters(
      { ...prop, facingDeg: (prop.rotationY * 180) / Math.PI },
      `scatter_${prop.scatterName}_${i}`,
      undefined,
      ambient,
      out,
    );
  });
  if (rule) emitFlowerRegions(hf, flowers, rule, out);
};

const emitterAnchor = (e: WorldAmbientEmitter): Vec3 =>
  e.shape === 'point'
    ? e.position
    : [(e.min[0] + e.max[0]) * 0.5, (e.min[1] + e.max[1]) * 0.5, (e.min[2] + e.max[2]) * 0.5];

const compareEmitters = (a: WorldAmbientEmitter, b: WorldAmbientEmitter): number => {
  const priority = (e: WorldAmbientEmitter) =>
    e.radius !== undefined ? 0 : e.shape === 'point' ? 1 : 2;
  const pa = priority(a);
  const pb = priority(b);
  if (pa !== pb || pa === 0) return pa - pb;
  const byPreset = compareText(a.preset, b.preset);
  if (byPreset !== 0) return byPreset;
  const [ax, ay, az] = emitterAnchor(a);
  const [bx, by, bz] = emitterAnchor(b);
  return ax - bx || az - bz || ay - by || compareText(a.seed, b.seed);
};

const capPerChunk = (
  hf: WorldHeightfield,
  sorted: readonly WorldAmbientEmitter[],
): readonly WorldAmbientEmitter[] => {
  const counts = new Map<string, number>();
  const kept: WorldAmbientEmitter[] = [];
  for (const e of sorted) {
    const [x, , z] = emitterAnchor(e);
    const key = chunkKey(hf, x, z);
    const count = counts.get(key) ?? 0;
    if (count >= WORLD_AMBIENT_TUNING.maxEmittersPerChunk) continue;
    counts.set(key, count + 1);
    kept.push(e);
  }
  return kept;
};

/** Collects deterministic, chunk-capped visual ambient VFX emitters from resolved rules. */
/** Collects deterministic, chunk-capped visual ambient VFX emitters from resolved rules. */
export const collectAmbientEmitters = (
  ctx: AmbientCollectContext,
): readonly WorldAmbientEmitter[] => {
  const { ambient, heightfield, settlements, sunlitRooms } = ctx;
  const out: WorldAmbientEmitter[] = [];
  const ruleByKind = new Map<AmbientAreaKind, AmbientAreaRule>(
    ambient.areaRules.map((r) => [r.kind, r]),
  );
  const chunksPerAxis = Math.max(
    1,
    Math.min(heightfield.chunksPerAxis, Math.floor(heightfield.size / MIN_AREA_SIZE_M)),
  );
  const regions = { ...heightfield, chunksPerAxis, chunkSize: heightfield.size / chunksPerAxis };
  collectBiomeAreaEmitters(regions, ruleByKind, ambient, out);
  collectSunDustEmitters(regions, settlements, sunlitRooms, ruleByKind.get('sunlit_shaft'), out);
  collectPlacedEffects({ ...ctx, heightfield: regions }, ruleByKind.get('orchard_flower'), out);
  out.sort(compareEmitters);
  return capPerChunk(heightfield, out);
};

/** Projects resolved authored preset fields for emitters and weather presets in a compiled world. */
export const pickWorldAmbientPresets = (
  ambient: ResolvedWorldAmbient,
  emitters: readonly WorldAmbientEmitter[],
  weatherPresets: WorldLivingState['weatherPresets'] = [],
): WorldAmbientPresetMap => {
  const used = new Set<AmbientPresetId>(emitters.map((e) => e.preset));
  for (const w of weatherPresets) {
    if (w.precipIntensity <= 0 || !w.precipPreset) continue;
    used.add(w.precipPreset);
    const impact = weatherResponse(w)?.impact;
    if (impact) used.add(impact);
  }
  const out: Partial<Record<AmbientPresetId, WorldAmbientPreset>> = Object.create(null);
  for (const p of Object.values(ambient.presets)) {
    const { id } = p;
    if (!used.has(id)) continue;

    const rule = effectRules[id];
    const standard =
      rule?.motion?.initSpeedY === p.motion.initSpeedY &&
      rule.motion.spreadSpeed === p.motion.spreadSpeed &&
      rule.requiresRadius === p.requiresRadius &&
      rule.weather === p.weather;
    out[id] = {
      ...(standard
        ? {}
        : {
            ...p.motion,
            requiresRadius: p.requiresRadius,
            ...(p.weather && { condition: p.weather }),
          }),
      spawnRate: p.spawnRate,
      lifetime: p.lifetime,
      sizeStart: p.sizeStart,
      sizeEnd: p.sizeEnd,
      colorStart: p.colorStart,
      colorEnd: p.colorEnd,
      alphaStart: p.alphaStart,
      alphaEnd: p.alphaEnd,
      blend: p.blend,
      buoyancy: p.buoyancy,
      drag: p.drag,
      windCoupling: p.windCoupling,
      curlStrength: p.curlStrength,
      lit: p.lit,
      emissiveGain: p.emissiveGain,
      softFade: p.softFade,
      sprite: p.sprite,
    };
  }
  return out;
};
