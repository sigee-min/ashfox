import { speciesIds, familyIds } from './fixtures';
import type { WorldProduct, WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import type { WorldNaturalCatalog } from '../../src/compiler/world/naturalCatalog';
import { type WorldSourceUnit } from '../../src/project/world/contract';

import { testStructureCatalog } from './look';
import { VILLAGE_TREE_SPECIES, loadTestStampCatalog } from './trees';
import { compileWithStdLook } from './look';

/** Terrain-only probes have no imported structures or prop providers. */
export const compileTerrain = (unit: WorldSourceUnit) =>
  compileWithStdLook(unit, { structures: new Map(), models: new Map(), file: unit.id + '.ashfox' });

type Size3 = readonly [number, number, number];

/** Stub size for an imported test structure: 8x8 blocks unless a test names one. */
export const TEST_STRUCTURE_SIZE: Size3 = [8, 8, 8];

/** World import lines for every catalog tree species, for test worlds that stamp any of them. */
export const ALL_TREE_IMPORTS = speciesIds
  .map((id) => `  import "../structures/trees/${id}.ashfox" as ${id};`)
  .join('\n');

/** World import lines for the village dressing species, for settlement test worlds. */
export const VILLAGE_TREE_IMPORTS = VILLAGE_TREE_SPECIES.map(
  (id) => `  import "../structures/trees/${id}.ashfox" as ${id};`,
).join('\n');

/** World import lines for every natural block-prop family (boulders, fallen logs, shrubs). */
export const NATURAL_PROP_IMPORTS = familyIds
  .map((id) => `  import "../structures/nature/${id}.ashfox" as ${id};`)
  .join('\n');

/** The fixture fort and bridge kits (with every `alias.design` slice), keyed by alias. */
export const testWorldKits = (): WorldStructureCatalog => loadTestStampCatalog().kits;

/**
 * Resolves every non-stamping world import alias to a stub structure of that id, plus the real
 * fixture fort and bridge kits (every test world may grow forts or bridges).
 */
export const testWorldStructures = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, string>> = {},
): WorldStructureCatalog =>
  new Map([
    ...testWorldKits(),
    ...unit.entryImports
      .filter(
        (i) =>
          i.kind === 'structure' &&
          !testWorldKits().has(i.alias) &&
          !Object.hasOwn(loadTestStampCatalog().trees, i.alias) &&
          !Object.hasOwn(loadTestStampCatalog().naturalProps, i.alias),
      )
      .map(
        (
          i,
        ): [
          string,
          { id: string; size: Size3; building?: ReturnType<typeof testStructureCatalog.building> },
        ] => {
          const role = roles[i.alias];
          const size = sizes[i.alias] ?? TEST_STRUCTURE_SIZE;
          return [
            i.alias,
            {
              id: i.alias,
              size,
              building: testStructureCatalog.building(role ? [role] : []),
            },
          ];
        },
      ),
  ]);

/** The fixture tree catalog restricted to the species the test world imports by species id. */
export const testWorldTrees = (unit: WorldSourceUnit): WorldTreeCatalog => {
  const catalog = loadTestStampCatalog().trees;
  return Object.fromEntries(
    unit.entryImports.flatMap((i) => {
      const id = speciesIds.find((s) => s === i.alias);
      return id ? [[id, catalog[id]]] : [];
    }),
  );
};

/** The fixture natural prop catalog restricted to the families the test world imports. */
export const testWorldNaturalProps = (unit: WorldSourceUnit): WorldNaturalCatalog => {
  const catalog = loadTestStampCatalog().naturalProps;
  return Object.fromEntries(
    unit.entryImports.flatMap((i) => {
      const id = familyIds.find((f) => f === i.alias);
      return id ? [[id, catalog[id]]] : [];
    }),
  );
};

/** Compiles a parsed test world against stub structure imports and its imported tree species. */
export const compileTestWorld = (
  unit: WorldSourceUnit,
  sizes: Readonly<Record<string, Size3>> = {},
  roles: Readonly<Record<string, string>> = {},
): WorldProduct =>
  compileWithStdLook(unit, {
    structures: testWorldStructures(unit, sizes, roles),
    trees: testWorldTrees(unit),
    naturalProps: testWorldNaturalProps(unit),
    file: `${unit.id}.ashfox`,
  });
