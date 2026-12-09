import { compileWorld, type WorldProduct } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import type { WorldSourceUnit } from '../../src/project/world/contract';

import type { StructureRole } from '../../src/project/structure/contract';
import { loadTestTreeCatalog } from './trees';

type Size3 = readonly [number, number, number];

/** Stub size for an imported test structure: 8x8 blocks unless a test names one. */
export const TEST_STRUCTURE_SIZE: Size3 = [8, 8, 8];

/** Resolves every world import alias to a stub structure of that id. */
export const testWorldStructures = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, StructureRole>> = {},
): WorldStructureCatalog =>
  new Map(
    unit.structureImports.map((i) => {
      const role = roles[i.alias];
      const size = sizes[i.alias] ?? TEST_STRUCTURE_SIZE;
      return [i.alias, { id: i.alias, size, ...(role ? { role } : {}) }];
    }),
  );

/** Compiles a parsed test world against stub structure imports and the showcase tree catalog. */
export const compileTestWorld = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, StructureRole>> = {},
): WorldProduct =>
  compileWorld(unit, {
    structures: testWorldStructures(unit, sizes, roles),
    trees: loadTestTreeCatalog(),
    file: `${unit.id}.ashfox`,
  });
