import { surfaceOf } from '../../src/export/targets/gltf/world/surfaceRegistry';
import { showcaseEntryNames } from '../support/showcasecache';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { cornerPacking, createCornerPacking } from '../../src/lighting/cornerPacking';
import {
  WORLD_LIGHT_BAKE,
  WORLD_LIGHT_ST_ATTRIBUTE,
} from '../../../../packages/library/sdk/spec/worldManifest';
import type { WorldProduct } from '../../src/compiler/world/contract';
import { worldChunkIndex, worldChunkOrigin } from '../../src/compiler/world/walkability';
import { chunkLodBlockSizes, chunkLodSteps } from '../../src/export/targets/gltf/world/worldBorder';
import {
  blockLightReaches,
  blockOwnerRadius,
} from '../../src/export/targets/gltf/world/worldBlockLight';
import { buildVoxelRegionMesh } from '../../src/export/targets/gltf/world/worldMesh';
import type { TerrainMeshBuffers } from '../../src/export/targets/gltf/world/worldBuffer';
import {
  buildWorldTerrainTextures,
  encodeChunkHeightBin,
} from '../../src/export/targets/gltf/world/worldChunk';
import { buildWorldChunkArtifact } from '../../src/export/targets/gltf/world/worldGltf';
import { buildSingleChunkGlb } from '../../src/export/targets/gltf/world/worldChunkGlb';
import { parseWorldSource } from '../../src/project/world';
import { compileTestWorld } from '../support/world';
import { compileShowcaseWorld } from '../support/showworld';
import { parseGlb, readAccessorBytes } from './blockglb';

const testCornerPacking = (): void => {
  const { encode, decode, mergeKey } = cornerPacking;
  const flat = mergeKey(0, 0, 0, 0, 0);
  assert.equal(flat, (0o222222 << 12) | (30 << 6) | 30);
  const keys = new Set<number>();
  for (let block = 0; block <= 30; block += 1) {
    for (let rgb = 0; rgb < 27; rgb += 1) {
      const r = Math.floor(rgb / 9);
      const g = Math.floor(rgb / 3) % 3;
      const b = rgb % 3;
      const sample = encode(r, g, b, block);
      assert.equal(sample, block * 32 + rgb);
      const word = decode(sample);
      assert.equal(word, r | (g << 8) | (b << 16) | (block << 24));
      assert.equal(mergeKey(word, word, word, word, 9), flat);
      keys.add(mergeKey(0, word, word, 0, 0));
      keys.add(mergeKey(word, 0, 0, word, 0));
    }
  }
  assert.equal(keys.size, 837 * 2 - 1);
  const step = decode(encode(1, 1, 1, 15));
  assert.equal(mergeKey(0, step, step, 0, 0), mergeKey(step, 2 * step, 2 * step, step, 1));
  assert.notEqual(mergeKey(0, step, step, 0, 0), mergeKey(0, 0, step, step, 0));
  for (const shift of [0, 8, 16, 24]) {
    assert.equal(mergeKey(0, 0, 1 << shift, 0, 7), -8);
  }
};

const testPackingBounds = (): void => {
  const alternate = createCornerPacking({
    ...WORLD_LIGHT_BAKE,
    tintLevels: 2,
    blockLightLevels: 31,
    blockLightSubdivisions: 1,
  });
  assert.equal(alternate.encode(1, 1, 1, 31), 31 * 32 + 7);
  assert.equal(alternate.decode(31 * 32 + 7), 0x1f010101);
  assert.equal(alternate.mergeKey(0, 0, 0, 0, 0), (0x555 << 12) | (31 << 6) | 31);
  for (const change of [
    { tintLevels: 4 },
    { tintLevels: 0 },
    { tintLevels: 2.5 },
    { blockLightLevels: 16 },
    { blockLightSubdivisions: 3 },
    { blockLightSubdivisions: 0 },
    { blockLightLevels: NaN },
    { tintStep: Infinity },
  ]) {
    assert.throws(() => createCornerPacking({ ...WORLD_LIGHT_BAKE, ...change }), RangeError);
  }
};

testCornerPacking();
testPackingBounds();

const gltfValidator = createRequire(__filename)('gltf-validator') as {
  validateBytes(
    data: Uint8Array,
    options: { externalResourceFunction: (uri: string) => Promise<Uint8Array> },
  ): Promise<{ readonly issues: { readonly numErrors: number; readonly numWarnings: number } }>;
};

const world = compileTestWorld(
  parseWorldSource(
    `ashfox 1
world light_bake_test {
  terrain { size = 128u; chunk_size = 32u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 64; elevation = 4; climate = temperate; blend = 0; }
}`,
    'lightbake.ashfox',
  ),
);

