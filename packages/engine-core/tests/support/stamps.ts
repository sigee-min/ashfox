import { speciesProfiles, familyProfiles } from './fixtures';
import { type TreeSpeciesId } from '../../src/compiler/world/treeCatalog';
import { type NaturalPropFamily } from '../../src/compiler/world/naturalCatalog';

// Independent structure inputs for the closed world stamp contracts. The names and
// design order belong to the compiler, even in workspaces without public tree entries.
const barkOverrides: Readonly<Record<string, string>> = {
  maple_park: 'oak',
  maple_autumn: 'oak',
  columnar_cypress: 'pine',
  harbor_palm: 'palm',
  ginkgo_gold: 'birch',
};

const spreadOverrides: Readonly<Record<string, number>> = {
  urban_oak_pruned: 4,
  linden_plaza: 4,
  grand_oak: 15,
  umbrella_acacia: 11,
  savanna_twin: 9,
  columnar_cypress: 5,
  harbor_palm: 7,
};

// Leave room for a leaning willow crown to cross a seam nine cells from its trunk.
const stampWidth = (id: TreeSpeciesId) =>
  speciesProfiles[id]!.maxSpreadM + (id === 'weeping_willow' ? 4 : 0);

const treeForm = (id: TreeSpeciesId, name: string, i: number) => {
  const m = speciesProfiles[id]!;
  const center = Math.floor(stampWidth(id) / 2);
  const stem = Math.ceil(Math.sqrt(m.minTrunkSectionM2));
  const forest = m.tier === 'forest';
  const width =
    spreadOverrides[name] ?? (id === 'weeping_willow' ? 13 + i : Math.ceil(m.minSpreadM));
  const start = center - Math.floor(width / 2) - (name === 'gnarled_bank' ? 2 : 0);
  const end = start + width - 1;
  const height =
    name === 'tall_spire'
      ? 25
      : id === 'weeping_willow'
        ? 11 + i
        : Math.min(Math.floor(m.maxHeightM), Math.max(6, Math.ceil(m.minHeightM)) + i);
  const top = height - 1;
  const low = top - (i === 3 || (m.tier === 'street' && i === 2) ? 3 : 2);
  const bark = barkOverrides[name]
    ? 'minecraft:' + barkOverrides[name] + '_log'
    : 'minecraft:' + m.barkBlock;
  const box = (
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    block = name === 'maple_autumn' ? 'russet' : 'leaf',
  ) => `box { from = (${x}b,${y}b,${z}b); to = (${a}b,${b}b,${c}b); block = ${block}; }`;
  const trunk = 'stem_' + i;
  const ops = [];
  if (name === 'tall_spire') {
    for (let y = 3; y <= top; y += 3) {
      const radius = y < 10 ? 3 : y < 19 ? 2 : 1;
      ops.push(box(center - radius, y, center - radius, center + radius, y, center + radius));
    }
  } else if (id === 'alpine_snag' && i > 0) {
    const y = i === 1 ? 5 : 8;
    ops.push(box(start, y, center, end, y, center, trunk));
    ops.push(box(start, y, center, start, y + 2, center, trunk));
  } else {
    const depth = Math.min(width, Math.floor(((height + 2) * stem * stem * 3.5) / width));
    const back = center - Math.floor(depth / 2);
    const front = back + depth - 1;
    ops.push(box(start, low, back, end, low, front));
    ops.push(box(start, top, back, end, top, front));
  }
  if (forest) ops.push(box(center - 1, 0, center - 1, center + stem, 0, center + stem, trunk));
  ops.push(box(center, -2, center, center + stem - 1, top, center + stem - 1, trunk));
  return { palette: `${trunk} = "${bark}[axis=y]";`, ops };
};

export const treeSource = (id: TreeSpeciesId): string => {
  const m = speciesProfiles[id]!;
  const width = stampWidth(id);
  const leaves = id === 'orchard_tree' ? 'berry' : (m.defaultLeafSpecies ?? 'oak');
  const forms = m.variants.map((name, i) => treeForm(id, name, i));
  const flags = (active: number, type: string) =>
    forms.map((_, i) => `use_${i}${type} = ${Number(active === i)};`).join(' ');
  const designs = m.variants
    .map((name, i) => `export design ${name} { ${flags(i, ': int')} }`)
    .join('\n');
  return `ashfox 1
structure ${id} {
 traits { tags = [tree]; }
 size = (${width}b, ${Math.floor(m.maxHeightM) + 2}b, ${width}b);
 origin_y = -2;
 outputs = [glb, java_structure];
 params { ${flags(0, '')} }
 ${designs}
 palette { ${id === 'blossom_maple' ? 'russet = "minecraft:maple_autumn_leaves";' : ''} ${forms.map((f) => f.palette).join(' ')} leaf = "minecraft:${leaves}_leaves"; }
 ${forms.map((f, i) => `repeat { axis = y; count = use_${i}; ${f.ops.join('\n')} }`).join('\n')}
}`;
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
 palette { fill = "minecraft:${block}"; }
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
 palette { brick = "minecraft:stone_bricks"; }
 box { from = (0b, 0b, 0b); to = (${end}b, ${end}b, ${end}b); block = brick; }
}`;
};
