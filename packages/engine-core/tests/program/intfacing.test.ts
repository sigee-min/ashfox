import assert from 'node:assert/strict';
import path from 'node:path';
import type { InteriorRoomInput } from '../../src/compiler/structure/interior/contract';
import { solvePropFacings } from '../../src/compiler/structure/interior/facingSolver';
import { solveInteriorLayout } from '../../src/compiler/structure/interior/solver';
import {
  compileStructureUnits,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';

const rel = (owner: string, spec: string): string =>
  path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec));

const makeRoom = (
  props: InteriorRoomInput['props'],
  volumes: InteriorRoomInput['volumes'] = [],
): InteriorRoomInput => ({
  room_id: 'r1',
  kind: 'living',
  style_dna: { arch: 'rustic', furn: 'rustic', mood: 'warm_hearth', organic: 0 },
  architecture: {
    floor_pattern: 'plank',
    baseboard: 'trim',
    wainscot: 'paneled',
    ceiling: 'beamed',
  },
  bounds_from: [0, 0, 0],
  bounds_to: [10, 5, 10],
  openings: [{ id: 'door_s', kind: 'door', wall: 'south', from: [5, 1, 10], to: [5, 2, 10] }],
  volumes,
  props,
  stories: [],
  draperies: [],
  seed: 42,
});

const testFacingSolverAndExplicitPreservation = (): void => {
  const room = makeRoom([
    {
      id: 'tbl',
      kind: 'table',
      at: [5, 1, 5],
      size: [2, 1],
      facing: 'north',
      facing_explicit: true,
    },
    { id: 'auto_chair', kind: 'chair', at: [4, 1, 5], facing: 'north', facing_explicit: false },
    { id: 'wall_chair', kind: 'chair', at: [1, 1, 5], facing: 'west', facing_explicit: false },
    {
      id: 'wall_shelf',
      kind: 'shelving',
      at: [1, 1, 2],
      size: [2, 1],
      facing: 'west',
      facing_explicit: false,
    },
    { id: 'explicit_bad', kind: 'chair', at: [9, 1, 5], facing: 'east', facing_explicit: true },
  ]);
  const solved = solvePropFacings(room, room.props!);
  const byId = new Map(solved.map((p) => [p.id, p]));
  assert.equal(
    byId.get('auto_chair')?.facing,
    'east',
    'Auto chair must orient toward adjacent table',
  );
  assert.notEqual(
    byId.get('wall_chair')?.facing,
    'west',
    'Auto chair must never face into west wall',
  );
  assert.equal(
    byId.get('wall_shelf')?.facing,
    'east',
    'Wall-backed shelving must hug west wall and face east',
  );
  assert.equal(
    byId.get('explicit_bad')?.facing,
    'east',
    'Explicit author facing must be preserved for audit',
  );

  const partRoom = makeRoom(
    [{ id: 'p_chair', kind: 'chair', at: [4, 1, 5], facing: 'north', facing_explicit: false }],
    [
      {
        kind: 'partition',
        id: 'div',
        style: 'screen',
        axis: 'x',
        at_pos: 4,
        span_from: 1,
        span_to: 9,
        doorway_width: 0,
      },
    ],
  );
  const partSolved = solvePropFacings(partRoom, partRoom.props!);
  assert.notEqual(partSolved[0]?.facing, 'north', 'Auto chair must avoid facing solid partition');
};