const compareAccessor = (
  a: ReturnType<typeof parseGlb>,
  b: ReturnType<typeof parseGlb>,
  first: number,
  second: number,
  label: string,
): void => {
  const [x, y] = [a.doc.accessors[first]!, b.doc.accessors[second]!];
  assert.deepEqual(
    [x.type, x.componentType, x.normalized, x.count],
    [y.type, y.componentType, y.normalized, y.count],
  );
  const [ba, bb] = [
    readAccessorBytes(a.doc, a.bin, first),
    readAccessorBytes(b.doc, b.bin, second),
  ];
  assert.equal(Buffer.compare(ba, bb), 0, label);
};

const compareChunkStreams = (disabled: Uint8Array, enabled: Uint8Array): void => {
  const [a, b] = [parseGlb(disabled), parseGlb(enabled)];
  assert.deepEqual(a.doc.nodes, b.doc.nodes);
  assert.equal(a.doc.meshes.length, b.doc.meshes.length);
  let [baked, baseTris, splitTris] = [0, 0, 0];
  a.doc.meshes.forEach((mesh, m) => {
    const other = b.doc.meshes[m]!;
    assert.equal(mesh.primitives.length, other.primitives.length);
    mesh.primitives.forEach((p, i) => {
      const q = other.primitives[i]!;
      const { [WORLD_LIGHT_ST_ATTRIBUTE]: neutral, ...baseAttrs } = p.attributes;
      const { [WORLD_LIGHT_ST_ATTRIBUTE]: light, ...attrs } = q.attributes;
      assert.deepEqual(Object.keys(attrs).sort(), Object.keys(baseAttrs).sort());
      const isTerrain = mesh.extras?.ashfoxRole === 'terrain';
      assert.equal(neutral !== undefined, isTerrain);
      assert.equal(light !== undefined, isTerrain || mesh.extras?.ashfoxRole === 'leaf_shell');
      if (light !== undefined) {
        baked += 1;
        const bytes = readAccessorBytes(b.doc, b.bin, light);
        for (let j = 0; j < bytes.length; j += 4) {
          const tint = bytes[j]!;
          assert.ok((tint & 3) < 3 && ((tint >> 2) & 3) < 3 && tint >> 4 < 3);
          assert.ok(
            bytes[j + 1]! <=
              WORLD_LIGHT_BAKE.blockLightLevels * WORLD_LIGHT_BAKE.blockLightSubdivisions,
          );
          if (!isTerrain) assert.equal(bytes[j + 2]! | bytes[j + 3]!, 0);
        }
        const acc = b.doc.accessors[light]!;
        assert.equal(acc.count, b.doc.accessors[q.attributes.POSITION!]!.count);
        assert.deepEqual([acc.type, acc.componentType, acc.normalized], ['VEC4', 5121, undefined]);
      }
      if (isTerrain) {
        baseTris += a.doc.accessors[p.indices!]!.count / 3;
        splitTris += b.doc.accessors[q.indices!]!.count / 3;
        return;
      }
      compareAccessor(a, b, p.indices!, q.indices!, `mesh ${m}/${i} indices`);
      for (const [k, idx] of Object.entries(p.attributes))
        compareAccessor(a, b, idx, attrs[k]!, `mesh ${m}/${i} ${k}`);
    });
  });
  assert.ok(
    baked >= 3 && splitTris >= baseTris,
    `${baked} baked primitives, ${baseTris} -> ${splitTris} triangles`,
  );
  const growth = (splitTris - baseTris) / Math.max(1, baseTris);
  assert.ok(growth <= 0.12, `quad growth <= 12%: ${baseTris} -> ${splitTris}`);
};

/** Exercise the final meshopt streams both inside and beyond block-light reach. */
const testShowcasePartition = (): void => {
  const compare = (product: WorldProduct, cx: number, cz: number): void => {
    const hf = product.heightfield;
    const x = worldChunkOrigin(hf, cx);
    const z = worldChunkOrigin(hf, cz);
    const heights = encodeChunkHeightBin(product, x, z);
    const build = (bake: boolean) =>
      buildSingleChunkGlb(product, cx, cz, x, z, heights.min, heights.max, [], undefined, bake)
        .glbBytes;
    compareChunkStreams(build(false), build(true));
  };
  for (const id of showcaseEntryNames('worlds').slice(0, 2))
    compare(compileShowcaseWorld(id), 1, 1);
  const harbor = compileShowcaseWorld('lantern_harbor');
  const hf = harbor.heightfield;
  compare(harbor, worldChunkIndex(hf, -21), worldChunkIndex(hf, -30)); // Illuminated quay
};

/** A legal 8m-chunk world, flattened to isolate light travel from terrain relief. */
const smallChunkWorld = (): WorldProduct => {
  const product = compileTestWorld(
    parseWorldSource(
      `ashfox 1
world small_light {
  terrain { size = 64u; chunk_size = 8u; seed = 5; hydrology { rivers = 0; lakes = false; } }
  region ground { landform = continent; at = (0, 0); radius = 32; elevation = 8; climate = temperate; blend = 0; }
}`,
      'small_light.ashfox',
    ),
  );
  const hf = product.heightfield;
  return {
    ...product,
    heightfield: {
      ...hf,
      heights: hf.heights.slice().fill(8),
      heightMin: 8,
      heightMax: 8,
      waterLevel: hf.waterLevel.slice().fill(-1e6),
    },
    worldState: {
      ...product.worldState,
      nightLights: [
        {
          id: 'distant_lantern',
          sourceKind: 'poi',
          fixture: 'door_lantern',
          position: [-10.5, 8.5, -4.5],
          color: '#ffb060',
          radius: 15,
          intensity: 1,
        },
      ],
    },
  };
};

