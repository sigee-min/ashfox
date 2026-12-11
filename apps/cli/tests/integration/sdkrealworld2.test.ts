// Runtime SDKs against a REAL exported world: a CLI build of the frostspire_basin showcase world
// into a game pack, loaded through the generated three.js SDK with the real GLTFLoader, plus the
// Unity/Godot world data contracts checked against the same assets.json and .world.json.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import type { BufferGeometry, DataTexture, Material, Mesh, Object3D, Texture } from 'three';
import {
  assertUnityEntryKeys,
  createFileLoader,
  fileFetch,
  loadThreeSdk,
  THREE,
  unityFields,
  withRealPack,
} from './support/sdkreal';

const checkWorldRuntime = async (packDir: string, sdkDir: string, manifest: any) => {
  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const diagnostics: Array<{ code: string; assetId?: string }> = [];
  const scene = new THREE.Scene();
  const runtime = createAshfoxRuntime({
    scene,
    manifestUrl: path.join(packDir, 'assets.json'),
    fetchFn: fileFetch,
    loader: createFileLoader(),
    onDiagnostic: (d: { code: string; assetId?: string }) => diagnostics.push(d),
  });
  try {
    // The packed world entry resolves by id and loads its real horizon and chunk sidecars.
    const world = await runtime.loadWorld('frostspire_basin');
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    assert.equal(world.manifest.chunks.length, worldEntry.chunkCount);
    assert.equal(world.manifest.size, worldEntry.size);
    assert.ok(world.horizon.children.length > 0);
    world.dispose();
  } finally {
    runtime.dispose();
  }
};

type RollbackResource = BufferGeometry | Material | Texture;

/** Observe clone allocations and BAT disposal without replacing the real SDK constructor. */
const watchCrowdRollback = (
  acquired: ReadonlySet<RollbackResource>,
  track: (r: RollbackResource) => void,
) => {
  const disposeDataTexture = THREE.DataTexture.prototype.dispose;
  let disposedBats = 0;
  const batMock = mock.method(THREE.DataTexture.prototype, 'dispose', function (this: DataTexture) {
    if (this.image.data instanceof Uint16Array) disposedBats++;
    disposeDataTexture.call(this);
  });
  const cloneGeometry = THREE.BufferGeometry.prototype.clone;
  const cloneMaterial = THREE.Material.prototype.clone;
  let crowdAllocations = 0;
  const geomMock = mock.method(
    THREE.BufferGeometry.prototype,
    'clone',
    function (this: BufferGeometry) {
      const clone: BufferGeometry = cloneGeometry.call(this);
      if (acquired.has(this)) {
        track(clone);
        crowdAllocations++;
      }
      return clone;
    },
  );
  const matMock = mock.method(THREE.Material.prototype, 'clone', function (this: Material) {
    const clone: Material = cloneMaterial.call(this);
    if (acquired.has(this)) {
      track(clone);
      crowdAllocations++;
    }
    return clone;
  });
  return {
    assertReleased(expectedBats: number) {
      assert.equal(disposedBats, expectedBats, 'all previously built BAT textures released');
      assert.ok(crowdAllocations > 0, 'earlier real crowds allocated before the later failure');
    },
    restore() {
      batMock.mock.restore();
      geomMock.mock.restore();
      matMock.mock.restore();
    },
  };
};

const trackSceneResources = (root: Object3D, track: (r: RollbackResource) => void): void => {
  root.traverse((obj) => {
    const mesh = obj as Mesh;
    if (!mesh.isMesh) return;
    track(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      track(material);
      for (const v of Object.values(material)) if (v instanceof THREE.Texture) track(v as Texture);
    }
  });
};

