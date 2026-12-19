import { clamp01, compareText, round2 } from '@ashfox/internal-contracts';
import type {
  AmbienceAcousticSpace,
  WorldAmbienceBed,
  WorldAmbienceEnclosure,
} from '../../../../../../packages/library/sdk/spec/ambience';
import type { Vec3 } from '../../../model/identity';
import type { StructureGrid, StructureRoomMeta } from '../../structure/contract';
import { structureFrameOffset } from '../../structure/spatial';
import type { WorldCompiledCave, WorldCompiledSettlement } from '../contract';
import { placedBox } from '../lightEnclosure';
import type { LitBuilding } from './ambientShared';
import {
  WorldReachTieredBins,
  type BinEntry,
  type WorldSpatialBins,
  type WorldXzBounds,
} from '../spatialBins';

export interface EnclosureIndex extends Pick<
  WorldSpatialBins<WorldAmbienceEnclosure>,
  'at' | 'query'
> {
  readonly size: number;
}

interface CollectedEnclosures {
  readonly enclosures: readonly WorldAmbienceEnclosure[];
  readonly firstByBuilding: ReadonlyMap<string, number>;
  readonly spatial: EnclosureIndex;
}

export type BedVolume = Pick<WorldAmbienceBed, 'min' | 'max' | 'clipPlanes'>;

