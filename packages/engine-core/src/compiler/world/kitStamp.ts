import { placementCenter } from './placement';
import type { ColumnGrid } from './columnGrid';
import type { WorldCompiledSettlement, WorldStructureCatalog, WorldStructureRef } from './contract';
import type { WorldCompiledFortification, WorldKitStamp } from './contractCivil';
import { snapCardinalDeg } from './village/contract';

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

const fortStamps = (
  grid: ColumnGrid,
  fort: WorldCompiledFortification,
  kit: KitLookup,
): WorldKitStamp[] => {
  const stamps: WorldKitStamp[] = [];
  if (fort.towers.length > 0) {
    const tower = kit('fort_bastion_tower');
    for (const t of fort.towers) {
      const [x, z] = t.pos;
      stamps.push(kitStampAt(grid, tower, x, Math.round(t.baseY), z, 0));
    }
  }
  if (fort.gatehouses.length > 0) {
    const gate = kit('fort_gatehouse');
    for (const g of fort.gatehouses) {
      const [x, z] = g.pos;
      stamps.push(kitStampAt(grid, gate, x, Math.round(g.baseY), z, snapCardinalDeg(g.facingDeg)));
    }
  }
  return stamps;
};

/** Attaches the `fort_bastion_tower` / `fort_gatehouse` kit stamps to every fortification. */
export const attachFortKits = (
  settlements: readonly WorldCompiledSettlement[],
  kit: KitLookup,
  grid: ColumnGrid,
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const fort = s.village?.fortification;
    if (!s.village || !fort) return s;
    const fortification = { ...fort, kit: fortStamps(grid, fort, kit) };
    return { ...s, village: { ...s.village, fortification } };
  });
