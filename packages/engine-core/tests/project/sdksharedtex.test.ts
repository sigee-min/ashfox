import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { generateRuntimeSdk, parseWorldSource } from '../../src';
import { decodePngBytesRgba } from '../../src/audit/raster/pngDecode';
import {
  buildWorldGltfBundle,
  type WorldChunkArtifact,
} from '../../src/export/targets/gltf/world/worldGltf';

import { registerHeadlessImageSource } from '../../../render-core/src/headlessImage';
import { createLodController } from '../../../render-core/src/lodController';
import { registerSharedTextures } from '../../../../packages/library/sdk/three/adapters/v185';
import { gameWireFixture, type RuntimeManifestFixture } from '../support/gamewire';
import { compileWithStdLook } from '../support/look';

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

const loadSdk = (manifest: RuntimeManifestFixture) => {
  const source = generateRuntimeSdk(
    'three',
    manifest.assets.map((asset) => asset.id),
  )[0]!.content;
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

const terrainMaterial = (root: THREE.Object3D | undefined): THREE.MeshStandardMaterial => {
  let found: THREE.MeshStandardMaterial | undefined;
  root?.traverse((obj) => {
    const mat = (obj as THREE.Mesh).material as THREE.MeshStandardMaterial | undefined;
    if (!found && (obj as THREE.Mesh).isMesh && mat?.map) found = mat;
  });
  assert.ok(found, 'chunk must carry a textured terrain material');
  return found;
};

const normTexOf = (mat: THREE.MeshStandardMaterial): THREE.Texture | undefined =>
  mat.normalMap ??
  (mat.userData as { __ashfoxNormalTex?: THREE.Texture } | undefined)?.__ashfoxNormalTex;

const verifyRenderCoreNormals = async (
  manager: THREE.LoadingManager,
  chunks: readonly WorldChunkArtifact[],
): Promise<void> => {
  const decoder =
    (
      MeshoptModule as {
        MeshoptDecoder?: Parameters<GLTFLoader['setMeshoptDecoder']>[0] & {
          ready?: Promise<void>;
        };
      }
    ).MeshoptDecoder ?? null;
  await decoder?.ready;
  const rcLoader = registerSharedTextures(
    registerHeadlessImageSource(new GLTFLoader(manager)).setMeshoptDecoder(decoder),
  );
  const parseChunk = ({ glbBytes: bytes, glbPath }: WorldChunkArtifact) =>
    rcLoader.parseAsync(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
      `${BASE}${path.posix.dirname(glbPath)}/`,
    );
  const rcFirst = await parseChunk(chunks[0]!);
  const rcSecond = await parseChunk(chunks[1]!);
  const rcNormA = normTexOf(terrainMaterial(rcFirst.scene));
  const rcNormB = normTexOf(terrainMaterial(rcSecond.scene));
  assert.ok(rcNormA && rcNormA === rcNormB, 'render-core must attach and share __ashfoxNormalTex');
};

const verifyNestedTierStats = (): void => {
  const fakeWorld = new THREE.Group();
  fakeWorld.userData.worldMeta = { size: 64 };
  const chunkNode = new THREE.Group();
  chunkNode.name = 'c_0_0';
  const lod0Root = new THREE.Group();
  lod0Root.userData.ashfoxTier = 0;
  const nestedScatter = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicMaterial(),
  );
  nestedScatter.name = 'inst_oak_LOD0';
  nestedScatter.userData.ashfoxTier = 0;
  lod0Root.add(nestedScatter);
  const lod1Root = new THREE.Group();
  lod1Root.userData.ashfoxTier = 1;
  lod1Root.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
  chunkNode.add(lod0Root, lod1Root);
  fakeWorld.add(chunkNode);
  const lodCtrl = createLodController();
  lodCtrl.attachModel(
    fakeWorld,
    new THREE.Box3(new THREE.Vector3(-8, 0, -8), new THREE.Vector3(8, 8, 8)),
  );
  lodCtrl.update(new THREE.Vector3(0, 1, 0));
  assert.equal(lodCtrl.getState().triangles, 12, 'nested scatter must not double-count tris');
  lodCtrl.reset();
};

