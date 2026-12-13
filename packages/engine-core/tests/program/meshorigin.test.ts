import { testSurfaceCatalog } from '../support/look';
import assert from 'node:assert/strict';
import path from 'node:path';
import { compileAssetWorkspaceEntry, parseStructureSource } from '../../src';
import type {
  StructureBakedMesh,
  StructureGrid,
  StructureLightingField,
} from '../../src/compiler/structure/contract';
import { evaluateStructure } from '../../src/compiler/structure/eval';
import {
  createMeshBatchBuffers,
  finalizeMeshBatchBuffers,
} from '../../src/compiler/structure/mesh/atlasDemote';
import { buildStructureBakedMesh } from '../../src/compiler/structure/mesh/greedyMesh';
import { computeStructureLighting } from '../../src/compiler/structure/mesh/lighting';
import { buildStructureLodLevels } from '../../src/compiler/structure/mesh/lod';
import { describeBlockState } from '../../src/compiler/structure/tiles/blocks';
import { GrowableFloat64 } from '../../src/math/typedBuffer';
import type { CompiledModel } from '../../src/model/compiled';
import { validAssetWorkspace } from './asset/fixture';

const FILE = 'origin.ashfox';
const SOURCE = `ashfox 1
structure origin_fixture {
  import "./prop.ashfox" as prop;
  size = (9b, 6b, 9b);
  origin_y = -3b;
  palette {
    stone = "minecraft:stone_bricks";
    oak = "minecraft:oak_planks";
    slab = "minecraft:oak_slab[type=bottom]";
    glass = "minecraft:glass";
    chest = "minecraft:chest[facing=north]";
    lamp = asset(prop, "minecraft:lantern[hanging=false]");
  }
  floor basement {
    y = -3b; height = 4b;
    room cellar {
      from = (1b, 1b); size = (7b, 7b); kind = storage;
      floor = stone; wall = stone; ceiling = oak;
      interior {
        dna { arch = rustic; organic = 0; }
        mount a { asset = lamp; at = (3, -2, 3); facing = east; }
        mount b { asset = lamp; at = (5, -2, 5); facing = west; }
      }
    }
  }
  box { from = (0b, 1b, 0b); to = (8b, 1b, 8b); block = stone; }
  set { at = (1b, 2b, 1b); block = lamp; facing = north; }
  set { at = (7b, 2b, 7b); block = lamp; facing = south; }
  set { at = (2b, 2b, 4b); block = slab; }
  set { at = (4b, 2b, 2b); block = glass; }
  set { at = (6b, 2b, 4b); block = chest; }
}`;

const fixture = () => {
  const compiled = compileAssetWorkspaceEntry(validAssetWorkspace(), {
    packageName: 'wolf',
    entryName: 'wolf',
  });
  assert.ok(compiled.ok, compiled.ok ? '' : JSON.stringify(compiled.diagnostics));
  const models = { [`${FILE}#prop`]: compiled.model };
  const units = new Map([[FILE, parseStructureSource(SOURCE, FILE)]]);
  const { grid } = evaluateStructure(FILE, units, (owner, spec) =>
    path.posix.normalize(path.posix.join(path.posix.dirname(owner), spec)),
  );
  assert.equal(grid.originY, -3);
  const { lighting } = computeStructureLighting(grid, grid.states.map(describeBlockState), models);
  return { grid, lighting, models };
};

const meshes = (
  grid: StructureGrid,
  lighting: StructureLightingField,
  models: Readonly<Record<string, CompiledModel>>,
): readonly StructureBakedMesh[] => {
  const lod0 = buildStructureBakedMesh(testSurfaceCatalog, grid, lighting, models);
  const { lod1, lod2 } = buildStructureLodLevels(testSurfaceCatalog, grid, lighting, models);
  return [lod0, lod1, lod2];
};

const capturePublications = (build: () => readonly StructureBakedMesh[]) => {
  const materialized = new Set<readonly number[]>();
  const original = GrowableFloat64.prototype.toArray;
  GrowableFloat64.prototype.toArray = function () {
    const array = original.call(this);
    materialized.add(array);
    return array;
  };
  try {
    const result = build();
    for (const mesh of result) {
      for (const batch of mesh.batches) {
        for (const array of [batch.positions, batch.normals, batch.uvs, batch.colors]) {
          assert.ok(materialized.delete(array), 'every finalized array is published exactly once');
        }
      }
    }
    assert.equal(materialized.size, 0, 'no finalized arrays are discarded');
    return result;
  } finally {
    GrowableFloat64.prototype.toArray = original;
  }
};

