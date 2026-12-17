import assert from 'node:assert/strict';
import { compileStructureUnits, StructureInputError, parseStructureSource } from '../../src';
import { buildPaletteMeta } from '../../src/audit/structure/paletteMeta';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import { readFacing } from '../../src/compiler/structure/gridQuery';
import { transformJetty } from '../../src/compiler/structure/ops/frameOps';
import {
  composeFrames,
  IDENTITY_FRAME,
  mirrorFrame,
} from '../../src/compiler/structure/weather/weathering';
import { collectJigsawEntities } from '../../src/export/minecraft/jigsaw';
import type { StructureOp } from '../../src/project/structure/contract';
import { CARDINAL_FACINGS } from '../../src/project/structure/facings';
import { parseBlockState } from '../../src/project/structure/state';
import { cell, mirrorBlockState, rotateBlockState } from '../support/blocks';
import { testStructureCatalog } from '../support/look';

// 1. Socket schema parsing, jigsaw joint mapping, custom hook, and duplicate socket rejection.
{
  const file = 'gate.ashfox';
  const parse = (anchors: string) =>
    parseStructureSource(
      `ashfox 1\nstructure gate {\n  size = (4b, 4b, 4b);\n  set { at = (0b, 0b, 0b); block = stone; }\n  ${anchors}\n}\n`,
      file,
    );
  const evaluate = (unit: ReturnType<typeof parse>) =>
    evaluateStructure(testStructureCatalog, file, new Map([[file, unit]]), () =>
      assert.fail('Unexpected import'),
    ).grid;

  type Schema = Extract<StructureOp, { op: 'anchor' }>['schema'];
  const joints: Record<Schema, string> = {
    'std.entry': 'aligned',
    'std.road': 'rollable',
    'std.wall_join': 'aligned',
    'std.courtyard': 'rollable',
  };
  for (const [schema, joint] of Object.entries(joints)) {
    const unit = parse(`anchor exit : ${schema} { at = (3b, 0b, 0b); facing = east; }`);
    assert.equal(unit.ops[1]?.op, 'anchor');
    const grid = evaluate(unit);
    assert.deepEqual(grid.sockets, [{ id: 'exit', schema, position: [3, 0, 0], normal: 'east' }]);
    assert.deepEqual(
      [...collectJigsawEntities(grid).values()].map((e) => e.joint),
      [joint],
    );
  }
  const hook = parse('anchor exit : custom.entry {}');
  assert.deepEqual(hook.ops[1], { op: 'hook_decl' });
  const hookGrid = evaluate(hook);
  assert.deepEqual(hookGrid.sockets, []);
  assert.equal(collectJigsawEntities(hookGrid).size, 0);

  assert.throws(
    () => parse('anchor exit : std.entry {}'),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.expected === 'anchor at or room/facing',
  );
  const dup = parse(
    'anchor exit : std.entry { at = (0b, 0b, 0b); }\n  anchor exit : std.road { at = (1b, 0b, 0b); }',
  );
  assert.throws(
    () => evaluate(dup),
    (e: unknown) =>
      e instanceof StructureInputError && e.detail.code === 'structure.duplicate-socket',
  );
}

// 2. Roof boolean fields (`under_eave`, `battlement`, chimney `cap`) & strict syntax errors.
{
  const FILE = 'roof.ashfox';
  const roofSource = (roofFields: string, chimneyFields: string) =>
    `ashfox 1\nstructure house {\n  size = (8b, 8b, 8b);\n  roof {\n    from = (0b, 3b, 0b); to = (7b, 7b, 7b); style = gable; stair = stair; ridge = ridge;\n    ${roofFields}\n    chimney { block = brick; ${chimneyFields} }\n  }\n}\n`;
  const parseRoof = (r: string, c: string) => {
    const [roof] = parseStructureSource(roofSource(r, c), FILE).ops;
    assert.ok(roof?.op === 'roof');
    return roof;
  };
  for (const enabled of [true, false]) {
    const roof = parseRoof(
      `under_eave = ${enabled}; battlement = ${enabled};`,
      `cap = ${enabled};`,
    );
    assert.equal(roof.underEave, enabled);
    assert.equal(roof.battlement, enabled);
    assert.equal(roof.chimneys?.[0]?.cap, enabled);
  }
  const def = parseRoof('', '');
  assert.equal(Object.hasOwn(def, 'underEave'), false);
  assert.equal(Object.hasOwn(def, 'battlement'), false);
  assert.equal(def.chimneys?.[0]?.cap, true);

  for (const field of ['under_eave', 'battlement', 'cap']) {
    for (const value of ['"false"', '0', '1']) {
      const assignment = `${field} = ${value};`;
      const source = field === 'cap' ? roofSource('', assignment) : roofSource(assignment, '');
      assert.throws(
        () => parseStructureSource(source, FILE),
        (error: unknown) => {
          assert.ok(error instanceof StructureInputError);
          assert.equal(error.detail.code, 'structure.syntax');
          assert.equal(error.detail.file, FILE);
          assert.equal(error.detail.expected, `${field} = true|false`);
          assert.equal(error.detail.span?.start.offset, source.indexOf(assignment));
          return true;
        },
      );
    }
  }
}

