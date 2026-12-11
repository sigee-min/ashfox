import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk } from '../../src';
import { dryWorld, gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const MANIFEST: RuntimeManifestFixture = {
  assets: [
    { id: 'prop.lantern', kind: 'model', model: 'models/lantern.glb' },
    {
      id: 'sfx.ping',
      kind: 'sound',
      codec: 'wav',
      variants: [
        {
          id: 'a',
          file: 'audio/ping.wav',
          durationSeconds: 0.2,
          sampleRate: 48000,
          channels: 1,
          frames: 9600,
          playback: { kind: 'oneshot' },
          stream: false,
        },
      ],
    },
  ],
};

interface HotReloadEvent {
  type: string;
  assetId: string;
  kind: string;
  url: string;
  hash: string;
  timestamp: number;
}

interface HotReloadHandle {
  close(): void;
  refresh(): Promise<HotReloadEvent | null>;
}

interface Actor {
  play(clip: string): unknown;
  update(dt: number): void;
  dispose(): void;
}

interface Runtime {
  spawn(id: string, opts: { world: typeof dryWorld }): Promise<Actor>;
  spawnInstanced(id: string, count: number): Promise<{ dispose(): void }>;
  enableHotReload(opts?: Record<string, unknown>): HotReloadHandle;
  dispose(): void;
}

const makeFakeAudio = () => {
  let decodes = 0;
  const param = () => ({
    value: 0,
    setTargetAtTime() {},
    setValueAtTime() {},
    linearRampToValueAtTime() {},
  });
  const node = () => ({ connect: (n: unknown) => n, disconnect() {} });
  const context = {
    currentTime: 0,
    createGain: () => ({ ...node(), gain: param() }),
    createPanner: () => ({
      ...node(),
      positionX: param(),
      positionY: param(),
      positionZ: param(),
      orientationX: param(),
      orientationY: param(),
      orientationZ: param(),
    }),
    createBufferSource: () => ({
      ...node(),
      onended: null,
      start() {},
      stop() {},
      detune: param(),
      playbackRate: param(),
    }),
  };
  return {
    getDecodes: () => decodes,
    listener: { context, getInput: () => node(), timeDelta: 0 },
    decodeAudio: async () => ((decodes += 1), { duration: 0.2 }),
  };
};

const loadSdk = (): { createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime } => {
  const source = generateRuntimeSdk(
    'three',
    MANIFEST.assets.map((asset) => asset.id),
  )[0]!.content;
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(
    mod.exports,
    createRequire(path.join(REPO_ROOT, 'package.json')),
    mod,
  );
  return mod.exports as { createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime };
};

const run = async (): Promise<void> => {
  const sdk = loadSdk();
  const audio = makeFakeAudio();
  let loadCount = 0;
  let geoDisposes = 0;
  let matDisposes = 0;
  const loader = {
    setMeshoptDecoder: () => loader,
    loadAsync: async () => {
      loadCount += 1;
      const geo = new THREE.BoxGeometry();
      const origGeoDispose = geo.dispose.bind(geo);
      geo.dispose = () => {
        geoDisposes += 1;
        origGeoDispose();
      };
      const mat = new THREE.MeshStandardMaterial();
      const origMatDispose = mat.dispose.bind(mat);
      mat.dispose = () => {
        matDisposes += 1;
        origMatDispose();
      };
      const scene = new THREE.Group();
      scene.add(new THREE.Mesh(geo, mat));
      const clip = new THREE.AnimationClip('cue', 1, []);
      clip.userData = { ashfoxCues: [{ kind: 'sound', time: 0.05, name: 'sfx.ping' }] };
      return { scene, animations: [clip] };
    },
  };
  let latestPayload: HotReloadEvent | null = null;
  let manifestFetches = 0;
  const fetchFn = async (url: string) => {
    if (url.endsWith('/events/latest.json') && latestPayload) {
      return new Response(JSON.stringify(latestPayload), { status: 200 });
    }
    if (url.endsWith('/assets.json')) {
      manifestFetches += 1;
      return new Response(JSON.stringify(gameWireFixture(MANIFEST.assets)), { status: 200 });
    }
    if (url.endsWith('/ping.wav')) {
      return new Response(new Uint8Array(8), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  };

  class FakeEventSource {
    readonly url: string;
    closed = false;
    listeners = new Map<string, Set<(ev: { data?: string }) => void>>();
    constructor(url: string) {
      this.url = url;
      sources.push(this);
    }
    addEventListener(type: string, cb: (ev: { data?: string }) => void) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(cb);
      this.listeners.set(type, set);
    }
    removeEventListener(type: string, cb: (ev: { data?: string }) => void) {
      this.listeners.get(type)?.delete(cb);
    }
    emit(type: string, ev: { data?: string }) {
      for (const cb of this.listeners.get(type) ?? []) cb(ev);
    }
    close() {
      this.closed = true;
    }
  }
  const sources: FakeEventSource[] = [];

  const runtime = sdk.createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: 'http://127.0.0.1:4173/dist/game/assets.json',
    manifest: gameWireFixture(MANIFEST.assets),
    loader,
    fetchFn,
    audioListener: audio.listener,
    decodeAudio: audio.decodeAudio,
  });

  const actor1 = await runtime.spawn('prop.lantern', { world: dryWorld });
  await runtime.spawn('prop.lantern', { world: dryWorld });
  assert.equal(loadCount, 1);
  actor1.play('cue');
  actor1.update(0.1);
  await new Promise((r) => setTimeout(r, 5));
  actor1.play('cue');
  actor1.update(0.1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(audio.getDecodes(), 1);

  const received: HotReloadEvent[] = [];
  const handle = runtime.enableHotReload({
    EventSourceCtor: FakeEventSource,
    onAssetUpdated: (ev: HotReloadEvent) => received.push(ev),
  });
  assert.equal(sources.length, 1);
  assert.equal(sources[0]!.url, 'http://127.0.0.1:4173/events');

  const ev1: HotReloadEvent = {
    type: 'asset_updated',
    assetId: 'prop.lantern',
    kind: 'model',
    url: '/dist/game/models/lantern.glb',
    hash: 'hash-1',
    timestamp: 1000,
  };
  sources[0]!.emit('message', { data: JSON.stringify(ev1) });
  // Duplicate hash is deduplicated.
  sources[0]!.emit('message', { data: JSON.stringify(ev1) });
  assert.equal(received.length, 1);
  assert.equal(received[0]!.hash, 'hash-1');

  // Cache was invalidated so next spawn re-fetches manifest, GLB, and decoded audio.
  const actor2 = await runtime.spawn('prop.lantern', { world: dryWorld });
  const group2 = await runtime.spawnInstanced('prop.lantern', 2);
  assert.equal(loadCount, 2);
  assert.equal(manifestFetches, 1);
  actor2.play('cue');
  actor2.update(0.1);
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(audio.getDecodes(), 2);
  assert.equal(geoDisposes, 0);

  // Disposing actor1 does not free gen-1 until ALL gen-1 actors are disposed, OR wait:
  // actor1's peer from gen-1 was spawned above without saving ref, so let's keep runtime.dispose() freeing it,
  // while gen-2 is reclaimed when actor2 + group2 dispose after hash-2!
  // refresh() consumes /events/latest.json cleanly.
  latestPayload = {
    type: 'asset_updated',
    assetId: 'prop.lantern',
    kind: 'model',
    url: '/dist/game/models/lantern.glb',
    hash: 'hash-2',
    timestamp: 2000,
  };
  const refreshed = await handle.refresh();
  assert.equal(refreshed?.hash, 'hash-2');
  assert.equal(received.length, 2);

  actor2.dispose();
  assert.equal(geoDisposes, 0);
  group2.dispose();
  assert.equal(geoDisposes, 1);
  assert.equal(matDisposes, 1);

  // SSE reconnection ('open' or server 'ready') pulls missed edits from /events/latest.json.
  latestPayload = { ...latestPayload, hash: 'hash-3', timestamp: 3000 };
  sources[0]!.emit('open', {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(received.length, 3);
  assert.equal(received[2]!.hash, 'hash-3');

  latestPayload = { ...latestPayload, hash: 'hash-4', timestamp: 4000 };
  sources[0]!.emit('message', { data: JSON.stringify({ kind: 'ready', revision: 4 }) });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(received.length, 4);
  assert.equal(received[3]!.hash, 'hash-4');

  // dispose() closes EventSource and removes all listeners without leaks.
  runtime.dispose();
  assert.equal(geoDisposes, 2);
  assert.equal(sources[0]!.closed, true);
  assert.equal(sources[0]!.listeners.get('open')?.size ?? 0, 0);
  assert.equal(sources[0]!.listeners.get('message')?.size ?? 0, 0);
  assert.equal(sources[0]!.listeners.get('error')?.size ?? 0, 0);
  assert.equal(await handle.refresh(), null);
  assert.throws(() => runtime.enableHotReload({ EventSourceCtor: FakeEventSource }), /disposed/);

  // Deferred load invalidated while in-flight must not reclaim template before pending spawn retains it.
  let deferredDisposes = 0;
  let releaseLoad!: (gltf: { scene: THREE.Group; animations: THREE.AnimationClip[] }) => void;
  const deferredRuntime = sdk.createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: 'http://127.0.0.1:4173/dist/game/assets.json',
    manifest: gameWireFixture(MANIFEST.assets),
    loader: {
      loadAsync: () =>
        new Promise((resolve) => {
          releaseLoad = resolve;
        }),
    },
    fetchFn,
  });
  const deferredHandle = deferredRuntime.enableHotReload({ EventSourceCtor: FakeEventSource });
  const pendingActor = deferredRuntime.spawn('prop.lantern', { world: dryWorld });
  await new Promise((r) => setTimeout(r, 5));
  sources[1]!.emit('message', { data: JSON.stringify({ ...ev1, hash: 'hash-inflight' }) });
  const defGeo = new THREE.BoxGeometry();
  const origDefDispose = defGeo.dispose.bind(defGeo);
  defGeo.dispose = () => {
    deferredDisposes += 1;
    origDefDispose();
  };
  const defScene = new THREE.Group();
  defScene.add(new THREE.Mesh(defGeo, new THREE.MeshStandardMaterial()));
  releaseLoad({ scene: defScene, animations: [] });
  const liveDeferred = await pendingActor;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(deferredDisposes, 0);
  liveDeferred.dispose();
  assert.equal(deferredDisposes, 1);
  deferredHandle.close();
  deferredRuntime.dispose();

  // Cached resolved template released -> re-acquired -> invalidated before await must stay live until released.
  let cachedDisposes = 0;
  const cachedRuntime = sdk.createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifestUrl: 'http://127.0.0.1:4173/dist/game/assets.json',
    manifest: gameWireFixture(MANIFEST.assets),
    loader: {
      loadAsync: async () => {
        const g = new THREE.BoxGeometry();
        const orig = g.dispose.bind(g);
        g.dispose = () => {
          cachedDisposes += 1;
          orig();
        };
        const sc = new THREE.Group();
        sc.add(new THREE.Mesh(g, new THREE.MeshStandardMaterial()));
        return { scene: sc, animations: [] };
      },
    },
    fetchFn,
  });
  const cachedHandle = cachedRuntime.enableHotReload({ EventSourceCtor: FakeEventSource });
  const c1 = await cachedRuntime.spawn('prop.lantern', { world: dryWorld });
  c1.dispose();
  const c2Promise = cachedRuntime.spawn('prop.lantern', { world: dryWorld });
  await Promise.resolve();
  await Promise.resolve();
  sources[2]!.emit('message', { data: JSON.stringify({ ...ev1, hash: 'hash-cached-race' }) });
  const c2 = await c2Promise;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(cachedDisposes, 0);
  c2.dispose();
  assert.equal(cachedDisposes, 1);
  cachedHandle.close();
  cachedRuntime.dispose();

  // Unity & Godot generated SDKs destroy pooled audio/VFX returned after Dispose()/dispose()
  const csRuntime =
    generateRuntimeSdk('unity').find((f) => f.fileName === 'AshfoxRuntime.cs')?.content ?? '';
  assert.match(csRuntime, /if \(_disposed\) \{ Destroy\(source\.gameObject\); return; \}/);
  assert.match(csRuntime, /if \(_disposed\) \{ Destroy\(instance\); return; \}/);
  const gdRuntime =
    generateRuntimeSdk('godot').find((f) => f.fileName === 'ashfox_runtime.gd')?.content ?? '';
  assert.match(gdRuntime, /func dispose\(\)[\s\S]*_disposed = true/);
  assert.match(gdRuntime, /func recycle_vfx[\s\S]*if _disposed:\n\t\tinstance\.queue_free\(\)/);

  console.log('ashfox SDK hot-reload Three.js runtime tests ok');
};

const pending = run();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
