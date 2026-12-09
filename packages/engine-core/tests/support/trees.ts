import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type { WorldTreeCatalog } from '../../src/compiler/world';
import {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import { parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from './showcasecache';

const SHOWCASE_ASSETS = path.resolve(__dirname, '../../../../showcase/assets');

let cached: WorldTreeCatalog | undefined;

/** The catalog species village dressing plants (yards, orchards, the green, boulevards). */
export const VILLAGE_TREE_SPECIES: readonly TreeSpeciesId[] = [
  'english_oak',
  'blossom_maple',
  'silver_birch',
  'orchard_tree',
  'urban_street_tree',
];

/**
 * A workspace package of showcase tree species (importable modules under `assets/structures`)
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
      modules: ids.map((id) => ({ subpath: `./${id}`, path: `trees/${id}.ashfox` })),
    },
  },
  files: ids.map((id) => {
    const rel = `${TREE_SPECIES_META[id].structureRef}.ashfox`;
    const source = fs.readFileSync(path.join(SHOWCASE_ASSETS, 'structures', rel), 'utf8');
    return { path: `assets/structures/${rel}`, source };
  }),
});

/**
 * The full authored showcase tree catalog (every species, every design), compiled through the
 * same world import path a `.ashfox` world uses. Unit-test worlds stamp these real variants.
 */
export const loadTestTreeCatalog = (): WorldTreeCatalog => {
  if (cached) return cached;
  const files = new Map<string, string>();
  for (const [spec, source] of loadStdLibsCached()) files.set(`library/${spec}.ashfox`, source);
  const imports = TREE_SPECIES_IDS.map((id) => {
    const rel = `${TREE_SPECIES_META[id].structureRef}.ashfox`;
    files.set(
      `assets/structures/${rel}`,
      fs.readFileSync(path.join(SHOWCASE_ASSETS, 'structures', rel), 'utf8'),
    );
    return `  import "../structures/${rel}" as ${id};`;
  });
  const entry = 'assets/worlds/tree_catalog.ashfox';
  const source = `ashfox 1\nworld tree_catalog {\n${imports.join('\n')}\n  terrain { size = 64u; chunk_size = 64u; }\n}\n`;
  cached = resolveWorldStructures(parseWorldSource(source, entry), entry, (p) =>
    files.get(p),
  ).trees;
  return cached;
};
