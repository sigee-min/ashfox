import assert from 'node:assert/strict';
import { isStandCell } from '../../src/compiler/structure/meta/blockPhysics';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import {
  compileAssetWorkspaceEntry,
  compileStructureUnits,
  parseStructureSource,
  type CompiledModel,
  type StructureSourceUnit,
} from '../../src/index';
import { StructureInputError } from '../../src/project/structure/contract';
import { compileFurnishedRoom } from '../support/camera';
import { fixtureProfile, testStructureCatalog } from '../support/look';
import { roomSeries } from '../support/roomseries';
import { VALID_ASSET_SOURCE, validAssetWorkspace } from './asset/fixture';
import { compileStruct } from './structfixture';

const FILE = 'grid.ashfox';
const compileGrid = roomSeries();
const compileUnit = (unit: StructureSourceUnit, customModel?: CompiledModel) =>
  compileStructureUnits(
    customModel
      ? {
          ...testStructureCatalog,
          profiles: new Map([[FILE + '#fixture', fixtureProfile(FILE, customModel, 'ceiling')]]),
        }
      : testStructureCatalog,
    FILE,
    new Map([[FILE, unit]]),
    customModel ? { [FILE + '#fixture']: customModel } : {},
    (_owner, spec) => spec,
  );

const compile = (
  props: string,
  shape = 'rect',
  edits = '',
  customModel?: CompiledModel,
  cold = false,
) => {
  const library = [
    ['fires.', 'hearths', 'fires'],
    ['kit.', 'workshop', 'kit'],
    ['asset = hanging;', 'pendant', 'hanging'],
    ['asset = ledge;', 'wall_shelf', 'ledge'],
    ['asset = mat;', 'rug', 'mat'],
    ['seats.', 'seating', 'seats'],
    ['tables.', 'tables', 'tables'],
  ]
    .filter(([key]) => props.includes(key!))
    .map(([, mod, alias]) => `import "std/asset/furniture/${mod}" as ${alias};`)
    .join(' ');
  const source = `ashfox 1 structure grid {
    ${library}${customModel ? 'import "./fixture.ashfox" as fixture;' : ''}
    size = (15b, 8b, 15b); seed = 71;
    palette { oak = oak_planks; ${edits.includes('block = slab') ? 'slab = oak_slab(type = bottom);' : ''} ${edits.includes('block = fence') ? 'fence = oak_fence;' : ''} }
    floor g { at = 0b; height = 6b;
      room hall { from = (1b, 1b); size = (13b, 13b); kind = hall; shape = ${shape}; floor = oak; wall = oak; ceiling = oak;
        interior { dna { arch = rustic; organic = 0; } architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; } ${props} }
      }
    }
    ${edits}
  }`;
  return library
    ? cold
      ? compileFurnishedRoom('grid', source)
      : compileGrid(source)
    : compileUnit(parseStructureSource(source, FILE), customModel);
};

const PILLAR = 'box { from = (7b, 1b, 7b); to = (7b, 5b, 7b); block = oak; }';
const HOLE = 'carve { from = (7b, 0b, 8b); to = (7b, 0b, 8b); }';
const hasCell = (cells: readonly (readonly number[])[], x: number, z: number): boolean =>
  cells.some((c) => c[0] === x && c[2] === z);

const mountCell = (
  room: NonNullable<ReturnType<typeof compile>['grid']['interiors']>[number],
  id: string,
) => {
  const mount = room.custom_mounts.find((m) => m.id === id);
  if (mount)
    return [Math.floor(mount.colliders[0]!.from[0]), Math.floor(mount.colliders[0]!.from[2])];
  const box = room.ir.boxes.find((b) => b.id.startsWith(id + ':'));
  assert.ok(box, id);
  return [Math.floor(box.from_16[0] / 16), Math.floor(box.from_16[2] / 16)];
};

