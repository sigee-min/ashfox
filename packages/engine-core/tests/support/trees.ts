import fs from 'node:fs';
import path from 'node:path';
import { resolveWorldStructures } from '../../src/compiler/directory/world';
import type { WorldTreeCatalog } from '../../src/compiler/world';
import type { WorldStructureCatalog } from '../../src/compiler/world/contract';
import {
  NATURAL_PROP_FAMILIES,
  NATURAL_PROP_META,
  type WorldNaturalCatalog,
} from '../../src/compiler/world/naturalCatalog';
import {
  TREE_SPECIES_IDS,
  TREE_SPECIES_META,
  type TreeSpeciesId,
} from '../../src/compiler/world/treeCatalog';
import { parseWorldSource } from '../../src/project/world';
import {
  WORLD_BRIDGE_STYLES,
  WORLD_FORT_KITS,
  bridgeKitAlias,
} from '../../src/project/world/contract';
import { loadStdLibsCached } from './showcasecache';

const SHOWCASE_ASSETS = path.resolve(__dirname, '../../../../showcase/assets');

let cached: TestShowcaseCatalog | undefined;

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

interface TestShowcaseCatalog {
  readonly trees: WorldTreeCatalog;
  readonly naturalProps: WorldNaturalCatalog;
  /** Every fort and bridge kit structure and its `alias.design` slices, keyed by alias. */
  readonly kits: WorldStructureCatalog;
}

/** Fort and bridge kit aliases with their showcase structure refs (`civil/<alias>`). */
const KIT_ALIASES: readonly string[] = [
  ...WORLD_FORT_KITS,
  ...WORLD_BRIDGE_STYLES.map((style) => bridgeKitAlias(style)),
];

const showcaseImport = (files: Map<string, string>, rel: string, alias: string): string => {
  files.set(
    `assets/structures/${rel}`,
    fs.readFileSync(path.join(SHOWCASE_ASSETS, 'structures', rel), 'utf8'),
  );
  return `  import "../structures/${rel}" as ${alias};`;
};

/**
 * The full authored showcase stamping catalog (every tree species, natural family and fort and
 * bridge kit with every design), compiled through the same world import path a `.ashfox` world
 * uses, so unit-test worlds stamp the real variants and kit slices.
 */
export const loadTestShowcaseCatalog = (): TestShowcaseCatalog => {
  if (cached) return cached;
  const files = new Map<string, string>();
  for (const [spec, source] of loadStdLibsCached()) files.set(`library/${spec}.ashfox`, source);
  const imports = [
    ...TREE_SPECIES_IDS.map((id) =>
      showcaseImport(files, `${TREE_SPECIES_META[id].structureRef}.ashfox`, id),
    ),
    ...NATURAL_PROP_FAMILIES.map((id) =>
      showcaseImport(files, `${NATURAL_PROP_META[id].structureRef}.ashfox`, id),
    ),
    ...KIT_ALIASES.map((alias) => showcaseImport(files, `civil/${alias}.ashfox`, alias)),
  ];
  const entry = 'assets/worlds/showcase_catalog.ashfox';
  const source = `ashfox 1\nworld showcase_catalog {\n${imports.join('\n')}\n  terrain { size = 64u; chunk_size = 64u; }\n}\n`;
  const resolved = resolveWorldStructures(parseWorldSource(source, entry), entry, (p) =>
    files.get(p),
  );
  cached = {
    trees: resolved.trees,
    naturalProps: resolved.naturalProps,
    kits: resolved.structures,
  };
  return cached;
};

/** The full authored showcase tree catalog (every species, every design). */
export const loadTestTreeCatalog = (): WorldTreeCatalog => loadTestShowcaseCatalog().trees;
