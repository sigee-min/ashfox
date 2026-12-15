import { ownedCopy, publishReadonly } from '../../src/readonlyBuffer';
import { decodeStructureNbt, exportStructureNbt } from '../../src/export/minecraft/nbt';
import { compileFurnishedRoom } from '../support/camera';
import { loadStdLibsCached } from '../support/stdlibs';
import { readPaletteState as asState } from '../../src/project/structure/block';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import {
  parseStructureSource,
  parseWorldSource,
  searchVirtualLibraries,
  StructureInputError,
  WorldInputError,
} from '../../src/index';
import { emitRoof } from '../../src/compiler/structure/roof/roof';
import {
  emitFlatParapetRoof,
  emitCantileverRoof,
  emitArmoredBulkheadRoof,
} from '../../src/compiler/structure/roof/roofDeck';
import { DECK_ROOF_STYLES, type IntVec3 } from '../../src/project/structure/contract';
import type { StructureSourceUnit } from '../../src/project/structure/contract';
import { loadBundledStdLibrary } from '../../../asset-build/src/node/stdlib';

const wrapRoom = (
  name: string,
  interiorBody: string,
  extraTop = '',
  extraPalette = '',
): string => `ashfox 1
structure ${name} {
  size = (13b, 9b, 13b);
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    ${extraPalette}
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (1b, 1b); size = (11b, 11b); kind = tavern;
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; }
        ${interiorBody}
      }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
  ${extraTop}
}`;

const STRUCTURES = ['cottage_a', 'keep_b'] as const;

// #55: furnish op (hang & place_anchor) fails closed across K >= 2 structures;
// sub-voxel pendant & chandelier emit real geometry + toggle_light hooks illuminating the room.
for (const name of STRUCTURES) {
  assert.throws(
    () =>
      parseStructureSource(
        wrapRoom(
          name,
          '',
          'furnish hall { hang { block = oak; at = ceiling_center; drop = 1b; } }',
        ),
        `${name}.ashfox`,
      ),
    StructureInputError,
  );
  assert.throws(
    () =>
      parseStructureSource(
        wrapRoom(name, '', 'furnish hall { place_anchor { prefab = X; on = nw; } }'),
        `${name}.ashfox`,
      ),
    StructureInputError,
  );
  for (const kind of ['pendant', 'chandelier'] as const) {
    assert.throws(
      () =>
        parseStructureSource(
          wrapRoom(name, `${kind} room_lamp { on = center; }`),
          name + '.ashfox',
        ),
      StructureInputError,
    );
    const src = wrapRoom(name, 'place room_lamp { asset = hanging; }').replace(
      'structure ' + name + ' {',
      'structure ' + name + ' { import "std/asset/furniture/' + kind + '" as hanging;',
    );
    const prod = compileFurnishedRoom(name, src);
    const interior = prod.grid.interiors![0]!;
    assert.ok(
      interior.custom_mounts.some(
        (m) => m.id === 'room_lamp' && m.mount_on === 'ceiling' && m.colliders.length > 0,
      ),
      `${name}/${kind} must emit 1/16 sub-voxel ceiling light geometry`,
    );
    assert.ok(
      interior.playable_meta.hooks.some((h) => h.kind === 'toggle_light'),
      `${name}/${kind} must emit toggle_light hook`,
    );
    assert.ok(
      prod.audit.metrics.litInteriorRatio > 0.5,
      `${name}/${kind} must illuminate room interior`,
    );
  }
}

