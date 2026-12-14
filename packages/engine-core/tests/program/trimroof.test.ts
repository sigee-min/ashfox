import { literal } from '../support/blocks';
import { cell } from '../support/blocks';

import { exportStructureNbt } from '../../src/export/minecraft/nbtExport';
import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from '../support/look';
import assert from 'node:assert/strict';
import { publishReadonly } from '../../src/readonlyBuffer';
import { cacheBlockState } from '../../src/compiler/structure/mesh/faceTexture';
import { indexTrimCandidates } from '../../src/compiler/structure/trim/trimCandidates';
import {
  DIR_BIT,
  emitRoofEavesAndBargeboards,
  type TrimCtx,
} from '../../src/compiler/structure/trim/trimEaves';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { tileSemantics } from '../../src/compiler/structure/tiles/tileSemantics';

import { buildPackedStructureAtlases } from '../../src/compiler/structure/mesh/atlasLayers';

import { bakeStructureTile } from '../../src/compiler/structure/mesh/tileBake';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import { inferArchFromGridStates } from '../../src/compiler/structure/trim/trimProfile';
import { assertPublicTrimProfile } from '../support/trimregistry';
import { testStructureSource } from '../support/structuresource';

import { assertMixedRidges } from '../support/crown';
const validator = require('gltf-validator');

const relPosix = (_owner: string, spec: string): string => spec;

const compileOne = (src: string, file = 'test.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, relPosix);
};

const testTrimProfilesAcrossGenres = (): void => {
  const med = resolveTrimProfile('medieval');
  assert.equal(med.family, 'medieval');
  assert.equal(med.primaryTile, 'timber_trim');
  assert.equal(med.bracketTile, 'iron_flue');
  assert.equal(med.slots.crown.eaveTile, 'dark_oak_planks');

  const fan = resolveTrimProfile('fantasy');
  assert.equal(fan.primaryTile, 'timber_trim');
  assert.equal(fan.bracketTile, 'iron_flue');

  const sciCyan = resolveTrimProfile('scifi');
  assert.equal(sciCyan.primaryTile, 'scifi_rib');
  assert.equal(sciCyan.accentTile, 'scifi_led_cyan');
  assert.equal(sciCyan.accentLayer, 'emissive');
  assert.equal(sciCyan.showFlowerBox, false);

  const sciAmber = resolveTrimProfile('scifi', { accentHex: '#ffaa38' });
  assert.equal(sciAmber.accentTile, 'scifi_led_amber');

  const mod = resolveTrimProfile('modern');
  assert.equal(mod.primaryTile, 'anodized_mullion');
  assert.equal(mod.slots.crown.eaveTile, 'concrete_coping');

  const dun = resolveTrimProfile('dungeon');
  assert.equal(dun.corbelTile, 'weathered_stone');
  assert.equal(dun.bracketTile, 'riveted_iron');

  const ind = resolveTrimProfile('industrial');
  assert.equal(ind.primaryTile, 'riveted_iron');
  assert.equal(ind.corbelTile, 'weathered_stone');

  const post = resolveTrimProfile('postapoc');
  assert.equal(post.primaryTile, 'rusted_iron');
  assert.equal(post.corbelTile, 'weathered_stone');

  const custom = resolveTrimProfile('scifi', { trimTile: 'polished_andesite' });
  assert.equal(custom.primaryTile, 'polished_andesite');
  assert.equal(custom.mullionTile, 'polished_andesite');

  assert.equal(
    inferArchFromGridStates(['minecraft:air', 'minecraft:cyan_concrete'].map(cell)),
    'scifi',
  );
  assert.equal(
    inferArchFromGridStates(['minecraft:air', 'minecraft:smooth_quartz'].map(cell)),
    'modern',
  );
  assert.equal(
    inferArchFromGridStates(['minecraft:air', 'minecraft:exposed_copper'].map(cell)),
    'industrial',
  );
  assert.equal(
    inferArchFromGridStates(['minecraft:air', 'minecraft:deepslate_bricks'].map(cell)),
    'dungeon',
  );
  assert.equal(
    inferArchFromGridStates(['minecraft:air', 'minecraft:oak_planks'].map(cell)),
    'medieval',
  );
};

const makeGenreRoomSource = (
  id: string,
  arch: string,
  wall: string,
  door: string,
  extraArch = '',
): string => `ashfox 1
structure ${id} {
  density = 2;
  seed = 17;
  size = (11b, 9b, 11b);
  palette {
    wall = "${wall}";
    floor = "minecraft:smooth_stone";
    glass = "minecraft:glass";
    door = "${door}";
  }
  floor f0 {
    y = 0b; height = 5b;
    room bay {
      from = (1b, 1b); size = (9b, 9b); kind = lab;
      plinth = wall; floor = floor; wall = wall; ceiling = wall;
      interior {
        dna { arch = ${arch}; }
        pendant room_lamp { on = center; drop = 0.75; }
        ${extraArch}
      }
    }
    facade bay.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade bay.east { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
}`;

