import assert from 'node:assert/strict';
import * as THREE from 'three';
import { compileStructureUnits, parseStructureSource } from '../../../src';
import type { WorldProduct } from '../../../src/compiler/world/contract';
import { parseWorldSource } from '../../../src/project/world';
import { buildWorldGltfBundle } from '../../../src/export/targets/gltf/world/worldGltf';
import { GltfBinaryWriter } from '../../../src/export/targets/gltf/mesh/binary';
import { encodeGlbContainer } from '../../../src/export/targets/gltf/mesh/glb';
import { compileWaterPrimitives } from '../../../src/export/targets/gltf/world/worldWaterLook';
import { buildVoxelRegionMesh } from '../../../src/export/targets/gltf/world/worldMesh';
import { appendCoalescedChunkScatter } from '../../../src/export/targets/gltf/world/worldScatterMerge';
import type { GltfMesh, GltfNode } from '../../../src/export/targets/gltf/contract';
import { parseGlb, readAccessor } from '../../program/blockglb';
import { compileTestWorld } from '../world';
import {
  createShelterGridLookup,
  queryChunkWetExposure,
  bindStaticScatterWetExposure,
} from '../../../../../library/sdk/three/core/worldWetExposure';
import type {
  AshfoxWorldManifest,
  AshfoxWorldChunkHandle,
} from '../../../../../library/sdk/three/core/worldTypes';

