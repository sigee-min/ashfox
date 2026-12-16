import type { SettlementTheme, WorldCompiledSettlement } from '../contract';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  placementLocalOffset,
  type PlacementBox,
} from '../footprint';
import { WorldSpatialBins } from '../spatialBins';
import { hash2d } from '../../../math/noise';
import type { Xz } from './contract';
import type { WorldAnimal, WorldLifeLoop } from './lifeTypes';
import {
  WORLD_TIME_STAGES,
  type WorldTimeStage,
} from '../../../../../../packages/library/sdk/spec/worldManifest';
import { traceLoop, type LifeSpot } from './lifeLoop';
import { siteProfile } from './roles';
import type { VillageWalk } from './walkGrid';
import { largestYardPatch } from './walkGrid';

/** Ground one herd or brood keeps to. */
interface AnimalYard {
  readonly id: string;
  readonly box: PlacementBox;
  readonly profile: SettlementTheme['animals'][number];
  readonly accepts: (x: number, z: number) => boolean;
}

export const DAYLIGHT: readonly WorldTimeStage[] = WORLD_TIME_STAGES.slice(0, -1);
const YARD_RANGE_M = 5;
const selectHerd = (s: WorldCompiledSettlement, habitat: string, roll: number) =>
  s.theme!.animals.find((a) => a.habitat === habitat && (roll -= a.share) < 0);
const FORAGE_SPOTS = 4;
/** Cells a yard needs before anything living fits in it. */
const MIN_YARD_CELLS = 8;

/** Animals forage behind and beside their own house, never in a neighbour's yard. */
const householdYards = (s: WorldCompiledSettlement): readonly AnimalYard[] => {
  const bins = new WorldSpatialBins<PlacementBox>(YARD_RANGE_M * 2);
  for (const p of s.placements) bins.add(placementBounds(p), p);
  return s.placements.flatMap((p): readonly AnimalYard[] => {
    const kit = siteProfile(p.building).yard;
    const [x, , z] = p.position;
    const profile = selectHerd(s, kit, hash2d(Math.round(x * 10), Math.round(z * 10), 719));
    if (!profile) return [];
    const isOwnGround = (cx: number, cz: number): boolean => {
      if (placementLocalOffset(p, cx, cz)[1] >= p.footprint[1] * 0.5) return false;
      // The home box bounds the search. Only a strictly closer neighbour can displace it.
      const d = distToPlacementBox(p, cx, cz);
      return bins
        .queryRadius(cx, cz, d)
        .every((q) => q === p || distToPlacementBox(q, cx, cz) >= d);
    };
    const footprint: Xz = [p.footprint[0] + YARD_RANGE_M * 2, p.footprint[1] + YARD_RANGE_M * 2];
    return [
      {
        id: p.alias,
        box: { ...p, footprint },
        profile,
        accepts: isOwnGround,
      },
    ];
  });
};

const pastures = (s: WorldCompiledSettlement): readonly AnimalYard[] =>
  (s.village?.farmPlots ?? []).flatMap((f): readonly AnimalYard[] => {
    const profile = selectHerd(
      s,
      f.cropKind,
      hash2d(Math.round(f.center[0] * 10), Math.round(f.center[1] * 10), 743),
    );
    if (!profile) return [];
    return [
      {
        id: f.id,
        box: {
          position: [f.center[0], 0, f.center[1]],
          facingDeg: f.facingDeg,
          footprint: f.size,
        },
        profile,
        accepts: () => true,
      },
    ];
  });

/** Connected open cells of a yard, largest patch first in reading order. */
const yardGround = (walk: VillageWalk, yard: AnimalYard): readonly number[] => {
  const b = placementBounds(yard.box);
  const cells: number[] = [];
  for (let z = Math.floor(b.minZ) + 0.5; z < b.maxZ; z += 1) {
    for (let x = Math.floor(b.minX) + 0.5; x < b.maxX; x += 1) {
      const cell = walk.cellAt(x, z);
      if (!walk.isOpen(cell) || walk.isPaved(cell) || !isPointInPlacement(yard.box, x, z, -0.5))
        continue;
      if (yard.accepts(x, z)) cells.push(cell);
    }
  }
  return largestYardPatch(walk, cells);
};

const wander = (
  walk: VillageWalk,
  yard: AnimalYard,
  ground: readonly number[],
  nth: number,
): WorldLifeLoop | null => {
  const [x, , z] = yard.box.position;
  const spot = (k: number): LifeSpot => {
    const roll = hash2d(Math.round((x + k * 3.1) * 10), Math.round((z - nth * 7.7) * 10), 733);
    const cell = ground[Math.floor(roll * ground.length) % ground.length]!;
    return {
      cell,
      activity: 'forage',
      facingDeg:
        Math.floor(hash2d(Math.round((x - k) * 10), Math.round((z + nth) * 10), 739) * 360) % 360,
      dwellS: Math.round(yard.profile.dwell * (1 + roll)),
    };
  };
  const [home, ...rest] = Array.from({ length: FORAGE_SPOTS }, (_, k) => spot(k));
  const stages = yard.profile.daylight ? DAYLIGHT : WORLD_TIME_STAGES;
  return traceLoop(walk, stages, home!, rest, new Set(ground));
};

/** Resolve groups only on connected ground in their selected habitat. */
export const planAnimals = (
  s: WorldCompiledSettlement,
  getWalk: () => VillageWalk,
): readonly WorldAnimal[] => {
  if (!s.theme?.animals.length) return [];
  return [...householdYards(s), ...pastures(s)].flatMap((yard) => {
    const walk = getWalk();
    const ground = yardGround(walk, yard);
    if (ground.length < MIN_YARD_CELLS) return [];
    return Array.from({ length: yard.profile.herd }, (_, i): readonly WorldAnimal[] => {
      const loop = wander(walk, yard, ground, i);
      if (!loop) return [];
      const id = `${yard.profile.model}_${s.name}_${yard.id}_${i + 1}`;
      return [
        {
          id,
          settlement: s.name,
          yard: yard.id,
          species: yard.profile.model,
          feed: yard.profile.feed,
          scale: yard.profile.scale,
          speedMps: yard.profile.speed,
          loops: [loop],
        },
      ];
    }).flat();
  });
};
