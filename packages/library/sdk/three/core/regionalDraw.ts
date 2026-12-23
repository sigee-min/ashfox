/**
 * What a regional world draws: one mesh set per tile with shared materials, and one instanced mesh
 * per archetype part over the placements of the shown tiles.
 *
 * Owner: three/core. A tile is drawn hidden or shown; which one is the stream's decision.
 */
import * as THREE from 'three';

import type {
  RegionalArchetype,
  RegionalHeader,
  RegionalPlacement,
} from '../../spec/regionalIndex';
import { threeAdapter } from './adapter';
import type { RegionalSource } from './regionalSource';
import { separateAttributes, type RegionalTileData } from './regionalTile';
import type { AshfoxWorldAtmosphere } from './worldTypes';
import { bindChunkWaterMeshes } from './worldWaterMount';
import type { BindWorldPomOptions } from './worldPomTier';
import { bindWorldRootPom } from './worldWaterPom';

export interface RegionalDrawDeps {
  /** The world root; tiles and archetypes hang below it. */
  readonly root: THREE.Group;
  readonly waterMeshes: Set<THREE.Mesh>;
  readonly adoptWaterConfig: Parameters<typeof bindChunkWaterMeshes>[3];
  readonly atmosphere: () => AshfoxWorldAtmosphere | undefined;
  readonly pomOptions: () => BindWorldPomOptions;
  /** Clones window materials for the lighting; answers with their release. */
  readonly bindWindows: (
    root: THREE.Object3D,
    meshes: readonly THREE.Mesh[],
  ) => (() => void) | void;
}

/** A material with every texture it holds: nothing else draws with them. */
export const disposeRegionalMaterial = (material: THREE.Material): void => {
  const held = [...Object.values(material), ...Object.values(material.userData)];
  for (const value of held) {
    if (value instanceof THREE.Texture) value.dispose();
  }
  material.dispose();
};

const lit = (deps: RegionalDrawDeps, holder: THREE.Object3D, meshes: THREE.Mesh[]): void => {
  for (const mesh of meshes) mesh.castShadow = mesh.receiveShadow = true;
  deps.atmosphere()?.prepareRoot(holder, meshes);
};

/** Binds relief and atmosphere to the meshes of a tile, each source material once. */
const createTileBinder = (deps: RegionalDrawDeps) => {
  const bound = new Map<THREE.Material, THREE.Material>();
  const bind = (holder: THREE.Object3D, meshes: readonly THREE.Mesh[]): void => {
    for (const mesh of meshes) {
      const source = mesh.material as THREE.Material;
      const made = bound.get(source);
      if (made) {
        mesh.material = made;
        continue;
      }
      bindWorldRootPom(holder, deps.root, deps.pomOptions(), [mesh]);
      bound.set(source, mesh.material as THREE.Material);
    }
    lit(deps, holder, [...meshes]);
  };
  return { bind, materials: (): Iterable<THREE.Material> => bound.values() };
};

const disposeGeometries = (meshes: readonly THREE.Mesh[]): void => {
  for (const mesh of meshes) mesh.geometry.dispose();
};

export interface RegionalArchetypePart {
  readonly geometry: THREE.BufferGeometry;
  /** Replaced by the bound material when the part is first drawn. */
  material: THREE.Material;
  /** Placement of the part in its file. */
  readonly matrix: THREE.Matrix4;
}

export interface RegionalArchetypeModel {
  readonly parts: readonly RegionalArchetypePart[];
  readonly bounds: THREE.Box3;
}

/**
 * The exterior files of the archetypes, each loaded once. A file that cannot be read leaves its
 * placements empty and is reported, so that the ground under it still streams.
 */
export const createRegionalModels = (
  source: RegionalSource,
  onError: (archetype: RegionalArchetype, error: unknown) => void,
  signal: AbortSignal,
) => {
  const bridge = threeAdapter().loader;
  const loader = bridge.createGltfLoader();
  bridge.attachMeshopt(loader);
  const loading = new Map<number, Promise<void>>();
  const models = new Map<number, RegionalArchetypeModel>();

  const read = async (archetype: RegionalArchetype): Promise<RegionalArchetypeModel> => {
    const parts: RegionalArchetypePart[] = [];
    const bounds = new THREE.Box3();
    for (const file of archetype.files) {
      if (file.role !== 'exterior.glb') continue;
      const bytes = await source.file(file, signal);
      const gltf = await loader.parseAsync!(bytes.slice().buffer, '');
      gltf.scene.updateMatrixWorld(true);
      gltf.scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.isMesh) return;
        separateAttributes(mesh.geometry);
        parts.push({
          geometry: mesh.geometry,
          material: mesh.material as THREE.Material,
          matrix: mesh.matrixWorld.clone(),
        });
      });
      bounds.expandByObject(gltf.scene);
    }
    return { parts, bounds };
  };

  return {
    models,
    load(index: number): Promise<void> {
      let pending = loading.get(index);
      if (!pending) {
        const archetype = source.index.header.archetypes[index]!;
        pending = read(archetype).then(
          (model) => void models.set(index, model),
          (error: unknown) => onError(archetype, error),
        );
        loading.set(index, pending);
      }
      return pending;
    },
    dispose(): void {
      for (const { parts } of models.values()) {
        for (const { geometry, material } of parts) {
          geometry.dispose();
          disposeRegionalMaterial(material);
        }
      }
      models.clear();
    },
  };
};