const roofProduct = (): WorldProduct => {
  const file = 'roof.ashfox';
  const roof = compileStructureUnits(
    file,
    new Map([
      [
        file,
        parseStructureSource(
          `ashfox 1
structure roof {
  size = (16b, 6b, 16b);
  palette { brick = "minecraft:stone_bricks"; }
  box { from = (0b, 4b, 0b); to = (15b, 4b, 15b); block = brick; }
}`,
          file,
        ),
      ],
    ]),
    {},
    (_owner, spec) => spec,
  );
  const base = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world wet_fixture {
  terrain { size = 64u; chunk_size = 32u; sea_level = -1; seed = 3; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 0; climate = temperate; blend = 0; }
}`,
      'wet_fixture.ashfox',
    ),
  );
  const h = base.heightfield;
  return {
    ...base,
    heightfield: {
      ...h,
      heights: new Float32Array(h.heights.length).fill(0),
      waterLevel: new Float32Array(h.waterLevel.length).fill(1.5),
    },
    structures: { roof: { id: 'roof', size: roof.grid.size, grid: roof.grid } },
    settlements: [
      {
        name: 'roof',
        at: [0, 8],
        radius: 8,
        safeZone: 8,
        padElevation: 0,
        placements: [
          {
            settlement: 'roof',
            structure: 'roof',
            alias: 'roof',
            position: [0, 0, 8],
            facingDeg: 0,
            footprint: [16, 16],
            padElevation: 0,
            maxClearanceDelta: 0,
          },
        ],
      },
    ],
  };
};

/** Same real exporter output serves TS, GDScript and .NET golden vectors. */
export const wetFixture = () => {
  const product = roofProduct();
  const bundle = buildWorldGltfBundle(product);
  const manifest = JSON.parse(bundle.manifestJson) as AshfoxWorldManifest;
  const left = bundle.chunks.find((c) => c.cx === 0 && c.cz === 1)!;
  const right = bundle.chunks.find((c) => c.cx === 1 && c.cz === 1)!;
  const lookup = createShelterGridLookup(manifest);
  const query = (x: number, y: number, z: number) => {
    const meta = manifest.chunks.find((c) => c.cx === (x < 0 ? 0 : 1) && c.cz === 1)!;
    const handle: AshfoxWorldChunkHandle = {
      cx: meta.cx,
      cz: meta.cz,
      meta,
      root: new THREE.Group(),
      boxColliders: meta.boxColliders ?? [],
    };
    return queryChunkWetExposure(handle, manifest, x, y, z, lookup);
  };
  const points = [
    [-0.1, 1.9, 8],
    [0.1, 1.9, 8],
    [-7.9, 1.9, 8],
    [-10, 1.9, 8],
    [0, 6, 8],
  ] as const;
  const golden = points.map(([x, y, z]) => ({
    x,
    y,
    z,
    exposure: query(x, y, z),
  }));
  assert.equal(golden[0]!.exposure, 0);
  assert.equal(golden[1]!.exposure, 0);
  assert.ok(golden[2]!.exposure > 0 && golden[2]!.exposure < 0.28);
  assert.equal(golden[3]!.exposure, 1);
  assert.equal(golden[4]!.exposure, 1);
  const probe = buildVoxelRegionMesh(product, -32, 0, 32, 1);
  assert.equal(
    probe.skyExposureSampler!(-4, 1.9, 8),
    0,
    `export roof field (water y=${probe.water?.positions[1]})`,
  );
  const wetUnderRoof = probe.water!.positions.filter(
    (_, i) =>
      i % 3 === 0 &&
      probe.water!.positions[i]! > -8 &&
      probe.water!.positions[i]! < 0 &&
      probe.water!.positions[i + 2]! > 0 &&
      probe.water!.positions[i + 2]! < 16,
  );
  assert.ok(
    probe.water!.skyExposure?.some((v) => v === 0),
    `raw water roof mask: y=${probe.water!.positions[1]}, under-roof vertices=${wetUnderRoof.length}, mask=${new Set(probe.water!.skyExposure).size}`,
  );
  for (const chunk of [left, right]) {
    const { doc, bin } = parseGlb(chunk.glbBytes);
    for (const tier of [0, 1, 2]) {
      const node = doc.nodes.find((n) => n.name?.endsWith(`_LOD${tier}_water`))!;
      assert.ok(node, `LOD${tier} water present`);
      const primitive = doc.meshes[node.mesh!]!.primitives[0]!;
      const exposure = primitive.attributes._SKY_EXPOSURE;
      assert.notEqual(
        exposure,
        undefined,
        `chunk ${chunk.cx} LOD${tier} roofed water retains baked mask`,
      );
      const vals = readAccessor(doc, bin, exposure!);
      assert.ok(
        vals.some((v) => v === 0) && vals.some((v) => v === 1),
        `LOD${tier} has dry and wet water`,
      );
    }
  }
  const sampler = buildVoxelRegionMesh(product, -32, 0, 32, 1).skyExposureSampler!;
  for (const x of [-4, -10])
    assert.equal(sampler(x, 1.9, 8), query(x, 1.9, 8), 'runtime scatter and exporter agree');
  const geo = new THREE.BoxGeometry(1, 1, 1);
  const inst = new THREE.InstancedMesh(geo, new THREE.MeshStandardMaterial(), 2);
  inst.userData.ashfoxRole = 'scatter_solid';
  inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-4, 1.5, 8));
  inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-10, 1.5, 8));
  const root = new THREE.Group();
  root.add(inst);
  const release = bindStaticScatterWetExposure(root, query);
  const values = inst.geometry.getAttribute('aAshfoxWetExposure');
  assert.deepEqual(
    [values.getX(0), values.getX(1)],
    [-4, -10].map((x) => sampler(x, 1.9, 8)),
  );
  assert.equal(geo.getAttribute('aAshfoxWetExposure'), undefined);
  release();
  geo.dispose();
  (inst.material as THREE.Material).dispose();
  return { manifest, golden, ...mixedWater() };
};

const mixedWater = () => {
  const writer = new GltfBinaryWriter();
  // Surface under roof plus a fully open cascade: the actual exporter intentionally omits the latter accessor.
  const prims = compileWaterPrimitives(
    writer,
    {
      positions: [-4, 1.5, 7, -3, 1.5, 7, -4, 1.5, 8, -10, 2, 7, -10, 1, 7, -10, 2, 8],
      normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
      uvs: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
      colors: [],
      indices: [0, 2, 1, 3, 4, 5],
      cascade: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
      skyExposure: [0, 0, 0, 1, 1, 1],
    },
    0,
    1,
  );
  assert.equal(prims.length, 2);
  assert.notEqual(prims[0]!.attributes._SKY_EXPOSURE, undefined);
  assert.equal(prims[1]!.attributes._SKY_EXPOSURE, undefined);
  const meshes: GltfMesh[] = [
    { name: 'mixed_water', primitives: prims, extras: { ashfoxRole: 'water' } },
  ];
  const nodes: GltfNode[] = [
    { name: 'mixed_water', mesh: 0, extras: { ashfoxRole: 'water' } },
    { name: 'l0' },
    { name: 'l1' },
    { name: 'l2' },
  ];
  appendCoalescedChunkScatter(
    Array.from({ length: 12 }, (_, i) => ({
      asset: 'village_lantern' as const,
      position: [[-0.1, -4, -10][i % 3]!, 1.5, 8] as const,
      rotationY: 0,
      scale: 1,
    })),
    'scatter',
    writer,
    meshes,
    nodes,
    [1, 2, 3],
    { solid: 2, emissive: -1 },
  );
  const binary = writer.toUint8Array();
  const glb = encodeGlbContainer(
    {
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0, 1, 2, 3] }],
      nodes,
      meshes,
      materials: [
        { name: 'world_water' },
        { name: 'world_water_cascade' },
        { name: 'world_scatter' },
      ],
      extensionsUsed: ['KHR_mesh_quantization', 'EXT_mesh_gpu_instancing'],
      extensionsRequired: ['KHR_mesh_quantization', 'EXT_mesh_gpu_instancing'],
      accessors: writer.state.accessors,
      bufferViews: writer.state.bufferViews,
      buffers: [{ byteLength: binary.length }],
    },
    binary,
  );
  const { doc, bin } = parseGlb(glb);
  const parts = doc.meshes[0]!.primitives.map((prim) => ({
    vertexCount: doc.accessors[prim.attributes.POSITION!]!.count,
    exposure:
      prim.attributes._SKY_EXPOSURE === undefined
        ? null
        : Array.from(readAccessor(doc, bin, prim.attributes._SKY_EXPOSURE)),
  }));
  return { glb, parts };
};
