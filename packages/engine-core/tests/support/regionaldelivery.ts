/**
 * The one small world of the delivery, publication and gate suites of the regional writer: a
 * hall with a cellar, a lamp post and a coast, with stand-ins for its textures and props.
 */
import {
  regionalBlockModels,
  regionalModel,
} from '../../../asset-build/src/node/regionalArchetype';
import { regionalCache } from '../../../asset-build/src/node/regionalCache';
import { createDiskCache } from '../../../asset-build/src/node/diskCache';
import { readRegionalWorld } from '../../src/compiler/directory/regionalWorld';
import { regionalSource, STREETS } from './regionalworld';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorldMetaView } from '../../../library/sdk/three/core/helpers';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
} from '../../../library/sdk/three/adapters/v185';
import { bindKtx2Reader } from '../../../library/sdk/three/core/regionalTextures';
import * as regional from '../../src/compiler/world/regional';
import { encodeGlbContainer } from '../../src/export/targets/gltf/mesh/glb';
import { waitForMeshoptEncoder } from '../../src/export/targets/gltf/mesh/meshopt';
import * as delivery from '../../src/export/targets/gltf/world/regional';
import { createRecordScope } from '../../src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../src/project/stdlib/resolve';
import * as wi from '../../src/project/world/intent';
import { glbDecoderReady } from './glb';
import { loadStdLibsCached, standardFixture } from './stdlibs';
import type {
  RegionalPlacement,
  RegionalTileRecord,
} from '../../../library/sdk/spec/regionalIndex';

