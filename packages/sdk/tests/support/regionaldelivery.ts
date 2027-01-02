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
import { readRegionalWorld } from '../../../engine-core/src/compiler/directory/regionalWorld';
import * as rw from './regionalworld';
import { loadVoxelModule } from '../../../asset-build/src/bundle/sdk';
import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { createHash } from 'node:crypto';
import { Worker as Thread } from 'node:worker_threads';
import * as THREE from 'three';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { WorldMetaView } from '../../../library/sdk/three/core/helpers';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
} from '../../../library/sdk/three/adapters/v185';
import { bindKtx2Reader } from '../../../library/sdk/three/core/regionalTextures';
import { VoxelRuntime } from '../../../library/sdk/three/core/voxel/runtime';
import * as regional from '../../../engine-core/src/compiler/world/regional';
import { waitForMeshoptEncoder } from '../../../engine-core/src/export/targets/gltf/mesh/meshopt';
import * as delivery from '../../../engine-core/src/export/targets/gltf/world/regional';
import { createRecordScope } from '../../../engine-core/src/project/stdlib/records';
import { virtualLibraryLogicalPath } from '../../../engine-core/src/project/stdlib/resolve';
import * as wi from '../../../engine-core/src/project/world/intent';
import { glbDecoderReady } from '../../../engine-core/tests/support/glb';
import { loadStdLibsCached, standardFixture } from '../../../engine-core/tests/support/stdlibs';
import { STOCK_QUALITY } from '../../../library/sdk/spec/quality';
import * as spec from '../../../library/sdk/spec/regionalIndex';

// Nine lamps over each other, each by its own statement: one more than a merged group holds.
export const MAST_LAMPS = [1, 3, 5, 7, 9, 11, 13, 15, 17];
export const KIT = `ashfox 1 module kit { import "std/world/surface/terrain" as ground; ${rw.COAST_TERRAIN}
  export design ink : surface_texture { size = 16px; seed = 7; ramp = [#602942, #d9855a];
    layers = [{ kernel = fbm; scale = 4; }]; roughness = { base = 0.9; }; }
  export design grit : surface { tiles = [grit]; texture = ink; flags = { natural = true; }; }
  export structure hall = "./kiln.ashfox" { plinth = 2b; foundation = gravel; vines = []; }
  export prop post = "./post.ashfox"; ${rw.STREETS} }`;
export const BANDED = KIT.replace(
  'top = ground.GrassTopSurface;',
  'top = ground.MossSurface; rock = ground.GrassTopSurface; rock_slope = 0.5; soil = ground.DirtSurface; soil_depth = 2m;',
).replace('block = ground.GrassTopSurface;', 'block = ground.AlpineRockSurface;');
export const WORLD = `ashfox 1 world w { import "./kit.ashfox" as k; seed = 3; block = 1m;
  eye_above = 32m; travel = (192m, 192m); projection_scale = 107; ${rw.WORLD_CORE}
  place homes { in = core; use = k.hall; count = 4; front = main; }
  populate lamps { along = main; use = k.post; spacing = 10b; }
  preview gate { at = (48m, 30m, 60m); target = (0m, 10m, 0m); } }`;