/** Exact encoded top-face samples at the east/west seam, keyed by world position. */
const topSeam = (buf: TerrainMeshBuffers): Map<string, string> => {
  const result = new Map<string, string>();
  for (let v = 0; v < buf.positions.length / 3; v += 1) {
    const [x, y, z] = buf.positions.slice(v * 3, v * 3 + 3);
    if (x !== 0 || buf.normals[v * 3 + 1] !== 1) continue;
    const key = `${y},${z}`;
    const bytes = buf.lightBake!.slice(v * 4, v * 4 + 4).join();
    if (result.has(key)) assert.equal(bytes, result.get(key), `same-chunk vertex ${key}`);
    result.set(key, bytes);
  }
  return result;
};

const assertSmallChunkSeam = (product: WorldProduct, tier: number): void => {
  const hf = product.heightfield;
  const [blocks, steps] = [chunkLodBlockSizes(hf), chunkLodSteps(hf)];
  const step = steps[tier]!;
  const n = Math.round(hf.chunkSize / step);
  assert.ok(blockOwnerRadius(n, step) > 1, `LOD${tier}: requires a wider owner window`);
  assert.ok(blockLightReaches(product, 0, -8, n, step), `LOD${tier}: distant light opens gate`);
  const mesh = (x: number) =>
    buildVoxelRegionMesh(
      product,
      x,
      -8,
      hf.chunkSize,
      step,
      tier === 0
        ? {}
        : {
            downsample: { mode: 'ceilMax', layerM: blocks[tier]!, baseStepM: blocks[0]! },
          },
    );
  const west = topSeam(mesh(-8).terrain);
  const east = topSeam(mesh(0).terrain);
  let lit = 0;
  for (const [key, bytes] of east) {
    if (!west.has(key)) continue;
    assert.equal(bytes, west.get(key), `LOD${tier}: seam vertex ${key}`);
    if (Number(bytes.split(',')[3]) > 0) lit += 1;
  }
  assert.ok(lit > 0, `LOD${tier}: light from a non-adjacent owner reaches shared vertices`);
};

const testSmallChunkReach = (): void => {
  const product = smallChunkWorld();
  assert.equal(product.heightfield.chunkSize, 8);
  assert.equal(product.heightfield.chunksPerAxis, 8);
  for (const tier of [0, 1, 2]) assertSmallChunkSeam(product, tier);
  // Actual chunk export exercises every LOD, including the seeded receiving chunk two owners away.
  for (const cx of [3, 4]) {
    const json = parseGlb(buildWorldChunkArtifact(product, cx, 3).glbBytes).doc;
    const terrain = json.meshes.filter((m) => m.extras?.ashfoxRole === 'terrain');
    assert.equal(terrain.length, 3);
    for (const mesh of terrain) {
      const attr = mesh.primitives[0]?.attributes[WORLD_LIGHT_ST_ATTRIBUTE];
      assert.ok(attr !== undefined);
      assert.deepEqual(
        [json.accessors[attr]!.type, json.accessors[attr]!.componentType],
        ['VEC4', 5121],
      );
    }
  }
};

const testChunkGlbCarriesLightBake = async (): Promise<void> => {
  const first = buildWorldChunkArtifact(world, 1, 1);
  const second = buildWorldChunkArtifact(world, 1, 1);
  assert.equal(Buffer.compare(first.glbBytes, second.glbBytes), 0, 'two builds are identical');
  const json = parseGlb(first.glbBytes).doc;
  const terrain = json.meshes.find((m) => m.extras?.ashfoxRole === 'terrain');
  const attr = terrain?.primitives[0]?.attributes[WORLD_LIGHT_ST_ATTRIBUTE];
  assert.ok(attr !== undefined, 'chunk terrain carries _LIGHT_ST');
  const acc = json.accessors[attr]!;
  assert.deepEqual([acc.type, acc.componentType, acc.normalized], ['VEC4', 5121, undefined]);
  const textures = new Map(
    buildWorldTerrainTextures({ records: first.surfaceIds.map((id) => surfaceOf(world, id)) }).map(
      (t) => [t.path.replace(/^chunks\//, ''), t.bytes],
    ),
  );
  const report = await gltfValidator.validateBytes(first.glbBytes, {
    externalResourceFunction: async (uri: string) => {
      const bytes = textures.get(uri);
      if (!bytes) throw new Error(`Missing external resource ${uri}`);
      return bytes;
    },
  });
  assert.deepEqual([report.issues.numErrors, report.issues.numWarnings], [0, 0]);
};

testShowcasePartition();
testSmallChunkReach();
const pending = testChunkGlbCarriesLightBake();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