const run = async (): Promise<void> => {
  const selfBefore = Object.getOwnPropertyDescriptor(globalThis, 'self');
  const bundle = buildWorldGltfBundle(
    compileWithStdLook(parseWorldSource(WORLD_SOURCE, 'shared_vale.ashfox')),
  );
  assert.ok(bundle.textures.length >= 3, 'world bundle must ship shared atlas images');
  const files = new Map<string, Uint8Array | string>([
    [`${BASE}shared_vale.world.json`, bundle.manifestJson],
    [`${BASE}world_horizon.glb`, bundle.horizonGlbBytes],
  ]);
  if (bundle.canopyGlbBytes) files.set(`${BASE}world_canopy.glb`, bundle.canopyGlbBytes);
  for (const ch of bundle.chunks) files.set(`${BASE}${ch.glbPath}`, ch.glbBytes);
  for (const texture of bundle.textures) files.set(`${BASE}${texture.path}`, texture.bytes);

  const imageLoads: string[] = [];
  const disposed = new Map<THREE.Texture, number>();
  const manager = new THREE.LoadingManager();
  const textureLoader = new THREE.Loader<THREE.Texture>(manager);
  textureLoader.load = (url, onLoad) => {
    imageLoads.push(url);
    const bytes = files.get(url);
    assert.ok(bytes instanceof Uint8Array, `unexpected texture load: ${url}`);
    const image = decodePngBytesRgba(bytes);
    assert.ok(image, `invalid texture: ${url}`);
    const tex = new THREE.DataTexture(image.rgba, image.width, image.height);
    tex.flipY = true; // Match TextureLoader so the glTF flipY assertion exercises the loader.
    tex.addEventListener('dispose', () => disposed.set(tex, (disposed.get(tex) ?? 0) + 1));
    onLoad(tex);
  };
  manager.addHandler(/\.png$/i, textureLoader);
  const real = registerHeadlessImageSource(new GLTFLoader(manager));
  const loader = {
    loadAsync: (url: string) => {
      const bytes = files.get(url);
      assert.ok(bytes instanceof Uint8Array, `unexpected glb load: ${url}`);
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      return real.parseAsync(copy as ArrayBuffer, url.slice(0, url.lastIndexOf('/') + 1));
    },
    register: (cb: Parameters<GLTFLoader['register']>[0]) => real.register(cb),
    setMeshoptDecoder: (d: Parameters<GLTFLoader['setMeshoptDecoder']>[0]) =>
      real.setMeshoptDecoder(d),
  };
  const fetchFn = async (url: string): Promise<Response> => {
    const val = files.get(url);
    if (val === undefined) return new Response(null, { status: 404 });
    return new Response(typeof val === 'string' ? val : Buffer.from(val), { status: 200 });
  };
  const manifest: RuntimeManifestFixture = {
    assets: [
      {
        id: 'world.vale',
        kind: 'world',
        meta: `${BASE}shared_vale.world.json`,
      },
    ],
  };
  const createAshfoxRuntime = loadSdk(manifest);
  const runtime = createAshfoxRuntime({
    scene: new THREE.Scene(),
    manifest: gameWireFixture(manifest.assets),
    loader,
    fetchFn,
  });
  const world = await runtime.loadWorld('world.vale');
  const [a, b] = bundle.chunks;
  assert.ok(a && b, 'world must stream at least two chunks');
  const chunkA = await world.loadChunk(a.cx, a.cz);
  const chunkB = await world.loadChunk(b.cx, b.cz);
  assert.deepEqual(
    chunkA?.lod?.levels.map((lv) => lv.distance),
    [0, 40, 80],
    'worldStream must read chunk ashfoxLod.distances [0, 40, 80] from tier owner node',
  );
  assert.equal((chunkA?.lod?.levels[0] as { hysteresis?: number } | undefined)?.hysteresis, 0.15);
  const first = terrainMaterial(chunkA?.lod);
  const second = terrainMaterial(chunkB?.lod);

  assert.ok(first.userData.__ashfoxTerrainArr instanceof THREE.DataArrayTexture);
  assert.equal(first.userData.__ashfoxTerrainArr, second.userData.__ashfoxTerrainArr);
  const firstNorm = normTexOf(first);
  const secondNorm = normTexOf(second);
  assert.equal(first.map, second.map, 'base atlas must be one texture across chunks');
  assert.equal(firstNorm, secondNorm, 'normal atlas must be one texture');
  assert.equal(first.metalnessMap, second.metalnessMap, 'MR atlas must be one texture');
  assert.equal(first.roughnessMap, second.roughnessMap, 'MR atlas must be one texture');
  assert.ok(firstNorm && first.metalnessMap, 'chunk must carry normal and MR atlases');
  const atlases = [first.map!, firstNorm, first.metalnessMap];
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
  await verifyRenderCoreNormals(manager, bundle.chunks);
  verifyNestedTierStats();
  assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, 'self'), selfBefore);
};

(
  globalThis as { __ashfoxEngineTestPromises?: Promise<unknown>[] }
).__ashfoxEngineTestPromises?.push(run());