const files = new Map<string, { path: string; source: string }>();
const put = (path: string, source: string) => files.set(path, { path, source });
for (const [name, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(name), source);
const hearth = virtualLibraryLogicalPath('std/asset/furniture/fireplace');
put(
  hearth,
  files
    .get(hearth)!
    .source.replace('default_on = true', 'default_on = false')
    .replace('initial = on', 'initial = off'),
);
const kiln = require.resolve('../../../../docs/showcase/assets/structures/kiln_hall.ashfox');
const cellar = `carve { from = (0b,-3b,0b); to = (0b,-1b,0b); } floor vault { at = -3b; height = 3b;
  room pit { from = (2b, 2b); size = (13b, 9b); kind = storage; } } floor ground {`;
export const hall = readFileSync(kiln, 'utf8').replace('"../module/', '"./');
const lanterns = 'box { from = (5b, 1b, 4b); to = (7b, 3b, 5b); block = lamp; }';
put(
  'a/kiln.ashfox',
  hall
    .replace('palette {', 'palette { glass = solids.block_glass;')
    .replace('floor ground {', cellar)
    .replace('  roof {', lanterns + ' set { at = (3b, 1b, 3b); block = glass; } roof {'),
);
put('a/quay/quay.ashfox', readFileSync(join(kiln, '../../module/quay/quay.ashfox'), 'utf8'));
put('a/post.ashfox', 'ashfox 1 model post {}');
put(
  'a/beacon.ashfox',
  `ashfox 1 structure beacon { import "std/structure/block/solids" as solids; size = (1b, 2b, 1b);
  palette { lamp = solids.block_sea_lantern; post = solids.block_oak_planks; }
  set { at = (0b, 0b, 0b); block = post; } set { at = (0b, 1b, 0b); block = lamp; } }`,
);
// Nine lamps over each other, each by its own statement: one more than a merged group holds.
export const MAST_LAMPS = [1, 3, 5, 7, 9, 11, 13, 15, 17];
put(
  'a/mast.ashfox',
  `ashfox 1 structure mast { import "std/structure/block/solids" as solids; size = (1b, 18b, 1b);
  palette { lamp = solids.block_sea_lantern; post = solids.block_oak_planks; }
  box { from = (0b, 0b, 0b); to = (0b, 17b, 0b); block = post; }
  ${MAST_LAMPS.map((y) => `set { at = (0b, ${y}b, 0b); block = lamp; }`).join(' ')} }`,
);
export const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
  export terrain coast { base = 7m; relief = 10m; sea = 4m; top = ground.GrassTopSurface;
    landform bay { kind = basin; at = (90m, 0m); radius = 100m; delta = 16m; } }
  export surface gravel { layer a { block = ground.GrassTopSurface; weight = 1; } }
  export design ink : surface_texture { size = 16px; seed = 7; ramp = [#602942, #d9855a];
    layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; }
  export design grit : surface { tiles = [grit]; texture = ink; flags = { natural = true; }; }
  export structure hall = "./kiln.ashfox" { plinth = 2b; foundation = gravel; vines = []; }
  export prop post = "./post.ashfox"; ${STREETS} }`;
export const BANDED = KIT.replace(
  'top = ground.GrassTopSurface;',
  'top = ground.MossSurface; rock = ground.GrassTopSurface; rock_slope = 0.5; soil = ground.DirtSurface; soil_depth = 2m;',
).replace('block = ground.GrassTopSurface;', 'block = ground.AlpineRockSurface;');
export const WORLD = `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m;
  eye_above = 32m; travel = (192m, 192m); projection_scale = 107;
  terrain ground { preset = k.coast; size = (192m, 192m); }
  zone core { on = ground; scale = medium; density = k.inner; loops = 0; walk_width = 2; walk_surface = k.gravel; }
  path main { in = core; rank = local; street = k.lane; surface = k.gravel; }
  place homes { in = core; use = k.hall; count = 4; front = main; }
  populate lamps { along = main; use = k.post; spacing = 10b; }
  preview gate { at = (48m, 30m, 60m); target = (0m, 10m, 0m); } }`;
const { packages, read, resolve } = standardFixture(files);
const hallPath = 'a/kiln.ashfox';
let cachedSourceWorld: ReturnType<typeof readRegionalWorld> | undefined;
const getSourceWorld = () =>
  (cachedSourceWorld ??= readRegionalWorld(
    regionalSource(
      {
        'a/w.ashfox': WORLD,
        'a/kit.ashfox': KIT,
        'a/kiln.ashfox': files.get(hallPath)!.source.replace('./quay/', './'),
        'a/quay.ashfox': files.get('a/quay/quay.ashfox')!.source,
        'a/mast.ashfox': files.get('a/mast.ashfox')!.source,
        'a/beacon.ashfox': files.get('a/beacon.ashfox')!.source,
        'a/post.ashfox': files.get('a/post.ashfox')!.source,
      },
      new Map([['std/asset/furniture/fireplace', files.get(hearth)!.source]]),
    ),
  ));
const compiled = (path: string) => {
  const object = getSourceWorld().compile(path);
  assert.equal(object.kind, 'structure');
  return object;
};
const solveStructure = (path: string) => compiled(path).product.grid;
const structures = new Map<string, ReturnType<typeof delivery.structureArchetype>>();
export const structureOf = (path: string) => {
  let cached = structures.get(path);
  if (!cached) {
    const { product, modelSources } = compiled(path);
    const raw = delivery.structureArchetype(product, modelSources);
    const encoded = new Map<string, ReturnType<(typeof raw.fragments)[number]['encode']>>();
    const encode =
      (part: (typeof raw.fragments)[number]): typeof part.encode =>
      (layers, editable) => {
        const key = `${part.id}:${Number(editable)}:${layers.join()}`;
        let hit = encoded.get(key);
        if (!hit) encoded.set(key, (hit = part.encode(layers, editable)));
        return hit;
      };
    cached = {
      ...raw,
      fragments: raw.fragments.map((part) => ({ ...part, encode: encode(part) })),
    };
    structures.set(path, cached);
  }
  return cached;
};
export const access = { read, resolve, solveStructure };
export const ground = virtualLibraryLogicalPath('std/world/surface/terrain');
export const load = (
  path: string,
  text = files.get(path)!.source,
): ReturnType<typeof wi.readWorldPack<ReturnType<typeof solveStructure>>> =>
  wi.readWorldPack(text, path, access);
/** A lamp post of two cells, one voxel file beside the hall. */
export const post = solveStructure('a/beacon.ashfox');
export const gridOf = (file: string) => (file === 'a/post.ashfox' ? post : solveStructure(file));
export const scope = createRecordScope(files.keys(), access.read);
const skin = { records: scope.records, bridge: 'oak_planks', lamp: 'glowstone' };
export const built = structureOf(hallPath);
/** No test reads a texel: the KTX2 header of the image, which a loader checks. */
const encode = async ({ layers, width }: delivery.RegionalImage) => {
  const head = [0x58544bab, 0xbb303220, 0x0a1a0a0d, 0, 0, width, width, 0, layers.length, 1];
  const words = new Uint32Array([...head, Math.log2(width) + 1, 0]);
  return Buffer.concat([Buffer.from(words.buffer), layers[0]!.slice(0, 8)]);
};
/** A model of one cube of `side` blocks, as the GLB it ships. */
export const cube = (side: number) => {
  const box = { min: [0, 0, 0], max: [side, side, side] };
  const accessors = [{ componentType: 5122, count: 8, type: 'VEC3', ...box }];
  const meshes = [{ primitives: [{ attributes: { POSITION: 0 } }] }];
  const scene = { scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }], meshes, accessors };
  const asset = { version: '2.0' };
  const quantized = { asset, extensionsUsed: ['KHR_mesh_quantization'], ...scene };
  const bytes = encodeGlbContainer(quantized, new Uint8Array(0));
  const target = { role: 'exterior' as const, faces: [], joints: [], exclude: [] };
  const targets = ['glow', 'light_0_1_0'].map((key) => ({ ...target, key }));
  return { targets, files: [{ role: 'exterior.glb', bytes }] };
};
let cachedBeacon: ReturnType<typeof structureOf> | undefined;
const getBeacon = () => (cachedBeacon ??= structureOf('a/beacon.ashfox'));
const kinds = {
  encode,
  archetypeOf: async (id: string) => ({
    structure: id.startsWith('kit.post') ? getBeacon() : built,
  }),
};
/** Four workers whose results arrive out of order; they die after `jobs`. */
export const poolOf = (jobs: number) => (context: delivery.RegionalContext) => {
  let taken = 0;
  const run = async (job: delivery.RegionalJob) => {
    const turn = (taken += 1);
    await new Promise((done) => setTimeout(done, (7 * turn) % 5));
    assert.ok(turn <= jobs, 'worker died');
    return delivery.runRegionalJob(structuredClone(job), context);
  };
  return { size: 4, run, close: async () => undefined };
};
/** The public loader over the published files; only the GPU and its texture reader are faked. */
export const hosted = async (root: string, banded = false): Promise<void> => {
  const held = new Set<THREE.Texture | THREE.BufferGeometry>();
  const hold = <T extends THREE.Texture | THREE.BufferGeometry>(thing: T): T => {
    thing.addEventListener('dispose', () => held.delete(thing));
    held.add(thing);
    return thing;
  };
  const texture = (): THREE.CompressedTexture => hold(new THREE.CompressedTexture([], 4, 4));
  bindKtx2Reader(() => ({ read: async () => texture(), dispose() {} }));
  const gl = {
    getParameter: () => 16384,
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer() {},
    texSubImage2D() {},
    isContextLost: () => false,
    getError: () => 0,
    NO_ERROR: 0,
    fenceSync: () => ({}),
    clientWaitSync: () => 1,
    ALREADY_SIGNALED: 1,
    deleteSync() {},
    flush() {},
  };
  const renderer = {
    initTexture() {},
    getContext: () => gl,
    domElement: new EventTarget(),
    state: { bindTexture() {}, unbindTexture() {} },
    properties: { get: () => ({ __webglTexture: {} }) },
  } as object;
  const scene = new THREE.Scene();
  const broken = new Set<string>();
  let stopped = 0;
  const load = (cancel?: AbortController) => {
    const fetchFn = (async (url: string) => {
      if (cancel && url.includes('tiles/')) {
        setImmediate(() => cancel.abort());
        return new Response(new ReadableStream({ cancel: () => void stopped++ }));
      }
      // The first part of a file comes broken once.
      if (url.endsWith('.part-000.bin') && !broken.has(url)) {
        broken.add(url);
        return new Response('broken');
      }
      return new Response(
        url === 'ashfox-voxel.wasm'
          ? new Uint8Array(loadVoxelModule())
          : readFileSync(join(root, url)),
      );
    }) as typeof fetch;
    const runtime = createAshfoxRuntime({ scene, fetchFn });
    const options = { renderer: renderer as THREE.WebGLRenderer, enableAtmosphere: false };
    return runtime.loadWorld('current.json', { ...options, signal: cancel?.signal });
  };
  const world = await load();
  const resident = world.stats().residentBytes;
  const initial = world.revision,
    empty = world.save();
  const height = world.heightAt(-1, 0)!;
  const air = { blockId: 0, facing: 0, state: 0 };
  const place = [
    {
      ...air,
      cell: [-1, Math.ceil(height), 0],
      blockId: world.blockId('terrain.GrassTopSurface')!,
    },
  ] as const;
  let events = 0;
  const stop = world.onRevision(() => events++);
  const y = Math.ceil(height);
  assert.deepEqual(world.applyEdits(initial, place, [{ min: [-1, y, 0], max: [0, y + 1, 1] }]), {
    failure: 'obstructed',
  });
  assert.deepEqual(world.save(), empty);
  assert.deepEqual(world.applyEdits(initial, place), { revision: { ...initial, revision: 1 } });
  assert.deepEqual(world.applyEdits(initial, place), { failure: 'stale' });
  const changed = world.save();
  assert.equal(events, 1);
  assert.ok(world.heightAt(-1, 0)! > height);
  assert.ok('revision' in world.restore(world.revision, empty));
  assert.equal(world.heightAt(-1, 0), height);
  assert.ok('revision' in world.restore(world.revision, changed));
  assert.deepEqual(world.save(), changed);
  assert.equal(events, 3);
  assert.equal(world.stats().residentBytes, resident);
  stop();
  if (banded) {
    const panes = () => {
      let draws = 0;
      world.root.traverse((mesh) => {
        if (mesh instanceof THREE.Mesh && mesh.visible && mesh.material.name === 'voxel_pane')
          draws++;
      });
      return draws;
    };
    const baseline = panes();
    const glass = { ...place[0], blockId: world.blockId('structure:glass')! };
    assert.ok('revision' in world.restore(world.revision, empty));
    assert.ok('revision' in world.applyEdits(world.revision, [glass]));
    const glazed = world.save();
    assert.equal(panes(), baseline + 1);
    assert.ok('revision' in world.applyEdits(world.revision, [{ ...glass, ...air }]));
    assert.equal(panes(), baseline);
    assert.ok('revision' in world.restore(world.revision, glazed));
    assert.equal(panes(), baseline + 1);
    assert.ok('revision' in world.restore(world.revision, changed));
    const rock = 'terrain.GrassTopSurface';
    // At the tile seam, read both blocks below the lip and the first deep block.
    for (const [z, band] of [
      [56, rock],
      [-48, 'kit.gravel'],
      [57, 'terrain.DirtSurface'],
    ] as const) {
      await world.streamAround([0.5, 8, z]);
      for (const y of [4, 3, 2]) {
        const cell = [0, y, z] as const;
        const material = y === 2 ? rock : band;
        for (const blockId of [0, world.blockId(material)!])
          assert.ok(
            'revision' in world.applyEdits(world.revision, [{ ...air, cell, blockId }]),
            cell.join(),
          );
        assert.ok('revision' in world.restore(world.revision, empty));
        assert.deepEqual(world.save(), empty);
      }
    }
    const dig = (y: number) => ({ ...air, cell: [0, y, 56] }) as const;
    await world.streamAround([0.5, 8, 56.5]);
    const pit = [5, 4, 3, 2].map(dig);
    const check = (floor?: number, z = 56.5) => {
      const hit = world.spatial.query({
        origin: [0.5, 8, z],
        probe: { kind: 'point' },
        path: { kind: 'ground', travel: 45 },
        layers: ['terrain'],
        limit: 1,
      });
      assert.equal(hit.status, floor === undefined ? 'miss' : 'hit');
      assert.equal(hit.hits[0]?.point[1], floor);
      assert.equal(world.heightAt(0.5, z), floor);
      assert.equal(world.sampleVerticalSpanAt(0.5, z, 8)?.floorY, floor);
      assert.equal(world.isWalkableAt(0.5, z), floor !== undefined);
    };
    assert.ok('revision' in world.applyEdits(world.revision, pit));
    check(2);
    const dug = world.save();
    await world.streamAround([100000, 100000, 100000]);
    assert.equal(world.heightAt(0.5, 56.5), undefined);
    assert.equal(world.isWalkableAt(0.5, 56.5), undefined);
    assert.equal(world.sampleVerticalSpanAt(0.5, 56.5, 8), undefined);
    await world.streamAround([0.5, 8, 56.5]);
    check(2);
    assert.ok('revision' in world.restore(world.revision, empty));
    check(6);
    for (const edit of pit) assert.ok('revision' in world.applyEdits(world.revision, [edit]));
    check(2);
    assert.ok(
      'revision' in
        world.applyEdits(world.revision, [{ ...dig(4), blockId: world.blockId(rock)! }]),
    );
    check(5);
    assert.ok('revision' in world.restore(world.revision, dug));
    check(2);
    const below = Array.from({ length: 37 }, (_, i) => dig(1 - i));
    await world.streamAround([0.5, -24, 56.5]);
    const excavation = world.applyEdits(world.revision, below);
    assert.ok('revision' in excavation, JSON.stringify(excavation));
    check();
    assert.ok('revision' in world.restore(world.revision, empty));
    await world.streamAround([0.5, 8, 0.5]);
    const seam = { ...air, cell: [0, -1, 0] } as const;
    assert.ok('revision' in world.applyEdits(world.revision, [seam]));
    check(0.5, 0.5);
    assert.ok('revision' in world.restore(world.revision, empty));
    await world.streamAround([0.5, 68, 0.5]);
    const shelf = [-1, 0].map((x) => ({ ...glass, cell: [x, 64, 0] as const }));
    const count = panes();
    assert.deepEqual(
      world.applyEdits(world.revision, shelf, [{ min: [0, 64, 0], max: [1, 65, 1] }]),
      {
        failure: 'obstructed',
      },
    );
    assert.equal(panes(), count);
    assert.ok('revision' in world.applyEdits(world.revision, shelf));
    assert.equal(panes(), count + 2);
    const built = world.save();
    assert.ok('revision' in world.restore(world.revision, empty));
    assert.equal(panes(), count);
    assert.ok('revision' in world.restore(world.revision, built));
    await world.streamAround([100000, 100000, 100000]);
    await world.streamAround([0.5, 68, 0.5]);
    assert.deepEqual(world.save(), built);
    assert.equal(panes(), count + 2);
    assert.ok('revision' in world.restore(world.revision, empty));
  }
  for (const tile of world.root.children.filter((child) => child.name.startsWith('tile_')))
    for (const mesh of tile.children) hold((mesh as THREE.Mesh).geometry);
  assert.ok(held.size > 3, 'nothing to release');
  const drawn = new THREE.Box3().setFromObject(world.root);
  const [x, z] = (['x', 'z'] as const).map((axis) => Math.max(-drawn.min[axis], drawn.max[axis]));
  const { far } = computeWorldFrustumPlanes(world.root);
  assert.ok(far >= Math.hypot(x!, z!), 'the far plane cuts off what is drawn');
  const { playableBounds, cameraSpawn } = world.root.userData.worldMeta as WorldMetaView;
  assert.deepEqual(cameraSpawn!.position, world.world.start.position, 'no start view in metres');
  const [west, , north] = playableBounds!.min;
  const out = world.findPath([west - 8, north - 8], [west - 24, north - 8]);
  assert.equal(out.status, 'no-path', 'a tile beyond the bounds answers a query');
  world.dispose();
  assert.equal(world.stats().residentBytes, 0);
  assert.equal(held.size, 0, 'a released tile or its world holds on');
  await assert.rejects(load(new AbortController()), { name: 'AbortError' });
  assert.ok(stopped > 0);
  const left = [scene.children.length, scene.userData.__ashfoxBeforeRender.length, held.size];
  assert.deepEqual(left, [0, 0, 0], 'a cancelled load leaves something behind');
};

/**
 * Coverage decides how far the ground goes on beyond the bounds, and with it what a publication
 * costs. A check that does not ask that builds this world.
 */
export const NEAR = WORLD.replace('projection_scale = 107', 'projection_scale = 1');
export const COMPACT_KIT = KIT.replace(/landform bay [^}]+}/, '');
export const COMPACT = NEAR.replaceAll('192m', '96m')
  .replace('48m, 30m, 60m', '16m, 30m, 16m')
  .replace('count = 4', 'count = 1')
  .replace('projection_scale = 1', 'projection_scale = 0.25');
export const propCache = regionalCache(createDiskCache('.', 'memory', { noCache: true }));
const cachedPropModels = new Map<string, Promise<delivery.RegionalModel>>();
const loadPropModel = (file: string, object: Parameters<typeof regionalModel>[1]) => {
  let model = cachedPropModels.get(file);
  if (!model) cachedPropModels.set(file, (model = regionalModel(propCache, object, false)));
  return model;
};

/** The world of these suites, planned and with its scene resolved, as the writer takes it. */
export const deliveryWorld = (
  source = WORLD,
  kit = KIT,
  objectOf: regional.RegionalInput['objectOf'] = () => post,
) => {
  const pack = load('a/kit.ashfox', kit).pack!;
  const { draft } = wi.parseWorldIntent(source, 'a/world.ashfox');
  const { intent } = wi.resolveWorldIntent(draft!, [pack.module], access.resolve);
  const input = { intent: intent!, packs: [pack, load(ground).pack!], objectOf };
  const planned = regional.planRegionalWorld(input);
  assert.ok(planned.ok, planned.ok ? '' : planned.error.message);
  const { plan } = planned;
  const scene = delivery.resolveRegionalScene(input, plan, { scope, read: access.read, gridOf });
  const sourceWorld = getSourceWorld();
  const blocks = regionalBlockModels(
    { name: sourceWorld.intent.name, cue: sourceWorld.cue },
    sourceWorld.compile,
    (file, object) => loadPropModel(file, object),
  );
  const world = {
    input,
    plan,
    surfaces: skin,
    scene,
    revision: 'test',
    voxelModule: loadVoxelModule(),
    ...kinds,
    ...blocks,
  };
  return { pack, input, plan, scene, world };
};
/** The things a tile lists as standing on it. */
export const placementsOf = (directory: string, { pack, sections }: RegionalTileRecord) => {
  const { offset, length } = sections.placements ?? { offset: 0, length: 0 };
  const listed = readFileSync(join(directory, pack.path)).subarray(offset, offset + length);
  return JSON.parse(listed.toString() || '[]') as RegionalPlacement[];
};
/** What a suite waits for before it reads a GLB. */
export const ready = () => Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