const assertCrownBoards = (
  ctx: TrimCtx['ctx'],
  profile: TrimCtx['profile'],
  tile: string,
  depth: number,
  height: number,
): void => {
  const boards: number[][] = [];
  const brackets: number[][] = [];
  const { stairs } = indexTrimCandidates(ctx);
  emitRoofEavesAndBargeboards(
    {
      ctx,
      profile,
      emitStrut: () => 0,
      emitBox: (_pos, _sample, spec, material, skip) => {
        const size = spec.to.map((v, i) => Number((v - spec.from[i]!).toFixed(4)));
        if (material === tile && Math.max(size[0]!, size[2]!) >= 16) boards.push(size);
        if (size[0] === 5) {
          assert.equal(material, profile.slots.crown.bracketTile);
          brackets.push([...spec.from, ...spec.to, skip]);
        }
        return 1;
      },
    },
    stairs,
  );
  assert.deepEqual(boards, [
    [depth, height, 32],
    [16, height, depth],
    [16, height, depth],
  ]);
  assert.deepEqual(brackets, [
    [5.5, 0, -2.8, 10.5, 2.6, -0, DIR_BIT.south],
    [5.5, 0, 16, 10.5, 2.6, 18.8, DIR_BIT.north],
  ]);
};

const testCrownBoards = (base: ReturnType<typeof compileOne>['grid']): void => {
  const states = ['minecraft:air', 'minecraft:oak_stairs[facing=east,half=bottom]'];
  const voxels = new Int32Array(4 * 4 * 4);
  for (const z of [1, 2]) voxels[(2 * 4 + z) * 4 + 2] = 1;
  const ctx: TrimCtx['ctx'] = {
    grid: {
      ...base,
      size: [4, 4, 4],
      states: states.map(cell),
      voxels: publishReadonly(voxels),
      interiors: [],
    },
    maxY: 4,
    descriptors: states.map(cell).map(describeBlockState),
    parsedStates: states.map(cell).map(cacheBlockState),
  };
  for (const [arch, preset, depth, height] of [
    ['medieval', 'dark_oak_planks', 1.8, 2],
    ['gothic', 'deepslate_tiles', 2, 2.5],
    ['desert', 'terracotta', 2, 2.5],
    ['modern', 'concrete_coping', 2.2, 2.8],
    ['industrial', 'riveted_iron', 2, 2.7],
  ] as const) {
    for (const trimTile of [undefined, 'polished_andesite']) {
      const profile = resolveTrimProfile(arch, { trimTile });
      assertCrownBoards(ctx, profile, trimTile ?? preset, depth, height);
    }
  }
};

const testDnaTrimEmissionInCompiledStructures = (): void => {
  const scifi = compileOne(
    makeGenreRoomSource(
      'sci_trim',
      'scifi',
      'minecraft:light_gray_concrete',
      'minecraft:iron_door[facing=north,half=lower,hinge=left,open=false]',
    ),
    'sci.ashfox',
  );
  testCrownBoards(scifi.grid);
  assert.ok((scifi.bakedMesh.trimCount ?? 0) > 0);
  assert.ok(scifi.bakedMesh.batches.some((b) => b.layer === 'emissive'));
  assert.ok(scifi.bakedMesh.textures['struct_atlas_opaque']?.pbr?.baseColor);
  assert.ok(scifi.bakedMesh.textures['struct_atlas_opaque']?.pbr?.metallicRoughness);
  assert.ok(scifi.bakedMesh.textures['struct_atlas_opaque']?.pbr?.normal);
  assert.ok(
    !Object.keys(scifi.bakedMesh.textures).some((k) => k.includes('timber_trim')),
    'scifi must not emit timber_trim batches',
  );

  const modern = compileOne(
    makeGenreRoomSource(
      'mod_trim',
      'modern',
      'minecraft:smooth_quartz',
      'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
    ),
    'mod.ashfox',
  );
  assert.ok((modern.bakedMesh.trimCount ?? 0) > 0);
  const meshExplicit = buildStructureBakedMesh(
    testSurfaceCatalog,
    modern.grid,
    modern.lighting,
    {},
    {
      trimTile: 'polished_andesite',
    },
  );
  assert.ok((meshExplicit.trimCount ?? 0) > 0);

  const customOverride = compileOne(
    makeGenreRoomSource(
      'ovr_trim',
      'modern',
      'minecraft:smooth_quartz',
      'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]',
      'architecture { trim_tile = "polished_andesite"; }',
    ),
    'ovr.ashfox',
  );
  assert.ok((customOverride.bakedMesh.trimCount ?? 0) > 0);

  const gothic = compileOne(
    makeGenreRoomSource(
      'dun_trim',
      'gothic',
      'minecraft:deepslate_bricks',
      'minecraft:iron_door[facing=north,half=lower,hinge=left,open=false]',
    ),
    'dun.ashfox',
  );
  assert.ok((gothic.bakedMesh.trimCount ?? 0) > 0);

  const industrial = compileOne(
    makeGenreRoomSource(
      'ind_trim',
      'industrial',
      'minecraft:bricks',
      'minecraft:iron_door[facing=north,half=lower,hinge=left,open=false]',
    ),
    'ind.ashfox',
  );
  assert.ok((industrial.bakedMesh.trimCount ?? 0) > 0);
};

