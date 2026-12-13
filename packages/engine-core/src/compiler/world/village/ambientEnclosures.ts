import { clamp01, compareText, round2 } from '@ashfox/internal-contracts';
import type {
  AmbienceAcousticSpace,
  WorldAmbienceBed,
  WorldAmbienceEnclosure,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type {
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../structure/contract';
import { structureFrameOffset } from '../../structure/meta/frame';
import type { WorldCompiledCave, WorldCompiledSettlement } from '../contract';
import {
  WorldReachTieredBins,
  type BinEntry,
  type WorldSpatialBins,
  type WorldXzBounds,
} from '../spatialBins';
import { placedBox } from '../lightEnclosure';
import type { LitBuilding } from './ambientShared';

export interface CollectedEnclosures {
  readonly enclosures: readonly WorldAmbienceEnclosure[];
  readonly firstByBuilding: ReadonlyMap<string, number>;
  readonly spatial: EnclosureIndex;
}

export interface EnclosureIndex extends Pick<
  WorldSpatialBins<WorldAmbienceEnclosure>,
  'at' | 'query'
> {
  readonly size: number;
}

const ENCLOSURE_BIN_M = 16;

export const indexEnclosures = (enclosures: readonly WorldAmbienceEnclosure[]): EnclosureIndex => {
  // A cave may dwarf the world. Store its minimum corner once, regardless of its area.
  const bins = new WorldReachTieredBins<BinEntry<WorldAmbienceEnclosure>>(ENCLOSURE_BIN_M);
  enclosures.forEach((value, order) => {
    const { min, max } = value;
    const reach = Math.max(max[0] - min[0], max[2] - min[2]);
    bins.add(min[0], min[2], reach, { order, value });
  });
  const spans = bins.spansFrom(0);
  const candidates = ({ minX, maxX, minZ, maxZ }: WorldXzBounds) =>
    spans
      .flatMap((span) => bins.queryTier(span, { minX: minX - span, maxX, minZ: minZ - span, maxZ }))
      .sort((a, b) => a.order - b.order);
  return {
    size: enclosures.length,
    at: (x, z) => candidates({ minX: x, maxX: x, minZ: z, maxZ: z }),
    query: (bounds) => candidates(bounds).map(({ value }) => value),
  };
};

export type BedVolume = Pick<WorldAmbienceBed, 'min' | 'max' | 'clipPlanes'>;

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
export const collectAmbienceEnclosures = (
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
export const enclosureIndexAt = (enclosures: EnclosureIndex, [x, y, z]: Vec3): number => {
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
export const carveBedAgainstEnclosures = (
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