for (const [name, activity] of [
  ['floor_lamp', 'illuminate'],
  ['pendant', 'display'],
] as const) {
  const key = 'std/asset/furniture/' + name;
  const libs = new Map(loadStdLibsCached());
  libs.set(key, libs.get(key)!.replace('[illuminate]', '[' + activity + ']'));
  const src = wrapRoom('negative', 'place fixture { asset = source; }').replace(
    'structure negative {',
    'structure negative { import "' + key + '" as source;',
  );
  const room = compileFurnishedRoom('negative', src, libs).grid.interiors![0]!;
  assert.ok(room.anchors?.some((a) => a.schema === 'std.toggle_light'));
  assert.deepEqual(
    room.nbt_lowering.blocks,
    compileFurnishedRoom('negative', wrapRoom('negative', '')).grid.interiors![0]!.nbt_lowering
      .blocks,
  );
}
// #55 regression: Gothic chandeliers with non-default drop (1, 1.5, 2) stay flush with the
// ceiling (0 gap) and retain ceiling-supported soul_lanterns + chains after NBT lowering.
for (const drop of [1, 1.5, 2] as const) {
  const src = `ashfox 1
structure gothic_drop_${String(drop).replace('.', '_')} {
 import "std/asset/furniture/lighting" as lights;
  size = (13b, 10b, 13b);
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 7b;
    room nave {
      from = (1b, 1b); size = (11b, 11b); kind = hall;
      floor = oak; wall = stone; ceiling = oak;
      interior {
        dna { arch = gothic; mood = warm_hearth; }
        place nave_light { asset = lights.Chandelier; }
      }
    }
    facade nave.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`;
  const libs = new Map(loadStdLibsCached());
  const key = 'std/asset/furniture/chandelier';
  libs.set(key, libs.get(key)!.replace('14u, 2u)', String(drop * 16 - 2) + 'u, 2u)'));
  const prod = compileFurnishedRoom('gothic_drop_' + String(drop).replace('.', '_'), src, libs);
  const interior = prod.grid.interiors![0]!;
  assert.ok(interior.nbt_lowering.clearance.passed);
  const lamps = interior.nbt_lowering.blocks.filter(
    (b) =>
      b.pos[0] > 1 &&
      b.pos[0] < 9 &&
      b.pos[2] > 1 &&
      b.pos[2] < 9 &&
      b.state === 'minecraft:soul_lantern[hanging=true]',
  );
  assert.equal(lamps.length, 1);
  const chains = interior.nbt_lowering.blocks.filter((b) => b.state === 'minecraft:chain[axis=y]');
  const [x, y, z] = lamps[0]!.pos;
  assert.deepEqual(
    chains.map((b) => b.pos),
    Array.from({ length: Math.ceil(drop) - 1 }, (_, i) => [x, y + 1 + i, z]),
  );
  // Remove the actual attachment from the integrated grid. Neither the light
  // nor its chain may float, even though the room alone has a ceiling.
  const voxels = ownedCopy(prod.grid.voxels);
  const [w, , d] = prod.grid.size;
  const [ox, , oz] = interior.input.bounds_from;
  const top = interior.input.bounds_to[1];
  const index = (top * d + oz + z) * w + ox + x;
  assert.ok(voxels[index]! > 0);
  voxels[index] = 0;
  const decoded = decodeStructureNbt(
    exportStructureNbt({ ...prod, grid: { ...prod.grid, voxels: publishReadonly(voxels) } }),
  );
  const column = decoded.blocks.filter(
    ({ pos }) => pos[0] === ox + x && pos[2] === oz + z && pos[1] >= y && pos[1] <= top,
  );
  assert.equal(column.length, top - y + 1);
  for (const cell of column) assert.equal(decoded.palette[cell.state]!.Name, 'minecraft:air');
  const ceilingY16 = interior.input.bounds_to[1] * 16;
  const colliders = interior.custom_mounts.find((m) => m.id === 'nave_light')!.colliders;
  assert.equal(Math.min(...colliders.map((c) => c.from[1])), ceilingY16 / 16 - drop);
  const maxTopY16 = Math.max(...colliders.map((c) => c.to[1])) * 16;
  assert.equal(
    maxTopY16,
    ceilingY16,
    `drop=${drop} chandelier canopy must touch ceiling (${ceilingY16}), got ${maxTopY16}`,
  );
  assert.ok(
    interior.nbt_lowering.palette.includes('minecraft:soul_lantern[hanging=true]'),
    `drop=${drop} gothic chandelier must retain soul_lantern after NBT floating-prune`,
  );
  if (drop > 1) {
    assert.ok(
      interior.nbt_lowering.palette.includes('minecraft:chain[axis=y]'),
      `drop=${drop} gothic chandelier must emit chain support to ceiling in NBT`,
    );
  }
}