const twoRoomSource = (hall: string) => `ashfox 1 structure identities {
  size = (22b, 7b, 11b); palette { oak = oak_planks; }
  floor f { at = 0b; height = 5b;
    room hall { from = (1b, 1b); size = (9b, 9b); floor = oak; wall = oak; ceiling = oak;
      interior {
        ${hall}
      }
    }
    room study { from = (12b, 1b); size = (9b, 9b); floor = oak; wall = oak; ceiling = oak;
      interior { place table { asset = tables.SideTable; at = (15, 1, 4); } story tavern_meal { on = table; } }
    }
  }
}`;

const assertDuplicateId = (build: () => unknown, id: string, line: number): void => {
  assert.throws(build, (error: unknown) => {
    assert.ok(error instanceof StructureInputError);
    assert.deepEqual(
      [
        error.detail.code,
        error.detail.actual,
        error.detail.pointer,
        error.diagnostics[0]?.location?.file,
        error.diagnostics[0]?.location?.line,
      ],
      [
        'structure.duplicate-interior-prop-id',
        `duplicate "${id}"`,
        'room "hall".interior',
        FILE,
        line,
      ],
    );
    return true;
  });
};

// 1. Duplicate prop IDs, generated member collision, and room-scoped prop IDs.
for (const [first, second, id] of [
  [
    'place shared { asset = tables.SideTable; }',
    'place shared { asset = tables.SideTable; }',
    'shared',
  ],
  ['place place_2 { asset = a; }', 'place { asset = b; }', 'place_2'],
  [
    'wall_line { on = [north, south]; place seat { asset = seats.OakBench; } }',
    'wall_line { on = [north, east]; place seat { asset = seats.OakBench; } }',
    'seat@north_0',
  ],
  [
    'place shared { asset = tables.SideTable; }',
    'platform stage { place shared { asset = seats.OakChair; } }',
    'shared',
  ],
  ['place shared { asset = a; group = g; }', 'place shared { asset = b; group = h; }', 'shared'],
] as const) {
  assertDuplicateId(
    () => compileUnit(parseStructureSource(twoRoomSource(first + '\n        ' + second), FILE)),
    id,
    7,
  );
}
{
  const unit = parseStructureSource(
    twoRoomSource(
      'wall_line { on = [north, south]; place group { asset = tables.SideTable; } }\n        place member { asset = tables.SideTable; }',
    ),
    FILE,
  );
  const [floor] = unit.ops;
  assert.ok(floor?.op === 'floor');
  const [hall, study] = floor.ops;
  assert.ok(hall?.op === 'room' && hall.interior && study?.op === 'room');
  const [member] = hall.interior.props;
  assert.ok(member);
  const interior = { ...hall.interior, props: [{ ...member, id: 'group@north_0' }] };
  assertDuplicateId(
    () => compileUnit({ ...unit, ops: [{ ...floor, ops: [{ ...hall, interior }, study] }] }),
    'group@north_0',
    7,
  );
}
{
  const { grid } = compileFurnishedRoom(
    'identities',
    twoRoomSource(
      'place decoy { asset = tables.SideTable; at = (2, 1, 2); } place table { asset = tables.SideTable; at = (6, 1, 6); } story tavern_meal { on = table; }',
    ).replace(
      'structure identities {',
      'structure identities { import "std/asset/furniture/tables" as tables;',
    ),
  );
  const [hall, study] = grid.interiors ?? [];
  assert.ok(hall && study);
  assert.deepEqual(
    hall.input.props?.map((p) => p.id),
    ['decoy', 'table'],
  );
  assert.deepEqual(
    study.input.props?.map((p) => p.id),
    ['table'],
  );
  for (const room of [hall, study]) {
    const story = room.input.stories?.[0];
    const table = room.custom_mounts.find((m) => m.id === 'table')?.colliders[0];
    const station = room.playable_meta.hooks.find((h) => h.id === `${story?.id}:station`);
    assert.ok(story?.on_target === 'table' && table && station);
    assert.deepEqual(station.position, [
      (table.from[0] + table.to[0]) / 2,
      table.to[1],
      (table.from[2] + table.to[2]) / 2,
    ]);
  }
}

