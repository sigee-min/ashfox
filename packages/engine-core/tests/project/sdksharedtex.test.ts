import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import {
  compileWorld,
  generateRuntimeSdk,
  parseWorldSource,
  type SdkManifestInput,
} from '../../src';
import { buildWorldGltfBundle } from '../../src/export/targets/gltf/world/worldGltf';

// Every terrain chunk references the same atlas PNGs by URI. The generated web runtime
// must decode and upload each atlas once, not once per chunk, and keep it alive until
// the last chunk that uses it is released.

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const repoRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
const BASE = 'assets/vale/';

const WORLD_SOURCE = `ashfox 1
world shared_vale {
  terrain { size = 128u; chunk_size = 64u; streaming = true; sea_level = 0; seed = 5; }
  region middle { landform = basin; at = (0, 0); radius = 60; elevation = 24; climate = temperate; blend = 12; }
}`;

interface ChunkHandle {
  readonly lod?: THREE.LOD;
}
interface WorldHandle {
  loadChunk(cx: number, cz: number): Promise<ChunkHandle | undefined>;
  unloadChunk(cx: number, cz: number): boolean;
  dispose(): void;
}
interface Runtime {
  loadWorld(id: string): Promise<WorldHandle>;
  dispose(): void;
}

const loadSdk = (manifest: SdkManifestInput) => {
  const source = generateRuntimeSdk('three', manifest)[0]!.content;
  const js = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} as Record<string, unknown> };
  new Function('exports', 'require', 'module', js)(mod.exports, repoRequire, mod);
  return mod.exports.createAshfoxRuntime as (opts: Record<string, unknown>) => Runtime;
};

const terrainMaterial = (chunk: ChunkHandle | undefined): THREE.MeshStandardMaterial => {
  let found: THREE.MeshStandardMaterial | undefined;
  chunk?.lod?.traverse((obj) => {
    const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
    if (!found && (obj as THREE.Mesh).isMesh && mat?.map) found = mat;
  });
  assert.ok(found, 'chunk must carry a textured terrain material');
  return found;
};

const run = async (): Promise<void> => {
  const g = globalThis as { self?: unknown };
  if (g.self === undefined) g.self = globalThis;
  const bundle = buildWorldGltfBundle(
    compileWorld(parseWorldSource(WORLD_SOURCE, 'shared_vale.ashfox')),
  );
  assert.ok(bundle.textures.length >= 3, 'world bundle must ship shared atlas images');
  const files = new Map<string, Uint8Array | string>([
    [`${BASE}shared_vale.world.json`, bundle.manifestJson],
    [`${BASE}world_horizon.glb`, bundle.horizonGlbBytes],
  ]);
  if (bundle.canopyGlbBytes) files.set(`${BASE}world_canopy.glb`, bundle.canopyGlbBytes);
  for (const ch of bundle.chunks) files.set(`${BASE}${ch.glbPath}`, ch.glbBytes);

  const imageLoads: string[] = [];
  const disposed = new Map<THREE.Texture, number>();
  const manager = new THREE.LoadingManager();
  manager.addHandler(/(\.png$)|(^blob:)/i, {
    load: (url: string, onLoad: (tex: THREE.Texture) => void) => {
      imageLoads.push(url);
      const tex = new THREE.Texture();
      tex.addEventListener('dispose', () => disposed.set(tex, (disposed.get(tex) ?? 0) + 1));
      onLoad(tex);
    },
  } as unknown as THREE.Loader);
  const { GLTFLoader } = repoRequire('three/examples/jsm/loaders/GLTFLoader.js') as {
    GLTFLoader: new (m: THREE.LoadingManager) => {
      parseAsync(data: ArrayBuffer, path: string): Promise<unknown>;
      register(cb: unknown): unknown;
      setMeshoptDecoder(d: unknown): unknown;
    };
  };
  const real = new GLTFLoader(manager);
  const loader = {
    loadAsync: (url: string) => {
      const bytes = files.get(url);
      assert.ok(bytes instanceof Uint8Array, `unexpected glb load: ${url}`);
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return real.parseAsync(copy as ArrayBuffer, url.slice(0, url.lastIndexOf('/') + 1));
    },
    register: (cb: unknown) => real.register(cb),
    setMeshoptDecoder: (d: unknown) => real.setMeshoptDecoder(d),
  };
  const fetchFn = async (url: string): Promise<Response> => {
    const val = files.get(url);
    if (val === undefined) return new Response(null, { status: 404 });
    return new Response(typeof val === 'string' ? val : Buffer.from(val), { status: 200 });
  };
  const manifest: SdkManifestInput = {
    assets: [
      {
        id: 'world.vale',
        kind: 'world',
        path: `${BASE}shared_vale.world.json`,
        meta: `${BASE}shared_vale.world.json`,
        model: `${BASE}world_horizon.glb`,
      },
    ],
  };
  const createAshfoxRuntime = loadSdk(manifest);
  const runtime = createAshfoxRuntime({ scene: new THREE.Scene(), manifest, loader, fetchFn });
  const world = await runtime.loadWorld('world.vale');
  const [a, b] = bundle.chunks;
  assert.ok(a && b, 'world must stream at least two chunks');
  const first = terrainMaterial(await world.loadChunk(a.cx, a.cz));
  const second = terrainMaterial(await world.loadChunk(b.cx, b.cz));

  assert.equal(first.map, second.map, 'base atlas must be one texture across chunks');
  assert.equal(first.normalMap, second.normalMap, 'normal atlas must be one texture');
  assert.equal(first.metalnessMap, second.metalnessMap, 'MR atlas must be one texture');
  assert.equal(first.roughnessMap, second.roughnessMap, 'MR atlas must be one texture');
  assert.ok(first.normalMap && first.metalnessMap, 'chunk must carry normal and MR atlases');
  const atlases = [first.map!, first.normalMap, first.metalnessMap];
  assert.equal(new Set(imageLoads).size, imageLoads.length, `atlas decoded twice: ${imageLoads}`);
  assert.equal(first.map!.flipY, false, 'glTF textures keep flipY = false');

  assert.equal(world.unloadChunk(a.cx, a.cz), true);
  await new Promise((r) => setTimeout(r, 0));
  for (const tex of atlases) {
    assert.equal(disposed.get(tex), undefined, 'atlas still used by a loaded chunk');
  }
  world.dispose();
  runtime.dispose();
  await new Promise((r) => setTimeout(r, 0));
  for (const tex of atlases) {
    assert.equal(disposed.get(tex), 1, 'atlas disposed once with its last chunk');
  }
};

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(run());