const makeRoofTestSource = (
  id: string,
  style: 'flat_parapet' | 'cantilever' | 'armored_bulkhead',
  omitStair = false,
): string => `ashfox 1
structure ${id} {
  density = 2;
  seed = 33;
  size = (13b, 12b, 13b);
  palette {
    wall = "minecraft:light_gray_concrete";
    rib = "minecraft:gray_concrete";
    deck = "minecraft:black_concrete";
    ridge = "minecraft:smooth_quartz_slab[type=bottom]";
    ${omitStair ? '' : 'stair = "minecraft:polished_deepslate_stairs";'}
    door = "minecraft:iron_door[facing=north,half=lower,hinge=left,open=false]";
    glass = "minecraft:glass_pane";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (9b, 9b); kind = lab;
      plinth = rib; floor = deck; wall = wall; frame = rib; ceiling = rib;
      interior { dna { arch = ${style === 'armored_bulkhead' ? 'scifi' : 'modern'}; } pendant room_lamp { on = center; drop = 0.75; } }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade hall.east { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof {
    on = hall;
    style = ${style};
    axis = x;
    overhang = 1b;
    ${omitStair ? '' : 'stair = stair;'}
    trim = ${omitStair ? 'rib' : 'stair'};
    ridge = ridge;
    gable = wall;
  }
}`;

const validateGlb = async (product: ReturnType<typeof compileOne>, name: string): Promise<void> => {
  const bundle = await exportStructureGltfResolved(product, name, testStructureSource(name));
  const glb = bundle.files.find((f) => f.path === `${name}.glb`);
  assert.ok(glb?.kind === 'binary');
  const rep = await validator.validateBytes(glb.data, {
    externalResourceFunction: async () => {
      throw new Error('GLB must be self-contained');
    },
  });
  assert.equal(rep.issues.numErrors, 0, JSON.stringify(rep.issues));
};

const testNonMedievalRoofSilhouettes = async (): Promise<void> => {
  const flatA = compileOne(makeRoofTestSource('roof_flat', 'flat_parapet', false), 'flat.ashfox');
  const flatB = compileOne(makeRoofTestSource('roof_flat', 'flat_parapet', true), 'flat2.ashfox');
  assertMixedRidges(flatA.grid);
  for (const built of [flatA, flatB]) {
    const failed = built.audit.hardGates.filter((g) => !g.passed);
    assert.equal(failed.length, 0, JSON.stringify(failed));
    assert.ok(
      built.grid.states.map(literal).includes('minecraft:glass'),
      'flat_parapet skylight expected',
    );
    assert.ok(
      built.grid.states.map(literal).includes('minecraft:smooth_stone'),
      'flat_parapet mechanical unit',
    );
    assert.ok(
      built.grid.states.map(literal).includes('minecraft:iron_bars'),
      'flat_parapet vent stack',
    );
  }
  assert.deepEqual(
    exportStructureNbt(flatA),
    exportStructureNbt(
      compileOne(makeRoofTestSource('roof_flat', 'flat_parapet', false), 'flat.ashfox'),
    ),
  );
  await validateGlb(flatA, 'roof_flat');

  const canti = compileOne(makeRoofTestSource('roof_cant', 'cantilever', true), 'cant.ashfox');
  assert.equal(
    canti.audit.hardGates.filter((g) => !g.passed).length,
    0,
    JSON.stringify(canti.audit.hardGates.filter((g) => !g.passed)),
  );
  assert.equal(canti.grid.roofCount, 1);
  await validateGlb(canti, 'roof_cant');

  const armor = compileOne(
    makeRoofTestSource('roof_armor', 'armored_bulkhead', false),
    'armor.ashfox',
  );
  assert.equal(
    armor.audit.hardGates.filter((g) => !g.passed).length,
    0,
    JSON.stringify(armor.audit.hardGates.filter((g) => !g.passed)),
  );
  assert.ok(
    armor.grid.states.map(literal).includes('minecraft:iron_bars'),
    'armored_bulkhead antenna',
  );
  await validateGlb(armor, 'roof_armor');
};

