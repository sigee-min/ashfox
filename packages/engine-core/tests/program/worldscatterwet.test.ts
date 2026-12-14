import { testTable } from '../support/atlas';
import assert from 'node:assert/strict';
import type { WorldPropAsset } from '../../src/compiler/world/village';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  compilePropPrimitive,
  samplePropSkyExposure,
  uniformSkyExposureUv1,
} from '../../src/export/targets/gltf/world/worldScatter';
import { type InstancedWorldProp } from '../../src/export/targets/gltf/world/worldScatterBatch';
import { resolvePropBundle } from '../../src/export/targets/gltf/world/propBundle';
import { partitionScatterByCost } from '../../src/export/targets/gltf/world/worldScatterInst';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { readAccessor } from './blockglb';
import { testPropModels } from '../support/propbundle';

const propModels = testPropModels();

// #362: merged scatter uses TEXCOORD_1.x; GPU-instanced scatter keeps a split-free wire partition.
const mkProp = (x: number, asset: WorldPropAsset = 'village_lantern'): InstancedWorldProp => ({
  asset,
  position: [x, 2, 3],
  rotationY: 0,
  scale: 1,
});

const [indoorProp, outdoorProp] = [mkProp(-4), mkProp(8)];
const sampler = (wx: number): number => (wx < 0 ? 0 : 1);

assert.equal(samplePropSkyExposure(indoorProp, sampler), 0, 'indoor prop sky exposure = 0');
assert.equal(samplePropSkyExposure(outdoorProp, sampler), 1, 'outdoor prop sky exposure = 1');
assert.equal(samplePropSkyExposure(indoorProp), 1, 'unsampled prop defaults to open sky');
const probe: number[] = [];
samplePropSkyExposure({ ...indoorProp, rotationY: 1.4, scaleVec: [2, 0.3, 3] }, (x, y, z) => {
  probe.push(x, y, z);
  return 0.12;
});
assert.deepEqual(
  probe,
  [-4, 2.5, 3],
  'scatter probe is the TRS origin plus world-local Y offset, regardless of asymmetric scaling and rotation',
);

// 1. Coalesced solid & emissive scatter meshes bake per-prop sky exposure into TEXCOORD_1.x.
{
  const writer = new GltfBinaryWriter();
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }];
  appendCoalescedChunkScatter(
    [indoorProp, outdoorProp],
    'c_0_0',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    { surface: testTable, solid: 0, emissive: 1 },
    propModels,
    false,
    sampler,
  );
  const bin = writer.toUint8Array();
  const binView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const doc = {
    accessors: writer.state.accessors,
    bufferViews: writer.state.bufferViews,
  };
  for (const mesh of meshes.slice(0, 2)) {
    const uv1 = readAccessor(doc as never, binView, mesh.primitives[0]!.attributes.TEXCOORD_1!);
    const xs = new Set<number>();
    for (let i = 0; i < uv1.length; i += 2) {
      xs.add(Math.round(uv1[i]! * 100) / 100);
      assert.equal(uv1[i + 1], 0, 'TEXCOORD_1.y stays 0 so scatter never triggers flora sway');
    }
    assert.deepEqual(
      [...xs].sort((a, b) => a - b),
      [0, 1],
      `${mesh.name}: indoor=0, outdoor=1`,
    );
  }
}

// GPU instancing keeps the pre-wetness geometry, partition, draw budget and GLB layout.
// The SDK supplies the independent exposure buffer at stream-in instead of duplicating UV1.
const encodeScatter = (
  props: readonly InstancedWorldProp[],
  sample: typeof sampler | undefined,
  emissive = -1,
) => {
  const writer = new GltfBinaryWriter();
  const meshes: GltfMesh[] = [];
  const nodes: GltfNode[] = [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }];
  const result = appendCoalescedChunkScatter(
    props,
    'chunk',
    writer,
    meshes,
    nodes,
    [0, 1, 2],
    { surface: testTable, solid: 0, emissive },
    propModels,
    true,
    sample,
  );
  const binary = writer.toUint8Array();
  const glb = encodeGlbContainer(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0, 1, 2] }],
      nodes,
      meshes,
      materials: [{}, {}],
      accessors: writer.state.accessors,
      bufferViews: writer.state.bufferViews,
      buffers: [{ byteLength: binary.byteLength }],
    },
    binary,
  );
  return { result, glb, writer, meshes, nodes };
};

