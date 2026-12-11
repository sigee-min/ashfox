import assert from 'node:assert/strict';
import type { WorldPropAsset } from '../../src/compiler/world/village';
import type { GltfMesh, GltfNode } from '../../src/export/targets/gltf/contract';
import { GltfBinaryWriter } from '../../src/export/targets/gltf/mesh/binary';
import {
  compilePropPrimitive,
  samplePropSkyExposure,
  uniformSkyExposureUv1,
} from '../../src/export/targets/gltf/world/worldScatter';
import {
  resolvePropBundle,
  type InstancedWorldProp,
} from '../../src/export/targets/gltf/world/worldScatterBatch';
import {
  emitGpuInstancedGroup,
  partitionScatterByCost,
} from '../../src/export/targets/gltf/world/worldScatterInst';
import { appendCoalescedChunkScatter } from '../../src/export/targets/gltf/world/worldScatterMerge';
import { readAccessor } from './blockglb';

// #362: scatter prop sky-exposure baked into TEXCOORD_1.x with shared base geometry across exposure splits.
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
    { solid: 0, emissive: 1 },
    false,
    sampler,
  );
  const bin = writer.toUint8Array();
  const binView = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const doc = { accessors: writer.state.accessors, bufferViews: writer.state.bufferViews };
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

// 2. Chunk-level mixed indoor/outdoor GPU-instanced scatter shares base geometry across splits & all LODs.
{
  const repeated: InstancedWorldProp[] = [
    ...Array.from({ length: 16 }, (_, i) => mkProp(-4 - i)),
    ...Array.from({ length: 16 }, (_, i) => mkProp(8 + i)),
  ];
  const part = partitionScatterByCost(repeated, false, (i) => samplePropSkyExposure(i, sampler));
  assert.equal(part.instancedGroups.length, 2, 'indoor and outdoor repeats partition cleanly');

  const [wZero, wBaked] = [new GltfBinaryWriter(), new GltfBinaryWriter()];
  const geom = resolvePropBundle('village_lantern').trunk;
  compilePropPrimitive(wZero, geom, 0, uniformSkyExposureUv1(geom.positions.length / 3, 0));
  compilePropPrimitive(wBaked, geom, 0, uniformSkyExposureUv1(geom.positions.length / 3, 1));
  assert.equal(
    wBaked.toUint8Array().byteLength,
    wZero.toUint8Array().byteLength,
    'single-mesh slot carries 0 extra bytes',
  );

  // Full mixed chunk across LOD0/1/2 with shared base geometry accessors:
  const mixedWriter = new GltfBinaryWriter();
  const mixedMeshes: GltfMesh[] = [];
  const mixedNodes: GltfNode[] = [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }];
  const mixedRes = appendCoalescedChunkScatter(
    repeated,
    'c_0_0',
    mixedWriter,
    mixedMeshes,
    mixedNodes,
    [0, 1, 2],
    { solid: 0, emissive: -1 },
    true,
    sampler,
  );
  assert.equal(mixedRes.usesInstancing, true);
  assert.equal(mixedRes.lod0Draws, 2, 'mixed indoor/outdoor repeats use 2 instanced draws');

  const mixedBin = mixedWriter.toUint8Array();
  const mixedView = new DataView(mixedBin.buffer, mixedBin.byteOffset, mixedBin.byteLength);
  const mixedDoc = {
    accessors: mixedWriter.state.accessors,
    bufferViews: mixedWriter.state.bufferViews,
  };

  // Every LOD tier must contain both indoor and outdoor instanced nodes sharing base geometry accessors.
  for (const tier of [0, 1, 2] as const) {
    const tierIds = mixedNodes[tier]!.children ?? [];
    assert.equal(tierIds.length, 2, `LOD${tier} emits both indoor & outdoor instanced nodes`);
    const [nA, nB] = [mixedNodes[tierIds[0]!]!, mixedNodes[tierIds[1]!]!];
    assert.notEqual(nA.name, nB.name, `LOD${tier} instanced node names do not collide`);
    const pA = mixedMeshes[nA.mesh!]!.primitives[0]!;
    const pB = mixedMeshes[nB.mesh!]!.primitives[0]!;
    assert.equal(pA.attributes.POSITION, pB.attributes.POSITION, `LOD${tier} shares POSITION`);
    assert.equal(pA.attributes.NORMAL, pB.attributes.NORMAL, `LOD${tier} shares NORMAL`);
    assert.equal(pA.attributes.TANGENT, pB.attributes.TANGENT, `LOD${tier} shares TANGENT`);
    assert.equal(
      pA.attributes.TEXCOORD_0,
      pB.attributes.TEXCOORD_0,
      `LOD${tier} shares TEXCOORD_0`,
    );
    assert.equal(pA.attributes.COLOR_0, pB.attributes.COLOR_0, `LOD${tier} shares COLOR_0`);
    assert.equal(pA.indices, pB.indices, `LOD${tier} shares indices`);
    assert.notEqual(
      pA.attributes.TEXCOORD_1,
      pB.attributes.TEXCOORD_1,
      `LOD${tier} swaps only TEXCOORD_1`,
    );
    const uvA = readAccessor(mixedDoc as never, mixedView, pA.attributes.TEXCOORD_1!);
    const uvB = readAccessor(mixedDoc as never, mixedView, pB.attributes.TEXCOORD_1!);
    assert.deepEqual(
      [Math.round(uvA[0]! * 100) / 100, Math.round(uvB[0]! * 100) / 100].sort((a, b) => a - b),
      [0, 1],
      `LOD${tier} carries baked indoor=0 & outdoor=1 exposure`,
    );
  }

  // Compare mixed chunk binary size against uniform-outdoor chunk & non-instanced merged chunk:
  const uniformWriter = new GltfBinaryWriter();
  appendCoalescedChunkScatter(
    repeated,
    'c_0_0',
    uniformWriter,
    [],
    [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }],
    [0, 1, 2],
    { solid: 0, emissive: -1 },
    true,
  );
  const mergedWriter = new GltfBinaryWriter();
  appendCoalescedChunkScatter(
    repeated,
    'c_0_0',
    mergedWriter,
    [],
    [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }],
    [0, 1, 2],
    { solid: 0, emissive: -1 },
    false,
    sampler,
  );
  const uv1AccBytes =
    mixedWriter.state.bufferViews[
      mixedWriter.state.accessors[mixedMeshes[0]!.primitives[0]!.attributes.TEXCOORD_1!]!.bufferView
    ]!.byteLength;
  const deltaBytes = mixedBin.byteLength - uniformWriter.toUint8Array().byteLength;
  assert.ok(
    deltaBytes <= uv1AccBytes + 16,
    `mixed split adds at most one compact TEXCOORD_1 stream (${deltaBytes}B <= ${uv1AccBytes + 16}B), 0 duplicate geometry bytes`,
  );
  assert.ok(
    mixedBin.byteLength < mergedWriter.toUint8Array().byteLength * 0.25,
    'mixed instanced chunk stays far smaller than coalesced merged geometry',
  );

  // Draw-call budget: 12 distinct repeated assets split indoor/outdoor never exceed MAX_INSTANCED_GROUPS + 1.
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
  const crowded: InstancedWorldProp[] = [];
  assets.forEach((asset, idx) => {
    for (let k = 0; k < 6; k += 1) {
      crowded.push(mkProp(-4 - idx * 2 - k * 0.2, asset));
      crowded.push(mkProp(8 + idx * 2 + k * 0.2, asset));
    }
  });
  const budgetWriter = new GltfBinaryWriter();
  const budgetRes = appendCoalescedChunkScatter(
    crowded,
    'c_1_1',
    budgetWriter,
    [],
    [{ name: 'l0' }, { name: 'l1' }, { name: 'l2' }],
    [0, 1, 2],
    { solid: 0, emissive: 1 },
    true,
    sampler,
  );
  assert.ok(
    budgetRes.lod0Draws <= 11,
    `chunk draw budget preserved with mixed indoor/outdoor splits (got ${budgetRes.lod0Draws} <= 11)`,
  );

  // Direct single-group emit still bakes TEXCOORD_1.x = 0.
  const instWriter = new GltfBinaryWriter();
  const instMeshes: GltfMesh[] = [];
  emitGpuInstancedGroup(
    'village_lantern',
    part.instancedGroups[0]![1],
    instWriter,
    instMeshes,
    [],
    [[], [], []],
    { solid: 0, emissive: -1 },
    0,
  );
  const instBin = instWriter.toUint8Array();
  const instUv1 = readAccessor(
    { accessors: instWriter.state.accessors, bufferViews: instWriter.state.bufferViews } as never,
    new DataView(instBin.buffer, instBin.byteOffset, instBin.byteLength),
    instMeshes[0]!.primitives[0]!.attributes.TEXCOORD_1!,
  );
  assert.equal(instUv1[0], 0, 'instanced indoor group bakes TEXCOORD_1.x = 0');
}

console.log('worldscatterwet: scatter prop TEXCOORD_1.x shared-geometry & budget verified');
