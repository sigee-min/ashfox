import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { openWorkspace } from '../../src/compiler/directory/packWorkspace';
import { compileModelBlock, readGlbAshfoxMeta } from '../../src/exports/nonWorld';
import * as compiler from '../../src/exports/regional';
import {
  regionalBlockModels,
  regionalModel,
} from '../../../asset-build/src/node/regionalArchetype';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { minimalRootRig } from '../audit/harness';
import { exportModelProductToGlb } from '../project/harness';
import { registerTest } from '../support/pending';
import * as rd from '../../../sdk/tests/support/regionaldelivery';
import { withDelivery } from '../support/regionalfaces';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import {
  COAST_TERRAIN,
  openWorld,
  regionalSource,
  STREETS,
} from '../../../sdk/tests/support/regionalworld';

/** Every name a world and its pack give, changed; strings keep their paths. */
const renamed = (text: string): string => {
  const names =
    /"[^"]*"|\b(w|k|ground|core|main|homes|lamps|gate|coast|bay|gravel|a|ink|grit|hall|post)\b/g;
  return text.replace(names, (match, name) => (name ? `${name}_x` : match));
};
/** What every tile draws, without the names its objects carry. */
const shapesOf = (directory: string) =>
  [...rd.readIndex(directory).tiles.values()].map((tile) => {
    const placed = rd.placementsOf(directory, tile).map(({ id, ...at }) => at);
    return [tile.pack.path, tile.sections.mesh?.sha256, tile.sections.height?.sha256, placed];
  });

