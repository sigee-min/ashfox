import type * as THREE from 'three';
import { isWorldWaterMesh, mountAshfoxWorldWater } from '../../library/sdk/three/adapters/v185';
import { disposeGlbTree } from './glbLoad';
import type { WorldObservationLook } from './observation/contract';

// The water shaders borrow the GLB normal maps. Restore their owners before releasing the tree.
export class WorldSceneScope {
  private root?: THREE.Group;
  private readonly originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
  private water?: ReturnType<typeof mountAshfoxWorldWater>;

  replace(root?: THREE.Group): void {
    if (this.root === root) return;
    if (this.root) {
      this.water?.dispose();
      this.water = undefined;
      for (const [mesh, material] of this.originals) mesh.material = material;
      this.originals.clear();
      this.root.userData.terrainHeightMap?.dispose();
      disposeGlbTree(this.root);
      this.root.removeFromParent();
    }
    this.root = root;
    root?.traverse((obj) => {
      if (isWorldWaterMesh(obj)) this.originals.set(obj, obj.material);
    });
  }

  mount(quality: WorldObservationLook['quality']) {
    if (!this.originals.size) return;
    return (this.water ??= mountAshfoxWorldWater(this.root, { quality }));
  }
}
