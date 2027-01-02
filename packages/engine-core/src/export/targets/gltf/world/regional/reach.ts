/**
 * What a finest tile reads, said before it is cut, so that a kept tile can be named by content.
 *
 * Owner: regional delivery.
 * Guarantees:
 * - Two tiles with equal parts are cut and built to equal bytes. A part that may reach anywhere is
 *   one of the parts of every tile.
 * - A cell kind is named by what it is, never by its place in the shared table.
 */
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import { floorDiv, normalizeTerrain } from '../../../../../compiler/world/regions';
import { inBounds } from './exterior';
import type { RegionalContext, Solid } from './types';

/** What every finest tile may read of the plan. */
const everywhere = (plan: RegionalPlan) => {
  const { seed, terrain, summary, ground, surfaces, waterKinds, exterior, field } = plan;
  const { floor, clipped, fills } = field;
  // Without one graded column the shore is sampled the other way.
  const graded = field.tiles.size > 0;
  const whole = { floor, clipped, fills, graded };
  return { seed, terrain, summary, ground, surfaces, waterKinds, exterior, ...whole };
};

/** The wet cells of the plan, by the tile that holds them. */
const waterByTile = ({ field }: RegionalPlan, tileBlocks: number) => {
  const water = new Map<string, [string, unknown][]>();
  for (const [cell, runs] of field.water) {
    const key = cell
      .split(',')
      .map((at) => floorDiv(Number(at), tileBlocks))
      .join(',');
    const found = water.get(key);
    if (found) found.push([cell, runs]);
    else water.set(key, [[cell, runs]]);
  }
  return water;
};

/** One thing a tile reads; `name` is stable for one plan. */
interface Part {
  readonly name: string;
  readonly read: () => unknown;
}

const fieldPart = (
  { field }: RegionalPlan,
  water: ReturnType<typeof waterByTile>,
  key: string,
): Part => ({
  name: `field ${key}`,
  read: () => [field.tiles.get(key) ?? null, water.get(key) ?? null],
});

const slicePart = ({ tiles, field }: RegionalPlan, key: string): Part => ({
  name: `slice ${key}`,
  read: () => [tiles.get(key) ?? null, field.protectedRock.get(key) ?? null],
});

/** What the finest tile `(tx, tz)` reads of the plan beside what every tile reads. */
export const leafReach = (plan: RegionalPlan) => {
  const terrain = normalizeTerrain(plan.terrain);
  const { tileBlocks } = terrain;
  // Water and graded rows are read across the shore band around each of the nine slices.
  const ring = 1 + Math.ceil((plan.ground.shoreBlocks + 1) / tileBlocks);
  const water = waterByTile(plan, tileBlocks);
  return {
    everywhere: everywhere(plan),
    /** One part per thing read, in a fixed order. */
    partsOf: (tx: number, tz: number) => {
      const parts: Part[] = [];
      for (let dz = -ring; dz <= ring; dz += 1) {
        for (let dx = -ring; dx <= ring; dx += 1) {
          const [x, z] = [tx + dx, tz + dz];
          parts.push(fieldPart(plan, water, `${x},${z}`));
          if (Math.abs(dx) <= 1 && Math.abs(dz) <= 1 && inBounds(terrain, 0, x, z))
            parts.push(slicePart(plan, `${x},${z}`));
        }
      }
      return parts;
    },
    /** The files that may stand in the nine slices. */
    packsOf: (tx: number, tz: number): readonly string[] => {
      const packs = new Set<string>();
      for (let at = 0; at < 9; at += 1) {
        const key = `${tx + (at % 3) - 1},${tz + Math.floor(at / 3) - 1}`;
        const content = plan.tiles.get(key);
        for (const { packId } of content?.structures ?? []) packs.add(packId);
        for (const { kind, packId } of content?.objects ?? [])
          if (kind !== 'block') packs.add(packId);
      }
      return [...packs].sort();
    },
  };
};

/** The context without its files and cell table, and each file with its codes spelled out. */
export const contextReach = (context: RegionalContext) => {
  const { solids, decorations, cells, ...rest } = context;
  const kind = (code: number) =>
    code && [
      cells.flags[code],
      [...cells.albedo.subarray(3 * code - 3, 3 * code)],
      [...cells.emissive.subarray(3 * code, 3 * code + 3)],
      cells.extent[code],
    ];
  const spelled = ({ code, ...solid }: Solid) => ({ ...solid, code: Array.from(code, kind) });
  const shapeOf = (packId: string) => {
    const solid = solids.get(packId);
    return solid && spelled(solid);
  };
  return {
    /** The ground layers come first in the table and stay there; decorations stand anywhere. */
    everywhere: {
      ...rest,
      cells: Array.from({ length: context.ground.under.length }, (_, layer) => kind(layer + 1)),
      decorations: [...decorations],
    },
    anywhere: [...decorations.values()],
    shapeOf,
  };
};
