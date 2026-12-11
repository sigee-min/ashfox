import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import type { BufferGeometry, DataTexture, Material, Mesh, Object3D, Texture } from 'three';
import { createFileLoader, fileFetch, loadThreeSdk, THREE, withRealPack } from './support/sdkreal';

// Use the same real showcase buildings and NPCs in a small world with two distinct trades.
const ROLLBACK_WORLD = `ashfox 1
world frostspire_basin {
  import "../structures/tavern.ashfox" as tavern;
  import "../structures/blacksmith.ashfox" as blacksmith;
  import "../structures/thatch_cottage.ashfox" as thatch_cottage;
  import "../structures/trees/english_oak.ashfox" as english_oak;
  import "../structures/trees/orchard_tree.ashfox" as orchard_tree;
  import "../structures/trees/blossom_maple.ashfox" as blossom_maple;
  import "../models/npc/npc_merchant.ashfox" as npc_merchant;
  import "../models/npc/npc_smith.ashfox" as npc_smith;
  import "../models/npc/npc_villager.ashfox" as npc_villager;
  outputs = [glb];
  terrain {
    size = 128u; chunk_size = 64u; streaming = true;
    sea_level = 0; ocean_floor = -16; seed = 77;
    hydrology { rivers = 0; lakes = false; }
  }
  region meadow {
    landform = continent; at = (0, 0); radius = 60;
    elevation = 42; climate = temperate; blend = 8; ruggedness = 0;
  }
  settlement hamlet {
    at = (0, 0);
    radius = 34;
    flatten { blend = 8; }
    tier = village;
    plan = main_street;
    center = well;
    dressing = high;
    infill = false;
    buildings {
      tavern as inn;
      blacksmith as forge;
      thatch_cottage as cottage;
    }
  }
}
`;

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

withRealPack(
  {
    sources: ['worlds/frostspire_basin'],
    sourceOverrides: { 'assets/worlds/frostspire_basin.ashfox': ROLLBACK_WORLD },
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
    const worldEntry = manifest.assets.find((a: { kind: string }) => a.kind === 'world');
    await checkTruncatedNpcRollback(packDir, sdkDir, worldEntry.meta);
  },
)
  .then(() => console.log('ashfox runtime SDK crowd rollback tests ok'))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
