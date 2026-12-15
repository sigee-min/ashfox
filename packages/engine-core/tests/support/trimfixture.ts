import { compileFurnishedRoom } from './camera';
import assert from 'node:assert/strict';
import { parseStructureSource, exportStructureGltfResolved } from '../../src/index';
import { testStructureSource } from './structuresource';

const validator = require('gltf-validator');

export const compileOne = (src: string, file = 'test.ashfox') =>
  compileFurnishedRoom(parseStructureSource(src, file).id, src);

export const makeBuildingSource = (
  id: string,
  arch: 'rustic' | 'modern' | 'scifi' | 'desert' | 'gothic',
  roofStyle: 'gable' | 'flat_parapet' | 'armored_bulkhead',
  wall: string,
  trimBlock: string,
  blockedDoor = false,
): string => `ashfox 1
structure ${id} { import "std/asset/furniture/pendant" as hanging;
  density = 2;
  seed = 42;
  size = (15b, 14b, 15b);
  palette {
    wall = ${wall};
    frame = ${trimBlock};
    floor = smooth_stone;
    glass = glass_pane;
    stair = deepslate_tile_stairs;
    ridge = deepslate_tile_slab(type = bottom);
    door = oak_door(facing = north, half = lower, hinge = left, open = false);
  }
  floor f0 {
    y = 0b; height = 5b;
    room hall {
      from = (2b, 2b); size = (11b, 9b); kind = living;
      plinth = frame; floor = floor; wall = wall; frame = frame; ceiling = frame;
      interior { dna { arch = ${arch}; } place room_lamp { asset = hanging; } }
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

import { testStructureCatalog } from '../support/look';

import type { StructureGrid } from '../../src/compiler/structure/contract';
import { resolveTrimProfile } from '../../src/compiler/structure/trim/trimProfile';
import {
  resolveRoomTrimProfile,
  resolveTrimProfileAt,
} from '../../src/compiler/structure/trim/roomTrim';

export const assertRoomProbes = (grid: StructureGrid): void => {
  const base = resolveTrimProfile(testStructureCatalog.trim, 'modern');
  for (const n of [64, 128]) {
    let checks = 0;
    const interiors = Array.from({ length: n }, (_, i) => {
      const room = grid.interiors![i % 2]!;
      const x = (i % 8) * 16;
      const y = Math.floor(i / 8) * 16;
      const from = new Proxy([x, y, 0] as const, {
        get(target, key) {
          if (key === '0') checks++;
          return Reflect.get(target, key);
        },
      });
      return {
        ...room,
        room_id: String(i),
        input: { ...room.input, bounds_from: from, bounds_to: [x + 7, y + 7, 7] as const },
      };
    });
    const indexed = { ...grid, interiors };
    const profiles = interiors.map((room) => resolveRoomTrimProfile(indexed, room.room_id, base));
    checks = 0;
    for (let i = 0; i < n; i++) {
      const x = (i % 8) * 16;
      const y = Math.floor(i / 8) * 16;
      assert.equal(resolveTrimProfileAt(indexed, x, y, 0, base), profiles[i]);
      assert.equal(resolveTrimProfileAt(indexed, x + 8, y + 8, 8, base), profiles[i]);
      assert.equal(resolveTrimProfileAt(indexed, x, y - 1, 0, base), base);
    }
    assert.ok(checks >= n && checks <= 8 * n, `${checks} candidate tests for ${n} rooms`);
  }
};

export const ALL_ARCHES: readonly string[] = [
  'medieval',
  'fantasy',
  'rustic',
  'japanese',
  'nordic',
  'desert',
  'scifi',
  'modern',
  'dungeon',
  'gothic',
  'industrial',
  'postapoc',
];

export const collectSlotTiles = (arch: string): readonly string[] => {
  const s = resolveTrimProfile(testStructureCatalog.trim, arch).slots;
  return [
    s.plinth.tile,
    s.plinth.capTile,
    ...(s.plinth.revealTile ? [s.plinth.revealTile] : []),
    s.frame.primaryTile,
    s.frame.shoeTile,
    s.frame.capitalTile,
    s.frame.beltTile,
    ...(s.frame.accentTile ? [s.frame.accentTile] : []),
    s.opening.paneTile,
    s.opening.jambTile,
    s.opening.headerTile,
    s.opening.keystoneTile,
    s.opening.sillTile,
    s.opening.mullionTile,
    s.opening.archTile,
    s.canopy.roofTile,
    s.canopy.trimTile,
    s.canopy.bracketTile,
    ...(s.canopy.accentTile ? [s.canopy.accentTile] : []),
    s.crown.ridgeBeamTile,
    s.crown.finialTile,
    s.crown.eaveTile,
    s.crown.bracketTile,
    s.crown.copingTile,
    s.crown.copingAccentTile,
    s.details.pipeTile,
    s.details.pipeBracketTile,
    s.details.sconceFrameTile,
    s.details.sconceGlowTile,
    s.details.ventFrameTile,
    s.details.ventGrilleTile,
  ];
};

import { testSurfaceCatalog } from '../support/look';

import {
  buildStructureBakedMesh,
  compileStructureUnits,
  resolveStructureTrimProfile,
  TrimProfileRegistry,
  type StructureBakedMesh,
} from '@ashfox/engine-core';

export const assertPublicTrimProfile = (): void => {
  const file = 'harbor.ashfox';
  const unit = parseStructureSource(
    `ashfox 1
