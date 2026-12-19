import assert from 'node:assert/strict';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/lod';
import {
  collectEmissiveAliases,
  computeStructureLighting,
} from '../../src/compiler/structure/mesh/lighting';
import { describeBlockState } from '../../src/compiler/structure/tiles';
import { publishReadonly } from '../../src/readonlyBuffer';
import { registerTest } from '../support/pending';
import { showcaseEntryNames, sliceShowcaseWorkspaceCached } from '../support/showcasecache';
import { assertShowcaseStructureLods } from '../support/structurelod';

const assertOpenAndEnclosedLodContracts = (): void => {
  const name = showcaseEntryNames('structures')[0]!;
  const product = sliceShowcaseWorkspaceCached({ structures: [name] }).products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === name,
  )!;
  assert.equal(product.kind, 'structure');
  const bg = product.structure.grid;
  const solid = bg.states.findIndex(
    (s, i) =>
      i > 0 &&
      s.descriptor.shape === 'full' &&
      s.descriptor.solidOpaque &&
      !s.descriptor.foliage &&
      s.descriptor.zone !== 'interior',
  );
  const stair = bg.states.findIndex((s, i) => i > 0 && s.descriptor.shape === 'stair');
  assert.ok(solid > 0 && stair > 0, 'showcase structure exposes full solid and stair states');
  const [w, h, d] = [10, 8, 10];
  const at = (x: number, y: number, z: number) => (y * d + z) * w + x;
  const build = (fill: (v: Int32Array) => void, rooms: typeof bg.rooms) => {
    const voxels = new Int32Array(w * h * d);
    fill(voxels);
    const grid = {
      ...bg,
      size: [w, h, d] as const,
      voxels: publishReadonly(voxels),
      customTags: new Array<string | null>(w * h * d).fill(null),
      customPlacements: [],
      rooms,
      interiors: [],
      treeHierarchy: undefined,
      auditProfile: undefined,
    };
    const descriptors = grid.states.map(describeBlockState);
    const { lighting } = computeStructureLighting(
      grid,
      descriptors,
      collectEmissiveAliases(product.structure.customModels),
    );
    return buildStructureLodLevels(
      { id: name, surfaces: product.structure.surfaces },
      grid,
      lighting,
      product.structure.customModels,
      { descriptors, blockSettings: product.structure.blockSettings },
    );
  };
  const open = build((v) => {
    for (let x = 2; x <= 6; x += 1) {
      v[at(x, 0, 2)] = solid;
      v[at(x, 1, 2)] = stair;
    }
    v[at(0, h - 1, d - 1)] = solid;
  }, []);
  assert.ok(
    open.lod1.rawFaceCount > open.lod1.mergedQuadCount && open.lod1.mergedQuadCount > 0,
    'open structure greedy-merges full and stair faces',
  );
  assert.equal(open.lod2.batches.length, 1);
  assert.equal(open.lod2.batches[0]!.uvs.length, 0);
  const enclosed = build(
    (v) => {
      for (let y = 0; y <= 4; y += 1)
        for (let z = 0; z <= 4; z += 1)
          for (let x = 0; x <= 4; x += 1) {
            if (x === 0 || x === 4 || z === 0 || z === 4 || y === 0 || y === 4)
              v[at(x, y, z)] = solid;
          }
      v[at(2, 1, 2)] = solid;
    },
    [
      {
        name: 'r0',
        kind: 'hall',
        acousticSpace: 'stone_hall',
        from: [0, 0, 0],
        to: [4, 4, 4],
        enclosed: true,
      },
    ],
  );
  const withoutInner = build(
    (v) => {
      for (let y = 0; y <= 4; y += 1)
        for (let z = 0; z <= 4; z += 1)
          for (let x = 0; x <= 4; x += 1) {
            if (x === 0 || x === 4 || z === 0 || z === 4 || y === 0 || y === 4)
              v[at(x, y, z)] = solid;
          }
    },
    [
      {
        name: 'r0',
        kind: 'hall',
        acousticSpace: 'stone_hall',
        from: [0, 0, 0],
        to: [4, 4, 4],
        enclosed: true,
      },
    ],
  );
  assert.deepEqual(
    enclosed.lod1.batches,
    withoutInner.lod1.batches,
    'enclosed-room interior block must be culled from LOD1',
  );
  assert.deepEqual(
    enclosed.lod2.batches,
    withoutInner.lod2.batches,
    'enclosed-room interior block must be culled from LOD2',
  );
};

registerTest(
  assertShowcaseStructureLods(false).then(() => {
    assertOpenAndEnclosedLodContracts();
  }),
);