const verifyBudget = (repeated: InstancedWorldProp[], emissive = -1) => {
  const baseline = encodeScatter(repeated, undefined, emissive);
  const mixed = encodeScatter(repeated, sampler, emissive);
  assert.equal(
    mixed.result.lod0Draws,
    baseline.result.lod0Draws,
    'draw budget matches pre-split partition',
  );
  assert.equal(
    mixed.glb.byteLength,
    baseline.glb.byteLength,
    'no added bytes in complete encoded GLB',
  );
  assert.deepEqual(mixed.nodes, baseline.nodes, 'unchanged LOD/instancing node metadata');
  if (emissive < 0 && partitionScatterByCost(repeated, propModels).coalesced.length === 0) {
    assert.deepEqual(mixed.glb, baseline.glb, 'GPU-instanced scatter GLB is byte-identical');
  }
  for (const node of mixed.nodes) {
    if (!node.extensions?.EXT_mesh_gpu_instancing) continue;
    const prim = mixed.meshes[node.mesh!]!.primitives[0]!;
    const bin = mixed.writer.toUint8Array();
    const accessor = readAccessor(
      {
        accessors: mixed.writer.state.accessors,
        bufferViews: mixed.writer.state.bufferViews,
      } as never,
      new DataView(bin.buffer, bin.byteOffset, bin.byteLength),
      prim.attributes.TEXCOORD_1!,
    );
    assert.ok(
      accessor.every((v) => v === 0),
      'instanced GLB preserves its original zero UV1 exactly',
    );
  }
  return mixed;
};

const repeated = [
  ...Array.from({ length: 16 }, (_, i) => mkProp(-4 - i)),
  ...Array.from({ length: 16 }, (_, i) => mkProp(8 + i)),
];
const mixed = verifyBudget(repeated);
assert.equal(mixed.result.lod0Draws, 1);
assert.equal(partitionScatterByCost(repeated, propModels).instancedGroups.length, 1);
const geom = resolvePropBundle('village_lantern', propModels).solid;
const threshold = Math.max(3, Math.floor(1200 / (geom.positions.length / 3)) + 1);
for (const count of [threshold - 1, threshold, threshold + 1]) {
  const props = Array.from({ length: count }, (_, i) => mkProp(i % 2 ? -4 - i : 8 + i));
  const result = verifyBudget(props);
  assert.equal(
    result.result.usesInstancing,
    count >= threshold,
    'mixed exposure never changes threshold',
  );
}

const assets: readonly WorldPropAsset[] = [
  'village_lantern',
  'village_barrels',
  'village_crates',
  'village_cart',
  'village_bench',
  'village_well',
  'village_sign',
  'village_fence',
  'village_hay',
  'grain_sacks',
  'village_trough',
  'market_stall',
];
for (const count of [9, 10, 11, 12]) {
  const crowded = assets
    .slice(0, count)
    .flatMap((asset, idx) =>
      Array.from({ length: 12 }, (_, k) =>
        mkProp(k % 2 ? -4 - idx - k * 0.2 : 8 + idx + k * 0.2, asset),
      ),
    );
  assert.ok(verifyBudget(crowded, 1).result.lod0Draws <= 11);
}
const [wZero, wBaked] = [new GltfBinaryWriter(), new GltfBinaryWriter()];
compilePropPrimitive(
  wZero,
  geom,
  testTable,
  0,
  uniformSkyExposureUv1(geom.positions.length / 3, 0),
);
compilePropPrimitive(
  wBaked,
  geom,
  testTable,
  0,
  uniformSkyExposureUv1(geom.positions.length / 3, 1),
);
assert.equal(wBaked.byteLength, wZero.byteLength);
console.log(
  'worldscatterwet: baked coalesced UV1 and unchanged GPU scatter GLB/draw budget verified',
);
