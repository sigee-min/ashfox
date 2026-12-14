import { compileFurnishedRoom } from '../support/camera';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { evaluateInteriorAudit } from '../../src/compiler/structure/interior/audit';
import type {
  InteriorPropSpec,
  InteriorSubVoxelIR,
  SubVoxelBoxIR,
} from '../../src/compiler/structure/interior/contract';
import { compileInteriorProp } from '../../src/compiler/structure/interior/props';
import { countFloatingBoxes } from '../../src/compiler/structure/interior/support';
import { lowerInteriorToVanillaNbt } from '../../src/compiler/structure/interior/nbtLower';
import type { CompiledInteriorRoom } from '../../src/compiler/structure/interior/types';
import { gridOccupancyQuery } from '../../src/compiler/structure/meta/blockPhysics';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
  type StructureProduct,
} from '../../src/index';
import { snapshotOf } from '../support/interior';
import { readGlbWorldPositions } from '../support/winding';

const BARE_SHELL =
  'architecture { floor_pattern = plank; baseboard = none; wainscot = none; molding = none; ceiling = flat; }';

const roomSource = (id: string, x: number, items: string): string => `
    room ${id} {
      from = (${x}b, 1b); size = (11b, 11b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior { dna { arch = rustic; } ${BARE_SHELL} ${items} }
    }
    facade ${id}.south { door { at = center; width = 1b; height = 2b; block = door; } }`;

/** Compiles two adjacent rooms through the production path, which always lowers NBT. */
const compileRooms = (left: string, right = '', facade = ''): StructureProduct => {
  const src = `ashfox 1
structure hall {
  size = (25b, 9b, 13b);
  palette {
    oak = "minecraft:oak_planks";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f { y = 0b; height = 7b; ${roomSource('left', 1, left)} ${roomSource('right', 13, right)} ${facade} }
}`;
  if (left.includes('asset = '))
    return compileFurnishedRoom(
      'hall',
      src.replace(
        'structure hall {',
        left.includes('lights.')
          ? 'structure hall { import "std/asset/furniture/lighting" as lights;'
          : 'structure hall { import "std/asset/furniture/wall_shelf" as ledge;',
      ),
    );
  const unit = parseStructureSource(src, 'hall.ashfox');
  return compileStructureUnits(
    testStructureCatalog,
    'hall.ashfox',
    new Map([['hall.ashfox', unit]]),
    {},
    (_o, p) => p,
  );
};

const roomOf = (product: StructureProduct, id: string): CompiledInteriorRoom => {
  const room = product.grid.interiors?.find((r) => r.room_id.endsWith(id));
  assert.ok(room, `missing compiled interior ${id}`);
  return room;
};

const floatingGate = (audit: CompiledInteriorRoom['audit']): boolean =>
  audit.hard_gates.find((g) => g.id === 'no_floating_blocks')!.passed;

const partsOf = (room: CompiledInteriorRoom, propId: string): readonly SubVoxelBoxIR[] =>
  room.ir.boxes.filter((b) => b.id.startsWith(`${propId}:`));

/** True when the GLB holds a vertex at every top corner of `box`. */
const glbHasBoxTop = (product: StructureProduct, box: SubVoxelBoxIR): boolean => {
  const positions = readGlbWorldPositions(buildStructureGlbBytes(product, { includeLods: false }));
  const [w, , d] = product.grid.size;
  const near = (i: number, x: number, z: number): boolean =>
    Math.abs(positions[i]! - (x / 16 - w / 2)) < 0.01 &&
    Math.abs(positions[i + 1]! - box.to_16[1] / 16) < 0.01 &&
    Math.abs(positions[i + 2]! - (z / 16 - d / 2)) < 0.01;
  const hasVertex = (x: number, z: number): boolean => {
    for (let i = 0; i < positions.length; i += 3) if (near(i, x, z)) return true;
    return false;
  };
  return [box.from_16[0], box.to_16[0]].every((x) =>
    [box.from_16[2], box.to_16[2]].every((z) => hasVertex(x, z)),
  );
};

