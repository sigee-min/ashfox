import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { compileStructureUnits, parseStructureSource } from '../../src/index';
import type { AcousticSpace } from '../../src/project/structure/contract';
import type { StyleDnaArch } from '../../src/compiler/structure/interior/contract';

interface AcousticCase {
  readonly label: string;
  readonly kind: string;
  readonly size: readonly [number, number];
  readonly wallKey: string;
  readonly wallBlock: string;
  readonly arch: StyleDnaArch;
  readonly expected: AcousticSpace;
}

const compileRoomStructure = (spec: AcousticCase) => {
  const [w, d] = spec.size;
  const src = [
    'ashfox 1',
    `structure acoustic_${spec.label} {`,
    `  size = (${w + 2}b, 7b, ${d + 2}b);`,
    '  palette {',
    '    floor_oak = "minecraft:oak_planks";',
    `    ${spec.wallKey} = "${spec.wallBlock}";`,
    '    door_oak = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";',
    '  }',
    '  floor ground {',
    '    y = 0b;',
    '    height = 5b;',
    '    room main {',
    '      from = (1b, 1b);',
    `      size = (${w}b, ${d}b);`,
    `      kind = ${spec.kind};`,
    '      floor = floor_oak;',
    `      wall = ${spec.wallKey};`,
    '      ceiling = floor_oak;',
    '      interior {',
    `        dna { arch = ${spec.arch}; organic = 0; }`,
    '      }',
    '    }',
    '    facade main.south {',
    '      door { at = center; width = 1b; height = 2b; block = door_oak; }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  return compileStructureUnits(
    testStructureCatalog,
    'acoustic.ashfox',
    new Map([['acoustic.ashfox', parseStructureSource(src, 'acoustic.ashfox')]]),
    {},
    (_o, p) => p,
  );
};

const CASES: readonly AcousticCase[] = [
  {
    label: 'small_rustic_5x5',
    kind: 'living',
    size: [5, 5],
    wallKey: 'timber',
    wallBlock: 'minecraft:oak_planks',
    arch: 'rustic',
    expected: 'small_chamber',
  },
  {
    label: 'boundary_interior_12',
    kind: 'living',
    size: [5, 6],
    wallKey: 'timber',
    wallBlock: 'minecraft:oak_planks',
    arch: 'rustic',
    expected: 'small_chamber',
  },
  {
    label: 'boundary_interior_16_timber',
    kind: 'living',
    size: [6, 6],
    wallKey: 'timber',
    wallBlock: 'minecraft:oak_planks',
    arch: 'rustic',
    expected: 'timber_room',
  },
  {
    label: 'rustic_stone_wall',
    kind: 'hall',
    size: [9, 9],
    wallKey: 'stone_wall',
    wallBlock: 'minecraft:stone_bricks',
    arch: 'rustic',
    expected: 'stone_hall',
  },
  {
    label: 'gothic_timber_wall',
    kind: 'hall',
    size: [9, 9],
    wallKey: 'timber',
    wallBlock: 'minecraft:oak_planks',
    arch: 'gothic',
    expected: 'timber_room',
  },
  {
    label: 'gothic_brick_wall',
    kind: 'hall',
    size: [9, 9],
    wallKey: 'brick_wall',
    wallBlock: 'minecraft:bricks',
    arch: 'gothic',
    expected: 'stone_hall',
  },
  {
    label: 'modern_deepslate_wall',
    kind: 'office',
    size: [8, 8],
    wallKey: 'deepslate_wall',
    wallBlock: 'minecraft:deepslate_bricks',
    arch: 'modern',
    expected: 'stone_hall',
  },
  {
    label: 'japanese_small_stone',
    kind: 'living',
    size: [5, 5],
    wallKey: 'cobble_wall',
    wallBlock: 'minecraft:cobblestone',
    arch: 'japanese',
    expected: 'small_chamber',
  },
  {
    label: 'tower_large_timber_wall',
    kind: 'tower',
    size: [7, 7],
    wallKey: 'timber',
    wallBlock: 'minecraft:oak_planks',
    arch: 'rustic',
    expected: 'stone_hall',
  },
  {
    label: 'tower_small_stone_wall',
    kind: 'tower',
    size: [5, 5],
    wallKey: 'stone_wall',
    wallBlock: 'minecraft:stone_bricks',
    arch: 'gothic',
    expected: 'small_chamber',
  },
  {
    label: 'courtyard_gothic_stone',
    kind: 'courtyard',
    size: [9, 9],
    wallKey: 'stone_wall',
    wallBlock: 'minecraft:stone_bricks',
    arch: 'gothic',
    expected: 'outdoor',
  },
];

const testInteriorAndStructureAcousticAgreement = (): void => {
  for (const spec of CASES) {
    const compiled = compileRoomStructure(spec);
    const room = compiled.grid.rooms.find((r) => r.name === 'main');
    const zone = compiled.playableMeta.zones.find((z) => z.id === 'main');
    const interior = compiled.grid.interiors?.find((i) => i.room_id === 'main');
    assert.ok(room && zone && interior, `${spec.label}: missing room, zone, or interior`);
    assert.equal(room.acousticSpace, spec.expected, `${spec.label}: room metadata`);
    assert.equal(zone.acousticSpace, room.acousticSpace, `${spec.label}: playable zone`);
    assert.equal(
      interior.playable_meta.acoustic_space,
      room.acousticSpace,
      `${spec.label}: interior playable metadata`,
    );
  }
  const first = compileRoomStructure(CASES[0]!);
  const second = compileRoomStructure(CASES[0]!);
  assert.equal(
    first.grid.interiors![0]!.playable_meta.acoustic_space,
    second.grid.interiors![0]!.playable_meta.acoustic_space,
  );
};

testInteriorAndStructureAcousticAgreement();