// #64: All 17 retired interior alias keys fail closed across K >= 2 structures.
const RETIRED_INTERIOR_ALIASES: readonly string[] = [
  'alcove a { kind = display; wall = north; at_u = 3; width = 2; height = 2; }',
  'alcove a { kind = display; wall = north; width_b = 2; height = 2; }',
  'alcove a { kind = display; wall = north; width = 2; height_b = 2; }',
  'alcove a { alcove_kind = display; wall = north; width = 2; height = 2; }',
  'alcove a { kind = display; wall = north; depth_16 = 8; }',
  'alcove a { kind = display; wall = north; y_offset_16 = 16; }',
  'platform p { on = north; size = (3, 2); height_16 = 4; }',
  'mezzanine m { on = north; depth = 2; y_offset_b = 4; }',
  'bay_rhythm { bay_spacing_b = 3; }',
  'vault { ridge_height_16 = 32; }',
  'partition p { style = screen; axis = x; at_pos = 5; from = 1; to = 9; }',
  'partition p { style = screen; axis = x; at = 5; span_from = 1; to = 9; }',
  'partition p { style = screen; axis = x; at = 5; from = 1; span_to = 9; }',
  'drapery chains { from = (16, 48, 16); to = (64, 48, 64); sag_16 = 8; }',
  'table t { at = (4, 1, 4); style_override = rustic; }',
  'table t { at = (4, 1, 4); asset_alias = oak; }',
  'dining_set d { at = (4, 1, 4); seat_count = 4; }',
];
for (const name of STRUCTURES) {
  for (const badStmt of RETIRED_INTERIOR_ALIASES) {
    assert.throws(
      () => parseStructureSource(wrapRoom(name, badStmt), `${name}.ashfox`),
      StructureInputError,
      `Expected retired alias to fail: ${badStmt}`,
    );
  }
}

// #65: 4 plural prop keywords & dual prop/story/drapery headers fail closed.
const RETIRED_PLURALS_AND_HEADERS: readonly string[] = [
  'tables t { at = (4, 1, 4); }',
  'sofas s { at = (4, 1, 4); }',
  'terminals m { at = (4, 1, 4); }',
  'cushions c { at = (4, 1, 4); }',
  'prop desk { kind = table; at = (4, 1, 4); }',
  'story { kind = tavern_meal; }',
  'drapery { kind = curtains; on = windows; }',
  'drapery banner { kind = banner; on = ceiling_span; }',
];
for (const badStmt of RETIRED_PLURALS_AND_HEADERS) {
  assert.throws(
    () => parseStructureSource(wrapRoom('cottage_a', badStmt), 'cottage_a.ashfox'),
    StructureInputError,
    `Expected retired header/plural to fail: ${badStmt}`,
  );
}

// #66: Unitless platform/sunken height fails closed; explicit b and u units decode equivalently.
for (const badHeight of [
  'platform p { on = north; size = (3, 2); height = 0.25; }',
  'sunken s { from = (3, 3); size = (2, 2); height = -0.25; }',
  'platform p { on = north; size = (3, 2); height = 4; }',
]) {
  assert.throws(
    () => parseStructureSource(wrapRoom('cottage_a', badHeight), 'cottage_a.ashfox'),
    StructureInputError,
    `Expected unitless height to fail: ${badHeight}`,
  );
}
const unitB = parseStructureSource(
  wrapRoom(
    'unit_b',
    'platform p { on = north; size = (3, 2); height = 0.25b; } sunken s { from = (3, 3); size = (2, 2); height = -0.25b; }',
  ),
  'unit_b.ashfox',
);
const unitU = parseStructureSource(
  wrapRoom(
    'unit_u',
    'platform p { on = north; size = (3, 2); height = 4u; } sunken s { from = (3, 3); size = (2, 2); height = -4u; }',
  ),
  'unit_u.ashfox',
);
const getVolumes = (u: StructureSourceUnit) => {
  const floor = u.ops.find((o) => o.op === 'floor');
  assert.ok(floor && floor.op === 'floor');
  const room = floor.ops.find((o) => o.op === 'room');
  assert.ok(room && room.op === 'room' && room.interior);
  return room.interior.volumes;
};
assert.deepEqual(getVolumes(unitB), getVolumes(unitU));

// #67: Deck roof styles require explicit ridge (no gable/stair fallback chain).
const ROOF_PALETTE =
  'ridge = "minecraft:smooth_quartz_slab[type=bottom]"; stair = "minecraft:spruce_stairs";';
for (const style of ['flat_parapet', 'cantilever'] as const) {
  assert.throws(
    () =>
      parseStructureSource(
        wrapRoom(
          'deck_bad',
          '',
          `roof { on = hall; style = ${style}; gable = stone; stair = stair; }`,
          ROOF_PALETTE,
        ),
        'deck_bad.ashfox',
      ),
    StructureInputError,
  );
  assert.doesNotThrow(() =>
    parseStructureSource(
      wrapRoom('deck_ok', '', `roof { on = hall; style = ${style}; ridge = ridge; }`, ROOF_PALETTE),
      'deck_ok.ashfox',
    ),
  );
}