const floatingProp = (product: StructureProduct, spec: InteriorPropSpec): number => {
  const room = roomOf(product, 'left');
  const { boxes } = compileInteriorProp(spec, room.input.style_dna, room.input.seed);
  const ir = { ...room.ir, boxes: [...room.ir.boxes, ...boxes] };
  return countFloatingBoxes(room.input, ir, gridOccupancyQuery(product.grid).solidAt);
};

const testRaisedPropFailsBeforeGeometry = (): void => {
  const table = (y: number, deg: number): string =>
    `table tbl { at = (5, ${y}, 5); size = (2, 1); facing = north; rotation_deg = ${deg}; }`;
  for (const deg of [0, 90, 180, 270]) {
    assert.throws(() => compileRooms(table(3, deg)), /Room left prop tbl conflicts with real grid/);
    const product = compileRooms('', table(1, deg).replace('(5,', '(18,'));
    const grounded = roomOf(product, 'right');
    assert.equal(floatingGate(grounded.audit), true, `grounded table at ${deg} must pass`);
    assert.equal(grounded.audit.metrics.floating_block_count, 0);
    assert.ok(
      floatingProp(product, {
        id: 'tbl',
        kind: 'table',
        at: [5, 3, 5],
        size: [2, 1],
        facing: 'north',
        rotation_deg: deg,
      }) > 0,
    );
    if (deg !== 0) continue;
    const top = partsOf(grounded, 'tbl').find((b) => b.semantic_tag === 'prop:top')!;
    assert.ok(glbHasBoxTop(product, top), 'grounded table top must be in the GLB');
  }
};

const testPrunedNbtCellDoesNotClearTheGate = (): void => {
  const product = compileRooms('');
  const room = roomOf(product, 'left');
  const lamp: SubVoxelBoxIR = {
    id: 'stray_lamp',
    from_16: [100, 52, 100],
    to_16: [106, 58, 106],
    collides: true,
    contactShade: false,
    lightSource: true,
    tile_id: 'lantern',
    layer: 'emissive',
    semantic_tag: 'prop:lamp',
  };
  const auditWith = (boxes: readonly SubVoxelBoxIR[]) => {
    const finalBoxes = [...room.ir.boxes, ...boxes];
    const circulation = snapshotOf(room.input, finalBoxes);
    const ir: InteriorSubVoxelIR = {
      ...room.ir,
      boxes: finalBoxes,
      clear_path_cells: circulation.clear_path_cells,
    };
    const nbt = lowerInteriorToVanillaNbt(testStructureCatalog.blocks, room.input, ir);
    const audit = evaluateInteriorAudit({
      room: room.input,
      ir,
      circulation,
      solids: gridOccupancyQuery(product.grid).solidAt,
      sunShafts: room.sun_shafts,
      playableMeta: { ...room.playable_meta, clear_path_cells: ir.clear_path_cells },
      nbt,
    });
    return { nbt, audit };
  };
  const clean = auditWith([]);
  const stray = auditWith([lamp]);
  assert.deepEqual(stray.nbt, clean.nbt, 'the unsupported lamp cell is pruned from NBT');
  assert.equal(floatingGate(clean.audit), true);
  assert.equal(floatingGate(stray.audit), false);
  assert.equal(stray.audit.metrics.floating_block_count, 1);

  const post: SubVoxelBoxIR = {
    ...lamp,
    id: 'lamp_post',
    from_16: [102, 16, 102],
    to_16: [104, 52, 104],
    layer: 'opaque',
    lightSource: false,
    semantic_tag: 'prop:post',
  };
  assert.equal(floatingGate(auditWith([lamp, post]).audit), true, 'a floor post carries the lamp');

  const corner: SubVoxelBoxIR = { ...lamp, from_16: [112, 52, 90], to_16: [116, 58, 94] };
  const diagonal = (deg: number): SubVoxelBoxIR => ({
    ...post,
    from_16: [85, 16, 102],
    to_16: [121, 60, 104],
    pivot_16: [103, 16, 103],
    rotation_y_deg: deg,
  });
  assert.equal(floatingGate(auditWith([corner, diagonal(-45)]).audit), true);
  assert.equal(
    floatingGate(auditWith([corner, diagonal(45)]).audit),
    false,
    'overlapping rotated bounds without footprint contact carry nothing',
  );
};