// 2. Comfortable headroom coverage.
for (const [label, ceiling, ratio, score] of [
  ['nook', 'set { at = (2b, 3b, 2b); block = stair; }', 0.95, 20],
  ['low ceiling', 'box { from = (2b, 3b, 2b); to = (6b, 3b, 5b); block = oak; }', 0, 13],
] as const) {
  const src = `ashfox 1 structure grid {
    size = (9b, 7b, 8b); seed = 71;
    palette { oak = oak_planks; ${ceiling.includes('block = stair') ? 'stair = oak_stairs(facing = east, half = top);' : ''} }
    floor g { at = 0b; height = 5b; room hall { from = (1b, 1b); size = (7b, 6b); kind = hall; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } architecture { floor_pattern = plank; baseboard = none; wainscot = none; ceiling = flat; } } } }
    ${ceiling}
  }`;
  const room = compileStruct(src, FILE).grid.interiors![0]!;
  assert.deepEqual(
    [
      room.ir.clear_path_cells.length,
      room.audit.metrics.min_headroom_b,
      room.audit.metrics.comfortable_headroom_ratio,
    ],
    [20, 2, ratio],
    label,
  );
  assert.equal(room.audit.hard_gates.find((g) => g.id === 'canonical_headroom')!.passed, true);
  const circ = room.audit.submetrics.find((m) => m.id === 'interior.circulation')!;
  assert.equal(circ.score, score, label);
  assert.match(circ.detail, new RegExp(`${ratio * 100}% with >= 3b headroom`));
}

// 3. Grid/shape circulation, explicit collisions, mounts, framed provenance, wall contact, custom ceiling fixture.
for (const shape of ['rect', 'octagon']) {
  const props =
    'partition a { style = screen; axis = x; at = 5; from = 4; to = 10; doorway_at = 6; doorway_width = 2; } place seat { asset = seats.OakChair; } place carpet { asset = mat; at = (9, 1, 9); }';
  const edits = `${PILLAR} ${HOLE} set { at = (2b, 0b, 2b); block = oak; }`;
  const product = compile(props, shape, edits, undefined, true);
  const room = product.grid.interiors![0]!;
  const path = room.ir.clear_path_cells;
  const descriptors = product.grid.states.map(describeBlockState);
  assert.ok(
    path.every(([x, y, z]) => isStandCell(product.grid, descriptors, x, y, z)),
    shape,
  );
  assert.ok(
    !hasCell(path, 7, 7) && !hasCell(path, 7, 8) && !hasCell(path, 4, 5) && hasCell(path, 9, 9),
  );
  assert.equal(hasCell(path, 2, 2), shape === 'rect');
  const hook = room.playable_meta.hooks.find((h) => h.kind === 'sit' && h.prop_id === 'seat');
  assert.ok(hook?.kind === 'sit');
  const [x, y, z] = hook.position.map(Math.floor);
  assert.ok(
    isStandCell(product.grid, descriptors, x!, y!, z!) &&
      `${x},${z}` !== '7,7' &&
      `${x},${z}` !== '7,8',
  );
  assert.deepEqual(compile(props, shape, edits).grid.interiors![0]!.ir, room.ir);
}

