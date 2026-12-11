import assert from 'node:assert/strict';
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

// #362: scatter prop sky-exposure baked into TEXCOORD_1.x (0 extra GLB bytes).
const mkProp = (x: number): InstancedWorldProp => ({
  asset: 'village_lantern',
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
  const meshes: { name?: string; primitives: { attributes: Record<string, number> }[] }[] = [];
  const nodes: { name?: string; children?: number[] }[] = [
    { name: 'l0' },
    { name: 'l1' },
    { name: 'l2' },
  ];
  appendCoalescedChunkScatter(
    [indoorProp, outdoorProp],
    'c_0_0',
    writer,
    meshes as never,
    nodes as never,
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

// 2. GPU-instanced scatter groups never mix indoor and outdoor instances, and add 0 extra GLB bytes.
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
    '0 extra GLB bytes',
  );

  const instWriter = new GltfBinaryWriter();
  const instMeshes: { primitives: { attributes: Record<string, number> }[] }[] = [];
  emitGpuInstancedGroup(
    'village_lantern',
    part.instancedGroups[0]![1],
    instWriter,
    instMeshes as never,
    [] as never,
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

console.log('worldscatterwet: scatter prop TEXCOORD_1.x sky-exposure baking verified');