const meanVal = (arr: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < arr.length; i += 1) sum += arr[i]!;
  return sum / arr.length;
};

const testArchitecturalPbrClasses = (): void => {
  assert.equal(tileSemantics(testSurfaceCatalog, 'scifi_rib').pbr, 'brushed_metal');
  assert.equal(
    meanVal(bakeStructureTile(testSurfaceCatalog, 'brushed_metal', 128).metallic) >= 0.9,
    true,
  );
  assert.equal(tileSemantics(testSurfaceCatalog, 'anodized_mullion').pbr, 'anodized_metal');
  assert.equal(
    meanVal(bakeStructureTile(testSurfaceCatalog, 'anodized_metal', 128).roughness) < 0.5,
    true,
  );
  assert.equal(tileSemantics(testSurfaceCatalog, 'riveted_iron').pbr, 'corrugated_steel');
  assert.equal(tileSemantics(testSurfaceCatalog, 'rusted_iron').pbr, 'corrugated_steel');
  assert.equal(tileSemantics(testSurfaceCatalog, 'corrugated_steel').pbr, 'corrugated_steel');
  assert.equal(tileSemantics(testSurfaceCatalog, 'iron_flue').pbr, 'corrugated_steel');
  assert.equal(tileSemantics(testSurfaceCatalog, 'scifi_led_cyan').pbr, 'emissive_glass');
  assert.equal(tileSemantics(testSurfaceCatalog, 'scifi_led_amber').pbr, 'emissive_glass');
  assert.equal(tileSemantics(testSurfaceCatalog, 'window_glow').pbr, 'emissive_glass');

  for (const tile of [
    'light_gray_concrete',
    'gray_concrete',
    'black_concrete',
    'white_concrete',
    'smooth_quartz',
    'concrete_coping',
  ]) {
    assert.equal(tileSemantics(testSurfaceCatalog, tile).pbr, 'architectural_concrete', tile);
    const meanR = meanVal(bakeStructureTile(testSurfaceCatalog, tile, 128).roughness);
    assert.ok(meanR < 0.85, `${tile} should be smoother than rough stone (${meanR})`);
  }

  assert.equal(
    describeBlockState(cell('minecraft:light_gray_concrete')).top,
    'light_gray_concrete',
  );
  assert.equal(describeBlockState(cell('minecraft:gray_concrete')).top, 'gray_concrete');
  assert.equal(describeBlockState(cell('minecraft:smooth_quartz')).top, 'smooth_quartz');
  assert.equal(describeBlockState(cell('minecraft:polished_andesite')).top, 'polished_andesite');
  assert.equal(
    describeBlockState(cell('minecraft:polished_deepslate_stairs')).top,
    'deepslate_tiles',
  );

  const concreteSurf = bakeStructureTile(testSurfaceCatalog, 'light_gray_concrete', 128);
  assert.equal(concreteSurf.size, 128);
  let minConcreteH = 255;
  let maxConcreteH = 0;
  for (let i = 0; i < concreteSurf.height.length; i += 1) {
    const hv = concreteSurf.height[i]!;
    if (hv < minConcreteH) minConcreteH = hv;
    if (hv > maxConcreteH) maxConcreteH = hv;
  }
  assert.ok(maxConcreteH > minConcreteH, 'board-formed concrete should have height relief');

  const packed = buildPackedStructureAtlases(
    ['light_gray_concrete', 'scifi_rib', 'anodized_mullion', 'corrugated_steel'].map((tileId) => ({
      tileId,
      layer: 'opaque' as const,
    })),
    testSurfaceCatalog,
  );
  const opaqueAtlas = packed.textures['struct_atlas_opaque'];
  assert.ok(opaqueAtlas?.pbr?.baseColor);
  assert.ok(opaqueAtlas?.pbr?.metallicRoughness);
  assert.ok(opaqueAtlas?.pbr?.normal);
};

const main = async (): Promise<void> => {
  testTrimProfilesAcrossGenres();
  assertPublicTrimProfile();
  testDnaTrimEmissionInCompiledStructures();
  await testNonMedievalRoofSilhouettes();
  testArchitecturalPbrClasses();
  console.log('ashfox dna trim, non-medieval roof, and architectural PBR tests ok');
};

const pending = main().catch((err) => {
  console.error(err);
  process.exit(1);
});
const bucket = (globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] })
  .__ashfoxEngineTestPromises;
if (Array.isArray(bucket)) bucket.push(pending);