const testPartNamesAndGlassDoNotExemptFurniture = (): void => {
  const product = compileRooms('');
  for (const kind of ['table', 'cooking_stove'] as const) {
    assert.throws(
      () => compileRooms(`${kind} p { at = (5, 3, 5); facing = north; }`),
      /Room left prop p conflicts with real grid/,
    );
    assert.ok(floatingProp(product, { id: 'p', kind, at: [5, 3, 5], facing: 'north' }) > 0, kind);
  }
};

const testSupportedAndExemptFixturesPass = (): void => {
  const cases = [
    'table t { on = center; size = (3, 2); } story tavern_meal { on = t; }',
    'place p { asset = lights.Pendant; }',
    'place c { asset = lights.Chandelier; }',
    'place s { asset = ledge; at = (5, 3, 2); facing = south; }',
    'alcove a { kind = cryo_pod; wall = east; width = 3; height = 3; y_offset = 1b; }',
    'mezzanine m { on = north; depth = 3; railing = timber; support_pillars = false; table t { } }',
    'platform m { on = center; size = (4, 3); height = 0.5b; railing = iron; }',
    'drapery curtains { }',
  ];
  for (const items of cases) {
    const room = roomOf(compileRooms(items), 'left');
    assert.equal(room.audit.metrics.floating_block_count, 0, items);
    assert.equal(floatingGate(room.audit), true, items);
  }
};

/** Floating box count of the left room, after checking that the gate agrees with it. */
const floatingOf = (product: StructureProduct, label: string): number => {
  const { audit } = roomOf(product, 'left');
  const count = audit.metrics.floating_block_count;
  assert.equal(floatingGate(audit), count === 0, label);
  return count;
};

const testRecessedFloorDoesNotCarryNominalHeight = (): void => {
  const table = 'table tbl { at = (6, 1, 6); facing = north; }';
  const pit = (from: string): string =>
    `sunken pit { from = ${from}; size = (5, 5); height = -0.5b; } ${table}`;
  assert.throws(() => compileRooms(pit('(4, 4)')), /Room left prop tbl conflicts with real grid/);
  assert.equal(floatingOf(compileRooms(table), 'table on the flat floor'), 0);
  assert.equal(floatingOf(compileRooms(pit('(7, 7)')), 'table beside the pit'), 0);
};

const testWallOpeningDoesNotCarryAShelf = (): void => {
  const arch = 'facade left.north { arch { at = center; width = 5b; height = 4b; } }';
  const shelf = (x: number): string =>
    `place s { asset = ledge; at = (${x}, 4, 2); facing = south; }`;
  assert.throws(
    () => compileRooms(shelf(6), '', arch),
    /Room left prop s conflicts with real grid/,
  );
  assert.equal(floatingOf(compileRooms(shelf(6)), 'shelf on the solid wall'), 0);
  assert.equal(floatingOf(compileRooms(shelf(2), '', arch), 'shelf beside the arch'), 0);
};

const testYawMovesTheContactFootprint = (): void => {
  const table = (deg: number): string =>
    `table tbl { at = (5, 2, 2); size = (1, 2); facing = north; rotation_deg = ${deg}; }`;
  for (const [deg, touches] of [
    [0, true],
    [90, false],
    [180, true],
    [270, false],
  ] as const) {
    assert.throws(() => compileRooms(table(deg)), /Room left prop tbl conflicts with real grid/);
    const floating = floatingProp(compileRooms(''), {
      id: 'tbl',
      kind: 'table',
      at: [5, 2, 2],
      size: [1, 2],
      facing: 'north',
      rotation_deg: deg,
    });
    assert.equal(floating === 0, touches, `wall table at ${deg}: ${floating} floating`);
  }
};

testRaisedPropFailsBeforeGeometry();
testRecessedFloorDoesNotCarryNominalHeight();
testWallOpeningDoesNotCarryAShelf();
testYawMovesTheContactFootprint();
testPrunedNbtCellDoesNotClearTheGate();
testPartNamesAndGlassDoNotExemptFurniture();
testSupportedAndExemptFixturesPass();

console.log('ashfox interior support audit tests ok');
