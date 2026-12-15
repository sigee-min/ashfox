import { testTable } from '../atlas';
import { testStructureCatalog } from '../look';
import { createWetShelterSampler } from '../../../../../packages/library/sdk/spec/wetness';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { compileStructureUnits, parseStructureSource } from '../../../src';
import { buildTestChunk } from '../chunk';
import { encodeChunkHeightBin } from '../../../src/export/targets/gltf/world/worldChunk';
import {
  samplePropSkyExposure,
  type InstancedWorldProp,
} from '../../../src/export/targets/gltf/world/worldScatter';
import type { WorldProduct } from '../../../src/compiler/world/contract';
import { parseWorldSource } from '../../../src/project/world';
import {
  buildWorldChunkArtifact,
  buildWorldGltfBundle,
} from '../../../src/export/targets/gltf/world/worldGltf';
import { GltfBinaryWriter } from '../../../src/export/targets/gltf/mesh/binary';
import { encodeGlbContainer } from '../../../src/export/targets/gltf/mesh/glb';
import {
  compileWaterBodyPrimitives,
  splitWaterBuffersByBody,
} from '../../../src/export/targets/gltf/world/worldWaterLook';
import { buildVoxelRegionMesh } from '../../../src/export/targets/gltf/world/worldMesh';
import { appendCoalescedChunkScatter } from '../../../src/export/targets/gltf/world/worldScatterMerge';
import type { GltfMesh, GltfNode } from '../../../src/export/targets/gltf/contract';
import { parseGlb, readAccessor, readAccessorBytes } from '../../program/blockglb';
import { testPropModels } from '../propbundle';
import { compileTestWorld } from '../world';
import { bindStaticScatterWetExposure } from '../../../../../packages/library/sdk/three/core/worldWetExposure';
import type { AshfoxWorldManifest } from '../../../../../packages/library/sdk/three/core/worldTypes';

const settings = { blocks: { tilePx: 16 } } as const;