// 3. Blockstate palette syntax, legacy fixups, accepted fields, and rotation/mirroring parity.
{
  const FILE = 'palette.ashfox';
  const paletteSource = (entries: string) =>
    `ashfox 1\nmodule palette_test {\n  palette { ${entries} }\n}\n`;
  const duplicate = 'oak_stairs(shape=outer_left,facing=north, facing = north)';
  for (const expr of [
    duplicate,
    `mix(stone, ${duplicate})`,
    `mix(stone, ${duplicate} * 25%)`,
    `asset(custom_stairs, ${duplicate})`,
  ]) {
    const source = paletteSource(`stairs = ${expr};`);
    assert.throws(
      () => parseStructureSource(source, FILE),
      (error: unknown) => {
        assert.ok(error instanceof StructureInputError);
        assert.equal(error.detail.code, 'structure.syntax');
        assert.equal(error.detail.file, FILE);
        assert.equal(error.detail.span?.start.offset, source.indexOf('facing = north'));
        assert.equal(error.detail.expected, 'unique block state');
        assert.equal(error.detail.actual, 'facing');
        return true;
      },
    );
  }

  const raw = 'oak_stairs(shape = outer_left, facing = north)';
  const state = { block: 'oak_stairs', variant: 'outer_left', facing: 'north' };
  const old = '"minecraft:oak_stairs[shape=outer_left, facing = north]"';
  for (const entry of [old, `mix(stone, ${old})`, `asset(custom_stairs, ${old})`]) {
    const source = paletteSource(`stairs = ${entry};`);
    assert.throws(
      () => parseStructureSource(source, FILE),
      (error: unknown) => {
        assert.ok(error instanceof StructureInputError);
        assert.equal(error.detail.code, 'structure.syntax');
        const fix = error.diagnostics[0]?.fix;
        assert.ok(fix);
        assert.equal(source.slice(fix.span.start.offset, fix.span.end.offset), old);
        assert.equal(fix.replacement, raw);
        parseStructureSource(source.replace(old, fix.replacement), FILE);
        return true;
      },
    );
  }

  for (const [expr, accepted] of [
    ['stone(facing = north)', 'none'],
    ['mix(stone, oak_stairs(facing = up) * 1%)', 'facing, half, shape, waterlogged'],
    ['asset(custom_stairs, oak_log(axis = south))', 'axis'],
    ['oak_door(open = 1)', 'facing, half, hinge, open, powered'],
    ['oak_door(half = top)', 'facing, half, hinge, open, powered'],
  ] as const) {
    const unit = parseStructureSource(
      `ashfox 1 structure probe { size = (2b,2b,2b); palette { p = ${expr}; } set { at = (0b,0b,0b); block = p; } }`,
      FILE,
    );
    assert.throws(
      () =>
        compileStructureUnits(testStructureCatalog, FILE, new Map([[FILE, unit]]), {}, (_, s) => s),
      (error: unknown) => {
        assert.ok(error instanceof StructureInputError);
        assert.equal(error.detail.code, 'structure.invalid-block');
        assert.ok(error.message.includes('Accepted fields: ' + accepted), error.message);
        return true;
      },
    );
  }

  const canonical = 'minecraft:oak_stairs[facing=north,shape=outer_left]';
  const { palette } = parseStructureSource(
    paletteSource(
      `block = ${raw}; mixed = mix(${raw} * 25%); model = asset(custom_stairs, ${raw});`,
    ),
    FILE,
  );
  assert.deepEqual(palette.block, { kind: 'block', state });
  assert.deepEqual(palette.mixed, { kind: 'mix', entries: [{ state, weight: 0.25 }] });
  assert.deepEqual(palette.model, { kind: 'asset', alias: 'custom_stairs', fallback: state });
  assert.equal(
    rotateBlockState(canonical, 90),
    'minecraft:oak_stairs[facing=east,shape=outer_left]',
  );
  assert.equal(
    mirrorBlockState(canonical, 'z'),
    'minecraft:oak_stairs[facing=south,shape=outer_right]',
  );

  assert.deepEqual(CARDINAL_FACINGS, ['north', 'south', 'east', 'west']);
  for (const facing of CARDINAL_FACINGS) {
    for (const axis of ['x', 'z'] as const) {
      for (const rotate of [0, 90, 180, 270] as const) {
        const frame = composeFrames({ ...IDENTITY_FRAME, rotate }, mirrorFrame(axis, 0));
        const block = rotateBlockState(
          mirrorBlockState(`minecraft:oak_stairs[facing=${facing}]`, axis),
          rotate,
        );
        assert.deepEqual(transformJetty({ [facing]: 1 }, frame), {
          [parseBlockState(block).properties.facing!]: 1,
        });
      }
    }
  }
  for (const s of [
    'minecraft:oak_stairs',
    'minecraft:oak_stairs[facing=up]',
    'minecraft:oak_stairs[facing=unknown]',
  ]) {
    assert.equal(readFacing(parseBlockState(s).properties), 'north');
    assert.equal(buildPaletteMeta(['minecraft:air', s].map(cell))[1]?.stairInfo?.facing, 'north');
    assert.equal(rotateBlockState(mirrorBlockState(s, 'x'), 90), s);
  }
}

