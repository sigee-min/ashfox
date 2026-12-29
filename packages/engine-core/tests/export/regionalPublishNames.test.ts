import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import { openWorkspace } from '../../src/compiler/directory/packWorkspace';
import { compileModelBlock, readGlbAshfoxMeta } from '../../src/exports/nonWorld';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import { minimalRootRig } from '../audit/harness';
import { exportModelProductToGlb } from '../project/harness';
import { registerTest } from '../support/pending';
import * as rd from '../../../sdk/tests/support/regionaldelivery';
import { withDelivery } from '../support/regionalfaces';
import { regionalSource } from '../../../sdk/tests/support/regionalworld';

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
  }),
);