const checkBlockModels = async (): Promise<void> => {
  const chestPath = 'std/asset/furniture/spruce_chest';
  const panel = readFileSync(
    join(__dirname, '../../../library/assets/sprites/ui/example/devices/signal_panel.ashfox'),
    'utf8',
  );
  const blockCases = [
    ['door_lower', [[0, 0, 0, 16, 16, 2]]],
    ['door_upper', [[0, 0, 0, 16, 16, 3]]],
    [
      'stairs',
      [
        [0, 0, 0, 16, 8, 16],
        [0, 8, 8, 16, 16, 16],
      ],
    ],
    [
      'fence',
      [
        [6, 0, 6, 10, 16, 10],
        [0, 8, 7, 16, 11, 9],
      ],
    ],
    ['lamp', [[4, 0, 4, 12, 12, 12]]],
  ] as const;
  const blockCaseFiles = Object.fromEntries(
    blockCases.map(([name, boxes]) => {
      const [module, finish, ...charts] =
        boxes.length === 1
          ? ['frame', 'Lamplight', 'core']
          : ['finishes', 'WallShelfFinish', 'oak1', 'spruce1'];
      const geometry = boxes
        .map(
          ([x, y, z, a, b, c], i) =>
            `cube part${i} { at = (${x - 8}u,${y}u,${z - 8}u); size = (${a - x}u,${b - y}u,${c - z}u); surface = skin.${charts[i]}; }`,
        )
        .join(' ');
      return [
        `a/${name}.ashfox`,
        `ashfox 1 model ${name} {
      import "std/asset/furniture/${module}" as f;
      ${minimalRootRig()}
      component Body { requires rig skel: R; requires surface skin: f.${finish};
        bind bone root to skel.root; geometry { bone root { ${geometry} } } }
      settings { density = 16; forward = north; profile = block; }
      skeleton = S; use body : Body { skel = R; skin = f.${finish}; }
    }`,
      ];
    }),
  );
  const workspace = openWorkspace(
    regionalSource({
      'a/kit.ashfox': rd.COMPACT_KIT.replace(
        'export prop',
        `export prop chest = "${chestPath}"; export prop`,
      ),
      'a/w.ashfox': rd.COMPACT,
      ...blockCaseFiles,
      'a/panel.ashfox': panel
        .replace(
          'resource SignalRig',
          'import "std/asset/furniture/firelight" as light; resource SignalRig',
        )
        .replace(
          'requires surface skin',
          'requires surface lens : light.FlameGlow; requires surface skin',
        )
        .replace(
          'cube sign',
          `cube window { collision { mode = exclude; } at = (-6u,3u,-2u); size = (4u,4u,1u); surface = lens.flame_body; }
        cube indicator { collision { mode = exclude; } at = (-5u,7u,-2u); size = (2u,1u,1u); surface = lens.flame_tip; } cube sign`,
        )
        .replace('skin = finishes.', 'lens = light.FlameGlow; skin = finishes.'),
    }),
  );
  const compileBlock = async (path: string) => {
    const item = workspace.compile(path);
    assert.equal(item.kind, 'model');
    const { bytes } = await exportModelProductToGlb(item.product);
    return { bytes, solids: item.product.hooks!.colliders!, states: item.product.model.states };
  };
  const file = virtualLibraryLogicalPath(chestPath);
  const bindings = new Map(['hinge_creak', 'latch_clack', 'spark'].map((id, i) => [id, i]));
  for (const [path, mask, refs] of [
    [file, 3, [[0], [1]]],
    ['a/panel.ashfox', 36, [[1, 2]]],
  ] as const) {
    const { bytes, solids, states: expectedStates } = await compileBlock(path);
    const { states } = readGlbAshfoxMeta(bytes);
    assert.deepEqual(states, expectedStates);
    const definition = compileModelBlock(bytes, solids, bindings, states);
    assert.deepEqual(compileModelBlock(bytes, solids, bindings, states), definition);
    assert.equal(definition.mask, mask);
    assert.deepEqual(definition.cues, refs);
    assert.equal(definition.boxes.length, 4);
    if (path === file) assert.deepEqual(definition.frames[0]!.slice(12, 15), [8, 10, 12]);
    else {
      assert.deepEqual(definition.runs.map(([m, , , , id]) => [m, id]).sort(), [
        [0, 0],
        [0, 1],
        [1, 1],
      ]);
      assert.deepEqual(definition.meshes[0], definition.meshes[1]);
      assert.deepEqual(
        [definition.boxes[0], definition.boxes[2]],
        [
          [1, 1, 7, 7, 9, 9],
          [9, 1, 7, 15, 9, 9],
        ],
      );
    }
    assert.throws(() =>
      compileModelBlock(
        bytes,
        { ...solids, colliders: solids.colliders.concat(solids.colliders) },
        bindings,
        states,
      ),
    );
    assert.throws(() => compileModelBlock(bytes, solids, bindings, { ...states!, initial: 16 }));
  }
  for (const [name, boxes] of blockCases) {
    const { bytes, solids } = await compileBlock(`a/${name}.ashfox`);
    const block = compileModelBlock(bytes, solids, bindings);
    assert.deepEqual(block.boxes, boxes, name);
    assert.equal(block.mask, 1);
  }
};