for (const [props, shape, edit, pat] of [
  [
    'place seat { asset = seats.OakChair; at = (7, 1, 7); }',
    'rect',
    PILLAR,
    /prop seat conflicts with real grid/,
  ],
  [
    'place seat { asset = seats.OakChair; at = (7, 1, 8); }',
    'rect',
    HOLE,
    /prop seat conflicts with real grid/,
  ],
  [
    'place void_seat { asset = seats.OakChair; at = (2, 1, 2); }',
    'octagon',
    'set { at = (2b, 0b, 2b); block = oak; }',
    /prop void_seat conflicts with real grid/,
  ],
  [
    'place carpet { asset = mat; at = (7, 1, 8); }',
    'rect',
    HOLE,
    /prop carpet conflicts with real grid/,
  ],
  [
    'place seat { asset = seats.OakChair; }',
    'rect',
    'box { from = (2b, 1b, 2b); to = (12b, 2b, 12b); block = oak; }',
    /prop seat has no free supported placement/,
  ],
  [
    'place shelf { asset = ledge; at = (7, 3, 7); facing = east; }',
    'rect',
    '',
    /prop shelf conflicts with real grid/,
  ],
  [
    'place elevated { asset = seats.OakChair; at = (7, 3, 7); }',
    'rect',
    '',
    /prop elevated conflicts with real grid/,
  ],
  [
    'place lamp { asset = hanging; at = (7, 4.875, 7); }',
    'rect',
    'carve { from = (7b, 6b, 7b); to = (7b, 6b, 7b); }',
    /prop lamp conflicts with real grid/,
  ],
  [
    'place lamp { asset = hanging; at = (7, 3, 7); }',
    'rect',
    '',
    /prop lamp conflicts with real grid/,
  ],
  ['story tavern_meal { on = missing_table; }', 'rect', '', /existing supporting surface/],
] as const) {
  assert.throws(() => compile(props, shape, edit), pat);
}

{
  const hole = 'carve { from = (2b, 0b, 7b); to = (2b, 0b, 7b); }';
  const mounted = compile(
    'place shelf { asset = ledge; at = (2, 3, 7); facing = east; }',
    'rect',
    hole,
  );
  assert.ok(
    mounted.grid.interiors![0]!.custom_mounts.some(
      (b) => b.id === 'shelf' && b.mount_on === 'wall' && b.colliders.length,
    ),
  );
  const pendant = compile(
    'place lamp { asset = hanging; }',
    'rect',
    'carve { from = (7b, 6b, 7b); to = (7b, 6b, 7b); }',
  );
  const light = pendant.grid.interiors![0]!.playable_meta.hooks.find(
    (h) => h.kind === 'toggle_light' && h.id.includes('lamp'),
  );
  assert.ok(light && (Math.floor(light.position[0]) !== 7 || Math.floor(light.position[2]) !== 7));
  assert.ok(
    hasCell(
      compile(
        'platform stage { from = (8, 8); size = (2, 2); height = 0.25b; place carpet { asset = mat; } }',
      ).grid.interiors![0]!.ir.clear_path_cells,
      8,
      8,
    ),
  );
  assert.ok(
    !hasCell(
      compile('place rack { asset = kit.ToolRack; at = (2, 1, 7); facing = east; }').grid
        .interiors![0]!.ir.clear_path_cells,
      2,
      7,
    ),
  );
}

for (const [rotate, offset, blocked] of [
  [0, '(3b, 0b, 4b)', '(5b, 1b, 6b)'],
  [90, '(16b, 0b, 3b)', '(14b, 1b, 5b)'],
] as const) {
  const framed = (member: string) =>
    compileGrid(`ashfox 1 structure grid {
      import "std/asset/furniture/seating" as seats; ${member.includes('tables.') ? 'import "std/asset/furniture/tables" as tables;' : ''}
      size = (24b, 8b, 24b); seed = 71; palette { oak = oak_planks; }
      prefab wing { floor g { at = 0b; height = 6b; room hall { from = (1b, 1b); size = (13b, 13b); kind = hall; floor = oak; wall = oak; ceiling = oak; interior { dna { arch = rustic; organic = 0; } wall_line { on = north; ${member} } } } } }
      place wing { at = ${offset}; rotate = ${rotate}; } set { at = ${blocked}; block = oak; }
    }`).grid.interiors![0]!;
  const generated = framed('place seat { asset = seats.OakChair; }');
  const seat = generated.input.props!.find((p) => p.id === 'seat')!;
  const hook = generated.playable_meta.hooks.find((h) => h.kind === 'sit' && h.prop_id === 'seat');
  assert.ok(seat.at_explicit === false && hook);
  assert.notDeepEqual(hook.position.map(Math.floor), seat.at);
  assert.ok(
    framed(
      'place desk { asset = tables.SideTable; } place chair_a { asset = seats.OakChair; }',
    ).input.props!.every((p) => p.at_explicit === false),
  );
  assert.throws(
    () => framed('place seat { asset = seats.OakChair; at = (2, 1, 2); }'),
    /Room .*hall prop seat conflicts with real grid/,
  );
  assert.throws(
    () =>
      framed(
        'place desk { asset = tables.SideTable; at = (2, 1, 2); } place chair_a { asset = seats.OakChair; }',
      ),
    /prop desk conflicts with real grid/,
  );
}

