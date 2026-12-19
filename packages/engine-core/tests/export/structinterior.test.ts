import assert from 'node:assert/strict';
import {
  buildStructureGlbBytes,
  compileStructureUnits,
  parseStructureSource,
  parseWorldSource,
} from '../../src';
import type { WorldStructureRef } from '../../src/compiler/world/contract';
import { assertValidGlb, parseGlbJson } from '../support/glb';
import { meshVertCount, testShowcaseInteriorsInGlb } from '../support/interiorglb';
import { compileWithStdLook, testStructureCatalog } from '../support/look';
import { registerTest } from '../support/pending';
import { compileTestModels } from '../support/propbundle';
import { showcaseEntryNames } from '../support/showcasecache';
import { shelter, testWorldTrees, VILLAGE_TREE_IMPORTS, worldStructures } from '../support/world';

const testOrthogonalShellAndLosslessInteriorSplit = async (): Promise<void> => {
  const models = compileTestModels(['village_wall', 'wall_lantern']);
  const uniqueModel = models.get('village_wall');
  const repeatModel = models.get('wall_lantern');
  assert.ok(uniqueModel?.kind === 'model' && repeatModel?.kind === 'model');

  const src = `ashfox 1
structure cozy_hall {
  size = (9b, 6b, 9b);
  palette {
    wall = stone_bricks; floor = oak_planks;
    door = iron_door(facing = south, half = lower, hinge = left, open = false);
    bed = red_bed(facing = north, part = foot); torch = torch;
  }
  box { from = (0b, 0b, 0b); to = (8b, 0b, 8b); block = floor; }
  box { from = (0b, 1b, 0b); to = (8b, 4b, 0b); block = wall; }
  box { from = (0b, 1b, 8b); to = (8b, 4b, 8b); block = wall; }
  box { from = (0b, 1b, 1b); to = (0b, 4b, 7b); block = wall; }
  box { from = (8b, 1b, 1b); to = (8b, 4b, 7b); block = wall; }
  box { from = (0b, 5b, 0b); to = (8b, 5b, 8b); block = wall; }
  set { at = (4b, 1b, 8b); block = door; }
  set { at = (2b, 1b, 2b); block = bed; }
  set { at = (4b, 2b, 1b); block = torch; }
}`;
  const base = compileStructureUnits(
    testStructureCatalog,
    'cozy_hall.ashfox',
    new Map([['cozy_hall.ashfox', parseStructureSource(src, 'cozy_hall.ashfox')]]),
    {},
    (_o, spec) => spec,
  );
  const withProps: typeof base = {
    ...base,
    customModels: { main_chest: uniqueModel.model, lamp: repeatModel.model },
    bakedMesh: {
      ...base.bakedMesh,
      instances: [
        { assetKey: 'main_chest', translation: [0, 1, 0], rotation: 0 },
        { assetKey: 'lamp', translation: [-2, 2, -2], rotation: 0 },
        { assetKey: 'lamp', translation: [2, 2, -2], rotation: 180 },
      ],
    },
  };
  const glbBase = buildStructureGlbBytes(base);
  const glbProps = buildStructureGlbBytes(withProps);
  const docBase = parseGlbJson(glbBase);
  const docProps = parseGlbJson(glbProps);
  assert.equal(
    meshVertCount(docProps, docProps.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
    meshVertCount(docBase, docBase.nodes.find((n) => n.name === 'cozy_hall_mesh')!.mesh),
  );
  const intGroup = docProps.nodes.find((n) => n.name === 'cozy_hall_interior_props')!;
  assert.equal(intGroup.extras?.ashfoxRole, 'interior_props');
  assert.equal(intGroup.extras?.castShadowInWorld, false);
  const intChildren = (intGroup.children ?? []).map((idx) => docProps.nodes[idx]!);
  assert.ok(intChildren.some((c) => c.extensions?.EXT_mesh_gpu_instancing !== undefined));
  await assertValidGlb(glbProps, 'cozy_hall', { allowWarnings: false });
};

const testInfillCatalogKeyAndBasements = (): void => {
  const unit = parseWorldSource(
    `ashfox 1
world alias_hamlet {
${VILLAGE_TREE_IMPORTS}
  import "../structures/thatch_cottage.ashfox" as cottage_alias;
  terrain { size = 128u; chunk_size = 64u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region vale { landform = continent; at = (0, 0); radius = 120; elevation = 12; climate = temperate; blend = 10; }
  settlement hamlet { at = (0, 0); radius = 30; safe_zone = 32; tier = hamlet; flatten { blend = 6; elevation = 12; } buildings { cottage_alias as first; } }
}`,
    'alias_hamlet.ashfox',
  );
  const catalog = worldStructures(unit, {
    'structures/thatch_cottage.ashfox': shelter('thatch_cottage', 6, 6, 6, 'dwelling'),
  });
  const ref: WorldStructureRef = {
    ...catalog.get('cottage_alias')!,
    subterraneanVolumes: [{ id: 'cellar_0', min: [-2, -4, -2], max: [2, 0, 2] }],
    subterraneanSockets: [{ id: 'cellar_door', position: [0, -3, 2], normal: [0, 0, 1] }],
  };
  const { settlements, structures } = compileWithStdLook(unit, {
    trees: testWorldTrees(unit),
    structures: new Map([['cottage_alias', ref]]),
    file: 'alias_hamlet.ashfox',
  });
  const infill = settlements[0]!.placements.filter((p) => p.alias.startsWith('lot_'));
  assert.ok(infill.length > 0);
  for (const p of infill) {
    assert.equal(p.structure, ref.id);
    assert.ok(structures?.[p.structure]);
    assert.equal(p.subterraneanVolumes?.[0]?.minY, p.padElevation - 4);
  }
};

registerTest(
  (async () => {
    await testOrthogonalShellAndLosslessInteriorSplit();
    await testShowcaseInteriorsInGlb(showcaseEntryNames('structures'));
    testInfillCatalogKeyAndBasements();
    console.log('structure lossless interior split tests ok');
  })(),
);