/** Reject a present, truncated last archetype after earlier crowds were already built. */
const checkTruncatedNpcRollback = async (packDir: string, sdkDir: string, metaPath: string) => {
  const createAshfoxRuntime = loadThreeSdk(sdkDir);
  const scene = new THREE.Scene();
  const manifestPath = path.join(packDir, metaPath);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const archetypes: string[] = manifest.worldState.life.archetypes;
  assert.ok(archetypes.length >= 2, 'exercise partial crowd construction');
  const truncated = `${archetypes.at(-1)}.bat.bin`;
  const loader = createFileLoader();
  const acquired = new Set<BufferGeometry | Material | Texture>();
  const disposed = new Map<BufferGeometry | Material | Texture, number>();
  const track = (resource: BufferGeometry | Material | Texture): void => {
    if (acquired.has(resource)) return;
    acquired.add(resource);
    resource.addEventListener('dispose', () =>
      disposed.set(resource, (disposed.get(resource) ?? 0) + 1),
    );
  };
  const crowdProbe = watchCrowdRollback(acquired, track);
  const runtime = createAshfoxRuntime({
    scene,
    loader: {
      ...loader,
      loadAsync: async (url: string) => {
        const gltf = await loader.loadAsync(url);
        trackSceneResources(gltf.scene, track);
        return gltf;
      },
    },
    fetchFn: async (url: string) =>
      url.endsWith(truncated)
        ? { ok: true, arrayBuffer: async () => new ArrayBuffer(2) }
        : fileFetch(url),
  });
  try {
    await assert.rejects(runtime.loadWorld(manifestPath), /BAT texture truncated/);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(scene.children.length, 0, 'failed load leaves no world or life root');
    crowdProbe.assertReleased(archetypes.length - 1);
    for (const resource of acquired)
      assert.equal(disposed.get(resource), 1, 'acquired template or crowd resource returned once');
  } finally {
    crowdProbe.restore();
    runtime.dispose();
  }
};

const checkWorldDataContracts = (packDir: string, sdkDir: string, manifest: any) => {
  const cs = fs.readFileSync(path.join(sdkDir, 'AshfoxRuntime.cs'), 'utf8');
  const entryFields = unityFields(cs, 'AshfoxAssetEntry');
  const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
  assertUnityEntryKeys(entryFields, 'world', worldEntry);
  const world = JSON.parse(fs.readFileSync(path.join(packDir, worldEntry.meta), 'utf8'));
  for (const field of unityFields(cs, 'AshfoxWorldManifest')) {
    assert.ok(field in world, `Unity AshfoxWorldManifest.${field} is absent from .world.json`);
  }
  const gd = fs.readFileSync(path.join(sdkDir, 'ashfox_runtime.gd'), 'utf8');
  for (const [, key] of gd.matchAll(/manifest\.get\("(\w+)"/g)) {
    assert.ok(key! in world, `Godot reads world key "${key}" absent from .world.json`);
  }
  assert.match(gd, /AshfoxGameWire\.manifest_error\(parsed\)/, 'Godot validates assets.json');
  assert.match(gd, /for entry in manifest\["assets"\]:/);
};

withRealPack(
  {
    sources: [['worlds', 'frostspire_basin']],
    deps: [
      ['structures', 'tavern'],
      ['structures', 'blacksmith'],
      ['structures', 'thatch_cottage'],
      ['structures', 'timber_house'],
      ...[
        'norway_spruce',
        'scots_pine',
        'silver_birch',
        'alpine_snag',
        'english_oak',
        'orchard_tree',
        'blossom_maple',
      ].map((id) => ['structures', `trees/${id}`] as const),
      ...['natural_boulder', 'deadfall', 'shrub_hedge'].map(
        (id) => ['structures', `nature/${id}`] as const,
      ),
      ...['bridge_arch', 'bridge_timber', 'bridge_girder', 'bridge_ford'].map(
        (id) => ['structures', `civil/${id}`] as const,
      ),
      ['models', 'wall_lantern'],
      ['models', 'town_signpost'],
      ...['npc_merchant', 'npc_smith', 'npc_villager'].map(
        (id) => ['models', `npc/${id}`] as const,
      ),
    ],
    // The resident archetypes' shared gear, heads and motion modules.
    modules: ['npc_gear', 'npc_heads', 'npc_motion'].map((id) => ['npc', id] as const),
    assets: [
      {
        kind: 'world',
        id: 'world.frostspire_basin',
        source: 'frostspire_basin',
        path: 'worlds/frostspire',
      },
    ],
  },
  async (packDir, sdkDir, manifest) => {
    await checkWorldRuntime(packDir, sdkDir, manifest);
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    await checkTruncatedNpcRollback(packDir, sdkDir, worldEntry.meta);
    checkWorldDataContracts(packDir, sdkDir, manifest);
  },
)
  .then(() => console.log('ashfox runtime SDK real-product parity tests ok (world)'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