// Moss follows world Y. The same exterior face can enter or leave either tint band.
const assertWeatherShift = (
  actual: readonly number[],
  baseline: readonly number[],
  originY: number,
): void => {
  assert.equal(actual.length, baseline.length);
  const full = [0.89, 0.94, 0.86];
  const half = full.map((channel) => (1 + channel) / 2);
  const plain = [1, 1, 1];
  const tint = (y: number) => (y === 0 ? full : y === 1 ? half : plain);
  const transitions = [0, 1, -originY, 1 - originY].map((y) => ({
    from: tint(y),
    to: tint(y + originY),
  }));
  for (let i = 0; i < actual.length; i += 3) {
    if (plain.every((_, c) => actual[i + c] === baseline[i + c])) continue;
    assert.ok(
      originY !== 0 &&
        transitions.some(({ from, to }) =>
          plain.every(
            (_, c) => Math.abs(actual[i + c]! * from[c]! - baseline[i + c]! * to[c]!) < 1e-12,
          ),
        ),
      `unexpected vertex tint at offset ${i} for origin ${originY}`,
    );
  }
};

const assertShiftedMesh = (
  actual: StructureBakedMesh,
  baseline: StructureBakedMesh,
  originY: number,
): void => {
  // The old shift operated on the finished vertices, including UV-demoted quads.
  assert.equal(actual.batches.length, baseline.batches.length);
  actual.batches.forEach(({ colors, ...batch }, index) => {
    const { colors: originalColors, ...original } = baseline.batches[index]!;
    assert.deepEqual(batch, {
      ...original,
      positions: original.positions.map((v, i) => (originY !== 0 && i % 3 === 1 ? v + originY : v)),
    });
    assertWeatherShift(colors, originalColors, originY);
  });
  if (originY === -3) {
    assert.ok(
      actual.batches.some((batch, i) =>
        batch.colors.some((value, j) => value < baseline.batches[i]!.colors[j]!),
      ),
      'the exposed stone at world Y=1 gains moss in every tier',
    );
  }
  assert.deepEqual(
    actual.instances,
    baseline.instances.map((instance) => ({
      ...instance,
      translation: [
        instance.translation[0],
        instance.translation[1] + originY,
        instance.translation[2],
      ],
    })),
  );
};

const verifyAllTiers = (): void => {
  const { grid, lighting, models } = fixture();
  const zero = capturePublications(() => meshes({ ...grid, originY: 0 }, lighting, models));
  assert.ok(zero.every((tier) => tier.batches.length > 0));
  assert.ok(zero[0]!.batches.some((batch) => batch.role === 'interior'));
  assert.ok(zero[0]!.batches.some((batch) => batch.role !== 'interior'));
  assert.ok(zero[0]!.batches.some((batch) => batch.textureId === 'struct_opaque_stone_bricks'));
  assert.ok(zero[0]!.batches.some((batch) => batch.textureId === 'struct_atlas_cutout'));
  assert.ok(zero[2]!.batches.every((batch) => batch.textureId === ''));
  assert.equal(zero[0]!.instances.length, 4);
  assert.equal(zero[1]!.instances.length, 2);
  assert.equal(zero[2]!.instances.length, 0);
  const frozen = zero.map((tier) => tier.batches.map((batch) => [...batch.positions]));
  for (const tier of zero) for (const batch of tier.batches) Object.freeze(batch.positions);
  for (const originY of [-3, -1, 0, undefined]) {
    const shifted = capturePublications(() => meshes({ ...grid, originY }, lighting, models));
    if (originY === -3) {
      assert.ok(
        shifted[0]!.batches.some((batch, i) =>
          batch.colors.some((value, j) => value > zero[0]!.batches[i]!.colors[j]!),
        ),
        'the basement loses its moss below ground',
      );
    }
    for (const [i, tier] of shifted.entries()) assertShiftedMesh(tier, zero[i]!, originY ?? 0);
  }
  assert.deepEqual(
    zero.map((tier) => tier.batches.map((batch) => batch.positions)),
    frozen,
  );
};

const verifyOwnedFinalization = (): void => {
  const draft = createMeshBatchBuffers();
  draft.positions.push3(-0, -0, 0.125);
  draft.positions.push3(1.5, 2.75, -3.25);
  const before = finalizeMeshBatchBuffers(draft, 0);
  Object.freeze(before.positions);
  const shifted = finalizeMeshBatchBuffers(draft, -3);
  assert.deepEqual(shifted.positions, [-0, -3, 0.125, 1.5, -0.25, -3.25]);
  assert.deepEqual(before.positions, [-0, -0, 0.125, 1.5, 2.75, -3.25]);
  assert.deepEqual(finalizeMeshBatchBuffers(draft, 0).positions, before.positions);
  assert.deepEqual(finalizeMeshBatchBuffers(draft, -0).positions, before.positions);
  assert.deepEqual(finalizeMeshBatchBuffers(draft, 2).positions, [-0, 2, 0.125, 1.5, 4.75, -3.25]);
  assert.notEqual(shifted.positions, before.positions);
  assert.deepEqual(finalizeMeshBatchBuffers(createMeshBatchBuffers(), -3).positions, []);
};

verifyAllTiers();
verifyOwnedFinalization();
console.log('ashfox structure origin mesh publication tests ok');
