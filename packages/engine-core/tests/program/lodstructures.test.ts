import assert from 'node:assert/strict';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/lod';
import {
  collectEmissiveAliases,
  computeStructureLighting,
} from '../../src/compiler/structure/mesh/lighting';
import {
  doorBoxes,
  doorHingeCorner,
  isRecessedOpeningShape,
  openingRecessDepth,
} from '../../src/compiler/structure/mesh/subvoxel';
import { describeBlockState } from '../../src/compiler/structure/tiles';
import { buildWorldWindowMaterial } from '../../src/export/targets/gltf/world/worldWindowLod';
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
  const stairFacing = bg.states[stair]!.facing ?? 'north';
  const stairAlongX = stairFacing === 'north' || stairFacing === 'south';
  const buildStairs = (offsets: readonly number[]) =>
    build((v) => {
      for (const offset of offsets)
        v[stairAlongX ? at(2 + offset, 1, 2) : at(2, 1, 2 + offset)] = stair;
    }, []);
  const assertStairStats = (
    offsets: readonly number[],
    raw: number,
    merged: number,
    label: string,
  ) => {
    const levels = buildStairs(offsets);
    for (const [tier, mesh] of [
      ['lod1', levels.lod1],
      ['lod2', levels.lod2],
    ] as const) {
      assert.equal(mesh.rawFaceCount, raw, `${label} ${tier} rawFaceCount`);
      assert.equal(mesh.mergedQuadCount, merged, `${label} ${tier} mergedQuadCount`);
      const verts = mesh.batches.reduce((sum, b) => sum + b.positions.length / 3, 0);
      const indices = mesh.batches.reduce((sum, b) => sum + b.indices.length, 0);
      assert.equal(verts, merged * 4, `${label} ${tier} vertex count`);
      assert.equal(indices, merged * 6, `${label} ${tier} index count`);
    }
  };
  assertStairStats([0], 1, 1, 'single stair');
  assertStairStats([0, 1, 2, 3, 4], 5, 1, 'five-cell stair run');
  assertStairStats([0, 1, 3, 4, 5], 5, 2, 'two separated stair runs');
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

const assertRecessedDoorAndWindowLodContracts = (): void => {
  const name = showcaseEntryNames('structures')[0]!;
  const product = sliceShowcaseWorkspaceCached({ structures: [name] }).products.find(
    (p) => p.kind === 'structure' && p.entry.entryName === name,
  )!;
  assert.equal(product.kind, 'structure');
  const doorState = product.structure.grid.states.find((s) => s.descriptor.shape === 'door');
  assert.ok(doorState, 'showcase structure exposes a door state');
  const doorBase = {
    ...describeBlockState(doorState),
    doorParts: doorState.descriptor.doorParts ?? {
      panel: 'oak_planks',
      window: 'glass',
      handle: 'gold_block',
      trim: 'dark_oak_planks',
    },
  };
  assert.equal(isRecessedOpeningShape('door'), true);
  assert.equal(isRecessedOpeningShape('pane'), true);
  assert.equal(isRecessedOpeningShape('full'), false);
  const doorOp = {
    room: 'r0',
    kind: 'door' as const,
    wall: 'south' as const,
    from: [0, 0, 0] as const,
    to: [0, 1, 0] as const,
  };
  const recess = openingRecessDepth(doorOp, 5.5);
  assert.ok(recess > 0 && recess <= 4, `door recess ${recess} fits reveal band`);
  assert.equal(openingRecessDepth({ ...doorOp, kind: 'window' }, 5.5), 5.5);
  const cases = [
    ['north', 'left', 'lower', false],
    ['east', 'right', 'lower', false],
    ['south', 'left', 'upper', false],
    ['west', 'left', 'lower', false],
    ['west', 'right', 'upper', true],
    ['north', 'left', 'lower', true],
    ['south', 'right', 'lower', true],
  ] as const;
  for (const [facing, hinge, half, open] of cases) {
    const boxes = doorBoxes({ ...doorBase, doorOpen: open }, { hinge, half }, facing, 'oak_planks');
    assert.ok(boxes.length >= 4, `${facing}/${hinge}/${half}/${open} emits multi-part door`);
    const corner = doorHingeCorner(facing, hinge);
    if (!open) {
      const isZ = facing === 'north' || facing === 'south';
      const axis = isZ ? 2 : 0;
      const hiSide = facing === 'north' || facing === 'west';
      for (const b of boxes) {
        if (b.tileOverride === doorBase.doorParts.handle) continue;
        const gap = hiSide ? 16 - b.to[axis] : b.from[axis];
        assert.ok(gap >= recess - 1e-6, `${facing}/${hinge}/${half} leaf overlaps reveal (${gap})`);
      }
      assert.equal(corner[axis], hiSide ? 16 - recess : recess);
    }
    if (half === 'upper') {
      assert.ok(
        boxes.some((b) => b.layer === 'cutout' && b.tileOverride === doorBase.doorParts.window),
        'upper door keeps window cutout',
      );
    }
  }
  for (const tone of ['amber', 'cool', 'warm', 'cyan', 'unlit'] as const) {
    const mat = buildWorldWindowMaterial(false, 0, tone);
    assert.equal(mat.alphaMode, 'BLEND', `distant ${tone} window must blend`);
    assert.equal(mat.doubleSided, true, `distant ${tone} window must be doubleSided`);
    assert.ok((mat.pbrMetallicRoughness?.baseColorFactor?.[3] ?? 1) < 1, `${tone} translucent`);
  }
};

registerTest(
  assertShowcaseStructureLods(false).then(() => {
    assertOpenAndEnclosedLodContracts();
    assertRecessedDoorAndWindowLodContracts();
  }),
);