interface Aabb3 {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface EnclosureDraft extends Aabb3 {
  readonly id: string;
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

const gridAcoustics = (grid: StructureGrid) => {
  const areas = new Map<string, number>();
  const enclosed = grid.rooms.filter((r) => r.enclosed);
  const names = new Set(enclosed.map((r) => r.name));
  const links: [string, string][] = [];
  for (const op of grid.openings) {
    if (op.connectsRooms) {
      const [a, b] = op.connectsRooms;
      if (a !== b && names.has(a) && names.has(b)) links.push([a, b]);
      continue;
    }
    const width =
      Math.abs(
        op.to[op.wall === 'north' || op.wall === 'south' ? 0 : 2] -
          op.from[op.wall === 'north' || op.wall === 'south' ? 0 : 2],
      ) + 1;
    const height = Math.abs(op.to[1] - op.from[1]) + 1;
    const factor = op.kind === 'window' || op.kind === 'bay_window' ? 0.35 : 0.75;
    areas.set(
      op.room,
      (areas.get(op.room) ?? 0) + Math.max(1, width) * Math.max(1, height) * factor,
    );
  }
  const rooms = enclosed.map((room: StructureRoomMeta) => {
    const w = Math.max(1, room.to[0] - room.from[0] + 1);
    const h = Math.max(1, room.to[1] - room.from[1] + 1);
    const d = Math.max(1, room.to[2] - room.from[2] + 1);
    return {
      room,
      openness: round2(clamp01((areas.get(room.name) ?? 0) / Math.max(1, 2 * (w + d) * h))),
    };
  });
  return { rooms, links };
};

/** Collects sorted indoor acoustic enclosures from compiled structure rooms and caves. */
export const collectAmbienceEnclosures = (
  settlements: readonly WorldCompiledSettlement[],
  buildingsBySettlement: ReadonlyMap<string, readonly LitBuilding[]>,
  caves: readonly WorldCompiledCave[],
): CollectedEnclosures => {
  const drafts: EnclosureDraft[] = [];
  const edges: [string, string][] = [];
  const byGrid = new Map<StructureGrid, ReturnType<typeof gridAcoustics>>();
  for (const s of settlements) {
    for (const b of buildingsBySettlement.get(s.name) ?? []) {
      const buildingKey = `${s.name}/${b.placement.alias}`;
      const local = byGrid.get(b.grid) ?? gridAcoustics(b.grid);
      byGrid.set(b.grid, local);
      const [dx, dy, dz] = structureFrameOffset(b.grid);
      for (const { room, openness } of local.rooms) {
        const box = placedBox(b.placement, {
          from: [room.from[0] + dx, room.from[1] + dy, room.from[2] + dz],
          to: [room.to[0] + 1 + dx, room.to[1] + 1 + dy, room.to[2] + 1 + dz],
        });
        drafts.push({
          id: `${buildingKey}/${room.name}`,
          ...roundBox(box.min, box.max),
          space: room.acousticSpace,
          openness,
          buildingKey,
        });
      }
      for (const [from, to] of local.links)
        edges.push([`${buildingKey}/${from}`, `${buildingKey}/${to}`]);
    }
  }
  for (const cave of caves) {
    if (cave.chambers.length > 0) {
      let prevId: string | undefined;
      for (const ch of cave.chambers) {
        const id = `cave/${cave.name}/${ch.id}`;
        drafts.push({
          id,
          ...roundBox(
            [ch.center[0] - ch.rx, ch.center[1], ch.center[2] - ch.rz],
            [ch.center[0] + ch.rx, ch.center[1] + ch.height, ch.center[2] + ch.rz],
          ),
          space: 'stone_hall',
          openness: round2(clamp01(ch.skylight * 0.6)),
        });
        if (prevId) edges.push([prevId, id]);
        prevId = id;
      }
      continue;
    }
    if (!cave.segments.length) continue;
    let [minX, minY, minZ, maxX, maxY, maxZ] = [
      Infinity,
      Infinity,
      Infinity,
      -Infinity,
      -Infinity,
      -Infinity,
    ];
    for (const seg of cave.segments) {
      minX = Math.min(minX, seg.center[0] - seg.radius);
      maxX = Math.max(maxX, seg.center[0] + seg.radius);
      minY = Math.min(minY, seg.floorY);
      maxY = Math.max(maxY, seg.ceilingY);
      minZ = Math.min(minZ, seg.center[2] - seg.radius);
      maxZ = Math.max(maxZ, seg.center[2] + seg.radius);
    }
    drafts.push({
      id: `cave/${cave.name}/tunnel`,
      ...roundBox([minX, minY, minZ], [maxX, maxY, maxZ]),
      space: 'stone_hall',
      openness: round2(clamp01(cave.portals.length / Math.max(4, cave.segments.length))),
    });
  }
  drafts.sort((a, b) => compareText(a.id, b.id));

  const indexByRoomKey = new Map(drafts.map((d, i) => [d.id, i]));
  const adjSets = drafts.map(() => new Set<number>());
  for (const [aId, bId] of edges) {
    const a = indexByRoomKey.get(aId);
    const b = indexByRoomKey.get(bId);
    if (a === undefined || b === undefined || a === b) continue;
    adjSets[a]!.add(b);
    adjSets[b]!.add(a);
  }
  const firstByBuilding = new Map<string, number>();
  const bins = new WorldReachTieredBins<BinEntry<WorldAmbienceEnclosure>>(16);
  const enclosures = drafts.map((d, i): WorldAmbienceEnclosure => {
    const enc = Object.freeze({
      id: d.id,
      min: d.min,
      max: d.max,
      space: d.space,
      openness: d.openness,
      adjacent: Object.freeze([...adjSets[i]!].sort((x, y) => x - y)),
    });
    if (d.buildingKey && !firstByBuilding.has(d.buildingKey)) firstByBuilding.set(d.buildingKey, i);
    bins.add(d.min[0], d.min[2], Math.max(d.max[0] - d.min[0], d.max[2] - d.min[2]), {
      order: i,
      value: enc,
    });
    return enc;
  });
  const spans = bins.spansFrom(0);
  const candidates = ({ minX, maxX, minZ, maxZ }: WorldXzBounds) =>
    spans
      .flatMap((span) => bins.queryTier(span, { minX: minX - span, maxX, minZ: minZ - span, maxZ }))
      .sort((a, b) => a.order - b.order);
  return {
    enclosures,
    firstByBuilding,
    spatial: {
      size: enclosures.length,
      at: (x, z) => candidates({ minX: x, maxX: x, minZ: z, maxZ: z }),
      query: (bounds) => candidates(bounds).map(({ value }) => value),
    },
  };
};

/** Returns the smallest enclosure index containing `point`, or `-1` when outdoors. */
export const enclosureIndexAt = (enclosures: EnclosureIndex, [x, y, z]: Vec3): number => {
  let best = -1;
  let bestVol = Infinity;
  for (const {
    order: i,
    value: { min, max },
  } of enclosures.at(x, z) ?? []) {
    if (x < min[0] || x > max[0] || y < min[1] || y > max[1] || z < min[2] || z > max[2]) continue;
    const vol = (max[0] - min[0]) * (max[1] - min[1]) * (max[2] - min[2]);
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

const compareCarved = (a: Aabb3, b: Aabb3): number =>
  (b.max[0] - b.min[0]) * (b.max[2] - b.min[2]) - (a.max[0] - a.min[0]) * (a.max[2] - a.min[2]) ||
  a.min[0] - b.min[0] ||
  a.min[2] - b.min[2];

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
  if (!hits.length) return [source];

  // Clip planes partition a continuous bed. Pruning its individual AABBs can create gaps.
  const isBoxBed = clipPlanes.length === 0;
  const minSpan = isBoxBed ? MIN_BED_SPAN_M : 0;
  let pieces: Aabb3[] = [source];
  for (const cut of hits) {
    const next: Aabb3[] = [];
    for (const p of pieces) {
      if (!boxesOverlap(p, cut)) {
        next.push(p);
        continue;
      }
      const [x0, y0, z0] = p.min;
      const [x1, y1, z1] = p.max;
      const cx0 = Math.max(x0, round2(cut.min[0] - CLEARANCE_M));
      const cx1 = Math.min(x1, round2(cut.max[0] + CLEARANCE_M));
      const cz0 = Math.max(z0, round2(cut.min[2] - CLEARANCE_M));
      const cz1 = Math.min(z1, round2(cut.max[2] + CLEARANCE_M));
      for (const [ax0, az0, ax1, az1] of [
        [x0, z0, cx0, z1],
        [cx1, z0, x1, z1],
        [cx0, z0, cx1, cz0],
        [cx0, cz1, cx1, z1],
      ] as const) {
        const span = Math.min(ax1 - ax0, az1 - az0);
        if (span > 0 && span >= minSpan) next.push(roundBox([ax0, y0, az0], [ax1, y1, az1]));
      }
    }
    if (!next.length) return [];
    if (isBoxBed && next.length > MAX_WORK_PIECES) {
      next.sort(compareCarved);
      next.length = MAX_WORK_PIECES;
    }
    pieces = next;
  }
  const clean = pieces.filter((p) => hits.every((e) => !boxesOverlap(p, e, 0)));
  clean.sort(compareCarved);
  return isBoxBed ? clean.slice(0, MAX_CARVED_STRIPS) : clean;
};
