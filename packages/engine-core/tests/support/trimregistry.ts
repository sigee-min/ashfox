import { testSurfaceCatalog } from '../support/look';
import { testStructureCatalog } from './look';
import assert from 'node:assert/strict';
import {
  buildStructureBakedMesh,
  compileStructureUnits,
  parseStructureSource,
  resolveTrimProfile,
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
  palette { stair = "minecraft:oak_stairs[facing=east,half=bottom]"; }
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
