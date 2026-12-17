import type { StampKits } from './stampKits';
import { buildLotColliders } from './village/groundworks';
import { columnCoordinate, worldLod0ColumnGrid } from './columnGrid';
import {
  columnLevel,
  cellsFor,
  type PlacementResolver,
  type PlacementTerrain,
  placementCenter,
} from './placement';
import type { ColumnGrid } from './columnGrid';
import type { WorldCompiledSettlement, WorldStructureCatalog, WorldStructureRef } from './contract';
import type { WorldCompiledFortification, WorldKitStamp } from './contractCivil';
import { distToSegment2d, snapCardinalDeg } from './village/contract';

/**
 * Resolves an imported kit structure alias (`fort_gatehouse`, `bridge_arch.deck_slice`, ...)
 * to its evaluated `StructureGrid` reference; an unimported kit fails closed.
 */
export type KitLookup = (alias: string) => WorldStructureRef;

export const kitLookup =
  (structures: WorldStructureCatalog, fail: (alias: string) => never): KitLookup =>
  (alias) => {
    const ref = structures.get(alias);
    return ref?.grid ? ref : fail(alias);
  };

/**
 * The voxel-aligned frame that stamps `ref` with its centre cell on world column `(x, z)` and
 * its authored ground plane at `y`: odd extents centre on the cell, even ones on its corner.
 */
export const kitStampAt = (
  grid: ColumnGrid,
  ref: WorldStructureRef,
  x: number,
  y: number,
  z: number,
  facingDeg: WorldKitStamp['facingDeg'],
): WorldKitStamp => {
  const [w, , d] = ref.grid!.size;
  const [cx, cz] = placementCenter(grid, [x, z], [w, d], facingDeg);
  return {
    structure: ref.id,
    position: [cx, y, cz],
    facingDeg,
    footprint: [w, d],
  };
};

type FortPart =
  WorldCompiledFortification['towers'][number] | WorldCompiledFortification['gatehouses'][number];

function* nearby(step: number, radius: number) {
  yield [0, 0] as const;
  for (let r = 1; r <= Math.ceil(radius / step); r++) {
    for (let i = -r; i <= r; i++) {
      yield [i * step, -r * step] as const;
      yield [i * step, r * step] as const;
      if (Math.abs(i) < r) {
        yield [-r * step, i * step] as const;
        yield [r * step, i * step] as const;
      }
    }
  }
}

/** Claim gates before their flanking towers. Publish only accepted centres to navigation and collision. */
export const fortKit = (part: FortPart, kit: KitLookup, slots: StampKits['fort']) =>
  'facingDeg' in part
    ? { ref: kit(slots.gate!.ref), facingDeg: snapCardinalDeg(part.facingDeg) }
    : { ref: kit(slots.tower!.ref), facingDeg: 0 as const };
export function* kitColumns(grid: PlacementTerrain, stamp: WorldKitStamp) {
  const { step } = worldLod0ColumnGrid(grid);
  const coord = (i: number) => columnCoordinate(grid, i, step);
  for (const cell of cellsFor(grid, stamp)) {
    const x = coord(cell.x),
      z = coord(cell.z);
    yield {
      x: Math.floor(x),
      z: Math.floor(z),
      height: columnLevel(grid, x, z),
    };
  }
}
export const kitLevel = (grid: PlacementTerrain, stamp: WorldKitStamp) => {
  let top = -Infinity;
  for (const c of kitColumns(grid, stamp)) top = Math.max(top, c.height);
  return top;
};
const fitFort = (
  owner: string,
  fort: WorldCompiledFortification,
  grid: PlacementTerrain,
  kit: KitLookup,
  resolver: PlacementResolver,
  slots: StampKits['fort'],
) => {
  const stamps: WorldKitStamp[] = [];
  const { step } = worldLod0ColumnGrid(grid);
  const fit = <T extends FortPart>(part: T) => {
    const gate = 'facingDeg' in part;
    const { ref, facingDeg } = fortKit(part, kit, slots);
    const alias = part.id;
    let reason: string | null = null;
    for (const [dx, dz] of nearby(step, Math.max(...ref.size))) {
      const frame = kitStampAt(grid, ref, part.pos[0] + dx, 0, part.pos[1] + dz, facingDeg);
      const [x, , z] = frame.position;
      if (Math.max(Math.abs(x), Math.abs(z)) + Math.max(...frame.footprint) / 2 > grid.size / 2)
        continue;
      const baseY = kitLevel(grid, frame);
      const stamp = { ...frame, position: [x, baseY, z] as const };
      reason = resolver.reserveStructure(
        {
          ...stamp,
          alias,
          settlement: owner,
          padElevation: baseY,
          maxClearanceDelta: 0,
        },
        ref,
        undefined,
        kitColumns(grid, stamp),
      );
      if (reason) continue;
      stamps.push(stamp);
      return {
        ...part,
        pos: [x, z] as const,
        baseY,
        topY: baseY + ref.size[1],
        ...(gate ? { facingDeg } : { radius: Math.max(...frame.footprint) / 2 }),
      };
    }
    throw new Error(
      reason ??
        resolver.failure(alias, [part.pos[0], part.baseY, part.pos[1]], 'no room for fort kit'),
    );
  };
  const gatehouses = fort.gatehouses.map(fit);
  const towers = fort.towers.map(fit);
  // Route each opening through its resolved portal, keeping the curtain endpoints fixed.
  const perimeter = [...fort.perimeter];
  fort.gatehouses.forEach(({ pos }, i) => {
    const distances = perimeter.map((a, j) =>
      distToSegment2d(pos, a, perimeter[(j + 1) % perimeter.length]!),
    );
    const edge = distances.indexOf(Math.min(...distances));
    perimeter.splice(edge + 1, 0, gatehouses[i]!.pos);
  });
  return { ...fort, perimeter, gatehouses, towers, kit: stamps };
};

export const attachFortKits = (
  settlements: readonly WorldCompiledSettlement[],
  kit: KitLookup,
  grid: PlacementTerrain,
  resolver: PlacementResolver,
  slots: StampKits['fort'],
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const fort = s.village?.fortification;
    if (!s.village || !fort) return s;
    const fortification = fitFort(s.name, fort, grid, kit, resolver, slots);
    const colliders = buildLotColliders(s.village.retainingWalls ?? [], fortification);
    return { ...s, village: { ...s.village, fortification, colliders } };
  });