structure harbor_roof {
  density = 2; seed = 17; size = (4b, 4b, 4b);
  palette { stair = oak_stairs(facing = east, half = bottom); }
  box { from = (2b, 2b, 1b); to = (2b, 2b, 2b); block = stair; }
}`,
    file,
  );
  const { grid, lighting } = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([[file, unit]]),
    {},
    (_, spec) => spec,
  );
  const base = resolveTrimProfile(testStructureCatalog.trim, 'industrial');
  const harbor = {
    ...base,
    arch: 'harbor',
    slots: {
      ...base.slots,
      crown: { ...base.slots.crown, eaveStyle: 'sleek_fascia' as const, eaveTile: 'harbor_copper' },
    },
  };

  const registry = new TrimProfileRegistry(testSurfaceCatalog, [harbor], {
    harbor_copper: 'copper_block',
  });
  const options = { arch: 'harbor', trimProfiles: registry };
  harbor.slots.crown.eaveTile = 'riveted_iron';
  const profile = resolveStructureTrimProfile(grid, options);
  assert.equal(profile.arch, 'harbor');
  assert.equal(profile.family, 'industrial');
  assert.equal(profile.slots.crown.eaveTile, 'harbor_copper');
  assert.throws(
    () => resolveStructureTrimProfile(grid, { arch: 'harbor' }),
    /Unknown trim profile/,
  );
  assert.throws(
    () => new TrimProfileRegistry(testSurfaceCatalog, [base]),
    /duplicate trim profile/,
  );
  harbor.slots.crown.eaveTile = 'harbor_copper';
  assert.throws(() => new TrimProfileRegistry(testSurfaceCatalog, [harbor]), /Unknown crown tile/);

  assert.throws(
    () => new TrimProfileRegistry(testSurfaceCatalog, [harbor], { harbor_copper: 'missing' }),
    /Invalid trim tile/,
  );
  const mesh = buildStructureBakedMesh(testSurfaceCatalog, grid, lighting, {}, options);
  const weathered = buildStructureBakedMesh(
    testSurfaceCatalog,
    grid,
    lighting,
    {},
    {
      arch: 'harbor',
      trimProfiles: new TrimProfileRegistry(testSurfaceCatalog, [harbor], {
        harbor_copper: 'weathered_copper',
      }),
    },
  );
  assertCopperBoards(mesh, weathered);
};

const assertCopperBoards = (mesh: StructureBakedMesh, weathered: StructureBakedMesh): void => {
  const shell = mesh.batches.find((b) => b.textureId === 'struct_atlas_opaque');
  const alternate = weathered.batches.find((b) => b.textureId === 'struct_atlas_opaque');
  assert.ok(shell && alternate);
  assert.deepEqual(shell.positions, alternate.positions);
  assert.notDeepEqual(
    mesh.textures[shell.textureId]?.pbr?.baseColor,
    weathered.textures[alternate.textureId]?.pbr?.baseColor,
  );

  // Changing only the crown surface moves its faces to a different atlas rectangle.
  // The fascia spans two cells. Each bargeboard spans one.
  const bounds = new Map<string, number[]>();
  for (let i = 0; i < shell.positions.length; i += 12) {
    const points = shell.positions.slice(i, i + 12).map((v) => Number((v * 16).toFixed(4)));
    const x = points.filter((_, j) => j % 3 === 0);
    const y = points.filter((_, j) => j % 3 === 1);
    const z = points.filter((_, j) => j % 3 === 2);
    const face = [
      Math.min(...x),
      Math.min(...y),
      Math.min(...z),
      Math.max(...x),
      Math.max(...y),
      Math.max(...z),
    ];
    bounds.set(
      face.join(','),
      shell.uvs
        .slice((i / 3) * 2, (i / 3) * 2 + 8)
        .map((v, j) => v - alternate.uvs[(i / 3) * 2 + j]!),
    );
  }
  const faces = [
    [-2.2, 35, -16, 0, 37.8, -16],
    [-2.2, 35, -16, -2.2, 37.8, 0],
    [-2.2, 35, 0, -2.2, 37.8, 16],
    [0, 32, -18.2, 0, 34.8, -16],
    [0, 32, -18.2, 16, 34.8, -18.2],
    [0, 32, 16, 0, 34.8, 18.2],
    [0, 32, 18.2, 16, 34.8, 18.2],
  ];
  const shift = bounds.get(faces[0]!.join(','));
  assert.ok(shift?.some((v) => v !== 0));
  for (const face of faces) assert.deepEqual(bounds.get(face.join(',')), shift, face.join(','));
};
