import { WORLD_LIVESTOCK } from '../../../../../../packages/library/sdk/spec/lifeModels';
import type { WorldCompiledSettlement } from '../contract';
import {
  distToPlacementBox,
  isPointInPlacement,
  placementBounds,
  placementLocalOffset,
  type PlacementBox,
} from '../footprint';
import { WorldSpatialBins } from '../spatialBins';
import { hash2d, type Xz } from './contract';
import type { WorldAnimal, WorldLifeLoop } from './lifeTypes';
import {
  WORLD_TIME_STAGES,
  type WorldTimeStage,
} from '../../../../../../packages/library/sdk/spec/worldManifest';
import { traceLoop, type LifeSpot } from './lifeLoop';
import { buildingRoleProfile } from './roles';
import type { VillageWalk } from './walkGrid';

/** Ground one herd or brood keeps to. */
interface AnimalYard {
  readonly id: string;
  readonly box: PlacementBox;
  readonly species: WorldAnimal['species'];
  readonly count: number;
  readonly accepts: (x: number, z: number) => boolean;
}

export const DAYLIGHT: readonly WorldTimeStage[] = ['dawn', 'noon', 'golden_hour'];
const CHICKENS = 4;
const HEN_RANGE_M = 5;
/** Cottage gardens that keep hens too. */
const HEN_SHARE = 0.35;
const FORAGE_SPOTS = 4;
/** Cells a yard needs before anything living fits in it. */
const MIN_YARD_CELLS = 8;

/** Hens scratch behind and beside their own house, never in a neighbour's yard. */
const henYards = (s: WorldCompiledSettlement): readonly AnimalYard[] => {
  const bins = new WorldSpatialBins<PlacementBox>(HEN_RANGE_M * 2);
  for (const p of s.placements) bins.add(placementBounds(p), p);
  return s.placements.flatMap((p): readonly AnimalYard[] => {
    const kit = buildingRoleProfile(p.role).yard;
    const [x, , z] = p.position;
    const keepsHens = kit === 'farm' || (kit === 'cottage' && hash2d(x, z, 719) < HEN_SHARE);
    if (!keepsHens) return [];
    const isOwnGround = (cx: number, cz: number): boolean => {
      if (placementLocalOffset(p, cx, cz)[1] >= p.footprint[1] * 0.5) return false;
      // The home box bounds the search. Only a strictly closer neighbour can displace it.
      const d = distToPlacementBox(p, cx, cz);
      return bins
        .queryRadius(cx, cz, d)
        .every((q) => q === p || distToPlacementBox(q, cx, cz) >= d);
    };
    const footprint: Xz = [p.footprint[0] + HEN_RANGE_M * 2, p.footprint[1] + HEN_RANGE_M * 2];
    return [
      {
        id: p.alias,
        box: { ...p, footprint },
        species: WORLD_LIVESTOCK.poultry,
        count: CHICKENS,
        accepts: isOwnGround,
      },
    ];
  });
};

const pastures = (s: WorldCompiledSettlement): readonly AnimalYard[] =>
  (s.village?.farmPlots ?? [])
    .filter((f) => f.cropKind === 'pasture')
    .map((f) => {
      const isCattle = hash2d(f.center[0], f.center[1], 743) < 0.4;
      return {
        id: f.id,
        box: {
          position: [f.center[0], 0, f.center[1]],
          facingDeg: f.facingDeg,
          footprint: f.size,
        },
        species: isCattle ? WORLD_LIVESTOCK.largeGrazer : WORLD_LIVESTOCK.smallGrazer,
        count: isCattle ? 2 : 4,
        accepts: () => true,
      };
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

export const largestYardPatch = (
  walk: Pick<VillageWalk, 'patchFrom'>,
  cells: readonly number[],
): readonly number[] => {
  const inYard = new Set(cells);
  let best: ReadonlySet<number> = new Set();
  // Scan seeds once in reading order. A tie always belongs to the first patch.
  for (const seed of cells) {
    if (inYard.size <= best.size) break;
    if (!inYard.has(seed)) continue;
    const reached = walk.patchFrom(seed, inYard);
    for (const cell of reached) inYard.delete(cell);
    if (reached.size > best.size) best = reached;
  }
  return cells.filter((cell) => best.has(cell));
};

const wander = (
  walk: VillageWalk,
  yard: AnimalYard,
  ground: readonly number[],
  nth: number,
): WorldLifeLoop | null => {
  const [x, , z] = yard.box.position;
  const spot = (k: number): LifeSpot => {
    const roll = hash2d(x + k * 3.1, z - nth * 7.7, 733);
    const cell = ground[Math.floor(roll * ground.length) % ground.length]!;
    return {
      cell,
      activity: 'forage',
      facingDeg: Math.floor(hash2d(x - k, z + nth, 739) * 360) % 360,
      dwellS: Math.round((yard.species === WORLD_LIVESTOCK.poultry ? 3 : 9) * (1 + roll)),
    };
  };
  const [home, ...rest] = Array.from({ length: FORAGE_SPOTS }, (_, k) => spot(k));
  const stages = yard.species === WORLD_LIVESTOCK.poultry ? DAYLIGHT : WORLD_TIME_STAGES;
  return traceLoop(walk, stages, home!, rest, new Set(ground));
};

/** Hens behind farmhouses and some cottages, sheep or cattle on every pasture. */
export const planAnimals = (
  s: WorldCompiledSettlement,
  getWalk: () => VillageWalk,
): readonly WorldAnimal[] => {
  if (s.regime === 'modern_urban') return [];
  return [...henYards(s), ...pastures(s)].flatMap((yard) => {
    const walk = getWalk();
    const ground = yardGround(walk, yard);
    if (ground.length < MIN_YARD_CELLS) return [];
    return Array.from({ length: yard.count }, (_, i): readonly WorldAnimal[] => {
      const loop = wander(walk, yard, ground, i);
      if (!loop) return [];
      const id = `${yard.species}_${s.name}_${yard.id}_${i + 1}`;
      return [{ id, settlement: s.name, yard: yard.id, species: yard.species, loops: [loop] }];
    }).flat();
  });
};
