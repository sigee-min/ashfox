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
  ref: WorldStructureRef,
  x: number,
  y: number,
  z: number,
  facingDeg: WorldKitStamp['facingDeg'],
): WorldKitStamp => {
  const [w, , d] = ref.grid!.size;
  const [ex, ez] = facingDeg === 90 || facingDeg === 270 ? [d, w] : [w, d];
  return {
    structure: ref.id,
    position: [x + (ex % 2) * 0.5, y, z + (ez % 2) * 0.5],
    facingDeg,
    footprint: [w, d],
  };
};

const fortStamps = (fort: WorldCompiledFortification, kit: KitLookup): WorldKitStamp[] => {
  const stamps: WorldKitStamp[] = [];
  if (fort.towers.length > 0) {
    const tower = kit('fort_bastion_tower');
    for (const t of fort.towers) {
      const [x, z] = [Math.round(t.pos[0]), Math.round(t.pos[1])];
      stamps.push(kitStampAt(tower, x, Math.round(t.baseY), z, 0));
    }
  }
  if (fort.gatehouses.length > 0) {
    const gate = kit('fort_gatehouse');
    for (const g of fort.gatehouses) {
      const [x, z] = [Math.round(g.pos[0]), Math.round(g.pos[1])];
      stamps.push(kitStampAt(gate, x, Math.round(g.baseY), z, snapCardinalDeg(g.facingDeg)));
    }
  }
  return stamps;
};

/** Attaches the `fort_bastion_tower` / `fort_gatehouse` kit stamps to every fortification. */
export const attachFortKits = (
  settlements: readonly WorldCompiledSettlement[],
  kit: KitLookup,
): readonly WorldCompiledSettlement[] =>
  settlements.map((s) => {
    const fort = s.village?.fortification;
    if (!s.village || !fort) return s;
    const fortification = { ...fort, kit: fortStamps(fort, kit) };
    return { ...s, village: { ...s.village, fortification } };
  });