{
  const pendants = compile('place first { asset = hanging; } place second { asset = hanging; }')
    .grid.interiors![0]!;
  assert.notDeepEqual(mountCell(pendants, 'first'), mountCell(pendants, 'second'));
  const walls = compile(
    'place lower { asset = kit.ToolRack; at = (2, 2, 7); facing = east; } place upper { asset = kit.ToolRack; at = (2, 4, 7); facing = east; } place overlap { asset = kit.ToolRack; at = (2, 4, 7); facing = east; }',
  ).grid.interiors![0]!;
  assert.deepEqual(mountCell(walls, 'lower'), mountCell(walls, 'upper'));
  assert.notDeepEqual(mountCell(walls, 'upper'), mountCell(walls, 'overlap'));
  const [stove, rack] = [
    'place stove { asset = fires.Fireplace; at = (2, 1, 7); facing = east; }',
    'place rack { asset = kit.ToolRack; at = (2, 2.75, 7); facing = east; }',
  ];
  for (const props of [`${stove} ${rack}`, `${rack} ${stove}`]) {
    const tall = compile(props).grid.interiors![0]!;
    assert.notDeepEqual(mountCell(tall, 'stove'), mountCell(tall, 'rack'));
  }
}

{
  const rack = (y: number) =>
    `place rack { asset = kit.ToolRack; at = (2, ${y}, 7); facing = east; }`;
  const cut = 'carve { from = (1b, 2b, 7b); to = (1b, 5b, 7b); }';
  const slab = cut + ' set { at = (1b, 2b, 7b); block = slab; }';
  const fence = cut + ' set { at = (1b, 3b, 7b); block = fence; }';
  assert.ok(compile(rack(2.75)).grid.interiors![0]!.ir.boxes.length);
  for (const [y, edit] of [
    [2.75, slab],
    [2.25 + 4.8 / 16, slab],
    [2.5, slab],
    [2.75, cut],
    [2.75, fence],
  ] as const) {
    assert.throws(() => compile(rack(y), 'rect', edit), /prop rack conflicts with real grid/);
  }
  assert.equal(
    compile(rack(2.25), 'rect', slab).grid.interiors![0]!.custom_mounts[0]!.colliders[0]!.from[1],
    2.25,
  );
  assert.ok(compile(rack(2), 'rect', slab).grid.interiors![0]!.ir.boxes.length);
}

for (const drop of [1, 2]) {
  const model = compileAssetWorkspaceEntry(
    validAssetWorkspace(
      VALID_ASSET_SOURCE.replace('4u, 4u, 4u', `4u, ${16 * drop}u, 4u`).replaceAll(
        '8px',
        `${16 * drop + 4}px`,
      ),
    ),
    { packageName: 'wolf', entryName: 'wolf' },
  );
  assert.ok(model.ok);
  const product = compile(
    `place custom { asset = fixture; at = (7, ${6 - drop}, 7); }`,
    'rect',
    '',
    model.model,
  );
  const room = product.grid.interiors![0]!;
  assert.ok(product.bakedMesh.instances.some((i) => i.assetKey === FILE + '#fixture'));
  assert.deepEqual(
    [room.custom_mounts.length, room.custom_mounts[0]!.mount_on, room.custom_mounts[0]!.at_16[1]],
    [1, 'ceiling', (6 - drop) * 16],
  );
}

console.log('ashfox real grid interior occupancy tests ok');
