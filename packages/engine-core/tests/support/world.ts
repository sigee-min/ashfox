import type { WorldProduct, WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import type { WorldNaturalCatalog } from '../../src/compiler/world/naturalCatalog';
import {
  NATURAL_PROP_FAMILIES,
  TREE_SPECIES_IDS,
  isWorldStampKitAlias,
  type WorldSourceUnit,
} from '../../src/project/world/contract';

import type { StructureRole } from '../../src/project/structure/contract';
import { loadShowcasePropModelsCached } from './propbundle';
import { VILLAGE_TREE_SPECIES, loadTestShowcaseCatalog } from './trees';
import { compileWithStdLook } from './look';

type Size3 = readonly [number, number, number];

/** Stub size for an imported test structure: 8x8 blocks unless a test names one. */
export const TEST_STRUCTURE_SIZE: Size3 = [8, 8, 8];

/** World import lines for every catalog tree species, for test worlds that stamp any of them. */
export const ALL_TREE_IMPORTS = TREE_SPECIES_IDS.map(
  (id) => `  import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

/** World import lines for the village dressing species, for settlement test worlds. */
export const VILLAGE_TREE_IMPORTS = VILLAGE_TREE_SPECIES.map(
  (id) => `  import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

/** World import lines for every natural block-prop family (boulders, fallen logs, shrubs). */
export const NATURAL_PROP_IMPORTS = NATURAL_PROP_FAMILIES.map(
  (id) => `  import "../structures/nature/${id}.ashfox" as ${id};`,
).join('\n');

/** The real showcase fort and bridge kits (with every `alias.design` slice), keyed by alias. */
export const testWorldKits = (): WorldStructureCatalog => loadTestShowcaseCatalog().kits;

/**
 * Resolves every non-stamping world import alias to a stub structure of that id, plus the real
 * showcase fort and bridge kits (every test world may grow forts or bridges).
 */
export const testWorldStructures = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, StructureRole>> = {},
): WorldStructureCatalog =>
  new Map([
    ...testWorldKits(),
    ...unit.entryImports
      .filter((i) => i.kind === 'structure' && !isWorldStampKitAlias(i.alias))
      .map((i): [string, { id: string; size: Size3; role?: StructureRole }] => {
        const role = roles[i.alias];
        const size = sizes[i.alias] ?? TEST_STRUCTURE_SIZE;
        return [i.alias, { id: i.alias, size, ...(role ? { role } : {}) }];
      }),
  ]);

/** The showcase tree catalog restricted to the species the test world imports by species id. */
export const testWorldTrees = (unit: WorldSourceUnit): WorldTreeCatalog => {
  const catalog = loadTestShowcaseCatalog().trees;
  return Object.fromEntries(
    unit.entryImports.flatMap((i) => {
      const id = TREE_SPECIES_IDS.find((s) => s === i.alias);
      return id ? [[id, catalog[id]]] : [];
    }),
  );
};

/** The showcase natural prop catalog restricted to the families the test world imports. */
export const testWorldNaturalProps = (unit: WorldSourceUnit): WorldNaturalCatalog => {
  const catalog = loadTestShowcaseCatalog().naturalProps;
  return Object.fromEntries(
    unit.entryImports.flatMap((i) => {
      const id = NATURAL_PROP_FAMILIES.find((f) => f === i.alias);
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
  compileWithStdLook(unit, {
    structures: testWorldStructures(unit, sizes, roles),
    trees: testWorldTrees(unit),
    naturalProps: testWorldNaturalProps(unit),
    models: loadShowcasePropModelsCached(),
    file: `${unit.id}.ashfox`,
  });
