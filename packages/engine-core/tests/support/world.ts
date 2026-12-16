import { resolveWorldStructures } from '../../src/compiler/directory/world';
import { readBlock, skyline, skylineSource } from './highrise';
import { speciesIds, familyIds } from './fixtures';
import type { WorldProduct, WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import type { WorldNaturalCatalog } from '../../src/compiler/world/naturalCatalog';
import { type WorldSourceUnit } from '../../src/project/world/contract';

import { testStructureCatalog, compileWithStdLook } from './look';
import { VILLAGE_TREE_SPECIES, loadTestStampCatalog } from './trees';

/** Terrain-only probes have no imported structures or prop providers. */
export const compileTerrain = (unit: WorldSourceUnit) =>
  compileWithStdLook(unit, { structures: new Map(), models: new Map(), file: unit.id + '.ashfox' });

export const COTTAGE = `ashfox 1
structure cottage {
  size = (7b, 5b, 7b);
  traits { tags = [dwelling]; }
  palette { plank = oak_planks; }
  box { from = (0b, 0b, 0b); to = (6b, 0b, 6b); block = plank; }
}
`;

// A timber market shelter with stone walls and a full-span roof.
export const shelter = (id: string, w: number, h: number, d: number, tag?: string) => `ashfox 1
structure ${id} {
 size = (${w}b, ${h}b, ${d}b);
 ${tag ? `traits { tags = [${tag}]; }` : ''}
 palette { timber = oak_planks; wall = stone_bricks; }
 box { from = (0b, 0b, 0b); to = (${w - 1}b, ${h - 2}b, 0b); block = wall; }
 box { from = (0b, 0b, ${d - 1}b); to = (${w - 1}b, ${h - 2}b, ${d - 1}b); block = wall; }
 box { from = (0b, 0b, 0b); to = (0b, ${h - 2}b, ${d - 1}b); block = wall; }
 box { from = (${w - 1}b, 0b, 0b); to = (${w - 1}b, ${h - 2}b, ${d - 1}b); block = wall; }
 box { from = (0b, ${h - 1}b, 0b); to = (${w - 1}b, ${h - 1}b, ${d - 1}b); block = timber; }
}`;

const buildings = new Map([
  ['worlds/shelter.ashfox', shelter('shelter', 8, 5, 8)],
  ['worlds/outlook.ashfox', shelter('outlook', 8, 10, 8)],
  ['worlds/depot.ashfox', shelter('depot', 8, 6, 8)],
  ['worlds/tower.ashfox', shelter('tower', 8, 12, 8)],
  ['worlds/inn.ashfox', shelter('inn', 8, 7, 8)],
  ['worlds/harbor_inn.ashfox', shelter('harbor_inn', 8, 7, 8)],
  ['worlds/outpost.ashfox', shelter('outpost', 8, 6, 8)],
  ['worlds/keep.ashfox', shelter('keep', 8, 12, 8)],
  ['worlds/smithy.ashfox', shelter('smithy', 8, 6, 8)],
  ['worlds/hut.ashfox', shelter('hut', 8, 5, 8)],
  ['worlds/tavern.ashfox', shelter('tavern', 8, 7, 8)],
  ['structures/tavern.ashfox', shelter('tavern', 8, 7, 8)],
  ['structures/thatch_cottage.ashfox', shelter('thatch_cottage', 8, 6, 8)],
  ['structures/timber_house.ashfox', shelter('timber_house', 8, 8, 8)],
  ['structures/stone_chapel.ashfox', shelter('stone_chapel', 8, 8, 8)],
  ['structures/blacksmith.ashfox', shelter('blacksmith', 8, 6, 8)],
  ...Object.keys(skyline).map(
    (id) => ['structures/' + id + '.ashfox', skylineSource(id as keyof typeof skyline)] as const,
  ),
  ['structures/hall.ashfox', shelter('hall', 12, 6, 4)],
  ['structures/cottage.ashfox', COTTAGE],
  ['hut.ashfox', shelter('hut', 4, 5, 2, 'dwelling')],
  ['structures/house.ashfox', shelter('house', 6, 5, 6, 'row_house')],
  ['worlds/quillery.ashfox', shelter('quillery', 9, 8, 7)],
  ['worlds/cellar.ashfox', shelter('cellar', 9, 8, 7)],
]);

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

export const worldStructures = (
  unit: WorldSourceUnit,
  files: Readonly<Record<string, string>> = {},
): WorldStructureCatalog => {
  const stamps = loadTestStampCatalog();
  const imports = unit.entryImports.filter(
    (i) => i.kind === 'structure' && stamps.imports.get(i.alias) !== i.path,
  );
  if (!imports.length) return stamps.kits;
  const { structures } = resolveWorldStructures(
    testStructureCatalog,
    { ...unit, entryImports: imports },
    'assets/worlds/' + unit.id + '.ashfox',
    (path) => {
      const local = path.replace(/^assets\//, '');
      return files[local] ?? buildings.get(local) ?? readBlock(path);
    },
  );
  return new Map([...stamps.kits, ...structures]);
};

const importedStamps = <T>(unit: WorldSourceUnit, catalog: Readonly<Record<string, T>>) =>
  Object.fromEntries(
    unit.entryImports
      .filter((i) => Object.hasOwn(catalog, i.alias))
      .map((i) => [i.alias, catalog[i.alias]!]),
  );
export const testWorldTrees = (unit: WorldSourceUnit): WorldTreeCatalog =>
  importedStamps(unit, loadTestStampCatalog().trees);
export const testWorldNaturalProps = (unit: WorldSourceUnit): WorldNaturalCatalog =>
  importedStamps(unit, loadTestStampCatalog().naturalProps);

export const compileTestWorld = (
  unit: WorldSourceUnit,
  files?: Readonly<Record<string, string>>,
): WorldProduct =>
  compileWithStdLook(unit, {
    structures: worldStructures(unit, files),
    trees: testWorldTrees(unit),
    naturalProps: testWorldNaturalProps(unit),
    file: `${unit.id}.ashfox`,
  });
