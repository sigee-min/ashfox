import assert from 'node:assert/strict';
import * as THREE from 'three';
import { bindWorldRootPom } from '../../../../packages/library/sdk/three/adapters/v185';
import { resolveAshfoxTerrainArray } from '../../../library/sdk/three/core/worldWaterPom';

const terrainArray = {
  cols: 2,
  rows: 1,
  tilePx: 1,
  layerCount: 2,
  uvScale: 1,
  pomDepthM: [0.03, 0.03],
};

function makeTerrainAtlas(): THREE.DataTexture {
  const atlas = new THREE.DataTexture(new Uint8Array(2 * 4).fill(128), 2, 1);
  atlas.repeat.set(0, 0);
  return atlas;
}

// Validate every map before reading pixels or allocating an array buffer, and reject truncated data.
{
  let reads = 0;
  let allocations = 0;
  const image = {
    width: 2,
    height: 1,
    get data() {
      reads++;
      return new Uint8Array(8);
    },
  };
  const atlas = makeTerrainAtlas();
  const material = new THREE.MeshPhysicalMaterial({ map: atlas, roughnessMap: atlas });
  material.userData.ashfoxTerrainArray = terrainArray;
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), material);
  material.map!.image = image;
  const OriginalBytes = Uint8Array;
  try {
    globalThis.Uint8Array = new Proxy(OriginalBytes, {
      construct(target, args) {
        allocations++;
        return Reflect.construct(target, args);
      },
    });
    for (const invalid of [
      { tilePx: 0 },
      { cols: 1 },
      { rows: 2 },
      { tilePx: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      material.userData.ashfoxTerrainArray = { ...terrainArray, ...invalid };
      assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    }
    material.userData.ashfoxTerrainArray = terrainArray;
    image.width = 4097;
    image.height = 4096;
    assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    image.width = 2;
    image.height = 1;
    material.normalMap = new THREE.DataTexture(new OriginalBytes(4), 1, 1);
    assert.throws(() => resolveAshfoxTerrainArray(material), /atlas dimensions/);
    assert.equal(reads, 0);
    assert.equal(allocations, 0);
    material.normalMap.dispose();
    material.normalMap = null;
    material.roughnessMap = null;
    material.map = new THREE.DataTexture(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8), 2, 1);
    allocations = 0;
    const bundle = resolveAshfoxTerrainArray(material)!;
    assert.equal(allocations, 1);
    assert.deepEqual(bundle.base.image.data, OriginalBytes.of(1, 2, 3, 4, 5, 6, 7, 8));
    bundle.base.dispose();
    material.map = new THREE.DataTexture(new Uint8Array(7), 2, 1);
    assert.throws(() => resolveAshfoxTerrainArray(material, mesh), /Truncated/);
  } finally {
    globalThis.Uint8Array = OriginalBytes;
    material.dispose();
    mesh.geometry.dispose();
  }
}

// Different glTF samplers can share one image; only the last user may close it.
for (const shared of [true, false]) {
  const world = new THREE.Group();
  const geometry = new THREE.PlaneGeometry();
  const terrain = (map: THREE.Texture) => {
    const material = new THREE.MeshPhysicalMaterial({ name: 'world_terrain', map });
    material.userData.ashfoxTerrainArray = terrainArray;
    return new THREE.Mesh(geometry, material);
  };
  bindWorldRootPom(terrain(makeTerrainAtlas()), world);
  const duplicate = makeTerrainAtlas();
  let closes = 0;
  let releases = 0;
  Object.assign(duplicate.image, { close: () => closes++ });
  duplicate.addEventListener('dispose', () => releases++);
  const leaf = new THREE.MeshStandardMaterial({
    name: 'world_leaf_block',
    map: shared ? duplicate.clone() : makeTerrainAtlas(),
  });
  const chunk = new THREE.Group().add(terrain(duplicate), new THREE.Mesh(geometry, leaf));
  bindWorldRootPom(chunk, world);
  assert.equal(releases, 1);
  assert.equal(closes, shared ? 0 : 1);
}
