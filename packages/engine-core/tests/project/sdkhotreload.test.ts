import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { generateRuntimeSdk, type SdkManifestInput } from '../../src';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

const MANIFEST: SdkManifestInput = {
  assets: [{ id: 'prop.lantern', kind: 'model', model: 'models/lantern.glb' }],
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

interface Runtime {
  spawn(id: string): Promise<{ dispose(): void }>;
  enableHotReload(opts?: Record<string, unknown>): HotReloadHandle;
  dispose(): void;
}

const loadSdk = (): { createAshfoxRuntime: (opts: Record<string, unknown>) => Runtime } => {
  const source = generateRuntimeSdk('three', MANIFEST)[0]!.content;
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
  let loadCount = 0;
  const loader = {
    setMeshoptDecoder: () => loader,
    loadAsync: async () => {
      loadCount += 1;
      return { scene: new THREE.Group(), animations: [] };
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
      return new Response(JSON.stringify(MANIFEST), { status: 200 });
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
    manifest: MANIFEST,
    loader,
    fetchFn,
  });

  await runtime.spawn('prop.lantern');
  await runtime.spawn('prop.lantern');
  assert.equal(loadCount, 1);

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

  // Cache was invalidated so next spawn re-fetches manifest and GLB.
  await runtime.spawn('prop.lantern');
  assert.equal(loadCount, 2);
  assert.equal(manifestFetches, 1);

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

  // dispose() closes EventSource and removes all listeners without leaks.
  runtime.dispose();
  assert.equal(sources[0]!.closed, true);
  assert.equal(sources[0]!.listeners.get('message')?.size ?? 0, 0);
  assert.equal(sources[0]!.listeners.get('error')?.size ?? 0, 0);
  assert.equal(await handle.refresh(), null);
  assert.throws(() => runtime.enableHotReload({ EventSourceCtor: FakeEventSource }), /disposed/);
  console.log('ashfox SDK hot-reload Three.js runtime tests ok');
};

const pending = run();
(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(pending);