const testCompositeGroupingsAndCenterpieceRelative = (): void => {
  const src = `ashfox 1
structure suite_hall {
  density = 2;
  seed = 101;
  size = (18b, 10b, 18b);
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    plaster = "minecraft:white_terracotta";
    log = "minecraft:dark_oak_log[axis=y]";
    beam = "minecraft:dark_oak_log[axis=x]";
    stair = "minecraft:dark_oak_stairs";
    ridge = "minecraft:dark_oak_slab[type=bottom]";
    glass = "minecraft:glass_pane";
    sill = "minecraft:spruce_slab[type=top]";
    shutter = "minecraft:spruce_trapdoor[facing=south,half=bottom,open=true]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
    lantern = "minecraft:lantern[hanging=true]";
  }
  floor ground {
    y = 0b;
    height = 6b;
    room great_room {
      from = (1b, 1b); size = (15b, 14b); kind = tavern; plinth = stone; floor = oak; wall = plaster; frame = log; ceiling = oak;
      interior {
        dna { arch = rustic; mood = warm_hearth; }
        architecture { floor_pattern = herringbone; baseboard = trim; wainscot = paneled; ceiling = beamed; }
        alcove hearth_niche { kind = display; wall = north; width = 2; height = 2; }
        hearth_lounge lounge_nw { on = nw; }
        platform bar_dais {
          on = east; size = (4, 5); height = 0.25; step_facing = west;
          tavern_bar main_bar { length = 3; seats = 2; }
        }
        study_nook desk_sw { on = sw; }
        bedroom_suite guest_bed { on = ne; }
        sun_shaft { enabled = true; sun_dir = (0.35, -0.72, 0.58); intensity = 0.45; shaft_length = 4.5; }
      }
    }
    facade great_room.south {
      door { at = center; width = 1b; height = 2b; block = door; frame = log; lintel = beam; }
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room.north {
      window { symmetric = 2b; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
    facade great_room_sides {
      on = [great_room.east, great_room.west];
      window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; sill = sill; shutter = shutter; lintel = beam; }
    }
  }
  roof { on = great_room; style = gable; axis = x; overhang = 1b; pitch = standard; stair = stair; ridge = ridge; gable = plaster; under_eave = true; }
  furnish great_room { hang { block = lantern; at = ceiling_center; drop = 1b; } }
}`;
  const compile = () =>
    compileStructureUnits(
      's.ashfox',
      new Map<string, StructureSourceUnit>([['s.ashfox', parseStructureSource(src, 's.ashfox')]]),
      {},
      rel,
    );
  const prodA = compile();
  const prodB = compile();
  assert.deepEqual(
    prodA.grid.interiors![0]!.ir,
    prodB.grid.interiors![0]!.ir,
    'Must be deterministic',
  );
  assert.equal(
    prodA.audit.hardGates.every((g) => g.passed),
    true,
    JSON.stringify(prodA.audit.hardGates.filter((g) => !g.passed)),
  );
  assert.equal(
    prodA.interiorAudits![0]!.passed,
    true,
    JSON.stringify(prodA.interiorAudits![0]!.hard_gates.filter((g) => !g.passed)),
  );
  assert.ok(prodA.interiorAudits![0]!.score >= 85);

  const hooks = prodA.playableMeta.interiors![0]!.hooks;
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'lounge_nw:sofa'));
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'main_bar:stool_0'));
  assert.ok(hooks.some((h) => h.kind === 'sit' && h.prop_id === 'desk_sw:chair'));
  assert.ok(hooks.some((h) => h.kind === 'station' && h.station_kind === 'bed'));
  assert.ok(hooks.some((h) => h.kind === 'hinge' && h.target_id === 'guest_bed:wardrobe'));
  assert.ok(
    hooks.some((h) => h.kind === 'toggle_light' && h.light_id.includes('lounge_nw:fireplace')),
  );
  assert.ok(
    hooks.some((h) => h.kind === 'toggle_light' && h.light_id.includes('guest_bed:nightstand')),
  );

  // Verify centerpiece relative seat placement (chair { on = east; } sits next to table, not far east wall).
  const cpSrc = `ashfox 1
structure cp_test {
  size = (12b, 8b, 12b);
  palette { oak = "minecraft:oak_planks"; door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]"; }
  floor f { y = 0b; height = 6b;
    room r { from = (1b, 1b); size = (10b, 10b); kind = living; floor = oak; wall = oak; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        centerpiece { on = nw; table t { size = (2, 1); } chair c { on = east; } }
      }
    }
    facade r.south { door { at = center; width = 1b; height = 2b; block = door; } }
  }
}`;
  const cpProd = compileStructureUnits(
    'cp.ashfox',
    new Map([['cp.ashfox', parseStructureSource(cpSrc, 'cp.ashfox')]]),
    {},
    rel,
  );
  const sit = cpProd.playableMeta.interiors![0]!.hooks.find(
    (h) => h.kind === 'sit' && h.prop_id === 'c',
  );
  assert.ok(sit && sit.kind === 'sit');
  assert.deepEqual(
    [Math.floor(sit.position[0]), Math.floor(sit.position[2]), sit.facing],
    [4, 2, 'west'],
  );
  assert.equal(
    cpProd.interiorAudits![0]!.hard_gates.every((g) => g.passed),
    true,
    JSON.stringify(cpProd.interiorAudits![0]!.hard_gates.filter((g) => !g.passed)),
  );

  // Verify solveInteriorLayout keeps rug walkable and allows furniture above it.
  const rugSolved = solveInteriorLayout(
    makeRoom([
      { id: 'r', kind: 'rug', at: [3, 1, 3], size: [3, 3], facing: 'south' },
      { id: 'lt', kind: 'low_table', at: [4, 1, 4], size: [2, 1], facing: 'south' },
    ]),
  );
  assert.equal(rugSolved.placed_props.find((p) => p.id === 'lt')?.nudged, false);
  assert.ok(rugSolved.clearance.clear_path_cells.some((c) => c[0] === 3 && c[2] === 3));

  // Verify solver scores effective rotated orientation when rotation_deg is authored and facing is omitted.
  const rotRoom = makeRoom([
    {
      id: 'rot_chair',
      kind: 'chair',
      at: [1, 1, 1],
      facing: 'south',
      rotation_deg: 90,
      facing_explicit: false,
    },
  ]);
  const rotSolved = solvePropFacings(rotRoom, rotRoom.props!);
  const rotChair = rotSolved.find((p) => p.id === 'rot_chair')!;
  const rotFacing = rotChair.facing;
  assert.notEqual(
    rotFacing,
    'south',
    'Base south + 90deg faces west into wall at (1,1,1) and must be avoided',
  );
};

testFacingSolverAndExplicitPreservation();
testCompositeGroupingsAndCenterpieceRelative();
console.log('ashfox interior facing solver & composite groupings tests ok');
