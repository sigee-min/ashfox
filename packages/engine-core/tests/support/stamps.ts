import { familyProfiles } from './fixtures';
import { loadStdLibsCached } from './stdlibs';
import { type TreeSpeciesId } from '../../src/compiler/world/treeCatalog';
import { type NaturalPropFamily } from '../../src/compiler/world/naturalCatalog';

export const canonicalTreeSpecifier = (id: TreeSpeciesId): string =>
  id === 'urban_street_tree' ? 'std/asset/street/urban_street_tree' : `std/asset/tree/${id}`;

/** Loads the canonical `packages/library/std/asset/` source for a shipped tree species. */
export const treeSource = (id: TreeSpeciesId): string => {
  const spec = canonicalTreeSpecifier(id);
  const src = loadStdLibsCached().get(spec);
  if (!src) throw new Error(`Missing canonical tree asset ${spec}`);
  return src;
};

export const naturalSource = (id: NaturalPropFamily): string => {
  const m = familyProfiles[id]!;
  const block = { rock: 'stone', log: 'oak_log', shrub: 'shrub_leaves' }[m.species];
  const designs = m.variants
    .map((name, i) => `export design ${name} { end: int = ${i + 3}; }`)
    .join('\n');
  return `ashfox 1
structure ${id} {
 traits { tags = [prop]; }
 size = (7b, 2b, 3b);
 params { end = 3; }
 ${designs}
 palette { fill = ${block}; }
 box { from = (1b, 0b, 1b); to = (end, 1b, 1b); block = fill; }
}`;
};

const slices = [
  'abutment',
  'pier_cap',
  'pier_shaft',
  'deck_slice',
  'arch_haunch',
  'railing',
  'railing_lantern',
];

export const kitSource = (id: string): string => {
  const bridge = id.startsWith('bridge_');
  const end = bridge ? 0 : 4;
  return `ashfox 1
structure ${id} {
 traits { tags = [prop]; }
 size = (${end + 1}b, ${end + 1}b, ${end + 1}b);
 ${bridge ? slices.map((name) => `export design ${name} {}`).join('\n') : ''}
 palette { brick = stone_bricks; }
 box { from = (0b, 0b, 0b); to = (${end}b, ${end}b, ${end}b); block = brick; }
}`;
};
