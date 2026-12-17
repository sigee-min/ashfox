import { speciesIds, familyIds } from './fixtures';
import { testStructureCatalog, testStampKits } from './look';
import { treeSource, naturalSource, kitSource } from './stamps';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type { WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import { type WorldNaturalCatalog } from '../../src/compiler/world/naturalCatalog';
import { type TreeSpeciesId } from '../../src/compiler/world/treeCatalog';
import { parseWorldSource } from '../../src/project/world';
import { stampAliases } from '../../src/compiler/world/stampKits';
import { loadStdLibsCached } from './stdlibs';

let cached: TestStampCatalog | undefined;

/** The catalog species village dressing plants (yards, orchards, the green, boulevards). */
export const VILLAGE_TREE_SPECIES: readonly TreeSpeciesId[] = [
  'blossom_maple',
  'orchard_tree',
  'urban_street_tree',
];

/**
 * A workspace package of fixture tree species (importable modules under `assets/structures`)
 * and its source files, for directory compiles whose worlds import them; needs the std libs.
 */
export const testTreePackage = (ids: readonly TreeSpeciesId[] = VILLAGE_TREE_SPECIES) => ({
  libs: loadStdLibsCached(),
  package: {
    name: 'tree_pkg',
    root: 'assets/structures',
    manifest: {
      format: 'ashfox-package',
      version: 1,
      dependencies: [],
      entries: [],
      modules: ids.map((id) => ({
        subpath: `./${id}`,
        path: `trees/${id}.ashfox`,
      })),
    },
  },
  files: ids.map((id) => {
    const rel = `trees/${id}.ashfox`;
    const source = treeSource(id);
    return { path: `assets/structures/${rel}`, source };
  }),
});

interface TestStampCatalog {
  readonly imports: ReadonlyMap<string, string>;
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  /** Every fort and bridge kit structure and its `alias.design` slices, keyed by alias. */
  readonly kits: WorldStructureCatalog;
}

const stampImport = (
  files: Map<string, string>,
  dir: 'trees' | 'nature' | 'civil',
  alias: string,
  source: string,
): string => {
  const rel = `${dir}/${alias}.ashfox`;
  files.set(`assets/structures/${rel}`, source);
  return `  import "../structures/${rel}" as ${alias};`;
};

export const loadTestStampCatalog = (): TestStampCatalog => {
  if (cached) return cached;
  const files = new Map<string, string>();
  for (const [spec, source] of loadStdLibsCached()) files.set(`library/${spec}.ashfox`, source);
  const imports = [
    ...speciesIds.map((id) => stampImport(files, 'trees', id, treeSource(id))),
    ...familyIds.map((id) => stampImport(files, 'nature', id, naturalSource(id))),
    ...[...stampAliases(testStampKits)].map((alias) =>
      stampImport(files, 'civil', alias, kitSource(alias)),
    ),
  ];
  const entry = 'assets/worlds/stamp_catalog.ashfox';
  const source = `ashfox 1\nworld stamp_catalog {\n${imports.join('\n')}\n  terrain { size = 64u; chunk_size = 64u; }\n}\n`;
  const unit = parseWorldSource(source, entry);
  const resolved = resolveWorldStructures(testStructureCatalog, unit, entry, (p) => files.get(p));
  cached = {
    imports: new Map(unit.entryImports.map((i) => [i.alias, i.path])),
    trees: resolved.trees,
    naturalProps: resolved.naturalProps,
    kits: resolved.structures,
  };
  return cached;
};

/** The full authored fixture tree catalog (every species, every design). */
export const loadTestTreeCatalog = (): WorldTreeCatalog => loadTestStampCatalog().trees;