// 4. Structure singleton declarations (`data_version`, `dna`, `architecture`, `lighting`, `sun_shaft`).
{
  const FILE = 'hall.ashfox';
  const hall = (version: string, interior: string) =>
    `ashfox 1\nstructure hall {\n  size = (8b, 8b, 8b);\n  ${version}\n  set { at = (0b, 0b, 0b); block = stone; }\n  set { at = (1b, 0b, 0b); block = oak_planks; }\n  room main { from = (0b, 0b); size = (7b, 7b); interior {\n    ${interior}\n  } }\n}\n`;
  assert.equal(parseStructureSource(hall('', ''), FILE).dataVersion, 3955);
  const parseVersion = (body: string) =>
    parseStructureSource(hall(`outputs { ${body} }`, ''), FILE);
  assert.equal(parseVersion('java_structure data_version = 0;').dataVersion, 0);
  for (const first of [0, 3955]) {
    assert.throws(
      () => parseVersion(`java_structure data_version = ${first} data_version = 4000;`),
      /Duplicate output attribute/,
    );
    assert.throws(
      () =>
        parseVersion(`java_structure data_version = ${first}; java_structure data_version = 4000;`),
      /Duplicate java_structure/,
    );
  }
  assert.throws(() => parseVersion('glb data_version = 1;'), /requires java_structure/);
  assert.throws(() => parseVersion('java_structure data_version = 1.5;'), /integer data_version/);
  assert.throws(
    () => parseStructureSource(hall('data_version = 1;', ''), FILE),
    StructureInputError,
  );

  for (const [name, first, second] of [
    ['dna', 'dna { arch = rustic; }', 'dna { arch = modern; }'],
    ['architecture', 'architecture {}', 'architecture { floor_pattern = plank; }'],
    ['lighting', 'lighting {}', 'lighting { contact_ao_strength = 0.4; }'],
    ['sun_shaft', 'sun_shaft { enabled = false; }', 'sun_shaft { enabled = true; }'],
  ] as const) {
    const source = hall('', `${first}\n    ${second}`);
    assert.throws(
      () => parseStructureSource(source, FILE),
      (error: unknown) => {
        assert.ok(error instanceof StructureInputError);
        assert.equal(error.detail.code, 'structure.syntax');
        assert.equal(error.detail.file, FILE);
        assert.equal(error.detail.expected, `single ${name}`);
        assert.equal(error.detail.actual, name);
        assert.equal(error.detail.span?.start.offset, source.lastIndexOf(second));
        return true;
      },
    );
  }

  const accepted = parseStructureSource(
    hall(
      'outputs { java_structure data_version = 4000; }',
      `dna { arch = rustic; }
      architecture { floor_pattern = plank; }
      lighting { contact_ao_strength = 0.4; }
      sun_shaft { enabled = false; }
      platform west_dais { height = 0.25b; }
      platform east_dais { height = 0.5b; }
      wall_line west_group { on = west; }
      wall_line east_group { on = east; }
      place west_table { asset = desk; facing = east; }
      place east_table { asset = desk; facing = west; }
      drapery curtains { on = west; }
      drapery curtains { on = east; }
      story tavern_meal { on = west_table; }
      story tavern_meal { on = east_table; }`,
    ),
    FILE,
  );
  assert.equal(accepted.dataVersion, 4000);
  assert.deepEqual(
    accepted.ops.map((op) => op.op),
    ['set', 'set', 'room'],
  );
  const room = accepted.ops[2];
  assert.ok(room?.op === 'room' && room.interior);
  assert.deepEqual(room.interior.dna, { arch: 'rustic' });
  assert.deepEqual(room.interior.architecture, { floor_pattern: 'plank' });
  assert.deepEqual(room.interior.lighting, { contact_ao_strength: 0.4 });
  assert.deepEqual(room.interior.sunShaft, { enabled: false });
  assert.deepEqual(
    room.interior.volumes.map((v) => v.id),
    ['west_dais', 'east_dais'],
  );
  assert.deepEqual(
    room.interior.groups.map((g) => g.id),
    ['west_group', 'east_group'],
  );
  assert.deepEqual(
    room.interior.props.map((p) => p.id),
    ['west_table', 'east_table'],
  );
  assert.equal(room.interior.draperies.length, 2);
  assert.deepEqual(
    room.interior.stories.map((s) => s.on_target),
    ['west_table', 'east_table'],
  );
}

console.log('structure: sockets, roof bools, blockstate and singleton declarations ok');
