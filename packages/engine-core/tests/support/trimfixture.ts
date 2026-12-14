import { testStructureCatalog } from './look';
import assert from 'node:assert/strict';
import {
  compileStructureUnits,
  exportStructureGltfResolved,
  parseStructureSource,
  type StructureSourceUnit,
} from '../../src/index';
import { testStructureSource } from './structuresource';

const validator = require('gltf-validator');

const relPosix = (_owner: string, spec: string): string => spec;

export const compileOne = (src: string, file = 'test.ashfox') => {
  const units = new Map<string, StructureSourceUnit>([[file, parseStructureSource(src, file)]]);
  return compileStructureUnits(testStructureCatalog, file, units, {}, relPosix);
};

export const makeBuildingSource = (
  id: string,
  arch: 'rustic' | 'modern' | 'scifi' | 'desert' | 'gothic',
  roofStyle: 'gable' | 'flat_parapet' | 'armored_bulkhead',
  wall: string,
  trimBlock: string,
  blockedDoor = false,
): string => `ashfox 1
structure ${id} {
  density = 2;
  seed = 42;
  size = (15b, 14b, 15b);
  palette {
    wall = "${wall}";
    frame = "${trimBlock}";
    floor = "minecraft:smooth_stone";
    glass = "minecraft:glass_pane";
    stair = "minecraft:deepslate_tile_stairs";
    ridge = "minecraft:deepslate_tile_slab[type=bottom]";
    door = "minecraft:oak_door[facing=north,half=lower,hinge=left,open=false]";
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (11b, 9b); kind = living;
      plinth = frame; floor = floor; wall = wall; frame = frame; ceiling = frame;
      interior { dna { arch = ${arch}; } pendant room_lamp { on = center; drop = 0.75; } }
    }
    facade hall.south { door { at = center; width = 1b; height = 2b; block = door; } }
    facade hall.east { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
    facade hall.west { window { at = center; width = 2b; height = 2b; y_offset = 1b; glass = glass; } }
  }
  roof {
    on = hall;
    style = ${roofStyle};
    axis = x;
    overhang = 1b;
    stair = stair;
    trim = frame;
    ridge = ridge;
    gable = wall;
  }
  ${blockedDoor ? 'box { from = (6b, 1b, 11b); to = (8b, 4b, 12b); block = frame; }' : ''}
}`;

export const validateGlb = async (
  product: ReturnType<typeof compileOne>,
  name: string,
): Promise<void> => {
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