/** Two buildings, each a room furnished with std props that state no cell proxy. */
const checkFurnishedRooms = async (): Promise<void> => {
  const furniture = ['nightstand', 'counter', 'bar', 'side_table', 'spruce_chest'];
  const hut = () => `ashfox 1 structure hut {
    ${furniture.map((id) => `import "std/asset/furniture/${id}" as ${id};`).join(' ')}
    import "std/structure/block/solids" as solids; size = (18b, 6b, 8b);
    palette { wall = solids.block_stone_bricks; }
    floor g { at = 0b; height = 4b; room r { from = (0b,0b); size = (18b,8b); kind = living;
      wall = wall; floor = wall; ceiling = wall;
      interior { ${furniture.map((id, i) => `place p${i} { asset = ${id}; at = (${2 + 3 * i},1,3); facing = south; }`).join(' ')} } } }
    anchor entrance : std.entry { room = r; wall = south; normal = south; pool = "a:b"; target = "c"; } }`;
  const creak = 'import "std/asset/furniture/hinge_creak" as hinge_creak;';
  const clack = 'import "std/asset/furniture/latch_clack" as latch_clack;';
  const { world } = rd.deliveryWorld(rd.COMPACT, rd.COMPACT_KIT);
  const gameAssets = async (imports: string, structure = hut(), more = {}) => {
    const opened = openWorld({
      'a/w.ashfox': rd.COMPACT.replace(/populate lamps[^}]+}/, '')
        .replace('= 1; front', '= 2; front')
        .replace('seed', 'a/other.ashfox' in more ? 'import "./other.ashfox" as o; seed' : 'seed'),
      'a/kit.ashfox': rd.COMPACT_KIT.replace('./kiln', './hut').replace(
        'module kit {',
        `module kit { ${imports}`,
      ),
      'a/hut.ashfox': structure,
      'a/post.ashfox': 'ashfox 1 model post {}',
      ...more,
    });
    const town = opened.layOut();
    const load = (object: Parameters<typeof regionalModel>[1]) =>
      regionalModel(rd.propCache, object, false);
    for await (const output of compiler.writeRegional({
      ...world,
      ...town,
      placeable: [],
      ...regionalBlockModels(opened, town.modelAt, (_, object) => load(object)),
      archetypeOf: (id) => load(town.objectOf(id).object),
    }))
      if (output.kind === 'file' && output.path === 'game-assets/manifest.json')
        return JSON.parse(Buffer.concat(output.pieces).toString());
  };
  const { assets } = await gameAssets(creak + clack);
  const blocks = assets.filter((a: { block?: object }) => a.block);
  assert.deepEqual(blocks.map(({ id }: { id: string }) => id).sort(), [...furniture].sort());
  for (const { id, block, states } of blocks)
    assert.ok(block.boxes.length <= 2 * (states?.poses.length ?? 1), id);
  const chest = blocks.find(({ id }: { id: string }) => id === 'spruce_chest');
  assert.equal(chest.block.boxes.length, 4);
  assert.deepEqual(
    chest.block.cues.map((edge: number[]) => edge.map((at) => assets[at].id)),
    [['hinge_creak'], ['latch_clack']],
  );
  const place = /^Error: kit\.hall: \S+spruce_chest\.ashfox at [\d,]+ /.source;
  for (const [reason, imports] of [
    [/0 -> 1: no world pack imports sound hinge_creak$/, clack],
    [/0 -> 1: sound hinge_creak is ambiguous between \S+ and \S+$/, creak + clack],
  ] as const) {
    const other = reason.source.includes('ambiguous') && {
      'a/other.ashfox': `ashfox 1 module other { ${creak.replace('hinge_creak"', 'latch_clack"')} }`,
    };
    await assert.rejects(
      gameAssets(imports, hut(), other || {}),
      new RegExp(place + reason.source),
    );
  }
  // A model that states its own block proxy is held to it.
  const slab = `ashfox 1 model slab { import "std/asset/furniture/frame" as f; ${minimalRootRig()}
    component Body { requires rig skel: R; requires surface skin: f.Lamplight; bind bone root to skel.root;
      geometry { bone root { ${[0, 3, 6].map((x) => `cube c${x} { at = (${x}u,0u,0u); size = (1u,2u,1u); surface = skin.core; }`).join(' ')} } } }
    settings { density = 16; forward = north; profile = block; } skeleton = S; use body : Body { skel = R; skin = f.Lamplight; } }`;
  await assert.rejects(
    gameAssets(
      creak + clack,
      hut()
        .replace('"std/asset/furniture/bar" as bar', '"./slab.ashfox" as slab')
        .replace('asset = bar;', 'asset = slab;'),
      {
        'a/slab.ashfox': slab,
      },
    ),
    /^Error: kit\.hall: a\/slab\.ashfox at [\d,]+: Invalid block proxy$/,
  );
};