const hallPath = 'a/kiln.ashfox';
const ground = virtualLibraryLogicalPath('std/world/surface/terrain');
const hearth = virtualLibraryLogicalPath('std/asset/furniture/fireplace');
const makeBase = () => {
  const files = new Map<string, { path: string; source: string }>();
  const put = (path: string, source: string) => files.set(path, { path, source });
  for (const [name, source] of loadStdLibsCached()) put(virtualLibraryLogicalPath(name), source);
  put(
    hearth,
    files
      .get(hearth)!
      .source.replace('default_on = true', 'default_on = false')
      .replace('initial = on', 'initial = off'),
  );
  const cellar = `carve { from = (0b,-3b,0b); to = (0b,-1b,0b); } floor vault { at = -3b; height = 3b;
  room pit { from = (2b, 2b); size = (13b, 9b); kind = storage; } } floor ground {`;
  const lanterns = 'box { from = (5b, 1b, 4b); to = (7b, 3b, 5b); block = lamp; }';
  const local: Record<string, string> = {
    'a/kiln.ashfox': rw
      .kilnHallSource()
      .replace('"../module/quay/', '"./')
      .replace('palette {', 'palette { glass = solids.block_glass;')
      .replace('floor ground {', cellar)
      .replace('  roof {', lanterns + ' set { at = (3b, 1b, 3b); block = glass; } roof {'),
    'a/quay.ashfox': rw.quaySource(),
    'a/post.ashfox': 'ashfox 1 model post {}',
    'a/beacon.ashfox': `ashfox 1 structure beacon { import "std/structure/block/solids" as solids; size = (1b, 2b, 1b);
  palette { lamp = solids.block_sea_lantern; post = solids.block_oak_planks; }
  set { at = (0b, 0b, 0b); block = post; } set { at = (0b, 1b, 0b); block = lamp; } }`,
    'a/mast.ashfox': `ashfox 1 structure mast { import "std/structure/block/solids" as solids; size = (1b, 18b, 1b);
  palette { lamp = solids.block_sea_lantern; post = solids.block_oak_planks; }
  box { from = (0b, 0b, 0b); to = (0b, 17b, 0b); block = post; }
  ${MAST_LAMPS.map((y) => `set { at = (0b, ${y}b, 0b); block = lamp; }`).join(' ')} }`,
  };
  for (const [path, source] of Object.entries(local)) put(path, source);
  const { read, resolve } = standardFixture(files);
  return {
    files,
    local,
    read,
    resolve,
    scope: createRecordScope(files.keys(), read),
  };
};
let base: ReturnType<typeof makeBase> | undefined;
const getBase = () => (base ??= makeBase());
let cachedSourceWorld: ReturnType<typeof readRegionalWorld> | undefined;
const getSourceWorld = () =>
  (cachedSourceWorld ??= readRegionalWorld(
    rw.regionalSource(
      { 'a/w.ashfox': WORLD, 'a/kit.ashfox': KIT, ...getBase().local },
      new Map([['std/asset/furniture/fireplace', getBase().files.get(hearth)!.source]]),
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
    cached = {
      ...raw,
      fragments: raw.fragments.map((part) => ({
        ...part,
        encode: (layers, editable) => {
          const key = `${part.id}:${Number(editable)}:${layers.join()}`;
          return encoded.get(key) ?? encoded.set(key, part.encode(layers, editable)).get(key)!;
        },
      })),
    };
    structures.set(path, cached);
  }
  return cached;
};
const load = (path: string, text = getBase().files.get(path)!.source) =>
  wi.readWorldPack(text, path, { ...getBase(), solveStructure });
export const access = {
  get read() {
    return getBase().read;
  },
  get resolve() {
    return getBase().resolve;
  },
  solveStructure,
};
export const post = solveStructure('a/beacon.ashfox');
export const gridOf = (file: string) => (file === 'a/post.ashfox' ? post : solveStructure(file));
const lazyProxy = <T extends object>(get: () => T): T =>
  new Proxy({} as T, {
    get: (_, key) => Reflect.get(get(), key),
    has: (_, key) => Reflect.has(get(), key),
    ownKeys: () => Reflect.ownKeys(get()),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(get(), key),
  });
export const scope = lazyProxy(() => getBase().scope);
export const resolveScene = (
  input: regional.RegionalInput,
  plan: regional.RegionalPlan,
  grid = gridOf,
) => delivery.resolveRegionalScene(input, plan, { ...getBase(), gridOf: grid });
export const built = lazyProxy(() => structureOf(hallPath));
/** No test reads a texel: the KTX2 header of the image, which a loader checks. */
export const encode = async ({ layers, width }: delivery.RegionalImage) => {
  const head = [0x58544bab, 0xbb303220, 0x0a1a0a0d, 0, 0, width, width, 0, layers.length, 1];
  const words = new Uint32Array([...head, Math.log2(width) + 1, 0]);
  return Buffer.concat([Buffer.from(words.buffer), layers[0]!.slice(0, 8)]);
};
const kinds = {
  encode,
  archetypeOf: async (id: string) => ({
    structure: structureOf(id.startsWith('kit.post') ? 'a/beacon.ashfox' : hallPath),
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
// Capture the SDK blob before its URL is revoked. Run it on a real thread with transferable pages.
class HostedWorker extends Thread {
  addEventListener = this.on;
  /** While set, jobs that draw a commit wait here. Installations pass. */
  static held?: (() => void)[];
  static installs = 0;
  postMessage(job: { install?: object }) {
    if (job.install) HostedWorker.installs++;
    if (HostedWorker.held && !job.install) HostedWorker.held.push(() => super.postMessage(job));
    else super.postMessage(job);
  }
  onmessage?: (event: MessageEvent) => void;
  onerror?: (event: Event & { message: string }) => void;
  constructor(url: string) {
    super(
      `const { parentPort, workerData } = require('node:worker_threads');
       globalThis.self = globalThis;
       globalThis.postMessage = parentPort.postMessage.bind(parentPort);
       workerData.text().then(source => {
         require('node:vm').runInThisContext(source);
         parentPort.onmessage = globalThis.onmessage;
       });`,
      { eval: true, workerData: resolveObjectURL(url) },
    );
    this.on('message', (data) => this.onmessage?.(new MessageEvent('message', { data })));
    this.on('error', (error) =>
      this.onerror?.(Object.assign(new Event('error'), { message: String(error) })),
    );
  }
}

/** The public loader over the published files; only the GPU and its texture reader are faked. */
export const hosted = async (
  root: string,
  banded: boolean | 'contact' | 'floating' | 'media' = false,
): Promise<void> => {
  // Match the about:blank browser harness, which has no page-wide meshopt pool.
  const location = globalThis.location;
  Reflect.set(globalThis, 'location', new URL('about:blank'));
  const previous = globalThis.Worker;
  globalThis.requestAnimationFrame ??= (done) => Number(setTimeout(done, 4, 0));
  globalThis.cancelAnimationFrame ??= clearTimeout;
  Reflect.set(globalThis, 'Worker', HostedWorker);
  try {
    await checkHostedWorld(root, banded);
  } finally {
    if (location) Reflect.set(globalThis, 'location', location);
    else Reflect.deleteProperty(globalThis, 'location');
    if (previous) Reflect.set(globalThis, 'Worker', previous);
    else Reflect.deleteProperty(globalThis, 'Worker');
  }
};

const checkHostedWorld: typeof hosted = async (root, banded) => {
  const held = new Set<THREE.Texture | THREE.BufferGeometry>();
  const hold = <T extends THREE.Texture | THREE.BufferGeometry>(thing: T): T => {
    thing.addEventListener('dispose', () => held.delete(thing));
    held.add(thing);
    return thing;
  };
  const texture = (): THREE.CompressedTexture => hold(new THREE.CompressedTexture([], 4, 4));
  bindKtx2Reader(() => ({ read: async () => texture(), dispose() {} }));
  let fences: 'pass' | 'wait' | 'refuse' = 'pass';
  let fence = { passed: true };
  let lost = false;
  const gl = {
    getParameter: () => 16384,
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer() {},
    texSubImage2D() {},
    isContextLost: () => lost,
    getError: () => 0,
    NO_ERROR: 0,
    fenceSync: () => (fences === 'refuse' ? null : (fence = { passed: fences === 'pass' })),
    clientWaitSync: (sync: typeof fence) => (sync.passed ? 1 : 0),
    TIMEOUT_EXPIRED: 0,
    ALREADY_SIGNALED: 1,
    deleteSync() {},
    flush() {},
  };
  const renderer = {
    initTexture: hold,
    getContext: () => gl,
    domElement: new EventTarget(),
    state: { bindTexture() {}, unbindTexture() {} },
    properties: { get: () => ({ __webglTexture: {} }) },
  } as object;
  const scene = new THREE.Scene();
  const broken = new Set<string>();
  let stopped = 0;
  const quality = banded === 'floating' ? 'mobile' : undefined;
  const load = (cancel?: AbortController) => {
    const fetchFn = (async (url: string) => {
      if (cancel && url.includes('regions/')) {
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
    const options = {
      renderer: renderer as THREE.WebGLRenderer,
      enableAtmosphere: false,
    };
    return runtime.loadWorld('current.json', {
      ...options,
      quality,
      signal: cancel?.signal,
    });
  };
  const world = await load();
  const initialLook = quality ?? world.world.quality.look;
  for (const tier of [undefined, 'ultra', 'mobile', 'ultra', initialLook] as const) {
    if (tier) world.setQuality(tier);
    const look = tier ?? initialLook;
    const limit = STOCK_QUALITY[look].residentMb << 20;
    const { residentLimit, dependencyLimit, shown } = world.stats();
    assert.deepEqual(
      [world.effectiveQuality.look, residentLimit, dependencyLimit],
      [look, limit, limit],
    );
    assert.ok(shown);
  }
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
  type Ops = Parameters<typeof world.applyEdits>[1];
  const edit = (ops: Ops, boxes?: Parameters<typeof world.applyEdits>[2]) =>
    world.applyEdits(world.revision, ops, boxes);
  const apply = (ops: Ops, msg?: string) => {
    const out = edit(ops);
    assert.ok('revision' in out, msg ?? JSON.stringify(out));
  };
  const restore = (snap: ReturnType<typeof world.save>) =>
    assert.ok('revision' in world.restore(world.revision, snap));
  if (banded === 'media') {
    await world.streamAround([0.5, 9, 0.5]);
    const sample = (y: number) => world.spatial.mediumAt([0.5, y, 0.5]);
    const prior = world.spatial.mediumAt([-0.5, 9, 0.5])!.medium;
    assert.equal(world.spatial.mediumAt([0.5, 9, 0.5], 0, prior)?.events[0]?.phase, 'stay');
    assert.deepEqual(
      [2, 4, 7.5, 9].map((y) => sample(y)?.medium?.id),
      ['lower', undefined, 'upper', 'fall'],
    );
    assert.deepEqual(edit([{ ...air, cell: [0, 0, 0] }]), {
      failure: 'unavailable',
    });
    assert.deepEqual(world.save(), empty);
    apply([{ ...place[0], cell: [0, 1, 0] }]);
    assert.equal(sample(1.5)?.state, 'dry');
    await world.streamAround([100000, 100000, 100000]);
    assert.equal(sample(9), undefined);
    await world.streamAround([0.5, 9, 0.5]);
    restore(empty);
    assert.equal(sample(1.5)?.medium?.id, 'lower');
    assert.equal(sample(9)?.medium?.effect, 'heat');
    stop();
    world.dispose();
    return;
  }
  if (typeof banded === 'string') {
    await world.streamAround([-15.5, 10, 0.5]);
    const pick = () => world.pickBlock([-15.5, 11.5, 0.5], [0, -2.5, 0]);
    const cap = pick();
    assert.equal(cap?.cell[1], 10);
    const sweep = () =>
      world.spatial.query({
        origin: [-15.5, 11.5, 0.5],
        probe: { kind: 'box', half: [0.1, 0.1, 0.1] },
        path: { kind: 'cast', direction: [0, -1, 0], travel: 0.8 },
        limit: 3,
      }).hits;
    assert.equal(sweep().length, 1);
    apply([{ ...air, cell: [-16, 8, 0] }]);
    const remaining = banded === 'contact' ? null : cap;
    assert.deepEqual(pick(), remaining);
    assert.equal(sweep().length, Number(!!remaining));
    const cut = world.save();
    restore(empty);
    assert.deepEqual(pick(), cap);
    restore(cut);
    assert.deepEqual(pick(), remaining);
    assert.equal(events, 3);
    stop();
    world.dispose();
    return;
  }
  assert.deepEqual(edit(place, [{ min: [-1, y, 0], max: [0, y + 1, 1] }]), {
    failure: 'obstructed',
  });
  assert.deepEqual(world.save(), empty);
  assert.deepEqual(edit(place), { revision: { ...initial, revision: 1 } });
  assert.deepEqual(world.applyEdits(initial, place), { failure: 'stale' });
  const changed = world.save();
  assert.equal(events, 1);
  assert.ok(world.heightAt(-1, 0)! > height);
  restore(empty);
  assert.equal(world.heightAt(-1, 0), height);
  restore(changed);
  assert.deepEqual(world.save(), changed);
  assert.equal(events, 3);
  assert.equal(world.stats().residentBytes, resident);
  stop();
  if (banded) {
    const panes = async (target: readonly [number, number, number] | null = [-1, y, 0]) => {
      if (target) assert.equal((await world.streamAround(target)).voxelProjectionError, undefined);
      let draws = 0;
      world.root.traverse((mesh) => {
        if (mesh instanceof THREE.Mesh && mesh.visible && mesh.material.name === 'voxel_pane')
          draws++;
      });
      return draws;
    };
    const baseline = await panes();
    const glass = { ...place[0], blockId: world.blockId('structure:glass')! };
    restore(empty);
    apply([glass]);
    const glazed = world.save();
    assert.equal(await panes(), baseline + 1);
    apply([{ ...glass, ...air }]);
    assert.equal(await panes(), baseline);
    restore(glazed);
    assert.equal(await panes(), baseline + 1);
    // An edit past the page reserve is drawn by one rebuild of the newest cut.
    const many = (n: number, block: typeof glass, at: (i: number) => [number, number, number]) =>
      Array.from({ length: n }, (_, i) => ({ ...block, cell: at(i) }));
    const stack = many(36, glass, (i) => [-8, 72 + 16 * i, 8]);
    for (const ends of [[32], [33], [33, 34, 35, 36]]) {
      restore(empty);
      ends.forEach((end, i) => apply(stack.slice(ends[i - 1] ?? 0, end)));
      assert.equal(await panes(), baseline + ends.at(-1)!);
    }
    // A cover that is loading takes the commits made meanwhile, and still arrives.
    restore(empty);
    apply(stack.slice(0, 33));
    let arrived = false;
    const coming = world.streamAround([-1, y, 0]).finally(() => (arrived = true));
    let made = 0;
    for (; !arrived && made < 600; made++) {
      apply([made % 2 ? { ...stack[34]!, ...air } : stack[34]!]);
      await new Promise((done) => setTimeout(done));
    }
    await coming;
    assert.ok(made < 600 && [33, 34].includes((await panes(null)) - baseline));
    assert.equal(await panes(), baseline + 33 + (made % 2));
    // A cover loading elsewhere leaves the shown one drawing its own edits.
    restore(empty);
    await panes();
    let landed = false;
    const away = world.streamAround([-1, y, 200]).finally(() => (landed = true));
    let [last, drawn, ticks] = [0, 0, 0];
    for (; !landed && ticks < 300; ticks++) {
      apply([ticks % 2 ? { ...glass, ...air } : glass]);
      await new Promise((done) => setTimeout(done, 4));
      const now = await panes(null);
      drawn += Number(now !== last);
      last = now;
    }
    await away;
    assert.ok(drawn * 8 > ticks, `${drawn} of ${ticks}`);
    // A rebuilt cover keeps only pages of unchanged input, a refused one none, and the
    // replaced pages are freed once the GPU passed the exchange.
    const pages = (of = world) => {
      const out: string[] = [];
      of.root.traverse((m) => {
        if (m instanceof THREE.Mesh && m.visible && m.material.name.startsWith('voxel_'))
          out.push([...m.position.toArray(), m.material.name, m.geometry.drawRange.count].join());
      });
      return out.sort();
    };
    restore(empty);
    await panes();
    const before = pages();
    apply([...stack.slice(0, 33), place[0]]);
    fences = 'refuse';
    assert.ok((await world.streamAround([-1, y, 0])).failed);
    assert.deepEqual(pages(), before);
    fences = 'wait';
    await world.streamAround([-1, y, 0]);
    const textures = held.size,
      rebuilt = pages();
    fences = 'pass';
    fence.passed = true;
    await new Promise((done) => setTimeout(done, 50));
    assert.ok(held.size < textures, 'replaced pages were freed before the fence');
    const fresh = await load();
    assert.ok('revision' in fresh.restore(fresh.revision, world.save()));
    // What an earlier place kept is no part of the comparison.
    await fresh.streamAround([-1, y, 200]);
    await fresh.streamAround([-1, y, 0]);
    assert.deepEqual(rebuilt, pages(fresh));
    fresh.dispose();
    // Near ground stays drawn through a turn, by the very meshes it had.
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 500);
    const look = async (yaw: number, pitch = 0) => {
      camera.position.set(-1, y + 2, 0);
      camera.rotation.set(pitch, yaw, 0, 'YXZ');
      camera.updateMatrixWorld(true);
      assert.equal((await world.streamAround(camera)).voxelProjectionError, undefined);
      const near = new Set<string>();
      world.root.traverse((m) => {
        const at = m.position.clone().addScalar(8).distanceTo(camera.position);
        if (m.visible && at < 40 && m instanceof THREE.Mesh)
          if (m.material.name === 'voxel_ground') near.add(m.uuid);
      });
      return near;
    };
    const ground = await look(0);
    assert.ok(ground.size);
    for (const [yaw, pitch] of [[Math.PI / 2], [0], [Math.PI], [0], [0, -1.5], [0]] as const)
      assert.ok(
        [...ground].every(Set.prototype.has, await look(yaw, pitch)),
        `turned ${yaw} ${pitch}`,
      );
    const inputs = () => {
      const out: string[] = [];
      world.root.traverse((m) => {
        if (!(m instanceof THREE.Mesh && m.visible && m.material.name.startsWith('voxel_'))) return;
        const shader = { uniforms: {}, vertexShader: '', fragmentShader: '' };
        m.material.onBeforeCompile(shader, renderer as THREE.WebGLRenderer);
        const { voxelRows, voxelLight } = shader.uniforms as Record<string, THREE.Uniform>;
        const hash = createHash('sha1');
        for (const { value } of [voxelRows!, voxelLight!]) hash.update(value.image.data);
        out.push([...m.position.toArray(), m.geometry.drawRange.count, hash.digest('hex')].join());
      });
      return out.sort();
    };
    const spatial = world.spatial as unknown as {
      retained: Map<string, unknown>;
      swap(keys: Set<string>, scope: AbortSignal): Promise<(accepted: boolean) => void>;
    };
    const beside = {
      ...stack[0]!,
      cell: [-7, 72, 8] as [number, number, number],
    };
    const gone = { ...beside, ...air };
    // A new cover of the committed state, prepared as a change of regions prepares it.
    const renew = () =>
      spatial.swap(new Set(spatial.retained.keys()), new AbortController().signal);
    const until = async (done: () => boolean) => {
      const end = Date.now() + 15000;
      while (!done()) {
        assert.ok(Date.now() < end, 'stalled');
        await new Promise(setImmediate);
      }
    };
    // `early` commits precede the new cover. `ground` is committed after its installation, and
    // the shown cover draws it while the new one is prepared. A `stream` commits on every step.
    const rows: {
      early?: Ops[];
      ground?: true;
      stream?: true;
      fail?: 'replay' | 'fence';
    }[] = [
      // The shown cover redraws a kept page between its comparison and publication.
      { early: [[beside], [gone]] },
      { ground: true, stream: true },
      { ground: true, fail: 'replay' },
      { ground: true, fail: 'fence' },
    ];
    for (const [i, { early, ground, stream, fail }] of rows.entries()) {
      HostedWorker.held = undefined;
      restore(empty);
      apply([stack[0]!]);
      await world.streamAround([-1, y, 0]);
      // Every page as a new cover builds it, so the next one keeps them.
      if (early) (await renew())(true);
      const base = inputs();
      const held: (() => void)[] = (HostedWorker.held = []);
      early?.forEach((ops) => apply(ops));
      const installs = HostedWorker.installs;
      let commit: ((accepted: boolean) => void) | undefined;
      let failure: unknown;
      void renew().then(
        (publish) => (commit = publish),
        (error) => (failure = error),
      );
      await until(() => HostedWorker.installs > installs);
      if (ground) apply(place);
      // A queue for the shown cover, which holds it once the new one is ready.
      if (stream) apply([beside]);
      // The shown cover draws the oldest commit it has not drawn.
      await until(() => held.length > 0);
      held.shift()!();
      await until(() => inputs().join() !== base.join());
      const drawn = inputs().filter((page) => !base.includes(page));
      const edited = () =>
        !ground ||
        (drawn.every((page) => inputs().includes(page)) && world.heightAt(-1, 0)! > height);
      let steps = 0;
      const step = async () => {
        assert.ok(++steps < 200, `scenario ${i}: the new cover never arrived`);
        if (stream) apply([steps % 2 ? beside : gone]);
        const upload = gl.texSubImage2D;
        if (fail === 'replay')
          gl.texSubImage2D = () => {
            throw new Error('upload refused');
          };
        held.shift()!();
        await until(() => !!commit || !!failure || held.length > 0);
        gl.texSubImage2D = upload;
      };
      await until(() => !!commit || !!failure || held.length > 0);
      while (!commit && !failure) await step();
      if (fail === 'fence') {
        apply([beside]);
        fences = 'refuse';
        assert.throws(() => commit!(true));
        fences = 'pass';
      } else if (commit) commit(true);
      assert.equal(!!failure, fail === 'replay', `scenario ${i}`);
      // No frame from the swap on goes back behind what the screen had.
      assert.ok(edited(), `scenario ${i} swapped`);
      if (!ground) assert.deepEqual(inputs(), base, `scenario ${i}`);
      // A refused cover leaves the shown one drawing its queue.
      if (fail === 'replay') apply([beside]);
      // The replay ends with the shown cover drawing what a new cover of this state draws.
      let idle = false;
      void world.streamAround([-1, y, 0]).then(() => (idle = true));
      await until(() => {
        assert.ok(edited(), `scenario ${i} replaying`);
        held.splice(0).forEach((run) => run());
        return idle;
      });
      HostedWorker.held = undefined;
      const replayed = inputs();
      if (early) continue;
      (await renew())(true);
      assert.deepEqual(inputs(), replayed, `scenario ${i} settled`);
    }
    // A cancelled or shown cover takes no later commit from the one it was to replace.
    const proto = VoxelRuntime.prototype as unknown as {
      open(previous?: { followers: Set<object> }): unknown;
      follow(...commit: unknown[]): void;
    };
    const { open, follow } = proto;
    let leader: { followers: Set<object> } | undefined,
      passed = 0;
    proto.open = function (previous) {
      leader = previous ?? leader;
      return open.call(this, previous);
    };
    proto.follow = function (...commit) {
      passed++;
      follow.apply(this, commit);
    };
    for (const [i, accepted] of [false, false, false, true].entries()) {
      const publish = await renew();
      passed = 0;
      apply([i % 2 ? gone : beside]);
      assert.equal(passed, 1, `cover ${i}`);
      publish(accepted);
      assert.equal(leader!.followers.size, 0, `cover ${i}`);
    }
    Object.assign(proto, { open, follow });
    restore(changed);
    world.setTimeStage('night');
    const lamp = world.getActiveNightLights().find((l) => l.id.includes('lamps'))!;
    const [lx, ly, lz] = lamp.position;
    await world.streamAround(lamp.position);
    world.setTimeStage('noon');
    const covered = () => world.getActiveSubterraneanLights().some((l) => l.id === lamp.id);
    assert.equal(covered(), false);
    const roof = {
      ...place[0],
      cell: [Math.floor(lx), Math.ceil(ly) + 2, Math.floor(lz)] as const,
    };
    apply([roof]);
    await world.streamAround(lamp.position);
    assert.equal(covered(), true);
    restore(changed);
    await world.streamAround(lamp.position);
    assert.equal(covered(), false);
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
          apply([{ ...air, cell, blockId }], cell.join());
        restore(empty);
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
    apply(pit);
    check(2);
    const dug = world.save();
    await world.streamAround([100000, 100000, 100000]);
    assert.equal(world.heightAt(0.5, 56.5), undefined);
    assert.equal(world.isWalkableAt(0.5, 56.5), undefined);
    assert.equal(world.sampleVerticalSpanAt(0.5, 56.5, 8), undefined);
    await world.streamAround([0.5, 8, 56.5]);
    check(2);
    restore(empty);
    check(6);
    for (const op of pit) apply([op]);
    check(2);
    apply([{ ...dig(4), blockId: world.blockId(rock)! }]);
    check(5);
    restore(dug);
    check(2);
    const below = Array.from({ length: 37 }, (_, i) => dig(1 - i));
    await world.streamAround([0.5, -24, 56.5]);
    apply(below);
    check();
    restore(empty);
    await world.streamAround([0.5, 8, 0.5]);
    apply([{ ...air, cell: [0, -1, 0] }]);
    check(0.5, 0.5);
    restore(empty);
    const high = [0.5, 68, 0.5] as const;
    const shelf = [-1, 0].map((x) => ({ ...glass, cell: [x, 64, 0] as const }));
    await world.streamAround([100000, 100000, 100000]);
    const count = await panes(high);
    assert.deepEqual(edit(shelf, [{ min: [0, 64, 0], max: [1, 65, 1] }]), {
      failure: 'obstructed',
    });
    assert.equal(await panes(high), count);
    apply(shelf);
    assert.equal(await panes(high), count + 2);
    const built = world.save();
    restore(empty);
    assert.equal(await panes(high), count);
    restore(built);
    await world.streamAround([100000, 100000, 100000]);
    assert.equal(await panes(high), count + 2);
    assert.deepEqual(world.save(), built);
    restore(empty);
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
  // Replaced pages that still wait for their fence leave with the world.
  fences = 'wait';
  void world.streamAround([100000, 100000, 100000]).catch(() => {});
  while (fence.passed) await new Promise(setImmediate);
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
/** Two houses on a slope. The course below their floors ends at ticks 19 and 16. */
export const slopeHalls = () =>
  rw.openWorld({
    'a/w.ashfox': COMPACT.replace('count = 1', 'count = 2').replace(/populate lamps[^}]+}/, ''),
    'a/kit.ashfox': `ashfox 1 module kit { import "std/world/surface/terrain" as ground;
        export terrain coast { base = 20m; relief = 28m; sea = 0m; top = ground.GrassTopSurface;
          rock = ground.AlpineRockSurface; rock_slope = 0.5; soil = ground.DirtSurface; soil_depth = 1m; }
        export surface gravel { layer a { block = ground.BeachSandSurface; weight = 1; } }
        export structure hall = "./house.ashfox" { plinth = 6b; foundation = gravel; vines = []; } ${rw.STREETS} }`,
    'a/house.ashfox': `ashfox 1 structure house { import "std/structure/block/solids" as s;
        import "std/structure/block/shapes" as shapes; size = (7b,7b,7b); origin_y = -1b;
        palette { p = s.block_oak_planks; door = shapes.block_oak_door(facing = south, half = lower, hinge = left, open = false); }
        box { from = (0b,-1b,0b); to = (6b,-1b,6b); block = p; }
        floor ground { at = 0b; height = 5b;
          room hall { from = (0b,0b); size = (7b,7b); kind = hall; wall = p; floor = p; ceiling = p; interior { dna { arch = rustic; } } }
          facade hall.south { door { at = center; size = (1b,2b); block = door; hinge = left; } } }
        anchor gate : std.entry { at = (3b,1b,6b); normal = south; } }`,
  });
export const propCache = regionalCache(createDiskCache('.', 'memory', { noCache: true }));
const cachedPropModels = new Map<string, Promise<delivery.RegionalModel>>();
const loadPropModel = (file: string, object: Parameters<typeof regionalModel>[1]) => {
  let model = cachedPropModels.get(file);
  if (!model) cachedPropModels.set(file, (model = regionalModel(propCache, object, false)));
  return model;
};

const buildWorld = (source: string, kit: string, objectOf: regional.RegionalInput['objectOf']) => {
  const { resolve, scope } = getBase();
  const pack = load('a/kit.ashfox', kit).pack!;
  const { draft } = wi.parseWorldIntent(source, 'a/world.ashfox');
  const plants = load(ground.replace('surface/terrain', 'block/vegetation')).pack!;
  const { intent } = wi.resolveWorldIntent(draft!, [pack.module, plants.module], resolve);
  const input = { intent: intent!, packs: [pack, plants, load(ground).pack!], objectOf };
  const planned = regional.planRegionalWorld(input);
  assert.ok(planned.ok, planned.ok ? '' : planned.error.message);
  const { plan } = planned;
  const scene = resolveScene(input, plan);
  const sourceWorld = getSourceWorld();
  const blocks = regionalBlockModels(
    { name: sourceWorld.intent.name, cue: sourceWorld.cue },
    sourceWorld.compile,
    loadPropModel,
  );
  const world = {
    input,
    plan,
    surfaces: { records: scope.records },
    scene,
    revision: 'test',
    ...kinds,
    ...blocks,
  };
  return { pack, input, plan, scene, world };
};
const cachedWorlds = new Map<string, ReturnType<typeof buildWorld>>();
export const deliveryWorld = (
  source = WORLD,
  kit = KIT,
  objectOf?: regional.RegionalInput['objectOf'],
) => {
  if (objectOf) return buildWorld(source, kit, objectOf);
  const key = `${source}\0${kit}`;
  let hit = cachedWorlds.get(key);
  if (!hit) cachedWorlds.set(key, (hit = buildWorld(source, kit, () => post)));
  return hit;
};
export const tileSection = (pack: Buffer, tile: spec.RegionalTileRecord, key: string) => {
  const { offset, length } = tile.sections[key]!;
  return pack.subarray(offset, offset + length);
};
export const placementsOf = (directory: string, tile: spec.RegionalTileRecord) => {
  if (!tile.sections.placements) return [] as spec.RegionalPlacement[];
  const listed = tileSection(readFileSync(join(directory, tile.pack.path)), tile, 'placements');
  return JSON.parse(listed.toString() || '[]') as spec.RegionalPlacement[];
};
export const readIndex = (directory: string) => {
  const text = readFileSync(join(directory, spec.REGIONAL_INDEX_FILE), 'utf8');
  return { text, ...spec.readRegionalIndex(text) };
};
export const listFiles = (root: string) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((name) =>
    statSync(join(root, name)).isFile(),
  );
export const ready = () => Promise.all([waitForMeshoptEncoder(), glbDecoderReady]);
