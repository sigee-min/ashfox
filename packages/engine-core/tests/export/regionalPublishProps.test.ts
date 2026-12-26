import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { publishRegional } from '../../../asset-build/src/bundle/regional/publish';
import * as spec from '../../../library/sdk/spec/regionalIndex';
import '../../../library/sdk/three/adapters/v185';
import { createKtx2Reader } from '../../../library/sdk/three/adapters/v185/ktx2Reader';
import {
  createRegionalDraw,
  createRegionalModels,
} from '../../../library/sdk/three/core/regionalDraw';
import { openRegionalSource } from '../../../library/sdk/three/core/regionalSource';
import {
  bindKtx2Reader,
  createRegionalTextures,
} from '../../../library/sdk/three/core/regionalTextures';
import { encodeAtlasPng } from '../../src/export/targets/gltf/material/atlasPack';
import { DEFAULT_ASHFOX_SETTINGS } from '../../src/settings';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { withDelivery } from '../support/regionalfaces';
import { registerTest } from '../support/pending';
import { built, deliveryWorld, NEAR } from '../support/regionaldelivery';

/** A cube of bind space 0..1 whose one joint stands it at x 1..3, y and z 0..2. */
const jointed = () => {
  const png = encodeAtlasPng(2, 2, new Uint8Array(16).fill(255));
  const bin = new Uint8Array(320 + png.length);
  bin.set(png, 320);
  const view = new DataView(bin.buffer);
  for (let at = 0; at < 8; at += 1) {
    for (let c = 0; c < 3; c += 1) view.setInt16(at * 8 + c * 2, (at >> c) & 1, true);
    view.setFloat32(96 + at * 16, 1, true);
  }
  for (let c = 0; c < 4; c += 1) view.setFloat32(224 + c * 20, 1, true);
  new Float32Array(bin.buffer, 288, 8).set([0, 1, 1, 0, 0, 2, 0, 0]);
  const bufferViews = [
    { buffer: 0, byteOffset: 0, byteLength: 64, byteStride: 8 },
    { buffer: 0, byteOffset: 64, byteLength: 32 },
    { buffer: 0, byteOffset: 96, byteLength: 128 },
    { buffer: 0, byteOffset: 224, byteLength: 64 },
    { buffer: 0, byteOffset: 288, byteLength: 8 },
    { buffer: 0, byteOffset: 296, byteLength: 24 },
    { buffer: 0, byteOffset: 320, byteLength: png.length },
  ];
  const cube = { componentType: 5122, count: 8, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 1] };
  const accessors = [
    { bufferView: 0, ...cube },
    { bufferView: 1, componentType: 5121, count: 8, type: 'VEC4' },
    { bufferView: 2, componentType: 5126, count: 8, type: 'VEC4' },
    { bufferView: 3, componentType: 5126, count: 1, type: 'MAT4' },
    { bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR', min: [0], max: [1] },
    { bufferView: 5, componentType: 5126, count: 2, type: 'VEC3' },
  ];
  const attributes = { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 };
  const document = {
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_mesh_quantization'],
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { mesh: 0, skin: 0 },
      { translation: [1, 0, 0], scale: [2, 2, 2] },
    ],
    meshes: [{ primitives: [{ attributes, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 6, mimeType: 'image/png' }],
    animations: [
      {
        extras: { ashfoxLoop: 'loop' },
        samplers: [{ input: 4, output: 5 }],
        channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
      },
    ],
    skins: [{ joints: [1], inverseBindMatrices: 3 }],
    accessors,
    bufferViews,
    buffers: [{ byteLength: bin.length }],
  };
  const glow = { key: 'glow', role: 'exterior' as const, faces: [], joints: [], exclude: [] };
  return {
    targets: [glow],
    files: [{ role: 'exterior.glb', bytes: encodeGlbContainer(document, bin) }],
  };
};

/** The box of the parts that the reader draws for the props of a published world. */
const boxesOfProps = async (root: string) => {
  const fetchFn = (async (url: string) =>
    new Response(readFileSync(join(root, url)))) as typeof fetch;
  const source = await openRegionalSource('current.json', { fetchFn });
  const { archetypes } = source.index.header;
  const inside = archetypes.find((held) => held.interior)!.interior!;
  const [{ archetype }] = inside.props as [spec.RegionalProp];
  const prop = archetypes[archetype]!;
  const base = prop.maps![0]!.base;
  const held = new Set<THREE.Texture>();
  const texture = () => {
    const map = new THREE.CompressedTexture([], 4, 4);
    held.add(map);
    map.addEventListener('dispose', () => assert.ok(held.delete(map)));
    return map;
  };
  const skip = () => undefined;
  let decode = async () => texture();
  bindKtx2Reader(() => ({ read: () => decode(), dispose: skip }));
  const life = new AbortController();
  const renderer = {} as THREE.WebGLRenderer;
  const textures = createRegionalTextures(source, renderer, undefined, life.signal);
  bindKtx2Reader(createKtx2Reader);
  const models = createRegionalModels(source, textures, assert.fail, life.signal, skip, skip);
  await models.loadInside(archetype);
  const { parts, bounds } = models.models.get(archetype)!;
  const drawn = new THREE.Box3();
  for (const { geometry, matrix } of parts)
    drawn.union(geometry.boundingBox!.clone().applyMatrix4(matrix));
  const scene = new THREE.Group();
  const deps = {
    root: scene,
    atmosphere: skip,
    bindWindows: skip,
    bindFlora: skip,
    pomOptions: () => ({}),
    waterMeshes: new Set<THREE.Mesh>(),
    adoptWaterConfig: skip,
    uniformsOf: skip,
    compile: skip,
  };
  const draw = createRegionalDraw(deps, source.index.header, models.models);
  const spots = new Map([
    [archetype, [new THREE.Matrix4(), new THREE.Matrix4().makeTranslation(0, 0, 3)]],
  ]);
  draw.furnish(spots, new Set());
  const x = (time: number | null, from = 0) => {
    draw.animate(time, new THREE.Vector3(from, 0, 0));
    const mesh = scene.children[0]!.children[0] as THREE.InstancedMesh;
    assert.equal(mesh.count, 2);
    return [0, 1].map((i) => mesh.instanceMatrix.array[i * 16 + 12]);
  };
  const live = (parts[0]!.material as THREE.MeshStandardMaterial).map!;
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  for (const [i, maps] of [
    [{ base, mr: base, normal: base }],
    [{ base }, { base, normal: base }],
    [{ base, normal: base }],
  ].entries()) {
    const key = (archetypes as spec.RegionalArchetype[]).push({ ...prop, maps }) - 1;
    let late!: (map: THREE.CompressedTexture) => void;
    let n = 0;
    decode = async () => {
      if (++n === 1) return texture();
      if (n === 2) return new Promise((resolve) => (late = resolve));
      throw new Error('decode failed');
    };
    const user = new AbortController();
    const loading = i === 2 ? models.load(key, user.signal) : models.loadInside(key);
    if (i === 2) {
      while (!late) await tick();
      user.abort();
    } else {
      await loading;
      assert.equal(models.errors.get(key), 'Error: decode failed');
    }
    assert.deepEqual([...held], [live]);
    late(texture());
    await loading;
    await tick();
    assert.deepEqual([...held], [live]);
    assert.ok(!models.models.has(key));
    x(0);
  }
  decode = async () => texture();
  const rest = x(null);
  assert.notEqual(x(0)[0], x(0)[1]);
  assert.notDeepEqual(x(0), x(0.5));
  assert.deepEqual(x(0), x(1));
  assert.deepEqual(x(0.5, 100), rest);
  const sample = x(0.5);
  for (let i = 0; i < 2; i++) {
    draw.furnish(new Map(), new Set());
    draw.forget(archetype);
    assert.ok(models.drop(archetype));
    assert.equal(scene.children.length, 0);
    await models.loadInside(archetype);
    draw.furnish(spots, new Set());
    assert.equal(scene.children.length, 1);
    assert.deepEqual(x(0.5), sample);
  }
  draw.dispose();
  life.abort();
  models.dispose();
  textures.dispose();
  assert.equal(held.size, 0);
  return [drawn, bounds];
};

registerTest(
  withDelivery(async (root) => {
    const { input, world } = deliveryWorld(NEAR);
    const first = await publishRegional(root, delivery.writeRegional(world));
    // The order in which a structure names its models does not reach the index.
    const turned = { structure: { ...built, props: [...built.props].reverse() } };
    const reversed = delivery.writeRegional({
      ...world,
      archetypeOf: async (id) => (id === 'kit.hall' ? turned : world.archetypeOf(id)),
    });
    assert.equal((await publishRegional(root, reversed)).generation, first.generation);
    // Stated block settings reach the ground array, which the header names before any tile.
    const groundOf = async (blocks: typeof DEFAULT_ASHFOX_SETTINGS.blocks) => {
      const outputs = delivery.writeRegional({ ...world, input: { ...input, blocks } });
      for await (const { kind, bytes } of outputs)
        if (kind === 'index') return JSON.parse(new TextDecoder().decode(bytes)).arrays.terrain;
    };
    const few = { ...DEFAULT_ASHFOX_SETTINGS.blocks, maxColors: 3 };
    const index = readFileSync(join(first.directory, spec.REGIONAL_INDEX_FILE), 'utf8');
    const { terrain } = spec.readRegionalIndex(index).header.arrays;
    assert.notEqual((await groundOf(few)).base.sha256, terrain!.base.sha256);
    // A prop with joints reaches the reader at rest, in the box that the header states.
    const propOf = async () => jointed();
    await publishRegional(root, delivery.writeRegional({ ...world, propOf }));
    const [drawn, stated] = await boxesOfProps(root);
    assert.deepEqual(drawn, stated);
  }),
);