const deckEmitters = {
  flat_parapet: emitFlatParapetRoof,
  cantilever: emitCantileverRoof,
  armored_bulkhead: emitArmoredBulkheadRoof,
};
const deckSource = (style: string) =>
  wrapRoom(
    'deck',
    '',
    `roof { on = hall; style = ${style}; stair = stair; ridge = ridge; }`,
    ROOF_PALETTE,
  );
assert.throws(
  () => parseStructureSource(deckSource('unknown'), 'deck.ashfox'),
  StructureInputError,
);
for (const style of DECK_ROOF_STYLES) {
  parseStructureSource(deckSource(style), 'deck.ashfox');
  const op = {
    style,
    axis: 'z',
    from: [1, 1, 1],
    to: [9, 5, 9],
    pitch: 'standard',
    overhang: 0,
    stair: 'minecraft:spruce_stairs',
    ridge: 'minecraft:stone',
  } as const;
  const resolve = (state: string) => ({
    state: asState(state),
    assetAlias: null,
    definition: testStructureCatalog.blocks.get(state.replace('minecraft:', '').split('[')[0]!)
      ?.value,
  });
  const expected: IntVec3[] = [];
  deckEmitters[style](op, op.from, op.to, (x, y, z) => expected.push([x, y, z]), resolve, 'deck');
  const writes: IntVec3[] = [];
  const actual = emitRoof(
    op,
    new Map(),
    (x, y, z) => writes.push([x, y, z]),
    () => {},
    resolve,
    'deck',
  );
  assert.ok(expected.length > 0);
  assert.deepEqual(writes, expected, style);
  assert.equal(actual.peakY, Math.max(...expected.map((c) => c[1])));
}

// #62 & #73: World landmark height, zone at/radius/4-tuple, and flat patrol_routes fail closed across K >= 2 worlds.
const wrapWorld = (name: string, body: string): string => `ashfox 1
world ${name} {
  terrain { size = 128u; chunk_size = 64u; seed = 7; }
  region r0 { landform = basin; at = (0, 0); radius = 48; elevation = 24; climate = temperate; }
  ${body}
}`;
for (const worldName of ['basin_w', 'highland_w'] as const) {
  for (const badBody of [
    'landmark spire { kind = lighthouse; at = (0, -20); height = 40; }',
    'zone haven { kind = safe_haven; at = (0, 0); radius = 24; }',
    'zone haven { kind = safe_haven; bounds = (0, 0, 20, 20); }',
    'zone wild { bounds = ((-10, -10), (10, 10)); patrol_routes = [(0, 0), (8, 8)]; }',
  ]) {
    assert.throws(
      () => parseWorldSource(wrapWorld(worldName, badBody), `${worldName}.ashfox`),
      WorldInputError,
      `Expected retired world grammar to fail in ${worldName}: ${badBody}`,
    );
  }
  const parsed = parseWorldSource(
    wrapWorld(
      worldName,
      'landmark spire { kind = lighthouse; at = (0, -20); elevation = 40; }\n' +
        'zone wild { bounds = ((-10, -10), (10, 10)); patrol_routes = [[(0, 0), (8, 8)]]; }',
    ),
    `${worldName}.ashfox`,
  );
  assert.equal(parsed.landmarks[0]!.elevation, 40);
  assert.deepEqual(parsed.zones[0]!.patrolRoutes, [
    [
      [0, 0],
      [8, 8],
    ],
  ]);
}

// #57, #58, #75: Retired std modules/symbols absent and retired shooter/zombie synonyms purged.
const bundled = loadBundledStdLibrary();
assert.equal(bundled.has('std/vfx/weapon/tracer'), false);
assert.equal(bundled.has('std/structure/furnish/lighting'), false);
assert.equal(bundled.has('std/structure/furnish/storage'), false);
const bipedSrc = bundled.get('std/model/rig/biped') ?? '';
assert.equal(bipedSrc.includes('StandardBipedSkeleton'), false);
assert.equal(bipedSrc.includes('ChibiBipedSkeleton'), false);
assert.equal(bipedSrc.includes('BruteBipedSkeleton'), false);
assert.equal(searchVirtualLibraries(bundled, 'gun', { limit: 5 }).length, 0);
assert.ok(
  searchVirtualLibraries(bundled, 'scary', { limit: 10 }).every(
    (m) => !m.id.includes('zombie') && !m.id.includes('infected'),
  ),
);

console.log('wave 3 structure/world/std zero-legacy hard-cut tests ok');