interface InstanceSet {
  readonly holder: THREE.Group;
  meshes: THREE.InstancedMesh[];
  capacity: number;
  releaseWindows?: (() => void) | void;
}

/** Where a placement puts the point `pivot` of its archetype file. */
export const regionalPlacementMatrix = (
  { blockMeters }: Pick<RegionalHeader, 'blockMeters'>,
  { pivot }: Pick<RegionalArchetype, 'pivot'>,
  { x, y, z, turn }: RegionalPlacement,
  out: THREE.Matrix4,
): THREE.Matrix4 => {
  // Quarter turns about Y; turn 1 carries +Z to +X.
  const cos = turn === 0 ? 1 : turn === 2 ? -1 : 0;
  const sin = turn === 1 ? 1 : turn === 3 ? -1 : 0;
  const px = pivot[0] * blockMeters;
  const pz = pivot[1] * blockMeters;
  return out.set(
    cos, 0, sin, x * blockMeters - cos * px - sin * pz,
    0, 1, 0, y * 0.5 * blockMeters,
    -sin, 0, cos, z * blockMeters + sin * px - cos * pz,
    0, 0, 0, 1,
  ); // prettier-ignore
};

export const createRegionalDraw = (
  deps: RegionalDrawDeps,
  header: RegionalHeader,
  models: ReadonlyMap<number, RegionalArchetypeModel>,
) => {
  const binder = createTileBinder(deps);
  const shownPlacements = new Map<RegionalTileData, readonly RegionalPlacement[]>();
  const sets = new Map<number, InstanceSet>();
  const dirty = new Set<number>();
  const placed = new THREE.Matrix4();
  const instance = new THREE.Matrix4();

  const clearSet = (set: InstanceSet): void => {
    set.releaseWindows?.();
    deps.atmosphere()?.releaseRoot(set.holder);
    for (const mesh of set.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    set.meshes = [];
    set.capacity = 0;
  };

  const rebuild = (archetype: number): void => {
    const model = models.get(archetype);
    if (!model) return;
    const placements: RegionalPlacement[] = [];
    for (const list of shownPlacements.values()) {
      for (const placement of list) {
        if (placement.archetype === archetype) placements.push(placement);
      }
    }
    let set = sets.get(archetype);
    if (!set) {
      set = { holder: new THREE.Group(), meshes: [], capacity: 0 };
      set.holder.name = header.archetypes[archetype]!.id;
      deps.root.add(set.holder);
      sets.set(archetype, set);
    }
    if (placements.length > set.capacity) {
      clearSet(set);
      set.capacity = THREE.MathUtils.ceilPowerOfTwo(placements.length);
      set.meshes = model.parts.map((part) => {
        const mesh = new THREE.InstancedMesh(part.geometry, part.material, set!.capacity);
        set!.holder.add(mesh);
        return mesh;
      });
      bindWorldRootPom(set.holder, deps.root, deps.pomOptions(), set.meshes);
      set.meshes.forEach(
        (mesh, at) => (model.parts[at]!.material = mesh.material as THREE.Material),
      );
      // Atmosphere patches the window materials after the lighting has cloned them.
      set.releaseWindows = deps.bindWindows(set.holder, set.meshes);
      lit(deps, set.holder, set.meshes);
    }
    set.meshes.forEach((mesh, at) => {
      placements.forEach((placement, slot) => {
        regionalPlacementMatrix(header, header.archetypes[archetype]!, placement, placed);
        mesh.setMatrixAt(slot, instance.multiplyMatrices(placed, model.parts[at]!.matrix));
      });
      mesh.count = placements.length;
      mesh.visible = placements.length > 0;
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
    });
  };

  return {
    mount(data: RegionalTileData): void {
      data.root.visible = false;
      deps.root.add(data.root);
      binder.bind(data.root, data.meshes);
    },
    show(data: RegionalTileData, shown: boolean): void {
      data.root.visible = shown;
      const water = bindChunkWaterMeshes(
        data.root,
        deps.waterMeshes,
        null,
        deps.adoptWaterConfig,
        data.meshes,
      );
      if (!shown) for (const mesh of water) deps.waterMeshes.delete(mesh);
      if (shown) shownPlacements.set(data, data.placements);
      else shownPlacements.delete(data);
      for (const { archetype } of data.placements) dirty.add(archetype);
    },
    release(data: RegionalTileData): void {
      deps.atmosphere()?.releaseRoot(data.root);
      data.root.removeFromParent();
      disposeGeometries(data.meshes);
    },
    /** Applies what the last swaps changed to the instances. */
    flush(): boolean {
      if (dirty.size === 0) return false;
      for (const archetype of dirty) rebuild(archetype);
      dirty.clear();
      return true;
    },
    /** Every shown tile and instance, for a new atmosphere. */
    prepareAll(): void {
      for (const child of deps.root.children) {
        const meshes: THREE.Mesh[] = [];
        child.traverse((object) => {
          if ((object as THREE.Mesh).isMesh) meshes.push(object as THREE.Mesh);
        });
        if (meshes.length > 0) deps.atmosphere()?.prepareRoot(child, meshes);
      }
    },
    placements: (): Iterable<readonly RegionalPlacement[]> => shownPlacements.values(),
    dispose(): void {
      for (const set of sets.values()) {
        clearSet(set);
        set.holder.removeFromParent();
      }
      sets.clear();
      shownPlacements.clear();
      for (const material of binder.materials()) disposeRegionalMaterial(material);
    },
  };
};