registerTest(
  withDelivery(async (root) => {
    const { world } = rd.deliveryWorld(rd.COMPACT, rd.COMPACT_KIT);
    const first = await publishRegional(root, delivery.writeRegional(world));
    const { world: named } = rd.deliveryWorld(renamed(rd.COMPACT), renamed(rd.COMPACT_KIT));
    const twin = await publishRegional(
      mkdtempSync(join(root, 'named-')),
      delivery.writeRegional(named),
    );
    assert.notEqual(twin.generation, first.generation, 'nothing was renamed');
    assert.deepEqual(shapesOf(twin.directory), shapesOf(first.directory), 'a name shaped a tile');
    await checkBlockModels();
    await checkFurnishedRooms();
    const centre = rd.COMPACT.replace(/zone core[^]*?preview/, 'preview');
    const yard = `zone yard { on = terrain; scale = small; density = k.inner; size = (40b,40b); }
      place house { in = yard; use = k.hall; count = 1; at = (0b,1b,0b); search = (-2b,2b); }`;
    const pit = 'volume pit { op = subtract; low = (1b,-3b,1b); high = (14b,4b,13b); }';
    const place = (turn: number, body = yard, cut = pit, gap = '') =>
      readRegionalWorld(
        regionalSource({
          'a/w.ashfox': centre
            .replace('seed =', 'import "./court.ashfox" as c; seed =')
            .replace(
              'terrain ground {',
              `terrain ground { district plot { use = c.bank; origin = (0b,7b,0b); turn = ${turn}; }`,
            ),
          'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${COAST_TERRAIN.replace('relief = 10m', 'relief = 0m').replace(/landform bay [^}]+}/, '')} ${STREETS}
        export structure hall = "./hall.ashfox" { plinth = 0b; vines = []; } }`,
          'a/court.ashfox': `ashfox 1 module court { import "./kit.ashfox" as k; export district bank { ${cut} ${body} } }`,
          'a/hall.ashfox': `ashfox 1 structure hall { import "std/structure/block/solids" as s;
        size = (15b,6b,13b); origin_y = -3b; palette { p = s.block_oak_planks; }
        box { from = (1b,-3b,1b); to = (13b,-3b,12b); block = p; }
        ${gap} box { from = (1b,-2b,1b); to = (1b,2b,1b); block = p; }
        box { from = (0b,3b,0b); to = (14b,3b,12b); block = p; } }`,
        }),
      ).layOut().zones[0]!.structures[0]!.binding;
    for (const turn of [0, 1, 2, 3]) {
      const b = place(turn);
      assert.ok(b.mode === 'contact');
      assert.equal(b.contacts.length, 156);
      const fixed = place(turn, 'at home { use = k.hall; position = (0b,0b,0b); facing = south; }');
      assert.deepEqual(fixed.mode === 'contact' && fixed.contacts, b.contacts);
    }
    const hole = 'volume hole { op = subtract; low = (2b,-5b,2b); high = (3b,-2b,3b); }';
    assert.throws(() => place(0, yard, pit + hole), /supported transform/);
    const lake = 'volume pool { op = fill; body = lake; low = (1b,-5b,1b); high = (14b,0b,13b); }';
    const wet = pit.replace('-3b', '-5b').replace('pit', 'bed') + lake;
    const mixed = pit + wet.replaceAll('14b', '8b');
    for (const support of ['shore', 'water']) {
      const body = yard.replace('search =', `support = ${support}; search =`);
      place(0, body, support === 'shore' ? mixed : wet);
      assert.throws(() => place(0, body, support === 'shore' ? wet : mixed), /supported transform/);
    }
    const gap = 'carve { from = (2b,-3b,1b); to = (12b,-3b,12b); }';
    const shore = yard.replace('search =', 'support = shore; search =');
    const stream =
      'volume water { op = fill; body = river; low = (2b,-3b,1b); high = (13b,-1b,13b); }';
    const bridge = place(0, shore, pit + stream, gap);
    assert.equal(bridge.mode === 'contact' && bridge.contacts.length, 24);
    assert.throws(() => place(0, shore, pit, gap), /supported transform/);
  }),
);
