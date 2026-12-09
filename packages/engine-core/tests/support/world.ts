import { compileWorld, type WorldProduct, type WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import { TREE_SPECIES_IDS, type WorldSourceUnit } from '../../src/project/world/contract';

import type { StructureRole } from '../../src/project/structure/contract';
import { VILLAGE_TREE_SPECIES, loadTestTreeCatalog } from './trees';

type Size3 = readonly [number, number, number];

/** Stub size for an imported test structure: 8x8 blocks unless a test names one. */
export const TEST_STRUCTURE_SIZE: Size3 = [8, 8, 8];

const isTreeImport = (alias: string): boolean => TREE_SPECIES_IDS.some((id) => id === alias);

/** World import lines for every catalog tree species, for test worlds that stamp any of them. */
export const ALL_TREE_IMPORTS = TREE_SPECIES_IDS.map(
  (id) => `  import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

/** World import lines for the village dressing species, for settlement test worlds. */
export const VILLAGE_TREE_IMPORTS = VILLAGE_TREE_SPECIES.map(
  (id) => `  import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

/** Resolves every non-tree world import alias to a stub structure of that id. */
export const testWorldStructures = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, StructureRole>> = {},
): WorldStructureCatalog =>
  new Map(
    unit.structureImports
      .filter((i) => !isTreeImport(i.alias))
      .map((i) => {
        const role = roles[i.alias];
        const size = sizes[i.alias] ?? TEST_STRUCTURE_SIZE;
        return [i.alias, { id: i.alias, size, ...(role ? { role } : {}) }];
      }),
  );

/** The showcase tree catalog restricted to the species the test world imports by species id. */
export const testWorldTrees = (unit: WorldSourceUnit): WorldTreeCatalog => {
  const catalog = loadTestTreeCatalog();
  return Object.fromEntries(
    unit.structureImports.flatMap((i) => {
      const id = TREE_SPECIES_IDS.find((s) => s === i.alias);
      return id ? [[id, catalog[id]]] : [];
    }),
  );
};

/** Compiles a parsed test world against stub structure imports and its imported tree species. */
export const compileTestWorld = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, StructureRole>> = {},
): WorldProduct =>
  compileWorld(unit, {
    structures: testWorldStructures(unit, sizes, roles),
    trees: testWorldTrees(unit),
    file: `${unit.id}.ashfox`,
  });
