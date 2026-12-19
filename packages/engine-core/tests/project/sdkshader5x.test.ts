import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  buildChunkLodGroup,
  updateChunkLodByBounds,
} from '../../../../packages/library/sdk/three/adapters/v185';

// Three chunk LOD keeps sibling ground flora visible at 80m/120m and culls past 132m.
const worldRoot = new THREE.Group();
const chunk = new THREE.Group();
chunk.name = 'c_0_0';
const mk = (name: string, userData: Record<string, unknown>) =>
  Object.assign(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()), {
    name,
    userData,
  });
const lod0 = mk('c_0_0_LOD0', { ashfoxTier: 0 });
const lod1 = mk('c_0_0_LOD1', { ashfoxTier: 1 });
const flora = mk('c_0_0_LOD0_flora', { ashfoxRole: 'flora_ground', cullDistanceM: 132 });
chunk.add(lod0, lod1, flora);
worldRoot.add(chunk);
const lod = buildChunkLodGroup(chunk)!;
lod.levels[0]!.distance = 0;
lod.levels[1]!.distance = 40;
const meta = {
  cx: 0,
  cz: 0,
  boundsMin: [0, 0, 0] as readonly [number, number, number],
  boundsMax: [64, 16, 64] as readonly [number, number, number],
  heightMin: 0,
  heightMax: 16,
};
const cam = new THREE.PerspectiveCamera(46, 1, 0.25, 500);
for (const [z, l0, l1, fl] of [
  [-80, false, true, true],
  [-120, false, true, true],
  [-140, false, true, false],
] as const) {
  cam.position.set(32, 8, z);
  cam.updateMatrixWorld(true);
  updateChunkLodByBounds(lod, meta, worldRoot, cam);
  assert.deepEqual([lod0.visible, lod1.visible, flora.visible], [l0, l1, fl]);
}
console.log('sdkshader5x: chunk LOD & ground flora cull verified');
