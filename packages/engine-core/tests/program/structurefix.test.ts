import assert from 'node:assert/strict';
import {
  compileDirectoryWorkspace,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type CompiledModel,
} from '../../src/index';
import { literal } from '../support/blocks';
import { compileCradle } from '../support/cradle';
import { testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import { loadSlicedShowcaseWorkspace } from '../support/showcasecache';
import { loadStdLibsCached } from '../support/stdlibs';
import { testStructureSource } from '../support/structuresource';
import { workspaceJson } from './asset/fixture';
import { compileStruct, resolveRel } from './structfixture';

const STD_LIBS = loadStdLibsCached();

const compileSingleModel = (
  entryName: string,
  modelPath: string,
  source: string,
): CompiledModel => {
  const res = compileDirectoryWorkspace(
    workspaceJson({
      name: 'standalone',
      pkgName: 'p',
      root: '',
      entries: [{ name: entryName, path: modelPath }],
      include: ['**/*.ashfox'],
    }),
    [{ path: modelPath, source }],
    STD_LIBS,
  );
  if (!res.ok) throw new Error(res.diagnostics.map((d) => d.message).join('\n'));
  const modelProduct = res.products.find((p) => p.kind === 'model');
  if (modelProduct?.kind !== 'model') throw new Error('Expected model product');
  return modelProduct.model;
};

const run = async (): Promise<void> => {
  // 1. Mixed structure + shared prop workspace.
  const { cfg, files } = loadSlicedShowcaseWorkspace({
    structures: ['kiln_hall'],
    models: ['tideline_heron'],
  });
  const mixed = compileDirectoryWorkspace(cfg, files, STD_LIBS);
  if (!mixed.ok) throw new Error(mixed.diagnostics.map((d) => d.message).join('\n'));
  assert.deepEqual(mixed.products.map((p) => p.kind).sort(), ['model', 'structure']);

  // 2. Qualified custom model aliases across modules.
  const chest = compileCradle().model;
  const lantern = compileTestModels(['wall_lantern']).get('wall_lantern')!.model;
  const units = new Map([
    [
      'm1.ashfox',
      parseStructureSource(
        'ashfox 1\nmodule m1 { import "./props/cradle.ashfox" as prop; palette { p = asset(prop, chest(facing = south)); } export prefab A { set { at = (0b, 0b, 0b); block = p; } } }',
        'm1.ashfox',
      ),
    ],
    [
      'm2.ashfox',
      parseStructureSource(
        'ashfox 1\nmodule m2 { import "./props/wall_lantern.ashfox" as prop; palette { p = asset(prop, lantern(hanging = false)); } export prefab B { set { at = (0b, 0b, 0b); block = p; } } }',
        'm2.ashfox',
      ),
    ],
    [
      's.ashfox',
      parseStructureSource(
        'ashfox 1\nstructure s { import "./m1.ashfox" as a; import "./m2.ashfox" as b; size = (5b, 5b, 5b); palette { stone = stone_bricks; } box { from = (0b, 0b, 0b); to = (4b, 0b, 4b); block = stone; } place a.A { at = (1b, 1b, 1b); rotate = 0; } place b.B { at = (3b, 1b, 1b); rotate = 0; } }',
        's.ashfox',
      ),
    ],
  ]);
  const builtAliases = compileStructureUnits(
    testStructureCatalog,
    's.ashfox',
    units,
    { 'm1.ashfox#prop': chest, 'm2.ashfox#prop': lantern },
    resolveRel,
  );
  assert.deepEqual(builtAliases.grid.customPlacements.map((p) => p.assetAlias).sort(), [
    'm1.ashfox#prop',
    'm2.ashfox#prop',
  ]);
  assert.equal(
    Object.keys(builtAliases.document.textures).filter((id) => id.startsWith('c_')).length,
    Object.keys(chest.textures).length + Object.keys(lantern.textures).length,
  );

  // 3. Preserved custom bone rotation and mirrored prefab stair orientation + GLB export.
  const rotatedModel = compileSingleModel(
    'rune_pillar',
    'props/rotated_pillar.ashfox',
    'ashfox 1\nmodel rune_pillar { resource PillarRig : rig_contract { joint root { parent = none; role = root; channels = rotation; } } skeleton PillarSkeleton : PillarRig { bind root { parent_origin = (0u, 0u, 0u); frame { x_axis = (1, 0, 0); y_axis = (0, 0, 1); z_axis = (0, -1, 0); } } } resource PillarSkin : surface_contract { chart stone { layout = box; coverage = opaque; } material = opaque; } surface coat: PillarSkin { material = opaque; texture atlas { density = 2; background = bg; background_alpha = 255; palette { bg = #181a1f; stone = (#555963, #777c88, #999faa); } chart stone { layout = box; fill = stone; roughness = 0.85; grain = soft; } } } component PillarBody { requires rig skeleton: PillarRig; requires surface skin: PillarSkin; bind bone root to skeleton.root; geometry { bone root { cube shaft { at = (-3u, 0u, -3u); size = (6u, 16u, 6u); surface = skin.stone; } } } } settings { density = 16; forward = north; profile = prop; } skeleton = PillarSkeleton; use pillar : PillarBody { skeleton = PillarRig; skin = coat; } }',
  );
  const rotatedBone = Object.values(rotatedModel.scene.nodes).find((n) => n.kind === 'bone')!;
  assert.ok(rotatedBone.kind === 'bone' && rotatedBone.transform.rotation[0] !== 0);
  const mirrorBuilt = compileStructureUnits(
    testStructureCatalog,
    'root.ashfox',
    new Map([
      [
        'mod_m.ashfox',
        parseStructureSource(
          'ashfox 1\nmodule mod_m { palette { stair = oak_stairs(facing = east, half = bottom, shape = straight); } export prefab wing { mirror { axis = x; at = 1b; set { at = (0b, 0b, 0b); block = stair; } } } }',
          'mod_m.ashfox',
        ),
      ],
      [
        'root.ashfox',
        parseStructureSource(
          'ashfox 1\nstructure mirror_test { import "./mod_m.ashfox" as m; import "./rotated_pillar.ashfox" as rp; size = (10b, 4b, 10b); palette { rp_block = asset(rp, chiseled_stone_bricks); } set { at = (1b, 1b, 1b); block = rp_block; } place m.wing { at = (5b, 0b, 5b); rotate = 90; } }',
          'root.ashfox',
        ),
      ],
    ]),
    { 'root.ashfox#rp': rotatedModel },
    resolveRel,
  );
  assert.equal(
    literal(mirrorBuilt.grid.states[mirrorBuilt.grid.voxels[5 * 10 + 5]!]!),
    'minecraft:oak_stairs[facing=south,half=bottom,shape=straight]',
  );
  assert.equal(
    literal(mirrorBuilt.grid.states[mirrorBuilt.grid.voxels[7 * 10 + 5]!]!),
    'minecraft:oak_stairs[facing=north,half=bottom,shape=straight]',
  );
  assert.equal(mirrorBuilt.bakedMesh.instances.length, 1);
  assert.equal(mirrorBuilt.bakedMesh.instances[0]?.assetKey, 'root.ashfox#rp');
  const glb = await exportStructureGltfResolved(
    mirrorBuilt,
    'mirror_test',
    testStructureSource('mirror_test'),
  );
  assert.ok(
    glb.files.some((f) => f.path.endsWith('.glb')) &&
      glb.files.some((f) => f.path.endsWith('.structure.json')),
  );

  // 4. East/west window mullions stay within wall X plane.
  const ew = compileStruct(
    'ashfox 1\nstructure ew_window { size = (9b, 7b, 9b); palette { stone = stone_bricks; glass = glass; door = oak_door(facing = north, half = lower, hinge = left, open = false); } floor f0 { at = 0b; height = 5b; room hall { from = (1b, 1b); size = (7b, 7b); kind = living; plinth = stone; floor = stone; wall = stone; ceiling = stone; } facade hall.south { door { at = center; size = (1b, 2b); block = door; } } facade hall.east { window { at = center; size = (1b, 2b); y_offset = 1b; glass = glass; } } } }',
    'ew.ashfox',
  );
  const trimBatch = ew.bakedMesh.batches.find((b) => b.textureId === 'struct_atlas_opaque');
  assert.ok(trimBatch);
  const [w, , d] = ew.grid.size;
  const win = ew.grid.openings.find((o) => o.kind === 'window' && o.wall === 'east')!;
  const wx = win.from[0] - w / 2,
    wz0 = win.from[2] - d / 2;
  let foundTransom = false;
  for (let i = 0; i < trimBatch.positions.length; i += 3) {
    const [px, py, pz] = [
      trimBatch.positions[i]!,
      trimBatch.positions[i + 1]!,
      trimBatch.positions[i + 2]!,
    ];
    if (py > win.from[1] + 0.4 && py < win.from[1] + 0.6 && pz >= wz0 && pz <= wz0 + 1.01) {
      assert.ok(px >= wx + 0.4 && px <= wx + 0.6);
      foundTransom = true;
    }
  }
  assert.ok(foundTransom);

  // 5. Steep gable roofs and end gables on both axes + narrow bay window rejection.
  for (const axis of ['x', 'z'] as const) {
    const steep = compileStruct(
      `ashfox 1\nstructure steep_${axis} { size = (11, 14, 11); palette { stone = stone_bricks; stair = oak_stairs; ridge = oak_slab(type = bottom); } box { from = (1b, 0b, 1b); to = (9b, 0b, 9b); block = stone; } roof { style = gable; axis = ${axis}; from = (1b, 1b, 1b); to = (9b, 10b, 9b); pitch = steep; stair = stair; ridge = ridge; gable = stone; } }`,
      `steep_${axis}.ashfox`,
    );
    const [sw, , sd] = steep.grid.size;
    for (let level = 0; level < 4; level += 1)
      for (const y of [1 + level * 2, 2 + level * 2]) {
        const x = axis === 'z' ? 1 + level : 1,
          z = axis === 'z' ? 1 : 1 + level;
        assert.ok(steep.grid.voxels[(y * sd + z) * sw + x]! > 0);
        const gx = axis === 'z' ? 5 : 1,
          gz = axis === 'z' ? 1 : 5;
        assert.ok(steep.grid.voxels[(y * sd + gz) * sw + gx]! > 0);
      }
  }
  assert.throws(
    () =>
      parseStructureSource(
        'ashfox 1\nstructure narrow_bay { size = (9b, 7b, 9b); palette { s = stone_bricks; g = glass; } floor f0 { at = 0b; height = 5b; room hall { from = (1b, 1b); size = (7b, 7b); kind = living; plinth = s; floor = s; wall = s; ceiling = s; } facade hall.south { bay_window { at = center; size = (2b, 2b); y_offset = 1b; glass = g; } } } }',
        'narrow_bay.ashfox',
      ),
    /valid opening width\/height/,
  );
  console.log('ashfox structure review regression tests ok');
};

registerTest(run());