const roofProduct = (): WorldProduct => {
  const file = 'roof.ashfox';
  const roof = compileStructureUnits(
    testStructureCatalog,
    file,
    new Map([
      [
        file,
        parseStructureSource(
          `ashfox 1
structure roof {
  size = (16b, 6b, 16b);
  palette { brick = stone_bricks; }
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
    structures: {
      roof: { id: 'roof', size: roof.grid.size, emissiveAliases: {}, grid: roof.grid },
    },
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

const scatterPoints = [-0.1, 0.1, -7.9, 7.9, -4, -10] as const;
const scattered = (product: WorldProduct, xs: readonly number[]): WorldProduct => ({
  ...product,
  scatters: xs.map((x, i) => ({
    scatterName: 'fixture',
    asset: 'village_barrels',
    position: [x, 1.5, 8] as const,
    rotationY: (i * Math.PI) / 3,
    scale: 0.7 + i * 0.1,
    biome: 'temperate_grass' as const,
  })),
});

const assertOnlyScatterUvBytesChange = (actual: Uint8Array, baseline: Uint8Array) => {
  const a = parseGlb(actual);
  const b = parseGlb(baseline);
  const masks = new Set(
    a.doc.nodes
      .filter((n) => n.name?.endsWith('_scatter'))
      .map((n) => a.doc.meshes[n.mesh!]!.primitives[0]!.attributes.TEXCOORD_1),
  );
  assert.ok(masks.size > 0);
  assert.deepEqual(a.doc.nodes, b.doc.nodes);
  assert.deepEqual(a.doc.meshes, b.doc.meshes);
  assert.deepEqual(a.doc.materials, b.doc.materials);
  const size = (acc: (typeof a.doc.accessors)[number]) => ({
    count: acc.count,
    type: acc.type,
    componentType: acc.componentType,
    normalized: acc.normalized,
  });
  assert.deepEqual(
    a.doc.accessors.map(size),
    b.doc.accessors.map(size),
    'no new accessor or vertex payload bytes',
  );
  for (let i = 0; i < a.doc.accessors.length; i++) {
    const payload = readAccessorBytes(a.doc, a.bin, i);
    const original = readAccessorBytes(b.doc, b.bin, i);
    assert.equal(payload.byteLength, original.byteLength);
    if (!masks.has(i)) assert.deepEqual(payload, original, 'unchanged non-mask wire accessor ' + i);
  }
};

const verifyWorldScatter = (
  product: WorldProduct,
  query: (x: number, y: number, z: number) => number,
): void => {
  // The compiled barrel model uses fewer vertices than the old voxel mesh. Keep enough
  // placements per chunk to exercise GPU instancing without changing the exporter cost policy.
  const instanced = scattered(product, Array.from({ length: 12 }, () => scatterPoints).flat());
  for (const cx of [0, 1]) {
    const chunk = buildWorldChunkArtifact(instanced, cx, 1, settings);
    const { doc, bin } = parseGlb(chunk.glbBytes);
    const nodes = doc.nodes.map((n) => n as GltfNode);
    const instance = nodes.find((n) => n.extensions?.EXT_mesh_gpu_instancing)!;
    assert.ok(instance, 'real world exporter retained cost-based GPU group');
    const attrs = instance.extensions!.EXT_mesh_gpu_instancing!.attributes;
    const tr = readAccessor(doc, bin, attrs.TRANSLATION);
    const sc = readAccessor(doc, bin, attrs.SCALE!);
    const ro = readAccessor(doc, bin, attrs.ROTATION!);
    assert.ok(tr.length >= 9 && new Set(sc).size > 1);
    const props = instanced.scatters
      .filter((p): p is typeof p & InstancedWorldProp => !!product.models?.has(p.asset))
      .filter((p) => (p.position[0] < 0 ? 0 : 1) === cx);
    const h = encodeChunkHeightBin(instanced, cx * 32 - 32, 0);
    const baseline = buildTestChunk(
      instanced,
      cx,
      1,
      cx * 32 - 32,
      0,
      h.min,
      h.max,
      props,
      settings,
    );
    assert.deepEqual(
      chunk.glbBytes,
      baseline.glbBytes,
      'whole instanced world GLB is byte-identical: zero extra wire bytes',
    );
    const positions = readAccessor(
      doc,
      bin,
      doc.meshes[instance.mesh!]!.primitives[0]!.attributes.POSITION!,
    );
    const geometry = new THREE.BufferGeometry().setAttribute(
      'position',
      new THREE.BufferAttribute(Float32Array.from(positions), 3),
    );
    const material = new THREE.MeshStandardMaterial();
    const root = new THREE.Group();
    const expected: number[] = [];
    for (let i = 0; i < tr.length; i += 3)
      expected.push(query(tr[i]!, tr[i + 1]! + 0.5, tr[i + 2]!));
    for (let reload = 0; reload < 2; reload++) {
      const mesh = new THREE.InstancedMesh(geometry, material, tr.length / 3);
      mesh.userData.ashfoxRole = 'scatter_solid';
      for (let i = 0; i < expected.length; i++) {
        const at = i * 3;
        mesh.setMatrixAt(
          i,
          new THREE.Matrix4().compose(
            new THREE.Vector3(tr[at], tr[at + 1], tr[at + 2]),
            new THREE.Quaternion(ro[i * 4], ro[i * 4 + 1], ro[i * 4 + 2], ro[i * 4 + 3]),
            new THREE.Vector3(sc[at], sc[at + 1], sc[at + 2]),
          ),
        );
      }
      root.add(mesh);
      const release = bindStaticScatterWetExposure(root, query);
      const values = mesh.geometry.getAttribute('aAshfoxWetExposure');
      assert.deepEqual(Array.from(values.array), expected.map(Math.fround));
      release();
      root.remove(mesh);
    }
    assert.equal(geometry.getAttribute('aAshfoxWetExposure'), undefined);
    geometry.dispose();
    material.dispose();
  }
  // Each coalesced instance is in the same real exporter path, with its exposure in existing UV1.
  for (const x of scatterPoints) {
    const cx = x < 0 ? 0 : 1;
    const merged = scattered(product, [x]);
    const chunk = buildWorldChunkArtifact(merged, cx, 1, settings);
    const { doc, bin } = parseGlb(chunk.glbBytes);
    const node = doc.nodes.find((n) => n.name?.endsWith('_LOD0_scatter'))!;
    assert.ok(node, 'one prop is merged rather than GPU instanced');
    const uv = readAccessor(
      doc,
      bin,
      doc.meshes[node.mesh!]!.primitives[0]!.attributes.TEXCOORD_1!,
    );
    const expected = query(Math.fround(x), 2, 8);
    assert.ok(
      uv.every((v, i) => Math.abs(v - (i % 2 ? 0 : expected)) < 2 / 65535),
      'coalesced UV1 equals the same seam/eave query',
    );
    if (x === -7.9) {
      const h = encodeChunkHeightBin(merged, cx * 32 - 32, 0);
      const original = buildTestChunk(
        merged,
        cx,
        1,
        cx * 32 - 32,
        0,
        h.min,
        h.max,
        merged.scatters.filter(
          (p): p is typeof p & InstancedWorldProp => !!product.models?.has(p.asset),
        ),
        settings,
      );
      assertOnlyScatterUvBytesChange(chunk.glbBytes, original.glbBytes);
    }
  }
};

/** Same real exporter output serves TS, GDScript and .NET golden vectors. */
export const wetFixture = () => {
  const product = roofProduct();
  const bundle = buildWorldGltfBundle(product, settings);
  const exported = JSON.parse(bundle.manifestJson) as AshfoxWorldManifest;
  const manifest: AshfoxWorldManifest = {
    ...exported,
    worldState: {
      ...exported.worldState!,
      defaultStage: 'noon',
      timeStages: [
        {
          stage: 'noon',
          sunElevationDeg: 55,
          sunAzimuthDeg: 180,
          skyColor: '#4c88d4',
          horizonColor: '#c4def5',
          fogColor: '#cfe4f7',
          fogDensity: 0.001,
          ambientRgb: [0.9, 0.92, 0.96] as const,
        },
        {
          stage: 'golden_hour',
          sunElevationDeg: 10,
          sunAzimuthDeg: 230,
          skyColor: '#53549d',
          horizonColor: '#ef9562',
          fogColor: '#e2a687',
          fogDensity: 0.002,
          ambientRgb: [0.8, 0.65, 0.53] as const,
        },
      ],
    },
  };
  const left = bundle.chunks.find((c) => c.cx === 0 && c.cz === 1)!;
  const right = bundle.chunks.find((c) => c.cx === 1 && c.cz === 1)!;
  const query = createWetShelterSampler(manifest, (cx, cz) => {
    const meta = manifest.chunks.find((c) => c.cx === cx && c.cz === cz);
    return meta && { cx, cz, boxColliders: meta.boxColliders ?? [] };
  });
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
      const skyEdge = primitive.attributes._SKY_EDGE;
      assert.notEqual(
        skyEdge,
        undefined,
        `chunk ${chunk.cx} LOD${tier} roofed water retains baked mask`,
      );
      const raw = readAccessor(doc, bin, skyEdge!);
      const vals = Array.from({ length: raw.length / 4 }, (_, i) => raw[i * 4 + 1]!);
      assert.ok(
        vals.some((v) => v === 0) && vals.some((v) => v === 1),
        `LOD${tier} has dry and wet water`,
      );
    }
  }
  verifyWorldScatter(product, query);
  return { manifest, look: product.look, golden, ...mixedWater(query) };
};

const mixedWater = (query: (x: number, y: number, z: number) => number) => {
  const writer = new GltfBinaryWriter();
  // Surface under roof plus a fully open cascade: the actual exporter intentionally omits the latter accessor.
  const prims = compileWaterBodyPrimitives(
    writer,
    splitWaterBuffersByBody({
      positions: [-4, 1.5, 7, -3, 1.5, 7, -4, 1.5, 8, -10, 2, 7, -10, 1, 7, -10, 2, 8],
      normals: [0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
      uvs: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
      colors: [],
      indices: [0, 2, 1, 3, 4, 5],
      cascade: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0],
      skyExposure: [0, 0, 0, 1, 1, 1],
    }),
    new Map([[0, { surface: 0, cascade: 1 }]]),
  );
  assert.equal(prims.length, 2);
  assert.notEqual(prims[0]!.attributes._SKY_EDGE, undefined);
  assert.equal(prims[1]!.attributes._SKY_EDGE, undefined);
  const meshes: GltfMesh[] = [
    { name: 'mixed_water', primitives: prims, extras: { ashfoxRole: 'water' } },
  ];
  const nodes: GltfNode[] = [
    { name: 'mixed_water', mesh: 0, extras: { ashfoxRole: 'water' } },
    { name: 'l0', extras: { ashfoxTier: 0 } },
    { name: 'l1', extras: { ashfoxTier: 1 } },
    { name: 'l2', extras: { ashfoxTier: 2 } },
  ];
  const props: InstancedWorldProp[] = Array.from({ length: 12 }, (_, i) => ({
    asset: 'village_lantern',
    position: [scatterPoints[i % scatterPoints.length]!, 1.5, 8],
    rotationY: (i * Math.PI) / 3,
    scale: 1,
    scaleVec: [0.5 + i * 0.1, 0.7, 1.2],
  }));
  appendCoalescedChunkScatter(
    props,
    'scatter',
    writer,
    meshes,
    nodes,
    [1, 2, 3],
    { surface: testTable, solid: 2, emissive: -1 },
    testPropModels(),
    true,
    query,
  );
  const scatterGolden = props.map((p) => ({
    x: Math.fround(p.position[0]),
    y: Math.fround(p.position[1]),
    z: Math.fround(p.position[2]),
    exposure: samplePropSkyExposure(p, query),
  }));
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
      prim.attributes._SKY_EDGE === undefined
        ? null
        : (() => {
            const raw = readAccessor(doc, bin, prim.attributes._SKY_EDGE);
            return Array.from({ length: raw.length / 4 }, (_, i) => raw[i * 4 + 1]!);
          })(),
  }));
  return { glb, parts, scatterGolden };
};
