import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type { WorldTreeCatalog } from '../../src/compiler/world';
import { TREE_SPECIES_IDS, TREE_SPECIES_META } from '../../src/compiler/world/treeCatalog';
import { parseWorldSource } from '../../src/project/world';
import { loadStdLibsCached } from './showcasecache';

const SHOWCASE_ASSETS = path.resolve(__dirname, '../../../../showcase/assets');

let cached: WorldTreeCatalog | undefined;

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
